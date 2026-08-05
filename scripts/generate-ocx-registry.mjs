import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaults, renderAgentTemplate, validModel, validVariant, variantDefaults } from "../runtime/template-semantics.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const schema = "https://ocx.kdco.dev/schemas/v2/registry.json";

function fail(message) { throw new Error(message); }
function contained(base, path) { const value = resolve(base, path); if (relative(resolve(base), value).startsWith("..") || relative(resolve(base), value) === "") fail("Unsafe path"); return value; }
function safePath(path) { return typeof path === "string" && /^components\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/.test(path) && !path.includes("..") && !path.includes("//"); }
function parseArguments(args) {
  if (!args.length) return resolve(root, "registry/ocx");
  if (args.length === 2 && args[0] === "--output" && args[1]) return resolve(args[1]);
  fail("Unknown argument; use --output <directory>");
}
function targetFor(component, source) {
  const name = source.split("/").at(-1);
  if (!name || !safePath(source)) fail("Unsafe component path");
  if (component.type === "agent") return `agents/${name.replace(/\.tmpl$/, "")}`;
  if (component.type === "skill") return `skills/${source.split("/").at(-2)}/${name}`;
  if (component.type === "command") return `commands/${name}`;
  fail("Unsupported component type");
}
async function existingFiles(directory, prefix = "") {
  try { await stat(directory); } catch { return []; }
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? existingFiles(resolve(directory, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]))).flat();
}

export async function generate(output) {
  const registry = JSON.parse(await readFile(resolve(root, "registry/oek.registry.json"), "utf8"));
  if (!Array.isArray(registry.components) || !Array.isArray(registry.bundles) || typeof registry.name !== "string" || typeof registry.version !== "string" || typeof registry.opencode !== "string") fail("Invalid OEK registry");
  const minimum = registry.opencode.match(/^>=(\d+\.\d+\.\d+)\s+</);
  if (!minimum) fail("Invalid OEK OpenCode compatibility");
  const outputDirectory = resolve(output);
  const components = [];
  const generated = new Map();
  for (const component of registry.components) {
    if (!component || !["agent", "skill", "command"].includes(component.type) || typeof component.name !== "string" || typeof component.description !== "string" || !Array.isArray(component.files) || component.files.length !== 1 || !Array.isArray(component.dependencies)) fail("Invalid OEK component");
    const source = component.files[0]; const target = targetFor(component, source); const destination = `files/${target}`;
    let bytes = await readFile(contained(root, source), "utf8");
    if (component.type === "agent") {
      const model = defaults[component.name];
      const variant = variantDefaults[component.name];
      if (typeof model !== "string" || !validModel(model) || typeof variant !== "string" || !validVariant(variant)) fail("Invalid OEK default agent settings");
      bytes = renderAgentTemplate(bytes, component.name, model, variant);
    }
    generated.set(destination, bytes);
    components.push({ name: component.name, type: component.type, description: component.description, files: [{ path: target, target }], dependencies: component.dependencies });
  }
  const core = registry.bundles.find(bundle => bundle?.name === "core");
  if (!core || !Array.isArray(core.dependencies)) fail("Missing core bundle");
  components.push({ name: core.name, type: "bundle", description: `${registry.name} ${core.name} bundle`, files: [], dependencies: core.dependencies });
  const inline = value => JSON.stringify(value).replaceAll('{"', '{ "').replaceAll('":', '": ').replaceAll(',"', ', "').replaceAll(':[', ': [').replaceAll('}]', ' }]').replaceAll(']}', '] }');
  const manifest = ["{", `  \"$schema\": ${JSON.stringify(schema)},`, `  \"name\": ${JSON.stringify(registry.name)},`, `  \"version\": ${JSON.stringify(registry.version)},`, `  \"author\": ${JSON.stringify(registry.name)},`, `  \"opencode\": ${JSON.stringify(minimum[1])},`, "  \"components\": [", ...components.map((component, index) => `    ${inline(component)}${index === components.length - 1 ? "" : ","}`), "  ]", "}", ""].join("\n");
  generated.set("registry.jsonc", manifest);
  const expected = [...generated.keys()].sort(); const existing = (await existingFiles(outputDirectory)).sort();
  if (existing.some(file => !expected.includes(file))) fail("Output directory contains unmanaged files");
  for (const [file, bytes] of generated) { const destination = contained(outputDirectory, file); await mkdir(dirname(destination), { recursive: true }); await writeFile(destination, bytes); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await generate(parseArguments(process.argv.slice(2))).catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
