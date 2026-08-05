import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { validateCommandFrontmatter } from "../src/commands/doctor.js";
import { loadRegistry } from "../src/registry.js";
import { resolveBundle } from "../src/resolver.js";

const commandSource = (name: string) => new URL(`../components/commands/${name}.md`, import.meta.url);

test("native commands have the required OpenCode routing and bounded entry-point contracts", async () => {
  const [plan, review] = await Promise.all([readFile(commandSource("oek-plan"), "utf8"), readFile(commandSource("oek-review"), "utf8")]);
  assert.equal(validateCommandFrontmatter(plan, "oek-plan"), true);
  assert.match(plan, /\$ARGUMENTS/);
  assert.match(plan, /discovery and planning only/i);
  assert.match(plan, /test-first/i);
  assert.match(plan, /do not write or implement code/i);
  assert.match(plan, /do not delegate implementation/i);
  assert.match(plan, /do not commit, push, publish, release, deploy, or perform destructive operations/i);
  assert.match(plan, /explicit user approval/i);
  assert.equal(validateCommandFrontmatter(review, "oek-review"), true);
  assert.match(review, /\$ARGUMENTS/);
  assert.match(review, /read-only and independent/i);
  assert.match(review, /never delegate/i);
  assert.match(review, /never fix or write findings/i);
  assert.match(review, /scope/i);
  assert.match(review, /findings grouped by severity/i);
  assert.match(review, /confidence/i);
  assert.match(review, /TDD evidence/i);
  assert.match(review, /gate results/i);
  assert.match(review, /(?:PASS|CHANGES_REQUIRED)/);
  assert.equal(/\{\{[^}]+\}\}/.test(`${plan}\n${review}`), false);
});

test("command frontmatter rejects duplicates, unknown fields, and incorrect command routing", () => {
  const valid = "---\ndescription: review\nagent: reviewer\n---\n";
  assert.equal(validateCommandFrontmatter(`${valid}body`, "oek-review"), true);
  assert.equal(validateCommandFrontmatter("---\ndescription: review\ndescription: duplicate\nagent: reviewer\n---\n", "oek-review"), false);
  assert.equal(validateCommandFrontmatter("---\ndescription: review\nagent: reviewer\nmodel: test/model\n---\n", "oek-review"), false);
  assert.equal(validateCommandFrontmatter("---\ndescription: review\nagent: orchestrator\n---\n", "oek-review"), false);
});

test("core registers exactly two commands with canonical sources and destinations", async () => {
  const registry = await loadRegistry();
  const commands = registry.components.filter(component => component.type === "command");
  assert.deepEqual(commands.map(component => [component.name, component.files]), [
    ["oek-plan", ["components/commands/oek-plan.md"]],
    ["oek-review", ["components/commands/oek-review.md"]],
  ]);
  assert.equal(resolveBundle(registry, "core").flatMap(component => component.sourceFiles).length, 9);
  const resolved = resolveBundle(registry, "core").filter(component => component.type === "command");
  assert.deepEqual(resolved.map(component => component.destinations.project[0]), [".opencode/commands/oek-plan.md", ".opencode/commands/oek-review.md"]);
  assert.deepEqual(resolved.map(component => component.destinations.custom[0]), ["commands/oek-plan.md", "commands/oek-review.md"]);
  assert.deepEqual(resolved.map(component => component.destinations.global[0]), ["commands/oek-plan.md", "commands/oek-review.md"]);
});
