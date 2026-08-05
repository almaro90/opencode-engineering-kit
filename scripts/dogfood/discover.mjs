import http from "node:http";
import { lstat, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { snapshotRoot } from "./prepare.mjs";

const roles = ["orchestrator", "developer", "reviewer"];
const commands = ["oek-plan", "oek-review"];
const artifacts = [".opencode/agents/developer.md", ".opencode/agents/orchestrator.md", ".opencode/agents/reviewer.md", ".opencode/commands/oek-plan.md", ".opencode/commands/oek-review.md", ".opencode/skills/delivery-gates/SKILL.md", ".opencode/skills/independent-review/SKILL.md", ".opencode/skills/repository-discovery/SKILL.md", ".opencode/skills/tdd-evidence/SKILL.md"];
const MAX_RESPONSE_BYTES = 65_536;
const OVERALL_TIMEOUT_MS = 8_000;
const canonicalURL = value => /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.test(value) && Number(value.slice(value.lastIndexOf(":") + 1)) <= 65_535 ? value : undefined;
const installedRejected = () => new Error("Installed skill dependency semantics rejected");
function installedJson(bytes) { try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { throw installedRejected(); } }

async function rootOnly(value) {
  if (typeof value !== "string" || !isAbsolute(value)) throw new Error("Root must be an explicit temporary directory");
  const root = resolve(value); const rel = relative(resolve(tmpdir()), root);
  if (!rel || rel === ".." || rel.split(sep).includes("..")) throw new Error("Root must be an explicit temporary directory");
  let current = resolve(tmpdir());
  for (const part of rel.split(sep)) { current = resolve(current, part); const stat = await lstat(current); if (stat.isSymbolicLink()) throw new Error("Root must not contain a symlink"); }
  if (!(await lstat(root)).isDirectory()) throw new Error("Root must be a directory");
  return root;
}

function request(base, path, signal, notify, maxBytes = MAX_RESPONSE_BYTES) {
  return new Promise((resolvePromise, reject) => {
    let value; let failure; let responseEnded = false; let closed = false; let settled = false;
    const settle = () => {
      if (settled || !closed) return;
      settled = true; signal?.removeEventListener("abort", abort);
      if (failure) reject(failure); else resolvePromise(value);
    };
    const fail = () => { if (!failure) { failure = new Error("Discovery response rejected"); notify?.(); } };
    const request = http.request(`${base}${path}`, { method: "GET", headers: { Accept: "application/json" } }, response => {
      if (response.statusCode !== 200 || response.headers.location || !/^application\/json(?:;|$)/i.test(String(response.headers["content-type"] ?? ""))) { fail(); response.resume(); return; }
      const chunks = []; let bytes = 0;
      response.on("data", chunk => { bytes += chunk.length; if (bytes > maxBytes) { fail(); request.destroy(); } else chunks.push(chunk); });
      response.on("end", () => { responseEnded = true; try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); } catch { fail(); } });
      response.on("aborted", fail);
      response.on("error", fail);
    });
    const abort = () => { if (!failure) failure = new Error("Discovery request timed out"); request.destroy(); };
    signal?.addEventListener("abort", abort, { once: true });
    request.on("close", () => { closed = true; if (!responseEnded && !failure) fail(); settle(); });
    request.on("error", () => { fail(); });
    request.end();
  });
}

const records = value => Array.isArray(value) ? value : value && typeof value === "object" && Array.isArray(value.data) ? value.data : undefined;
function named(value, required) {
  const entries = records(value); if (!entries || entries.some(item => !item || typeof item !== "object" || typeof item.name !== "string")) throw new Error("Discovery schema rejected");
  const selected = new Map(entries.map(item => [item.name, item]));
  if (selected.size !== entries.length || selected.size !== required.length || required.some(name => !selected.has(name))) throw new Error("Discovery schema rejected");
  return selected;
}
const permissionNames = new Set(["read", "edit", "task", "todowrite", "bash", "external_directory"]);
function ruleSet(agent) {
  if (!agent || (agent.mode !== "primary" && agent.mode !== "subagent") || !Array.isArray(agent.permission) || agent.permission.some(rule => !rule || typeof rule !== "object" || Array.isArray(rule) || JSON.stringify(Object.keys(rule).sort()) !== JSON.stringify(["action", "pattern", "permission"]) || typeof rule.permission !== "string" || !permissionNames.has(rule.permission) || typeof rule.pattern !== "string" || !rule.pattern || !["allow", "deny", "ask"].includes(rule.action))) throw new Error("Discovery schema rejected");
  return agent.permission;
}
export function permissions(agents) {
  const orchestrator = agents.get("orchestrator"); const developer = agents.get("developer"); const reviewer = agents.get("reviewer");
  const o = ruleSet(orchestrator); const d = ruleSet(developer); const r = ruleSet(reviewer);
  const safe = ["git status --short", "npm ci", "npm test", "npm run typecheck", "npm run check", "npm run lint", "npm run build", "npm audit --audit-level=high", "npm pack --dry-run", "git diff --check", "npm run smoke"];
  const exact = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);
  const deny = permission => [{ permission, pattern: "*", action: "deny" }];
  const sensitive = [".env", "**/.env", "*.env", "**/*.env", "*.env.*", "**/*.env.*", "**/*secret*", "**/*credential*", "**/*auth*"];
  const protectedRead = [{ permission: "read", pattern: "*", action: "allow" }, ...sensitive.map(pattern => ({ permission: "read", pattern, action: "deny" }))];
  const developerRead = [{ permission: "read", pattern: "*", action: "allow" }, ...[".git/**", ...sensitive].map(pattern => ({ permission: "read", pattern, action: "deny" }))];
  const protectedEdit = [{ permission: "edit", pattern: "*", action: "allow" }, ...[".git/**", ...sensitive].map(pattern => ({ permission: "edit", pattern, action: "deny" }))];
  if (orchestrator.mode !== "primary" || developer.mode !== "subagent" || reviewer.mode !== "subagent" || !exact(o, [...protectedRead, ...deny("edit"), { permission: "task", pattern: "*", action: "deny" }, { permission: "task", pattern: "developer", action: "allow" }, { permission: "task", pattern: "reviewer", action: "allow" }, ...deny("bash"), ...deny("external_directory")]) || !exact(r, [...protectedRead, ...deny("edit"), ...deny("task"), ...deny("bash"), ...deny("external_directory")]) || !exact(d, [...developerRead, ...protectedEdit, ...deny("task"), { permission: "todowrite", pattern: "*", action: "allow" }, { permission: "bash", pattern: "*", action: "deny" }, ...safe.map(pattern => ({ permission: "bash", pattern, action: "allow" })), ...deny("external_directory")])) throw new Error("Discovery permission invariants rejected");
}
async function stable(root, relativePath) { const base = resolve(root); const path = resolve(base, relativePath); if (path !== base && !path.startsWith(`${base}/`)) throw new Error("Installed binding rejected"); const chain = [base]; let current = base; for (const part of relative(base, path).split(sep)) if (part) { current = resolve(current, part); chain.push(current); } const before = await Promise.all(chain.map(lstat)); const identity = stat => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs]; if (before.some((stat, index) => stat.isSymbolicLink() || (index < before.length - 1 && !stat.isDirectory())) || !before.at(-1).isFile() || before.at(-1).nlink !== 1) throw new Error("Installed binding rejected"); const bytes = await readFile(path); const after = await Promise.all(chain.map(lstat)); if (before.some((stat, index) => JSON.stringify(identity(stat)) !== JSON.stringify(identity(after[index]))) || bytes.length !== before.at(-1).size) throw new Error("Installed binding rejected"); return bytes; }
async function stableEvidenceDirectory(root, expected) {
  const path = resolve(root, ".dogfood-evidence"); const identity = stat => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs];
  const before = await lstat(path);
  if (before.isSymbolicLink() || !before.isDirectory() || (before.mode & 0o777) !== 0o700 || expected && JSON.stringify(identity(before)) !== JSON.stringify(identity(expected))) throw new Error("Installed binding rejected");
  const after = await lstat(path);
  if (JSON.stringify(identity(before)) !== JSON.stringify(identity(after))) throw new Error("Installed binding rejected");
  return after;
}
function registryCore(bytes) { const registry = installedJson(bytes); const expected = [{ name: "orchestrator", type: "agent" }, { name: "developer", type: "agent" }, { name: "reviewer", type: "agent" }, { name: "oek-plan", type: "command" }, { name: "oek-review", type: "command" }, { name: "delivery-gates", type: "skill" }, { name: "independent-review", type: "skill" }, { name: "repository-discovery", type: "skill" }, { name: "tdd-evidence", type: "skill" }].sort((a, b) => a.name.localeCompare(b.name)); if (!registry || typeof registry !== "object" || Array.isArray(registry) || registry.schemaVersion !== 1 || registry.name !== "opencode-engineering-kit" || typeof registry.version !== "string" || typeof registry.opencode !== "string" || !Array.isArray(registry.components) || !Array.isArray(registry.bundles) || registry.bundles.some(bundle => !bundle || typeof bundle !== "object" || Array.isArray(bundle) || typeof bundle.name !== "string" || !Array.isArray(bundle.dependencies) || bundle.dependencies.some(dependency => typeof dependency !== "string"))) throw installedRejected(); const components = registry.components.map(component => ({ name: component?.name, type: component?.type })).sort((a, b) => String(a.name).localeCompare(String(b.name))); if (JSON.stringify(components) !== JSON.stringify(expected) || registry.bundles.length !== 1 || registry.bundles[0].name !== "core" || JSON.stringify([...registry.bundles[0].dependencies].sort()) !== JSON.stringify(expected.map(component => component.name))) throw installedRejected(); return registry; }
export async function installedSkills(root) {
  const manifestBytes = await stable(root, ".opencode-engineering-kit-manifest.json"); const manifest = installedJson(manifestBytes); const evidence = await stableEvidenceDirectory(root); const registryBytes = await stable(root, ".dogfood-evidence/registry.json"); const registry = registryCore(registryBytes); const attestation = installedJson(await stable(root, ".dogfood-evidence/install-attestation.json")); await stableEvidenceDirectory(root, evidence); const components = [{ name: "delivery-gates", type: "skill" }, { name: "developer", type: "agent" }, { name: "independent-review", type: "skill" }, { name: "oek-plan", type: "command" }, { name: "oek-review", type: "command" }, { name: "orchestrator", type: "agent" }, { name: "repository-discovery", type: "skill" }, { name: "reviewer", type: "agent" }, { name: "tdd-evidence", type: "skill" }]; const manifestKeys = ["bundle", "components", "files", "kitVersion", "opencodeCompatibility", "registrySchemaVersion", "scope", "version"]; const attestationKeys = ["artifactCount", "artifacts", "bundle", "kitVersion", "manifestSha256", "registrySchemaVersion", "registrySha256", "registryVersion", "schemaVersion"];
   if (!manifest || JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(manifestKeys) || manifest.version !== 2 || manifest.scope !== "project" || manifest.bundle !== "core" || manifest.registrySchemaVersion !== registry.schemaVersion || manifest.kitVersion !== registry.version || manifest.opencodeCompatibility !== registry.opencode || JSON.stringify(manifest.components) !== JSON.stringify(components) || JSON.stringify(Object.keys(manifest.files ?? {}).sort()) !== JSON.stringify([...artifacts].sort()) || !attestation || JSON.stringify(Object.keys(attestation).sort()) !== JSON.stringify(attestationKeys) || attestation.schemaVersion !== 1 || attestation.registrySha256 !== createHash("sha256").update(registryBytes).digest("hex") || attestation.manifestSha256 !== createHash("sha256").update(manifestBytes).digest("hex") || attestation.registrySchemaVersion !== registry.schemaVersion || attestation.registryVersion !== registry.version || attestation.bundle !== manifest.bundle || attestation.kitVersion !== manifest.kitVersion || attestation.artifactCount !== artifacts.length || JSON.stringify(attestation.artifacts) !== JSON.stringify(artifacts)) throw new Error("Installed skill dependency semantics rejected");
  for (const path of artifacts) { const bytes = await stable(root, path); if (manifest.files[path] !== createHash("sha256").update(bytes).digest("hex")) throw new Error("Installed skill dependency semantics rejected"); }
}

export async function discover(rootValue, url, options = {}) {
  const root = await rootOnly(rootValue); const base = canonicalURL(url); if (!base) throw new Error("URL must be canonical http://127.0.0.1:PORT");
  await installedSkills(root); const before = await snapshotRoot(root);
  const controller = new AbortController(); let timer; const pending = []; const cancel = () => controller.abort();
  const work = async () => {
    const endpoint = (path, validate) => request(base, path, controller.signal, cancel, options.maxResponseBytes).then(value => { validate(value); return value; }).catch(error => { cancel(); throw error; });
    pending.push(
      endpoint("/global/health", health => { if (!health || typeof health !== "object" || health.healthy !== true) throw new Error("Discovery schema rejected"); }),
      endpoint("/agent", agentResponse => { permissions(named(agentResponse, roles)); }),
      endpoint("/command", commandResponse => { const foundCommands = named(commandResponse, commands); if (foundCommands.get("oek-plan").agent !== "orchestrator" || foundCommands.get("oek-review").agent !== "reviewer") throw new Error("Discovery schema rejected"); }),
    );
    await Promise.all(pending);
  };
  const aggregate = work();
  try {
    await Promise.race([aggregate, new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("Discovery timed out")); }, options.overallTimeoutMs ?? OVERALL_TIMEOUT_MS); })]);
    clearTimeout(timer); timer = undefined;
  } catch (error) { controller.abort(); throw error;
  } finally { if (timer) clearTimeout(timer); controller.abort(); await Promise.allSettled([...pending, aggregate]); const after = await snapshotRoot(root); if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("Discovery changed the disposable root"); }
  return { schemaVersion: 1, status: "healthy", health: "healthy", agents: roles, commands, skills: "installed-manifest-dependencies" };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  try { if (args.length !== 4 || args[0] !== "--root" || args[2] !== "--url") throw new Error("Usage: discover.mjs --root TEMPORARY_DIRECTORY --url http://127.0.0.1:PORT"); process.stdout.write(`${JSON.stringify(await discover(args[1], args[3]))}\n`); }
  catch (error) { process.stderr.write(`${error instanceof Error ? error.message : "Discovery failed"}\n`); process.exitCode = 2; }
}
