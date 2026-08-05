import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadRegistry, validateRegistry } from "../src/registry.js";

const valid = { schemaVersion: 1, name: "oek", version: "1", opencode: "x", components: [{ name: "a", type: "agent", description: "a", files: ["components/agents/a.md"], dependencies: [] }], bundles: [{ name: "core", dependencies: ["a"] }] };
const rejects = (registry: unknown) => assert.throws(() => validateRegistry(registry), /Invalid registry/);

test("registry validates the nine-component core contract", async () => {
  const registry = await loadRegistry();
  assert.equal(registry.schemaVersion, 1);
  assert.equal(registry.components.length, 9);
  assert.deepEqual(registry.components.filter(component => component.type === "agent").map(component => component.name).sort(), ["developer", "orchestrator", "reviewer"]);
  assert.equal(registry.components.filter(component => component.type === "skill").length, 4);
  assert.deepEqual(registry.components.filter(component => component.type === "command").map(component => component.name).sort(), ["oek-plan", "oek-review"]);
  assert.deepEqual(registry.bundles.find(bundle => bundle.name === "core")?.dependencies.slice().sort(), registry.components.map(component => component.name).sort());
  assert.deepEqual(registry.components.find(component => component.name === "developer")?.dependencies.slice().sort(), ["delivery-gates", "repository-discovery", "tdd-evidence"]);
});
test("registry rejects unknown fields", () => rejects({ ...valid, extra: true }));
test("registry rejects duplicate component names", () => rejects({ ...valid, components: [...valid.components, { ...valid.components[0] }] }));
test("registry rejects duplicate component files and cross-component file ownership", () => {
  rejects({ ...valid, components: [{ ...valid.components[0], files: ["components/agents/a.md", "components/agents/a.md"] }] });
  rejects({ ...valid, components: [...valid.components, { name: "b", type: "skill", description: "b", files: ["components/agents/a.md"], dependencies: [] }], bundles: [{ name: "core", dependencies: ["a", "b"] }] });
});
test("registry requires a primitive supported component type", () => {
  rejects({ ...valid, components: [{ ...valid.components[0], type: ["agent"] }] });
  rejects({ ...valid, components: [{ ...valid.components[0], type: "plugin" }] });
});
test("registry rejects empty, absolute, non-normalized, and traversal component paths", () => {
  for (const file of ["", "/components/agents/a.md", "components//agents/a.md", "components/agents/../a.md", "components/agents/./a.md", "components/agents/../../a.md"]) rejects({ ...valid, components: [{ ...valid.components[0], files: [file] }] });
});
test("registry rejects duplicate component and bundle dependencies", () => {
  rejects({ ...valid, components: [{ ...valid.components[0], dependencies: ["a", "a"] }] });
  rejects({ ...valid, bundles: [{ name: "core", dependencies: ["a", "a"] }] });
});
test("registry rejects missing dependencies and dependency cycles", () => {
  rejects({ ...valid, components: [{ ...valid.components[0], dependencies: ["missing"] }] });
  rejects({ ...valid, bundles: [{ name: "core", dependencies: ["missing"] }] });
  rejects({ ...valid, components: [{ ...valid.components[0], dependencies: ["a"] }] });
});
test("registry requires developer dependencies when developer is present", () => rejects({ ...valid, components: [{ ...valid.components[0], name: "developer" }], bundles: [{ name: "core", dependencies: ["developer"] }] }));
test("opencode-engineering-kit core has exact canonical membership, types, and sources", async () => {
  const registry = await loadRegistry();
  for (const [name, type, file] of [["orchestrator", "agent", "components/agents/orchestrator.md.tmpl"], ["developer", "agent", "components/agents/developer.md.tmpl"], ["reviewer", "agent", "components/agents/reviewer.md.tmpl"], ["repository-discovery", "skill", "components/skills/repository-discovery/SKILL.md"], ["tdd-evidence", "skill", "components/skills/tdd-evidence/SKILL.md"], ["independent-review", "skill", "components/skills/independent-review/SKILL.md"], ["delivery-gates", "skill", "components/skills/delivery-gates/SKILL.md"], ["oek-plan", "command", "components/commands/oek-plan.md"], ["oek-review", "command", "components/commands/oek-review.md"]]) {
    rejects({ ...registry, components: registry.components.map(component => component.name === name ? { ...component, type: type === "agent" ? "skill" : "agent" } : component) });
    rejects({ ...registry, components: registry.components.map(component => component.name === name ? { ...component, files: ["components/other/file.md"] } : component) });
    assert.deepEqual(registry.components.find(component => component.name === name)?.files, [file]);
  }
});
test("registry schema declares primitive types, unique arrays, and safe component paths", async () => {
  const schema = JSON.parse(await readFile(new URL("../registry/oek.registry.schema.json", import.meta.url), "utf8"));
  const component = schema.properties.components.items.properties;
  assert.deepEqual(component.type, { type: "string", enum: ["agent", "skill", "command"] });
  assert.equal(component.files.uniqueItems, true);
  assert.equal(component.dependencies.uniqueItems, true);
  assert.equal(schema.properties.bundles.items.properties.dependencies.uniqueItems, true);
  assert.equal(component.files.items.pattern, "^components/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+$");
});
