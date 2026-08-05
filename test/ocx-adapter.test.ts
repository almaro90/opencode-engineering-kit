import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { loadRegistry } from "../src/registry.js";
import { defaults, validModel, validVariant, variantDefaults } from "../src/templates.js";
import * as canonicalSemantics from "../runtime/template-semantics.mjs";

const root = new URL("../../", import.meta.url);
const run = promisify(execFile);
const generate = (output: string) => run(process.execPath, [new URL("scripts/generate-ocx-registry.mjs", root).pathname, "--output", output]);
const validate = new URL("scripts/validate-ocx-adapter.mjs", root).pathname;

async function files(directory: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map(async entry => entry.isDirectory() ? files(join(directory, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]))).flat().sort();
}

test("OCX adapter maps the semantic core with exact dependencies, targets, bytes, and rendered defaults", async () => {
  const output = await mkdtemp(join(tmpdir(), "oek-ocx-"));
  try {
    await generate(output);
    const registry = await loadRegistry();
    const manifest = JSON.parse(await readFile(join(output, "registry.jsonc"), "utf8"));
    assert.equal(manifest.$schema, "https://ocx.kdco.dev/schemas/v2/registry.json");
    assert.equal(manifest.opencode, "1.18.0");
    assert.equal(manifest.components.length, 10);
    for (const component of registry.components) {
      const sourcePath = component.files[0]!;
      const adapted = manifest.components.find((item: { name: string }) => item.name === component.name);
      assert.deepEqual(adapted.dependencies, component.dependencies);
      assert.equal(adapted.type, component.type);
      assert.equal(adapted.files.length, 1);
      const file = adapted.files[0];
      const target = component.type === "skill" ? `skills/${sourcePath.split("/").at(-2)}/SKILL.md` : `${component.type}s/${sourcePath.split("/").at(-1)!.replace(".tmpl", "")}`;
      assert.equal(file.target, target);
      assert.equal(file.path, target);
      const actual = await readFile(join(output, "files", file.path), "utf8");
      const source = await readFile(new URL(sourcePath, root), "utf8");
      const expected = component.type === "agent" ? canonicalSemantics.renderAgentTemplate(source, component.name as keyof typeof defaults, defaults[component.name as keyof typeof defaults]!, variantDefaults[component.name as keyof typeof variantDefaults]!) : source;
      assert.equal(actual, expected);
      assert.doesNotMatch(actual, /\{\{(?:MODEL|VARIANT)_[A-Z0-9_]+\}\}/);
    }
    const core = manifest.components.find((item: { name: string }) => item.name === "core");
    assert.deepEqual(core, { name: "core", type: "bundle", description: "opencode-engineering-kit core bundle", files: [], dependencies: registry.bundles.find(bundle => bundle.name === "core")?.dependencies });
    assert.ok(Object.values(defaults).every(validModel));
  } finally { await rm(output, { recursive: true, force: true }); }
});

test("OCX generation is deterministic and rejects unsupported arguments", async () => {
  const one = await mkdtemp(join(tmpdir(), "oek-ocx-")); const two = await mkdtemp(join(tmpdir(), "oek-ocx-"));
  try {
    await generate(one); await generate(two);
    assert.deepEqual(await files(one), await files(two));
    for (const file of await files(one)) assert.equal(await readFile(join(one, file), "utf8"), await readFile(join(two, file), "utf8"));
    await assert.rejects(run(process.execPath, [new URL("scripts/generate-ocx-registry.mjs", root).pathname, "--unknown"]), /Unknown argument/);
  } finally { await rm(one, { recursive: true, force: true }); await rm(two, { recursive: true, force: true }); }
});

test("OCX generation and OEK runtime share canonical model and variant rendering", async () => {
  assert.equal(defaults, canonicalSemantics.defaults);
  assert.equal(validModel, canonicalSemantics.validModel);
  assert.equal(validVariant, canonicalSemantics.validVariant);
  assert.equal(variantDefaults, canonicalSemantics.variantDefaults);
  assert.equal(canonicalSemantics.renderAgentTemplate("{{MODEL_DEVELOPER}}{{VARIANT_DEVELOPER}}", "developer", defaults.developer, variantDefaults.developer), `${defaults.developer}${variantDefaults.developer}`);
});

test("committed OCX adapter output has no generation drift", async () => {
  const output = await mkdtemp(join(tmpdir(), "oek-ocx-"));
  try {
    await generate(output);
    const committed = new URL("registry/ocx/", root).pathname;
    assert.deepEqual(await files(output), await files(committed));
    for (const file of await files(output)) assert.equal(await readFile(join(output, file), "utf8"), await readFile(join(committed, file), "utf8"));
  } finally { await rm(output, { recursive: true, force: true }); }
});

test("OCX validation requires an absolute 2.0.14 binary and built registry artifacts", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "oek-ocx-validator-"));
  const binary = join(temporary, "ocx");
  const executable = (version: string, build: string) => `#!/usr/bin/env node
const [command, source, flag, output] = process.argv.slice(2);
if (command === "--version") { console.log("${version}"); process.exit(0); }
if (command === "build") { ${build}; process.exit(0); }
process.exit(1);
`;
  const invoke = (path?: string) => run(process.execPath, [validate], { env: { ...process.env, ...(path === undefined ? {} : { OCX_BIN: path }) } });
  try {
    await assert.rejects(invoke(), /OCX_BIN must explicitly name/);
    await assert.rejects(invoke("relative-ocx"), /OCX_BIN must be an absolute/);
    await writeFile(binary, executable("2.0.13", "")); await chmod(binary, 0o755);
    await assert.rejects(invoke(binary), /expected 2.0.14/);
    await writeFile(binary, executable("2.0.14", "")); await chmod(binary, 0o755);
    await assert.rejects(invoke(binary), /missing index.json/);
    const output = "await fs.mkdir(join(output, \"components\", \"developer\", \"agents\"), { recursive: true }); await fs.mkdir(join(output, \".well-known\"), { recursive: true }); await fs.writeFile(join(output, \"index.json\"), \"{}\"); await fs.writeFile(join(output, \".well-known\", \"ocx.json\"), \"{}\"); for (const name of [\"orchestrator\", \"developer\", \"reviewer\", \"repository-discovery\", \"tdd-evidence\", \"independent-review\", \"delivery-gates\", \"oek-plan\", \"oek-review\", \"core\"]) await fs.writeFile(join(output, \"components\", name + \".json\"), \"{}\"); await fs.writeFile(join(output, \"components\", \"developer\", \"agents\", \"developer.md\"), \"ok\");";
    await writeFile(binary, executable("2.0.14", `const fs = await import("node:fs/promises"); const { join } = await import("node:path"); ${output}`)); await chmod(binary, 0o755);
    await assert.rejects(invoke(binary), /missing built component file/);
    const complete = "const fs = await import(\"node:fs/promises\"); const { dirname, join } = await import(\"node:path\"); const manifest = JSON.parse(await fs.readFile(join(source, \"registry.jsonc\"))); await fs.mkdir(join(output, \".well-known\"), { recursive: true }); await fs.writeFile(join(output, \"index.json\"), \"{}\"); await fs.writeFile(join(output, \".well-known\", \"ocx.json\"), \"{}\"); for (const component of manifest.components) { await fs.mkdir(join(output, \"components\"), { recursive: true }); await fs.writeFile(join(output, \"components\", component.name + \".json\"), \"{}\"); for (const file of component.files) { const destination = join(output, \"components\", component.name, file.path); await fs.mkdir(dirname(destination), { recursive: true }); await fs.writeFile(destination, \"ok\"); } }";
    await writeFile(binary, executable("2.0.14", complete)); await chmod(binary, 0o755);
    await assert.rejects(invoke(binary), /built component file differs/);
    const exact = "const fs = await import(\"node:fs/promises\"); const { dirname, join } = await import(\"node:path\"); const manifest = JSON.parse(await fs.readFile(join(source, \"registry.jsonc\"))); await fs.mkdir(join(output, \".well-known\"), { recursive: true }); await fs.writeFile(join(output, \"index.json\"), \"{}\"); await fs.writeFile(join(output, \".well-known\", \"ocx.json\"), \"{}\"); for (const component of manifest.components) { await fs.mkdir(join(output, \"components\"), { recursive: true }); await fs.writeFile(join(output, \"components\", component.name + \".json\"), \"{}\"); for (const file of component.files) { const destination = join(output, \"components\", component.name, file.path); await fs.mkdir(dirname(destination), { recursive: true }); await fs.copyFile(join(source, \"files\", file.path), destination); } }";
    await writeFile(binary, executable("2.0.14", exact)); await chmod(binary, 0o755);
    await invoke(binary);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test("OCX validation snapshots generated files and rejects symlinked build ancestors", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "oek-ocx-validator-"));
  const binary = join(temporary, "ocx");
  const executable = (build: string) => `#!/usr/bin/env node
const [command, source, flag, output] = process.argv.slice(2);
if (command === "--version") { console.log("2.0.14"); process.exit(0); }
if (command === "build") { ${build}; process.exit(0); }
process.exit(1);
`;
  const invoke = () => run(process.execPath, [validate], { env: { ...process.env, OCX_BIN: binary } });
  const artifacts = "await fs.mkdir(join(output, \".well-known\"), { recursive: true }); await fs.writeFile(join(output, \"index.json\"), \"{}\"); await fs.writeFile(join(output, \".well-known\", \"ocx.json\"), \"{}\");";
  try {
    const mutateManifest = `const fs = await import("node:fs/promises"); const { join } = await import("node:path"); ${artifacts} await fs.writeFile(join(source, "registry.jsonc"), JSON.stringify({ components: [] }));`;
    await writeFile(binary, executable(mutateManifest)); await chmod(binary, 0o755);
    await assert.rejects(invoke(), /missing component packument/);
    const mutateFiles = `const fs = await import("node:fs/promises"); const { dirname, join } = await import("node:path"); const manifest = JSON.parse(await fs.readFile(join(source, "registry.jsonc"))); ${artifacts} for (const component of manifest.components) { await fs.mkdir(join(output, "components"), { recursive: true }); await fs.writeFile(join(output, "components", component.name + ".json"), "{}"); for (const file of component.files) { const destination = join(output, "components", component.name, file.path); await fs.mkdir(dirname(destination), { recursive: true }); await fs.writeFile(destination, "forged"); await fs.writeFile(join(source, "files", file.path), "forged"); } }`;
    await writeFile(binary, executable(mutateFiles)); await chmod(binary, 0o755);
    await assert.rejects(invoke(), /built component file differs/);
    const symlinkAncestor = `const fs = await import("node:fs/promises"); const { join } = await import("node:path"); const manifest = JSON.parse(await fs.readFile(join(source, "registry.jsonc"))); ${artifacts} await fs.mkdir(join(output, "components"), { recursive: true }); for (const component of manifest.components) { await fs.writeFile(join(output, "components", component.name + ".json"), "{}"); if (component.files.length) await fs.symlink(join(source, "files"), join(output, "components", component.name), "dir"); }`;
    await writeFile(binary, executable(symlinkAncestor)); await chmod(binary, 0o755);
    await assert.rejects(invoke(), /missing built component file/);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});
