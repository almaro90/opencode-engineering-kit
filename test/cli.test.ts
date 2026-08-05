import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.js";

test("help and unknown commands have deterministic responses", async () => {
  assert.match((await runCli(["--help"])).stdout, /Usage: oek/);
  const unknown = await runCli(["nonsense"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown command/);
});

test("help describes the core bundle and create-only collision handling", async () => {
  const help = (await runCli(["--help"])).stdout;
  assert.match(help, /3 agents/i);
  assert.match(help, /4 skills/i);
  assert.match(help, /2 native commands: oek-plan, oek-review/i);
  assert.match(help, /create-only/i);
  assert.match(help, /no overwrite, update, or force/i);
  assert.match(help, /review.*manual(?:ly)? uninstall.*reinstall/i);
  for (const flag of ["--variant-orchestrator", "--variant-developer", "--variant-reviewer"]) assert.match(help, new RegExp(flag));
});

test("CLI dry-run accepts independent per-role variants in human and JSON output", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-cli-variants-"));
  const args = ["install", "opencode", "--scope", "project", "--root", root, "--dry-run", "--variant-orchestrator", "fast", "--variant-developer", "provider.deep-think_2", "--variant-reviewer", "low"];
  const human = await runCli(args); const json = await runCli([...args, "--json"]);
  assert.equal(human.code, 0); assert.equal(json.code, 0);
  assert.deepEqual(human.stdout.trim().split("\n"), JSON.parse(json.stdout).actions.map((action: { action: string; path: string }) => `${action.action} ${action.path}`));
  const invalid = await runCli(["install", "opencode", "--scope", "project", "--root", root, "--variant-developer", "bad\nvalue"]);
  assert.equal(invalid.code, 2); assert.deepEqual(await (await import("node:fs/promises")).readdir(root), []);
});

test("preview documentation describes optional collision guidance in JSON and human output", async () => {
  const documentation = await readFile("docs/doctor-output.md", "utf8");
  assert.match(documentation, /JSON[\s\S]*optional[\s\S]*collision[\s\S]*`message`/i);
  assert.match(documentation, /human[\s\S]*guidance[\s\S]*after[\s\S]*action lines/i);
});

test("inspect reports corrupt manifests in both formats with exit code 2", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-inspect-"));
  await writeFile(join(root, ".opencode-engineering-kit-manifest.json"), "bad");
  const human = await runCli(["inspect", "--root", root]);
  const json = await runCli(["inspect", "--root", root, "--json"]);
  assert.equal(human.code, 2); assert.match(human.stdout, /status: corrupt/);
  assert.equal(json.code, 2); assert.deepEqual(JSON.parse(json.stdout), { installed: false, files: [], status: "corrupt" });
});

test("CLI rejects unknown, valueless, and malformed boolean options and inspect is JSON-specific", async () => {
  for (const args of [["inspect", "--root"], ["inspect", "--root", "/tmp", "--wat"], ["install", "opencode", "--root", "/tmp", "--scope", "custom", "--dry-run=false"]]) {
    assert.equal((await runCli(args)).code, 2);
  }
  const missing = join(tmpdir(), `oek-missing-${Date.now()}-${Math.random()}`);
  await rm(missing, { recursive: true, force: true });
  const human = await runCli(["inspect", "--root", missing]);
  assert.equal(human.code, 2);
  assert.match(human.stdout, /status: missing/);
  assert.doesNotMatch(human.stdout, /^\{/);
  const missingJson = await runCli(["inspect", "--root", missing, "--json"]);
  assert.equal(missingJson.code, 2);
  assert.deepEqual(JSON.parse(missingJson.stdout), { installed: false, files: [], status: "missing" });
});

test("inspect exposes residual quarantine as a recoverable warning", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-inspect-recovery-"));
  await mkdir(join(root, ".opencode-engineering-kit-quarantine-leftover"));
  const result = await runCli(["inspect", "--root", root, "--json"]);
  assert.equal(result.code, 1);
  assert.deepEqual(JSON.parse(result.stdout), {
    installed: false,
    files: [],
    status: "recovery-required",
    quarantines: [".opencode-engineering-kit-quarantine-leftover"],
    recovery: "Review listed quarantine paths and recover or remove them manually; no automatic restoration or deletion is performed.",
  });
});

test("install dry-run has equivalent ordered human and JSON actions without absolute paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-cli-preview-"));
  const human = await runCli(["install", "opencode", "--scope", "project", "--root", root, "--dry-run"]);
  const json = await runCli(["install", "opencode", "--scope", "project", "--root", root, "--dry-run", "--json"]);
  assert.equal(human.code, 0); assert.equal(json.code, 0);
  const actions = (JSON.parse(json.stdout) as { actions: { action: string; path: string }[] }).actions;
  assert.deepEqual(human.stdout.trim().split("\n"), actions.map(action => `${action.action} ${action.path}`));
  assert.doesNotMatch(human.stdout, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.ok(actions.every(action => !action.path.startsWith("/")));
});

test("non-dry collisions retain guidance and doctor human output retains recovery guidance", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-cli-guidance-"));
  await writeFile(join(root, ".opencode-engineering-kit-manifest.json"), JSON.stringify({ version: 1, scope: "custom", files: {
    "agents/orchestrator.md": "a".repeat(64), "agents/developer.md": "a".repeat(64), "agents/reviewer.md": "a".repeat(64), "skills/repository-discovery/SKILL.md": "a".repeat(64), "skills/tdd-evidence/SKILL.md": "a".repeat(64), "skills/independent-review/SKILL.md": "a".repeat(64), "skills/delivery-gates/SKILL.md": "a".repeat(64),
  } }));
  const human = await runCli(["install", "opencode", "--scope", "custom", "--root", root]);
  const json = await runCli(["install", "opencode", "--scope", "custom", "--root", root, "--json"]);
  assert.match(human.stdout, /manual uninstall and reinstall/i);
  assert.match(JSON.parse(json.stdout).message, /manual uninstall and reinstall/i);
  const recovery = await mkdtemp(join(tmpdir(), "oek-cli-recovery-")); await mkdir(join(recovery, ".opencode-engineering-kit-quarantine-leftover"));
  const doctor = await runCli(["doctor", "--root", recovery, "--opencode-version", "1.18.0"]);
  assert.match(doctor.stdout, /Review listed quarantine paths/);
});

test("CLI keeps non-dry results action-free and keeps dry-run collision guidance in both formats", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-cli-contract-"));
  await writeFile(join(root, ".opencode-engineering-kit-manifest.json"), JSON.stringify({ version: 1, scope: "custom", files: {
    "agents/orchestrator.md": "a".repeat(64), "agents/developer.md": "a".repeat(64), "agents/reviewer.md": "a".repeat(64), "skills/repository-discovery/SKILL.md": "a".repeat(64), "skills/tdd-evidence/SKILL.md": "a".repeat(64), "skills/independent-review/SKILL.md": "a".repeat(64), "skills/delivery-gates/SKILL.md": "a".repeat(64),
  } }));
  const normal = await runCli(["install", "opencode", "--scope", "custom", "--root", root, "--json"]);
  assert.ok(!("actions" in JSON.parse(normal.stdout)));
  const human = await runCli(["install", "opencode", "--scope", "custom", "--root", root, "--dry-run"]);
  const json = await runCli(["install", "opencode", "--scope", "custom", "--root", root, "--dry-run", "--json"]);
  assert.match(human.stdout, /manual uninstall and reinstall/i);
  assert.match(JSON.parse(json.stdout).message, /manual uninstall and reinstall/i);
  assert.deepEqual(human.stdout.trim().split("\n").slice(0, -1), JSON.parse(json.stdout).actions.map((action: { action: string; path: string }) => `${action.action} ${action.path}`));
});
