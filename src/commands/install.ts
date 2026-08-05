import { agents, commands, commandTemplate, defaults, skillTemplate, skills, agentTemplate, validModel, validVariant, variantDefaults } from "../templates.js";
import { assertNoSymlink, assertSafeRoot, createOnly, faultForTest, removeIfUnchanged, safeRead, safeReadWithIdentity, type FileIdentity, withRootLock } from "../paths.js";
import { assertManifestMatchesRegistry, checksum, manifestName, parseManifest, type Manifest, type ManifestV2 } from "../manifest.js";
import { loadRegistry } from "../registry.js";
import { resolveBundle } from "../resolver.js";

export interface InstallOptions { root: string; scope: "custom" | "global" | "project"; dryRun?: boolean; models?: Partial<Record<typeof agents[number], string>>; variants?: Partial<Record<typeof agents[number], string>> }
export type InstallActionKind = "CREATE" | "NO_CHANGE" | "COLLISION";
export interface InstallAction { action: InstallActionKind; path: string; component?: string; type?: "agent" | "skill" | "command" }
export interface InstallResult { created: string[]; updated: string[]; collisions: string[]; dryRun: boolean; actions: InstallAction[]; message?: string }
const collisionMessage = "Installation collision: review the destination and uninstall/reinstall manually; --force is not supported.";

async function validateArtifacts(root: string, files: Record<string, string>, identities: Map<string, FileIdentity>, paths: string[], phase: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const relative of paths) {
    hashes[relative] = await validateArtifact(root, files, identities, relative, phase);
  }
  return hashes;
}
async function validateArtifact(root: string, files: Record<string, string>, identities: Map<string, FileIdentity>, relative: string, phase: string): Promise<string> {
  const actual = await safeReadWithIdentity(root, relative);
  if (!actual || !actual.content.equals(Buffer.from(files[relative])) || actual.identity.dev !== identities.get(relative)?.dev || actual.identity.ino !== identities.get(relative)?.ino) throw new Error(`Destination changed ${phase}: ${relative}; review and reinstall manually`);
  return checksum(actual.content);
}

export async function install(options: InstallOptions): Promise<InstallResult> {
  if (!options.root) throw new Error("Destination root is required"); await assertSafeRoot(options.root);
  for (const model of Object.values(options.models ?? {})) if (model && !validModel(model)) throw new Error("Invalid model ID");
  for (const variant of Object.values(options.variants ?? {})) if (variant && !validVariant(variant)) throw new Error("Invalid variant ID");
  const variants = { ...variantDefaults, ...options.variants };
  const registry = await loadRegistry(); const artifacts = resolveBundle(registry, "core"); const files: Record<string, string> = {};
  for (const artifact of artifacts) { const destination = artifact.destinations[options.scope][0]; if (artifact.type === "agent") { const role = artifact.name as typeof agents[number]; files[destination] = await agentTemplate(role, options.models?.[role] ?? defaults[role], variants[role]); } else if (artifact.type === "skill") files[destination] = await skillTemplate(artifact.name as typeof skills[number]); else if (artifact.type === "command") files[destination] = await commandTemplate(artifact.name as typeof commands[number]); }
  const artifactPaths = Object.keys(files).sort(); const ownership = new Map(artifacts.map(artifact => [artifact.destinations[options.scope][0], { component: artifact.name, type: artifact.type }]));
  const actions = (states: Map<string, InstallActionKind>): InstallAction[] => [...artifactPaths, manifestName].map(path => ({ action: states.get(path) ?? "COLLISION", path, ...(ownership.has(path) ? ownership.get(path)! : {}) }));
  const prospective: ManifestV2 = { version: 2, scope: options.scope, bundle: "core", registrySchemaVersion: registry.schemaVersion, kitVersion: registry.version, opencodeCompatibility: registry.opencode, components: artifacts.map(artifact => ({ name: artifact.name, type: artifact.type })).sort((a, b) => a.name.localeCompare(b.name)), files: Object.fromEntries(artifactPaths.map(path => [path, checksum(files[path])])) };
  assertManifestMatchesRegistry(prospective, registry);
  return withRootLock(options.root, async () => {
    const manifestText = await safeRead(options.root, manifestName);
    let manifest: Manifest | undefined;
    if (manifestText) {
      try { manifest = parseManifest(manifestText.toString()); if (manifest.version === 2) assertManifestMatchesRegistry(manifest, registry); } catch { const states = new Map<string, InstallActionKind>([[manifestName, "COLLISION"], ...artifactPaths.map(path => [path, "COLLISION"] as [string, InstallActionKind])]); return { created: [], updated: [], collisions: [manifestName], actions: actions(states), dryRun: !!options.dryRun, message: collisionMessage }; }
      if (manifest.version === 1) { const states = new Map<string, InstallActionKind>([[manifestName, "COLLISION"], ...artifactPaths.map(path => [path, "COLLISION"] as [string, InstallActionKind])]); return { created: [], updated: [], collisions: [manifestName], actions: actions(states), dryRun: !!options.dryRun, message: "Installation collision: legacy manifest requires manual uninstall and reinstall; no migration or update is performed." }; }
      if (manifest.scope !== options.scope) { const states = new Map<string, InstallActionKind>([[manifestName, "COLLISION"], ...artifactPaths.map(path => [path, "COLLISION"] as [string, InstallActionKind])]); return { created: [], updated: [], collisions: [manifestName], actions: actions(states), dryRun: !!options.dryRun, message: collisionMessage }; }
    }
    const missing: string[] = []; const collisions: string[] = []; const states = new Map<string, InstallActionKind>([[manifestName, manifest ? "NO_CHANGE" : "CREATE"]]);
    for (const relative of artifactPaths) {
      await assertNoSymlink(options.root, relative); const actual = await safeRead(options.root, relative);
      if (!actual) { missing.push(relative); states.set(relative, manifest ? "COLLISION" : "CREATE"); continue; }
      if (!manifest) { collisions.push(relative); states.set(relative, "COLLISION"); continue; }
      if (!actual.equals(Buffer.from(files[relative])) || manifest.files[relative] !== checksum(files[relative])) { collisions.push(relative); states.set(relative, "COLLISION"); } else states.set(relative, "NO_CHANGE");
    }
    if (manifest) {
      if (missing.length) collisions.push(...missing);
      if (collisions.length) return { created: [], updated: [], collisions: collisions.sort(), actions: actions(states), dryRun: !!options.dryRun, message: collisionMessage };
      return { created: [], updated: [], collisions: [], actions: actions(states), dryRun: !!options.dryRun };
    }
    if (collisions.length) return { created: [], updated: [], collisions: collisions.sort(), actions: actions(states), dryRun: !!options.dryRun, message: collisionMessage };
    if (options.dryRun) return { created: missing, updated: [], collisions: [], actions: actions(states), dryRun: true };
    const created: string[] = []; const rollback: string[] = []; const identities = new Map<string, FileIdentity>(); let manifestContent = "";
    try {
      for (const relative of artifactPaths) { identities.set(relative, await createOnly(options.root, relative, files[relative])); created.push(relative); rollback.push(relative); }
      await faultForTest("before-manifest", manifestName);
      const hashes = await validateArtifacts(options.root, files, identities, artifactPaths, "before manifest");
      const owned: ManifestV2 = { ...prospective, files: hashes };
      manifestContent = `${JSON.stringify(owned, null, 2)}\n`;
      identities.set(manifestName, await createOnly(options.root, manifestName, manifestContent)); rollback.push(manifestName);
      for (let pass = 0; pass < 2; pass++) for (const relative of artifactPaths) {
        await validateArtifact(options.root, files, identities, relative, "during manifest publication");
        await faultForTest("after-verify", relative);
      }
      const finalHashes = await validateArtifacts(options.root, files, identities, artifactPaths, "during manifest publication");
      const published = await safeReadWithIdentity(options.root, manifestName);
      const manifestIdentity = identities.get(manifestName);
      if (!published || !published.content.equals(Buffer.from(manifestContent)) || published.identity.dev !== manifestIdentity?.dev || published.identity.ino !== manifestIdentity?.ino) throw new Error("Manifest changed during publication; review and reinstall manually");
      const verifiedManifest = parseManifest(published.content.toString());
      if (verifiedManifest.version !== 2) throw new Error("Invalid published manifest");
      assertManifestMatchesRegistry(verifiedManifest, registry);
      if (JSON.stringify(verifiedManifest.files) !== JSON.stringify(finalHashes)) throw new Error("Manifest checksums changed during publication; review and reinstall manually");
      await validateArtifacts(options.root, files, identities, artifactPaths, "during manifest publication");
    } catch (error) {
      const incomplete: string[] = [];
      for (const relative of rollback.reverse()) {
        const expected = relative === manifestName ? manifestContent : files[relative];
        if (!await removeIfUnchanged(options.root, relative, expected, identities.get(relative))) incomplete.push(relative);
      }
      if (incomplete.length) throw new Error(`${(error as Error).message}\nRollback incomplete: ${incomplete.join(", ")}`);
      throw error;
    }
    return { created, updated: [], collisions: [], actions: actions(new Map([...artifactPaths.map(path => [path, "CREATE"] as [string, InstallActionKind]), [manifestName, "CREATE"]])), dryRun: false };
  });
}
