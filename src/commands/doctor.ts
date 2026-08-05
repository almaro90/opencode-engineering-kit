import { execFile } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { promisify } from "node:util";
import { assertManifestMatchesRegistry, checksum, manifestName, parseManifest, quarantineLocations, type Manifest } from "../manifest.js";
import { supportsOpenCodeVersion } from "../opencode-version.js";
import { assertNoSymlink, assertSafeRoot, safeRead } from "../paths.js";
import { loadRegistry } from "../registry.js";
import { resolveBundle } from "../resolver.js";
import { validModel, validVariant } from "../templates.js";
import { recoveryInstruction } from "./inspect.js";

export interface DoctorCheck { id: string; status: "pass" | "warning" | "error" }
export interface DoctorReport { code: 0 | 1 | 2; status: "healthy" | "warning" | "error"; checks: DoctorCheck[]; recovery?: string }
export interface DoctorDependencies { loadRegistry?: typeof loadRegistry; lstat?: typeof lstat; readdir?: typeof readdir }
const check = (id: string, status: DoctorCheck["status"]): DoctorCheck => ({ id, status });
const frontmatter = (text: string): string | undefined => text.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
function validAgent(text: string): boolean {
  const fields = frontmatter(text); if (!fields || /\{\{[^}]+\}\}/.test(text)) return false;
  const keyCount = (key: "model" | "variant") => fields.match(new RegExp(`^(?:"${key}"|'${key}'|${key})\\s*:`, "gm"))?.length ?? 0;
  if (keyCount("model") !== 1 || keyCount("variant") !== 1) return false;
  const model = fields.match(/^model: "([^"]+)"$/m)?.[1];
  const variant = fields.match(/^variant: ([^\s]+)$/m)?.[1];
  return !!model && !!variant && validModel(model) && validVariant(variant) && /^description: .+/m.test(fields) && /^mode: (primary|subagent|all)$/m.test(fields) && /^permission:/m.test(fields);
}
function validPermissions(name: string, text: string): boolean {
  const fields = frontmatter(text) ?? "";
  const lines = fields.split("\n"); const start = lines.indexOf("permission:"); if (start < 0) return false;
  const values = new Map<string, string | [string, string][]>(); let current: [string, string][] | undefined;
  for (const line of lines.slice(start + 1)) {
    const direct = line.match(/^  ([a-z_]+): (allow|deny)$/); const nested = line.match(/^  ([a-z_]+):$/); const rule = line.match(/^    ("[^"]+"|[^:]+): (allow|deny)$/);
    if (direct) { if (values.has(direct[1])) return false; values.set(direct[1], direct[2]); current = undefined; }
    else if (nested) { if (values.has(nested[1])) return false; current = []; values.set(nested[1], current); }
    else if (rule && current) { const pattern = rule[1].replace(/^"|"$/g, ""); if (current.some(([seen]) => seen === pattern)) return false; current.push([pattern, rule[2]]); }
    else if (line.startsWith("  ") || line.startsWith("    ")) return false;
  }
  const rules = (key: string, expected: [string, string][]) => { const value = values.get(key); return Array.isArray(value) && value.length === expected.length && value.every(([pattern, action], index) => pattern === expected[index][0] && action === expected[index][1]); };
  const sensitive: [string, string][] = [["*", "allow"], [".env", "deny"], ["**/.env", "deny"], ["*.env", "deny"], ["**/*.env", "deny"], ["*.env.*", "deny"], ["**/*.env.*", "deny"], ["**/*secret*", "deny"], ["**/*credential*", "deny"], ["**/*auth*", "deny"]];
  const developerRead: [string, string][] = [["*", "allow"], [".git/**", "deny"], ...sensitive.slice(1)]; const developerEdit = developerRead;
  const allowed = name === "developer" ? ["read", "edit", "task", "todowrite", "bash", "external_directory"] : ["read", "edit", "task", "bash", "external_directory"];
  if ([...values.keys()].some(key => !allowed.includes(key))) return false;
  if (!rules("read", name === "developer" ? developerRead : sensitive) || values.get("external_directory") !== "deny") return false;
  if (name === "orchestrator") return values.get("edit") === "deny" && values.get("bash") === "deny" && rules("task", [["*", "deny"], ["developer", "allow"], ["reviewer", "allow"]]);
  if (name === "reviewer") return values.get("edit") === "deny" && values.get("bash") === "deny" && values.get("task") === "deny";
  return rules("edit", developerEdit) && values.get("task") === "deny" && values.get("todowrite") === "allow" && rules("bash", [["*", "deny"], ["git status --short", "allow"], ["npm ci", "allow"], ["npm test", "allow"], ["npm run typecheck", "allow"], ["npm run check", "allow"], ["npm run lint", "allow"], ["npm run build", "allow"], ["npm audit --audit-level=high", "allow"], ["npm pack --dry-run", "allow"], ["git diff --check", "allow"], ["npm run smoke", "allow"]]);
}
function validSkill(name: string, text: string): boolean { const fields = frontmatter(text); return !!fields && !/\{\{[^}]+\}\}/.test(text) && new RegExp(`^name: ${name}$`, "m").test(fields) && /^description: .+/m.test(fields); }
export function validateCommandFrontmatter(text: string, name: "oek-plan" | "oek-review"): boolean {
  const fields = frontmatter(text); if (!fields || /\{\{[^}]+\}\}/.test(text)) return false;
  const entries = fields.split("\n").map(line => line.match(/^([^:]+): (.+)$/)); if (entries.length !== 2 || entries.some(entry => !entry)) return false;
  const values = Object.fromEntries(entries.map(entry => [entry![1], entry![2]]));
  return Object.keys(values).length === 2 && Object.keys(values).every(key => key === "description" || key === "agent") && !!values.description && values.agent === (name === "oek-plan" ? "orchestrator" : "reviewer");
}
export type OpenCodeVersionDetector = () => Promise<string>;
async function autoDetectOpenCodeVersion(): Promise<string> { try { const { stdout } = await promisify(execFile)("opencode", ["--version"], { timeout: 2_000, windowsHide: true }); return stdout.match(/(?:\d+\.){2}\S+/)?.[0] ?? "missing"; } catch { return "missing"; } }
const isEnoent = (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
async function residualQuarantines(root: string, locations: string[], dependencies: DoctorDependencies): Promise<{ paths: string[]; symlinks: string[]; error: boolean }> {
  const paths: string[] = []; const symlinks: string[] = []; let error = false;
  for (const relative of locations) {
    const directory = relative ? `${root}/${relative}` : root; let stat;
    try { stat = await (dependencies.lstat ?? lstat)(directory); } catch (cause) { if (isEnoent(cause)) continue; error = true; continue; }
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    let entries; try { entries = await (dependencies.readdir ?? readdir)(directory, { withFileTypes: true }); } catch (cause) { if (isEnoent(cause)) continue; error = true; continue; }
    for (const entry of entries) { const path = relative ? `${relative}/${entry.name}` : entry.name; if (!entry.name.startsWith(".opencode-engineering-kit-quarantine-")) continue; if (entry.isSymbolicLink()) symlinks.push(path); else if (entry.isDirectory()) paths.push(path); }
  }
  return { paths: paths.sort(), symlinks: symlinks.sort(), error };
}
export async function diagnose(root: string, opencodeVersion?: string, detectVersion: OpenCodeVersionDetector = autoDetectOpenCodeVersion, dependencies: DoctorDependencies = {}): Promise<DoctorReport> {
  await assertSafeRoot(root); const checks: DoctorCheck[] = []; let registry; let artifacts;
  try { registry = await (dependencies.loadRegistry ?? loadRegistry)(); artifacts = resolveBundle(registry, "core"); } catch { return { code: 2, status: "error", checks: [check("registry:invalid", "error"), check("bundle:unresolved:core", "error")] }; }
  opencodeVersion ??= await detectVersion(); checks.push(check(opencodeVersion !== "missing" && supportsOpenCodeVersion(opencodeVersion, registry.opencode) ? "opencode:supported" : opencodeVersion === "missing" ? "opencode:missing" : "opencode:unsupported", opencodeVersion !== "missing" && supportsOpenCodeVersion(opencodeVersion, registry.opencode) ? "pass" : "warning"));
  checks.push(check("registry:valid", "pass"), check("bundle:resolved:core", "pass"));
  let manifest: Manifest | undefined; let invalidManifest = false;
  try { const text = await safeRead(root, manifestName); manifest = text && parseManifest(text.toString()); if (manifest?.version === 2) assertManifestMatchesRegistry(manifest, registry); } catch { invalidManifest = true; manifest = undefined; }
  checks.push(check(!manifest ? invalidManifest ? "manifest:invalid" : "manifest:missing" : manifest.version === 2 ? "manifest:v2" : "manifest:v1", manifest ? manifest.version === 2 ? "pass" : "warning" : "error"));
  const expected = manifest ? Object.keys(manifest.files).sort() : [...new Set(artifacts.flatMap(artifact => [...artifact.destinations.custom, ...artifact.destinations.project]))].sort();
  for (const relative of expected) {
    let content: Buffer | undefined; let artifactStatus: DoctorCheck["status"] = "pass"; let state = "healthy";
    try { await assertNoSymlink(root, relative); content = await safeRead(root, relative); if (!content) { artifactStatus = "error"; state = "missing"; } else if (!manifest?.files[relative] || checksum(content) !== manifest.files[relative]) { artifactStatus = "error"; state = "modified"; } } catch { artifactStatus = "error"; state = "symlink"; }
    checks.push(check(`artifact:${state}:${relative}`, artifactStatus)); if (!content) continue;
    const artifact = artifacts.find(item => Object.values(item.destinations).flat().includes(relative)); if (!artifact) continue;
    const text = content.toString(); checks.push(check(`placeholder:${/\{\{[^}]+\}\}/.test(text) ? "unresolved" : "resolved"}:${relative}`, /\{\{[^}]+\}\}/.test(text) ? "error" : "pass"));
    if (artifact.type === "agent") { checks.push(check(`agent:frontmatter:${validAgent(text) ? "valid" : "invalid"}:${artifact.name}`, validAgent(text) ? "pass" : "error")); checks.push(check(`agent:permissions:${validPermissions(artifact.name, text) ? "valid" : "invalid"}:${artifact.name}`, validPermissions(artifact.name, text) ? "pass" : "error")); }
    if (artifact.type === "skill") checks.push(check(`skill:frontmatter:${validSkill(artifact.name, text) ? "valid" : "invalid"}:${artifact.name}`, validSkill(artifact.name, text) ? "pass" : "error"));
    if (artifact.type === "command") checks.push(check(`command:frontmatter:${validateCommandFrontmatter(text, artifact.name as "oek-plan" | "oek-review") ? "valid" : "invalid"}:${artifact.name}`, validateCommandFrontmatter(text, artifact.name as "oek-plan" | "oek-review") ? "pass" : "error"));
  }
  for (const artifact of artifacts) checks.push(check(`component:dependency:healthy:${artifact.name}`, "pass"));
  const residual = await residualQuarantines(root, quarantineLocations(manifest, registry), dependencies); if (residual.error) checks.push(check("recovery:scan:error", "error")); for (const path of residual.paths) checks.push(check(`recovery-required:${path}`, "warning")); for (const path of residual.symlinks) checks.push(check(`symlink:rejected:${path}`, "error"));
  const status = checks.some(item => item.status === "error") ? "error" : checks.some(item => item.status === "warning") ? "warning" : "healthy";
  return { code: status === "error" ? 2 : status === "warning" ? 1 : 0, status, checks, ...(residual.paths.length ? { recovery: recoveryInstruction } : {}) };
}
