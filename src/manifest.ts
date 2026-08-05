import { createHash } from "node:crypto";
import { posix } from "node:path";
import { validKitVersion, validOpenCodeCompatibility, type Registry } from "./registry.js";
import { resolveBundle } from "./resolver.js";

export type Scope = "custom" | "global" | "project";
export interface LegacyManifest { version: 1; scope: Scope; files: Record<string, string> }
export interface ManifestComponent { name: string; type: "agent" | "skill" | "command" }
export interface ManifestV2 { version: 2; scope: Scope; bundle: "core"; registrySchemaVersion: 1; kitVersion: string; opencodeCompatibility: string; components: ManifestComponent[]; files: Record<string, string> }
export type Manifest = LegacyManifest | ManifestV2;
export const manifestName = ".opencode-engineering-kit-manifest.json";
const scopes: Scope[] = ["custom", "global", "project"];
const legacyFiles = ["agents/orchestrator.md", "agents/developer.md", "agents/reviewer.md", "skills/repository-discovery/SKILL.md", "skills/tdd-evidence/SKILL.md", "skills/independent-review/SKILL.md", "skills/delivery-gates/SKILL.md"].sort();
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key));
const safePath = (path: string) => !!path && /^[A-Za-z0-9._/-]+$/.test(path) && !path.startsWith("/") && !path.includes("\\") && posix.normalize(path) === path && !path.split("/").some(part => !part || part === "." || part === "..");
const sameStrings = (actual: string[], expected: string[]) => actual.length === expected.length && actual.every((value, index) => value === expected[index]);

/** JSON.parse cannot expose duplicate object keys, so reject them before parsing. */
function rejectDuplicateJsonKeys(text: string): void {
  let index = 0;
  const whitespace = () => { while (/\s/.test(text[index] ?? "")) index++; };
  const string = (): string => {
    if (text[index] !== '"') throw new Error("Invalid manifest");
    const start = index++;
    while (index < text.length) { if (text[index] === "\\") { index += 2; continue; } if (text[index++] === '"') return JSON.parse(text.slice(start, index)) as string; }
    throw new Error("Invalid manifest");
  };
  const value = (): void => {
    whitespace();
    if (text[index] === "{") { object(); return; }
    if (text[index] === "[") { index++; whitespace(); if (text[index] === "]") { index++; return; } while (true) { value(); whitespace(); if (text[index] === "]") { index++; return; } if (text[index++] !== ",") throw new Error("Invalid manifest"); } }
    if (text[index] === '"') { string(); return; }
    const token = text.slice(index).match(/^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/)?.[0];
    if (!token) throw new Error("Invalid manifest"); index += token.length;
  };
  const object = (): void => {
    index++; whitespace(); const keys = new Set<string>(); if (text[index] === "}") { index++; return; }
    while (true) { whitespace(); const key = string(); if (keys.has(key)) throw new Error("Duplicate manifest key"); keys.add(key); whitespace(); if (text[index++] !== ":") throw new Error("Invalid manifest"); value(); whitespace(); if (text[index] === "}") { index++; return; } if (text[index++] !== ",") throw new Error("Invalid manifest"); }
  };
  value(); whitespace(); if (index !== text.length) throw new Error("Invalid manifest");
}

function validateFiles(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid manifest files");
  const files = value as Record<string, unknown>; const paths = Object.keys(files);
  if (new Set(paths).size !== paths.length || paths.some(path => !safePath(path) || typeof files[path] !== "string" || !/^[a-f0-9]{64}$/.test(files[path] as string))) throw new Error("Unsafe manifest path or checksum");
  return files as Record<string, string>;
}

export function checksum(content: string | Buffer): string { return createHash("sha256").update(content).digest("hex"); }
export function legacyExpectedPaths(scope: Scope): string[] { return legacyFiles.map(path => scope === "project" ? `.opencode/${path}` : path); }
export function expectedPaths(registry: Registry, scope: Scope, bundle = "core"): string[] { return resolveBundle(registry, bundle).flatMap(component => component.destinations[scope]).sort(); }
export function parseManifest(text: string): Manifest {
  rejectDuplicateJsonKeys(text);
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid manifest");
  const manifest = value as Record<string, unknown>; const files = validateFiles(manifest.files);
  if (manifest.version === 1) {
    if (!exact(manifest, ["version", "scope", "files"]) || !scopes.includes(manifest.scope as Scope) || !sameStrings(Object.keys(files).sort(), legacyExpectedPaths(manifest.scope as Scope))) throw new Error("Invalid legacy manifest");
    return { version: 1, scope: manifest.scope as Scope, files };
  }
  if (manifest.version !== 2 || !exact(manifest, ["version", "scope", "bundle", "registrySchemaVersion", "kitVersion", "opencodeCompatibility", "components", "files"]) || !scopes.includes(manifest.scope as Scope) || manifest.bundle !== "core" || manifest.registrySchemaVersion !== 1 || typeof manifest.kitVersion !== "string" || !validKitVersion(manifest.kitVersion) || typeof manifest.opencodeCompatibility !== "string" || !validOpenCodeCompatibility(manifest.opencodeCompatibility) || !Array.isArray(manifest.components)) throw new Error("Invalid manifest");
  const components = manifest.components.map(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !exact(raw as Record<string, unknown>, ["name", "type"]) || typeof (raw as Record<string, unknown>).name !== "string" || !/^[A-Za-z0-9._-]+$/.test((raw as Record<string, unknown>).name as string) || !["agent", "skill", "command"].includes((raw as Record<string, unknown>).type as string)) throw new Error("Invalid manifest component");
    return raw as ManifestComponent;
  });
  if (!components.length || components.some((component, index) => index > 0 && component.name.localeCompare(components[index - 1].name) <= 0)) throw new Error("Noncanonical manifest components");
  return { version: 2, scope: manifest.scope as Scope, bundle: "core", registrySchemaVersion: 1, kitVersion: manifest.kitVersion, opencodeCompatibility: manifest.opencodeCompatibility, components, files };
}
export function assertManifestMatchesRegistry(manifest: ManifestV2, registry: Registry): void {
  const components = resolveBundle(registry, manifest.bundle).map(component => ({ name: component.name, type: component.type })).sort((a, b) => a.name.localeCompare(b.name));
  const paths = expectedPaths(registry, manifest.scope, manifest.bundle);
  if (manifest.registrySchemaVersion !== registry.schemaVersion || manifest.kitVersion !== registry.version || manifest.opencodeCompatibility !== registry.opencode || JSON.stringify(manifest.components) !== JSON.stringify(components) || !sameStrings(Object.keys(manifest.files).sort(), paths)) throw new Error("Manifest does not match current registry resolution");
}
export function quarantineLocations(manifest?: Manifest, registry?: Registry): string[] {
  const paths = manifest ? Object.keys(manifest.files) : registry ? [...expectedPaths(registry, "custom"), ...expectedPaths(registry, "project")] : [...legacyExpectedPaths("custom"), ...legacyExpectedPaths("project")];
  return [...new Set(["", ...paths.map(path => path.slice(0, path.lastIndexOf("/")) )])].sort();
}
