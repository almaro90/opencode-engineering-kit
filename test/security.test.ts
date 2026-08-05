import assert from "node:assert/strict";
import { mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspect } from "../src/commands/inspect.js";
import { assertManifestMatchesRegistry, parseManifest } from "../src/manifest.js";
import { install } from "../src/commands/install.js";
import { loadRegistry, validateRegistry } from "../src/registry.js";

test("manifest is closed and cannot traverse or use a symlink", async () => {
  for (const text of [
    '[]',
    '{"version":1,"files":{"../outside":"' + "a".repeat(64) + '"}}',
    '{"version":1,"files":{},"extra":true}',
    '{"version":1,"files":{"agents/a.md":"bad"}}',
  ]) assert.throws(() => parseManifest(text), /manifest|Manifest|path|checksum/i);
  const root = await mkdtemp(join(tmpdir(), "oek-manifest-"));
  await writeFile(join(root, "outside"), "not a manifest");
  await symlink(join(root, "outside"), join(root, ".opencode-engineering-kit-manifest.json"));
  await assert.rejects(inspect(root), /Symlink/);
  await assert.equal(await readFile(join(root, "outside"), "utf8"), "not a manifest");
});

test("installer rejects a symlink root before reading or writing it", async () => {
  const parent = await mkdtemp(join(tmpdir(), "oek-root-link-"));
  const target = await mkdtemp(join(tmpdir(), "oek-root-target-"));
  const root = join(parent, "root"); await symlink(target, root);
  await assert.rejects(install({ root, scope: "custom" }), /Symlink/);
});

test("installer rejects a symlink ancestor", async () => {
  const parent = await mkdtemp(join(tmpdir(), "oek-ancestor-"));
  const target = await mkdtemp(join(tmpdir(), "oek-ancestor-target-"));
  const linked = join(parent, "linked"); await symlink(target, linked);
  await assert.rejects(install({ root: join(linked, "."), scope: "custom" }), /Symlink/);
});

test("a manifest owns exactly the nine artifacts for its scope", () => {
  const hash = "a".repeat(64);
  assert.throws(() => parseManifest(JSON.stringify({ version: 1, scope: "custom", files: {
    "agents/orchestrator.md": hash, "agents/developer.md": hash, "agents/reviewer.md": hash,
    "skills/repository-discovery/SKILL.md": hash, "skills/tdd-evidence/SKILL.md": hash,
    "skills/independent-review/SKILL.md": hash, "skills/delivery-gates/SKILL.md": hash,
    "commands/oek-plan.md": hash, "commands/oek-review.md": hash,
    "README.md": hash,
  } })), /manifest/i);
  assert.throws(() => parseManifest(JSON.stringify({ version: 1, scope: "project", files: {
    "agents/orchestrator.md": hash,
  } })), /manifest/i);
});

test("v2 manifests reject duplicate keys, noncanonical components, and registry drift", async () => {
  const hash = "a".repeat(64);
  assert.throws(() => parseManifest(`{"version":2,"version":2,"scope":"custom","bundle":"core","registrySchemaVersion":1,"kitVersion":"0.1.0","opencodeCompatibility":">=1.18.0 <2","components":[],"files":{}}`), /Duplicate/);
  assert.throws(() => parseManifest(`{"version":2,"scope":"custom","bundle":"core","registrySchemaVersion":1,"kitVersion":"0.1.0","opencodeCompatibility":">=1.18.0 <2","components":[{"name":"z","type":"agent"},{"name":"a","type":"agent"}],"files":{"agents/a.md":"${hash}"}}`), /Noncanonical/);
  const root = await mkdtemp(join(tmpdir(), "oek-v2-drift-")); await install({ root, scope: "custom" });
  const manifest = parseManifest(await readFile(join(root, ".opencode-engineering-kit-manifest.json"), "utf8"));
  assert.equal(manifest.version, 2);
  const registry = await loadRegistry();
  assert.throws(() => assertManifestMatchesRegistry({ ...manifest, kitVersion: "drift" }, registry), /registry resolution/);
  assert.throws(() => assertManifestMatchesRegistry({ ...manifest, components: manifest.components.map(component => component.name === "oek-plan" ? { ...component, type: "agent" } : component) }, registry), /registry resolution/);
  assert.throws(() => assertManifestMatchesRegistry({ ...manifest, files: { ...manifest.files, "agents/extra.md": hash } }, registry), /registry resolution/);
});

test("manifest and registry metadata are canonical semantic values", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-v2-metadata-")); await install({ root, scope: "custom" });
  const manifest = JSON.parse(await readFile(join(root, ".opencode-engineering-kit-manifest.json"), "utf8"));
  for (const [field, value] of [["kitVersion", "../../not-a-version"], ["opencodeCompatibility", "file:///environment"]]) {
    assert.throws(() => parseManifest(JSON.stringify({ ...manifest, [field]: value })), /Invalid manifest/);
  }
  const registry = await loadRegistry();
  assert.throws(() => validateRegistry({ ...registry, version: "../not-a-version" }), /Invalid registry/);
  assert.throws(() => validateRegistry({ ...registry, opencode: "anything" }), /Invalid registry/);
});

test("v2 parser closes duplicate, exact-field, component, and path boundaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-v2-boundaries-")); await install({ root, scope: "custom" });
  const manifest = JSON.parse(await readFile(join(root, ".opencode-engineering-kit-manifest.json"), "utf8"));
  assert.throws(() => parseManifest(`{"version":2,"scope":"custom","bundle":"core","registrySchemaVersion":1,"kitVersion":"0.1.0","opencodeCompatibility":">=1.18.0 <2","components":[{"name":"oek-plan","name":"\\u006fek-plan","type":"command"}],"files":{}}`), /Duplicate/);
  assert.throws(() => parseManifest(`{"version":2,"scope":"custom","bundle":"core","registrySchemaVersion":1,"kitVersion":"0.1.0","opencodeCompatibility":">=1.18.0 <2","components":[{"name":"oek-plan","type":"command","nested":{"x":1,"x":2}}],"files":{}}`), /Duplicate/);
  const missing = { ...manifest }; delete missing.bundle;
  for (const candidate of [{ ...manifest, extra: true }, missing, { ...manifest, components: [{ name: "oek-plan", type: "plugin" }] }, { ...manifest, files: { "../outside": "a".repeat(64) } }, { ...manifest, files: { "/absolute": "a".repeat(64) } }, { ...manifest, files: { "": "a".repeat(64) } }, { ...manifest, files: { "agents//a.md": "a".repeat(64) } }, { ...manifest, files: { "agents\\a.md": "a".repeat(64) } }, { ...manifest, files: { "./agents/a.md": "a".repeat(64) } }]) assert.throws(() => parseManifest(JSON.stringify(candidate)), /Invalid|Unsafe|Noncanonical/);
});
