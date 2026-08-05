import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { install } from "../src/commands/install.js";
import { inspect } from "../src/commands/inspect.js";
import { diagnose } from "../src/commands/doctor.js";
import { parseManifest } from "../src/manifest.js";
import { createOnly, setFaultHookForTest } from "../src/paths.js";
import { renderAgentTemplate } from "../src/templates.js";

interface PreviewAction { action: "CREATE" | "NO_CHANGE" | "COLLISION"; path: string; component?: string; type?: string }

test("agent rendering rejects residual malformed placeholder fragments", () => {
  assert.throws(() => renderAgentTemplate("{{MODEL_DEVELOPER}}{{VARIANT_DEVELOPER}}{{UNKNOWN}", "developer", "test/model", "high"), /Invalid agent template/);
});

test("create-only rollback preserves an in-place modification and reports recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-in-place-rollback-"));
  const relative = "agents/developer.md";
  const target = join(root, relative);
  setFaultHookForTest(async (point, path) => {
    if (point === "after-write" && path === relative) {
      await writeFile(target, "modified in place");
      throw new Error("after write failure");
    }
  });
  try { await assert.rejects(createOnly(root, relative, "created content"), /recovery required/i); }
  finally { setFaultHookForTest(); }
  assert.equal(await readFile(target, "utf8"), "modified in place");
  assert.ok((await readdir(join(root, "agents"))).some(name => name.startsWith(".opencode-engineering-kit-quarantine-")));
});

test("install is create-only: a changed requested model rejects without writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-create-only-"));
  await install({ root, scope: "custom" });
  const target = join(root, "agents/developer.md");
  const manifest = join(root, ".opencode-engineering-kit-manifest.json");
  const before = await readFile(target, "utf8");
  const beforeManifest = await readFile(manifest, "utf8");
  const result = await install({ root, scope: "custom", models: { developer: "test/other" } });
  assert.deepEqual(result.updated, []);
  assert.deepEqual(result.collisions, ["agents/developer.md"]);
  assert.equal(await readFile(target, "utf8"), before);
  assert.equal(await readFile(manifest, "utf8"), beforeManifest);
});

test("per-role variants render independently, repeat exactly, and collide without writes when changed", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-variants-"));
  const variants = { orchestrator: "fast", developer: "provider.deep-think_2", reviewer: "low" };
  const installWithVariants = install as unknown as (options: { root: string; scope: "custom"; variants: typeof variants }) => ReturnType<typeof install>;
  await installWithVariants({ root, scope: "custom", variants });
  for (const [role, variant] of Object.entries(variants)) assert.match(await readFile(join(root, "agents", `${role}.md`), "utf8"), new RegExp(`^variant: ${variant}$`, "m"));
  assert.equal((await installWithVariants({ root, scope: "custom", variants })).collisions.length, 0);
  const before = await readFile(join(root, "agents", "developer.md"));
  const changed = await installWithVariants({ root, scope: "custom", variants: { ...variants, developer: "other" } });
  assert.deepEqual(changed.collisions, ["agents/developer.md"]);
  assert.deepEqual(await readFile(join(root, "agents", "developer.md")), before);
});

test("explicit high variants preserve default rendered bytes and manifest checksums", async () => {
  const implicit = await mkdtemp(join(tmpdir(), "oek-variant-default-")); const explicit = await mkdtemp(join(tmpdir(), "oek-variant-high-"));
  await install({ root: implicit, scope: "custom" });
  await install({ root: explicit, scope: "custom", variants: { orchestrator: "high", developer: "high", reviewer: "high" } });
  for (const path of ["agents/orchestrator.md", "agents/developer.md", "agents/reviewer.md", ".opencode-engineering-kit-manifest.json"])
    assert.deepEqual(await readFile(join(implicit, path)), await readFile(join(explicit, path)));
});

test("malformed variants reject before writing", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-invalid-variant-"));
  const installWithVariants = install as unknown as (options: { root: string; scope: "custom"; variants: { developer: string } }) => ReturnType<typeof install>;
  await assert.rejects(installWithVariants({ root, scope: "custom", variants: { developer: "bad\n{{MODEL_DEVELOPER}}" } }), /Invalid variant ID/);
  assert.deepEqual(await readdir(root), []);
});

test("a replacement before manifest is preserved and never receives a false manifest checksum", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-manifest-race-"));
  const target = join(root, "agents/developer.md");
  setFaultHookForTest(async (point, relative) => {
    if (point === "after-write" && relative === "skills/delivery-gates/SKILL.md") await writeFile(target, "concurrent replacement");
  });
  try {
    await assert.rejects(install({ root, scope: "custom" }), /changed before manifest|reinstall manually/i);
  } finally { setFaultHookForTest(); }
  assert.equal(await readFile(target, "utf8"), "concurrent replacement");
  await assert.rejects(readFile(join(root, ".opencode-engineering-kit-manifest.json")));
});

test("a replacement during manifest publication rejects and removes only the manifest it created", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-manifest-publish-race-"));
  const target = join(root, "agents/reviewer.md");
  setFaultHookForTest(async (point, relative) => {
    if (point === "after-write" && relative === ".opencode-engineering-kit-manifest.json") await writeFile(target, "replacement during manifest publication");
  });
  try { await assert.rejects(install({ root, scope: "custom" }), /changed during manifest publication/); }
  finally { setFaultHookForTest(); }
  assert.equal(await readFile(target, "utf8"), "replacement during manifest publication");
  await assert.rejects(readFile(join(root, ".opencode-engineering-kit-manifest.json")));
});

test("a preexisting byte-identical artifact without a manifest is still a no-write collision", async () => {
  const source = await mkdtemp(join(tmpdir(), "oek-source-"));
  await install({ root: source, scope: "custom" });
  const root = await mkdtemp(join(tmpdir(), "oek-no-manifest-"));
  const content = await readFile(join(source, "agents/developer.md"));
  await mkdir(join(root, "agents")); await writeFile(join(root, "agents/developer.md"), content);
  const result = await install({ root, scope: "custom" });
  assert.deepEqual(result.collisions, ["agents/developer.md"]);
  assert.match(result.message!, /uninstall\/reinstall manually/);
  assert.deepEqual(await readFile(join(root, "agents/developer.md")), content);
  await assert.rejects(readFile(join(root, ".opencode-engineering-kit-manifest.json")));
});

test("a failure after exclusive creation removes only its own new inode", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-after-create-"));
  setFaultHookForTest((point, relative) => {
    if (point === "after-write" && relative === "agents/orchestrator.md") throw new Error("after create failure");
  });
  try { await assert.rejects(install({ root, scope: "custom" }), /after create failure/); }
  finally { setFaultHookForTest(); }
  await assert.rejects(readFile(join(root, "agents/orchestrator.md")));
});

test("rollback preserves a byte-identical replacement with a different inode", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-identical-replacement-"));
  const target = join(root, "agents/developer.md");
  setFaultHookForTest(async (point, relative) => {
    if (point === "before-write" && relative === "agents/reviewer.md") {
      const bytes = await readFile(target); const replacement = join(root, "replacement"); await writeFile(replacement, bytes); await rename(replacement, target); throw new Error("later failure");
    }
  });
  try { await assert.rejects(install({ root, scope: "custom" }), /Rollback incomplete: agents\/developer\.md/); }
  finally { setFaultHookForTest(); }
  await readFile(target);
});

test("a replacement after an artifact postvalidation is detected before success", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-postvalidation-race-"));
  const target = join(root, "agents/reviewer.md");
  setFaultHookForTest(async (point, relative) => {
    if (point === "after-verify" && relative === "agents/reviewer.md") await writeFile(target, "replacement after check");
  });
  try { await assert.rejects(install({ root, scope: "custom" }), /changed during manifest publication/); }
  finally { setFaultHookForTest(); }
  assert.equal(await readFile(target, "utf8"), "replacement after check");
  await assert.rejects(readFile(join(root, ".opencode-engineering-kit-manifest.json")));
});

test("the final publication validation catches a new-inode replacement after the second after-verify pass", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-final-publication-race-"));
  const target = join(root, "agents/developer.md"); let secondArtifactVerifications = 0;
  setFaultHookForTest(async (point, relative) => {
    if (point === "after-verify" && relative === "agents/orchestrator.md" && ++secondArtifactVerifications === 2) {
      const replacement = join(root, "concurrent"); await writeFile(replacement, "CONCURRENT"); await rename(replacement, target);
    }
  });
  try { await assert.rejects(install({ root, scope: "custom" }), /changed during manifest publication/); }
  finally { setFaultHookForTest(); }
  assert.equal(await readFile(target, "utf8"), "CONCURRENT");
  await assert.rejects(readFile(join(root, ".opencode-engineering-kit-manifest.json")));
});

test("nested quarantine without a manifest is recovery-required for inspect and doctor", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-nested-quarantine-"));
  const relative = "skills/delivery-gates/SKILL.md";
  setFaultHookForTest(async (point, path) => {
    if (point === "after-write" && path === relative) {
      await writeFile(join(root, relative), "modified in place"); throw new Error("in-place failure");
    }
  });
  try { await assert.rejects(install({ root, scope: "custom" }), /recovery required/); }
  finally { setFaultHookForTest(); }
  const quarantine = (await readdir(join(root, "skills", "delivery-gates"))).find(name => name.startsWith(".opencode-engineering-kit-quarantine-"))!;
  assert.deepEqual(await inspect(root), {
    installed: false, files: [], status: "recovery-required",
    quarantines: [`skills/delivery-gates/${quarantine}`],
    recovery: "Review listed quarantine paths and recover or remove them manually; no automatic restoration or deletion is performed.",
  });
  assert.ok((await diagnose(root, "1.18.0")).checks.some(check => check.id === `recovery-required:skills/delivery-gates/${quarantine}`));
});

test("fresh install creates nine artifacts, repeats only when exact, and rolls back new files", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-install-"));
  assert.equal((await install({ root, scope: "custom" })).created.length, 9);
  assert.equal((await install({ root, scope: "custom" })).created.length, 0);
  const manifest = parseManifest(await readFile(join(root, ".opencode-engineering-kit-manifest.json"), "utf8"));
  assert.equal(Object.keys(manifest.files).length, 9);
  const rollback = await mkdtemp(join(tmpdir(), "oek-rollback-"));
  let writes = 0;
  setFaultHookForTest((point) => { if (point === "before-write" && ++writes === 3) throw new Error("injected failure"); });
  try { await assert.rejects(install({ root: rollback, scope: "custom" }), /injected failure/); }
  finally { setFaultHookForTest(); }
  await assert.rejects(readFile(join(rollback, "agents/orchestrator.md")));
});

test("fresh installs publish a deterministic component-aware v2 manifest", async () => {
  const first = await mkdtemp(join(tmpdir(), "oek-manifest-v2-first-"));
  const second = await mkdtemp(join(tmpdir(), "oek-manifest-v2-second-"));
  await install({ root: first, scope: "custom" });
  await install({ root: second, scope: "custom" });
  const firstManifest = await readFile(join(first, ".opencode-engineering-kit-manifest.json"), "utf8");
  const secondManifest = await readFile(join(second, ".opencode-engineering-kit-manifest.json"), "utf8");
  const manifest = JSON.parse(firstManifest) as Record<string, unknown>;
  assert.deepEqual(Object.keys(manifest), ["version", "scope", "bundle", "registrySchemaVersion", "kitVersion", "opencodeCompatibility", "components", "files"]);
  assert.equal(manifest.version, 2);
  assert.equal(manifest.bundle, "core");
  assert.deepEqual(manifest.components, [
    { name: "delivery-gates", type: "skill" }, { name: "developer", type: "agent" },
    { name: "independent-review", type: "skill" }, { name: "oek-plan", type: "command" },
    { name: "oek-review", type: "command" }, { name: "orchestrator", type: "agent" },
    { name: "repository-discovery", type: "skill" }, { name: "reviewer", type: "agent" },
    { name: "tdd-evidence", type: "skill" },
  ]);
  assert.equal(firstManifest, secondManifest);
});

test("install refuses a valid legacy v1 manifest without migrating or writing", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-legacy-refusal-"));
  const files = {
    "agents/orchestrator.md": "a".repeat(64), "agents/developer.md": "a".repeat(64), "agents/reviewer.md": "a".repeat(64),
    "skills/repository-discovery/SKILL.md": "a".repeat(64), "skills/tdd-evidence/SKILL.md": "a".repeat(64), "skills/independent-review/SKILL.md": "a".repeat(64), "skills/delivery-gates/SKILL.md": "a".repeat(64),
  };
  const legacy = `${JSON.stringify({ version: 1, scope: "custom", files }, null, 2)}\n`;
  await writeFile(join(root, ".opencode-engineering-kit-manifest.json"), legacy);
  const result = await install({ root, scope: "custom" });
  assert.deepEqual(result.collisions, [".opencode-engineering-kit-manifest.json"]);
  assert.match(result.message!, /legacy manifest requires manual uninstall/i);
  assert.equal(await readFile(join(root, ".opencode-engineering-kit-manifest.json"), "utf8"), legacy);
  await assert.rejects(readFile(join(root, "commands", "oek-plan.md")));
});

test("a corrupt v2 manifest is a no-write collision", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-corrupt-v2-install-"));
  await install({ root, scope: "custom" });
  const manifestPath = join(root, ".opencode-engineering-kit-manifest.json");
  const corrupt = JSON.parse(await readFile(manifestPath, "utf8")); corrupt.kitVersion = "../../invalid";
  await writeFile(manifestPath, JSON.stringify(corrupt));
  const beforeArtifact = await readFile(join(root, "agents", "developer.md"));
  const beforeManifest = await readFile(manifestPath);
  const result = await install({ root, scope: "custom" });
  assert.deepEqual(result.collisions, [".opencode-engineering-kit-manifest.json"]);
  assert.deepEqual(await readFile(join(root, "agents", "developer.md")), beforeArtifact);
  assert.deepEqual(await readFile(manifestPath), beforeManifest);
});

test("install copies command bytes to project and custom paths and keeps them create-only", async () => {
  const custom = await mkdtemp(join(tmpdir(), "oek-command-custom-"));
  const project = await mkdtemp(join(tmpdir(), "oek-command-project-"));
  await install({ root: custom, scope: "custom" });
  await install({ root: project, scope: "project" });
  for (const name of ["oek-plan", "oek-review"]) {
    const source = await readFile(new URL(`../components/commands/${name}.md`, import.meta.url));
    assert.deepEqual(await readFile(join(custom, "commands", `${name}.md`)), source);
    assert.deepEqual(await readFile(join(project, ".opencode", "commands", `${name}.md`)), source);
  }
  await writeFile(join(custom, "commands", "oek-plan.md"), "changed");
  const result = await install({ root: custom, scope: "custom" });
  assert.deepEqual(result.collisions, ["commands/oek-plan.md"]);
});

test("dry-run returns ordered private actions and performs no writes for fresh, repeat, and collision states", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-preview-"));
  const fresh = await install({ root, scope: "project", dryRun: true }) as unknown as { actions: PreviewAction[] };
  assert.deepEqual(fresh.actions.map(action => action.action), Array(10).fill("CREATE"));
  assert.deepEqual(fresh.actions.map(action => action.path), [
    ".opencode/agents/developer.md", ".opencode/agents/orchestrator.md", ".opencode/agents/reviewer.md",
    ".opencode/commands/oek-plan.md", ".opencode/commands/oek-review.md",
    ".opencode/skills/delivery-gates/SKILL.md", ".opencode/skills/independent-review/SKILL.md",
    ".opencode/skills/repository-discovery/SKILL.md", ".opencode/skills/tdd-evidence/SKILL.md",
    ".opencode-engineering-kit-manifest.json",
  ]);
  assert.ok(fresh.actions.every(action => !action.path.startsWith("/") && !Object.keys(action).some(key => /content|checksum|root/i.test(key))));
  assert.deepEqual(await readdir(root), []);
  await install({ root, scope: "project" });
  const repeat = await install({ root, scope: "project", dryRun: true }) as unknown as { actions: PreviewAction[] };
  assert.deepEqual(repeat.actions.map(action => action.action), Array(10).fill("NO_CHANGE"));
  await writeFile(join(root, ".opencode", "agents", "developer.md"), "changed");
  const collision = await install({ root, scope: "project", dryRun: true }) as unknown as { actions: PreviewAction[] };
  assert.equal(collision.actions.find(action => action.path.endsWith("developer.md"))?.action, "COLLISION");
  assert.equal(await readFile(join(root, ".opencode", "agents", "developer.md"), "utf8"), "changed");
});

test("dry-run labels every non-publishable manifest state as collision without writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-preview-manifest-states-"));
  await install({ root, scope: "custom" });
  await (await import("node:fs/promises")).rm(join(root, "agents", "developer.md"));
  const missing = await install({ root, scope: "custom", dryRun: true });
  assert.equal(missing.actions.find(action => action.path === "agents/developer.md")?.action, "COLLISION");
  assert.equal(missing.actions.find(action => action.path === ".opencode-engineering-kit-manifest.json")?.action, "NO_CHANGE");
  const legacy = await mkdtemp(join(tmpdir(), "oek-preview-v1-"));
  const files = { "agents/orchestrator.md": "a".repeat(64), "agents/developer.md": "a".repeat(64), "agents/reviewer.md": "a".repeat(64), "skills/repository-discovery/SKILL.md": "a".repeat(64), "skills/tdd-evidence/SKILL.md": "a".repeat(64), "skills/independent-review/SKILL.md": "a".repeat(64), "skills/delivery-gates/SKILL.md": "a".repeat(64) };
  await writeFile(join(legacy, ".opencode-engineering-kit-manifest.json"), JSON.stringify({ version: 1, scope: "custom", files }));
  assert.equal((await install({ root: legacy, scope: "custom", dryRun: true })).actions.at(-1)?.action, "COLLISION");
  const corrupt = await mkdtemp(join(tmpdir(), "oek-preview-corrupt-")); await writeFile(join(corrupt, ".opencode-engineering-kit-manifest.json"), "bad");
  assert.equal((await install({ root: corrupt, scope: "custom", dryRun: true })).actions.at(-1)?.action, "COLLISION");
  const scoped = await mkdtemp(join(tmpdir(), "oek-preview-scope-")); await install({ root: scoped, scope: "custom" });
  assert.equal((await install({ root: scoped, scope: "project", dryRun: true })).actions.at(-1)?.action, "COLLISION");
});
