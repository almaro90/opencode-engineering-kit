import { assertManifestMatchesRegistry, checksum, manifestName, parseManifest } from "../manifest.js";
import { assertNoSymlink, removeIfUnchanged, safeRead, withRootLock } from "../paths.js";
import { loadRegistry } from "../registry.js";

export async function uninstall(root: string, dryRun = false): Promise<{ removed: string[]; preserved: string[]; dryRun: boolean }> {
  return withRootLock(root, async () => {
    const manifestText = await safeRead(root, manifestName); if (!manifestText) throw new Error("Manifest is missing");
    const manifest = parseManifest(manifestText.toString()); if (manifest.version === 2) assertManifestMatchesRegistry(manifest, await loadRegistry()); const removed: string[] = []; const preserved: string[] = [];
    for (const [relative, expected] of Object.entries(manifest.files)) {
      await assertNoSymlink(root, relative); const content = await safeRead(root, relative);
      if (!content) continue;
      if (checksum(content) !== expected) { preserved.push(relative); continue; }
      if (dryRun) removed.push(relative);
      else if (await removeIfUnchanged(root, relative, content.toString())) removed.push(relative);
      else preserved.push(relative);
    }
    if (!dryRun && !preserved.length && !await removeIfUnchanged(root, manifestName, manifestText.toString())) preserved.push(manifestName);
    return { removed, preserved, dryRun };
  });
}
