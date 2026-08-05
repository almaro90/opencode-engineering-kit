import assert from "node:assert/strict";
import test from "node:test";
import { loadRegistry, validateRegistry } from "../src/registry.js";
import { resolveBundle } from "../src/resolver.js";

test("resolver deterministically orders core dependencies before dependents", async () => {
  const registry = await loadRegistry();
  const first = resolveBundle(registry, "core");
  const reordered = validateRegistry({ ...registry, components: registry.components.slice().reverse() });
  assert.deepEqual(resolveBundle(reordered, "core"), first);
  assert.deepEqual(first.map(component => component.name), ["delivery-gates", "repository-discovery", "tdd-evidence", "developer", "independent-review", "oek-plan", "oek-review", "orchestrator", "reviewer"]);
  assert.deepEqual(first.flatMap(component => component.destinations.project).sort(), [".opencode/agents/developer.md", ".opencode/agents/orchestrator.md", ".opencode/agents/reviewer.md", ".opencode/commands/oek-plan.md", ".opencode/commands/oek-review.md", ".opencode/skills/delivery-gates/SKILL.md", ".opencode/skills/independent-review/SKILL.md", ".opencode/skills/repository-discovery/SKILL.md", ".opencode/skills/tdd-evidence/SKILL.md"]);
  assert.deepEqual(first.flatMap(component => component.destinations.custom).sort(), first.flatMap(component => component.destinations.global).sort());
  assert.ok(first.findIndex(component => component.name === "tdd-evidence") < first.findIndex(component => component.name === "developer"));
  assert.deepEqual(resolveBundle(registry, "core"), first);
});
test("resolver rejects missing bundles, cycles, and duplicate destinations", async () => {
  const registry = await loadRegistry();
  assert.throws(() => resolveBundle(registry, "missing"), /Bundle not found/);
  const cycle = { ...registry, components: registry.components.map(component => component.name === "orchestrator" ? { ...component, dependencies: ["developer"] } : component.name === "developer" ? { ...component, dependencies: ["orchestrator"] } : component) };
  assert.throws(() => resolveBundle(cycle, "core"), /cycle/i);
  const duplicate = validateRegistry({ ...registry, name: "test", components: [...registry.components, { name: "other", type: "agent", description: "other", files: ["components/other/orchestrator.md.tmpl"], dependencies: [] }], bundles: [{ name: "core", dependencies: [...registry.bundles[0].dependencies, "other"] }] });
  assert.throws(() => resolveBundle(duplicate, "core"), /Duplicate destination/);
});
