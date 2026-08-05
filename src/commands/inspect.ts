import { hasErrorCode, safeRead } from "../paths.js";
import { assertManifestMatchesRegistry, manifestName, parseManifest, quarantineLocations, type Manifest } from "../manifest.js";
import { loadRegistry } from "../registry.js";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export const recoveryInstruction = "Review listed quarantine paths and recover or remove them manually; no automatic restoration or deletion is performed.";
export interface InspectReport { installed: boolean; files: string[]; scope?: string; status?: "missing" | "corrupt" | "recovery-required"; quarantines?: string[]; recovery?: string }
async function quarantines(root: string, locations: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const relative of locations) {
  const directory = relative ? join(root, relative) : root;
  const stat = await lstat(directory).catch(error => { if (hasErrorCode(error, "ENOENT")) return undefined; throw error; });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory() && entry.name.startsWith(".opencode-engineering-kit-quarantine-")) found.push(path);
  }
  }
  return found.sort();
}
export async function inspect(root: string): Promise<InspectReport> {
  try { await lstat(root); } catch (error) { if (hasErrorCode(error, "ENOENT")) return { installed: false, files: [], status: "missing" }; throw error; }
  const text = await safeRead(root, manifestName);
  let manifest: Manifest | undefined;
  let corrupt = false;
  const registry = await loadRegistry();
  if (text) try { const parsed = parseManifest(text.toString()); if (parsed.version === 2) assertManifestMatchesRegistry(parsed, registry); manifest = parsed; } catch { corrupt = true; }
  const recovery = await quarantines(root, quarantineLocations(manifest, registry));
  if (!text) return recovery.length ? { installed: false, files: [], status: "recovery-required", quarantines: recovery, recovery: recoveryInstruction } : { installed: false, files: [] };
  if (corrupt) return recovery.length ? { installed: false, files: [], status: "corrupt", quarantines: recovery, recovery: recoveryInstruction } : { installed: false, files: [], status: "corrupt" };
  return recovery.length ? { installed: true, files: Object.keys(manifest!.files).sort(), scope: manifest!.scope, status: "recovery-required", quarantines: recovery, recovery: recoveryInstruction } : { installed: true, files: Object.keys(manifest!.files).sort(), scope: manifest!.scope };
}
