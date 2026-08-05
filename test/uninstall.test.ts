import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { install } from "../src/commands/install.js";
import { uninstall } from "../src/commands/uninstall.js";
import { setFaultHookForTest } from "../src/paths.js";
import { checksum } from "../src/manifest.js";
import { inspect } from "../src/commands/inspect.js";
import { diagnose } from "../src/commands/doctor.js";

test("uninstall dry run and modified preservation are safe", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-uninstall-"));
  await install({ root, scope: "custom" });
  await writeFile(join(root, "agents/developer.md"), "edited");
  const dry = await uninstall(root, true);
  assert.equal(dry.preserved[0], "agents/developer.md");
  await readFile(join(root, ".opencode-engineering-kit-manifest.json"));
  const result = await uninstall(root, false);
  assert.deepEqual(result.preserved, ["agents/developer.md"]);
  assert.equal(await readFile(join(root, "agents/developer.md"), "utf8"), "edited");
});

test("uninstall preserves a deterministic replacement after its check", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-uninstall-race-"));
  await install({ root, scope: "custom" });
  const target = join(root, "agents/developer.md");
  setFaultHookForTest(async (point, relative) => {
    if (point === "before-replace" && relative === "agents/developer.md") { await rm(target); await writeFile(target, "replacement"); }
  });
  let result;
  try { result = await uninstall(root); } finally { setFaultHookForTest(); }
  assert.ok(result!.preserved.includes("agents/developer.md"));
  assert.equal(await readFile(target, "utf8"), "replacement");
});

test("uninstall does not unlink a replacement made in its critical window", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-uninstall-window-"));
  await install({ root, scope: "custom" });
  const target = join(root, "agents/developer.md");
  setFaultHookForTest(async (point, relative) => {
    if (point === "after-verify" && relative === "agents/developer.md") {
      await rm(target, { force: true }); await writeFile(target, "replacement in critical window");
    }
  });
  let result;
  try { result = await uninstall(root); } finally { setFaultHookForTest(); }
  assert.ok(result!.preserved.includes("agents/developer.md"));
  assert.equal(await readFile(target, "utf8"), "replacement in critical window");
});

test("uninstall reports a manifest replacement made in its critical window", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-uninstall-manifest-window-"));
  await install({ root, scope: "custom" });
  const manifest = join(root, ".opencode-engineering-kit-manifest.json");
  const replacement = "replacement manifest in critical window";
  setFaultHookForTest(async (point, relative) => {
    if (point === "after-verify" && relative === ".opencode-engineering-kit-manifest.json") {
      await writeFile(manifest, replacement);
    }
  });
  let result;
  try { result = await uninstall(root); } finally { setFaultHookForTest(); }
  assert.ok(result!.preserved.includes(".opencode-engineering-kit-manifest.json"));
  assert.equal(await readFile(manifest, "utf8"), replacement);
});

test("uninstall dry-run leaves root entries untouched despite a foreign abandoned lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-uninstall-dry-"));
  await install({ root, scope: "custom" });
  await writeFile(join(root, ".opencode-engineering-kit.lock"), "foreign abandoned lock");
  const before = await readdir(root);
  await uninstall(root, true);
  assert.deepEqual(await readdir(root), before);
});

test("legacy v1 ownership remains its seven-file checksum map and never expands to commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-uninstall-v1-"));
  const paths = ["agents/orchestrator.md", "agents/developer.md", "agents/reviewer.md", "skills/repository-discovery/SKILL.md", "skills/tdd-evidence/SKILL.md", "skills/independent-review/SKILL.md", "skills/delivery-gates/SKILL.md"];
  const files: Record<string, string> = {};
  for (const path of paths) { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), "legacy"); files[path] = checksum("legacy"); }
  await mkdir(join(root, "commands")); await writeFile(join(root, "commands", "oek-plan.md"), "foreign command");
  await writeFile(join(root, ".opencode-engineering-kit-manifest.json"), `${JSON.stringify({ version: 1, scope: "custom", files })}\n`);
  assert.deepEqual((await inspect(root)).files, paths.sort());
  assert.ok(!(await diagnose(root, "1.18.0")).checks.some(check => check.id.includes("commands/oek-plan.md")));
  const result = await uninstall(root);
  assert.deepEqual(result.removed.sort(), paths.sort());
  assert.equal(await readFile(join(root, "commands", "oek-plan.md"), "utf8"), "foreign command");
});
