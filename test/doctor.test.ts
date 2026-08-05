import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { diagnose } from "../src/commands/doctor.js";
import { inspect } from "../src/commands/inspect.js";
import { install } from "../src/commands/install.js";
import { checksum } from "../src/manifest.js";

interface StructuredCheck { id: string; status: "pass" | "warning" | "error" }

async function replaceOwnedCommand(root: string, relative: string, content: string): Promise<void> {
  await writeFile(join(root, relative), content);
  const manifestPath = join(root, ".opencode-engineering-kit-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.files[relative] = checksum(content);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

test("doctor has stable missing, invalid, and healthy states without auth inspection", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-"));
  assert.equal((await diagnose(root, "missing")).code, 2);
  await install({ root, scope: "custom" });
  assert.equal((await diagnose(root, "1.0.0")).code, 1);
  assert.equal((await diagnose(root, "1.18.0")).code, 0);
  await writeFile(join(root, "agents/reviewer.md"), "not frontmatter");
  assert.equal((await diagnose(root, "1.1.0")).code, 2);
});

test("doctor accepts canonical .env-family deny rules", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-env-family-"));
  await install({ root, scope: "custom" });
  const report = await diagnose(root, "1.18.0");
  assert.equal(report.code, 0);
  for (const role of ["orchestrator", "developer", "reviewer"]) assert.ok(report.checks.some(check => check.id === `agent:permissions:valid:${role}`));
});

test("doctor rejects malformed and unresolved agent variants", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-variant-")); await install({ root, scope: "custom" });
  const path = "agents/developer.md"; const original = await readFile(join(root, path), "utf8");
  for (const variant of ["bad variant", "{{VARIANT_DEVELOPER}}"] as const) {
    await replaceOwnedCommand(root, path, original.replace("variant: high", `variant: ${variant}`));
    assert.ok((await diagnose(root, "1.18.0")).checks.some(check => check.id === "agent:frontmatter:invalid:developer"));
  }
});

test("doctor rejects duplicate and ambiguous model or variant frontmatter fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-duplicate-agent-fields-")); await install({ root, scope: "custom" });
  const path = "agents/developer.md"; const original = await readFile(join(root, path), "utf8");
  const model = 'model: "openai/gpt-5.6-terra"';
  for (const content of [
    original.replace("variant: high", "variant: high\nvariant: high"),
    original.replace("variant: high", "variant: high\nvariant: malformed value"),
    original.replace(model, `${model}\n${model}`),
    original.replace(model, `${model}\nmodel: malformed`),
  ]) {
    await replaceOwnedCommand(root, path, content);
    assert.ok((await diagnose(root, "1.18.0")).checks.some(check => check.id === "agent:frontmatter:invalid:developer"));
  }
});

test("doctor rejects YAML-equivalent top-level model and variant duplicate keys", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-yaml-agent-fields-")); await install({ root, scope: "custom" });
  const path = "agents/developer.md"; const original = await readFile(join(root, path), "utf8");
  const model = 'model: "openai/gpt-5.6-terra"';
  for (const content of [
    original.replace("variant: high", 'variant: high\n"variant": low'),
    original.replace("variant: high", "variant: high\nvariant : low"),
    original.replace(model, `${model}\n'model': malformed`),
    original.replace(model, `${model}\nmodel : malformed`),
  ]) {
    await replaceOwnedCommand(root, path, content);
    assert.ok((await diagnose(root, "1.18.0")).checks.some(check => check.id === "agent:frontmatter:invalid:developer"));
  }
});

test("doctor labels an invalid manifest rather than trusting unowned entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-invalid-"));
  await writeFile(join(root, ".opencode-engineering-kit-manifest.json"), "{bad");
  assert.ok((await diagnose(root, "1.18.0")).checks.some(check => check.id === "manifest:invalid"));
});

test("doctor rejects command frontmatter with duplicate, unknown, or mismatched routing fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-command-frontmatter-"));
  await install({ root, scope: "custom" });
  for (const content of [
    "---\ndescription: plan\ndescription: duplicate\nagent: orchestrator\n---\n",
    "---\ndescription: plan\nagent: orchestrator\nsubtask: false\n---\n",
    "---\ndescription: plan\nagent: reviewer\n---\n",
  ]) {
    await replaceOwnedCommand(root, "commands/oek-plan.md", content);
    assert.ok((await diagnose(root, "1.18.0")).checks.some(check => check.id === "command:frontmatter:invalid:oek-plan"));
  }
});

test("doctor autodetects OpenCode without a shell and reports residual quarantines", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-auto-"));
  await install({ root, scope: "custom" });
  await mkdir(join(root, "agents", ".opencode-engineering-kit-quarantine-leftover"));
  const report = await diagnose(root, undefined, async () => "1.18.0");
  assert.equal(report.code, 1);
  assert.ok(report.checks.some(check => check.id === "opencode:supported"));
  assert.ok(report.checks.some(check => check.id === "recovery-required:agents/.opencode-engineering-kit-quarantine-leftover"));
  assert.match(report.recovery!, /manually/);
});

test("doctor rejects a symlink root, ignores ordinary links, and reports quarantine-prefix links", async () => {
  const target = await mkdtemp(join(tmpdir(), "oek-doctor-target-"));
  const parent = await mkdtemp(join(tmpdir(), "oek-doctor-link-"));
  await symlink(target, join(parent, "root"));
  await assert.rejects(diagnose(join(parent, "root"), "1.18.0"), /Symlink/);
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-internal-link-"));
  await install({ root, scope: "custom" });
  await symlink(target, join(root, "ordinary-link"));
  assert.equal((await diagnose(root, "1.18.0")).status, "healthy");
  await symlink(target, join(root, ".opencode-engineering-kit-quarantine-link"));
  const report = await diagnose(root, "1.18.0");
  assert.ok(!report.checks.some(check => check.id === "symlink:rejected:ordinary-link"));
  assert.ok(report.checks.some(check => check.id === "symlink:rejected:.opencode-engineering-kit-quarantine-link"));
});

test("doctor and inspect ignore ordinary symlinks outside quarantine locations", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-discovery-bounds-"));
  await install({ root, scope: "custom" });
  await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
  await writeFile(join(root, "node_modules", "tool"), "tool");
  await symlink("../tool", join(root, "node_modules", ".bin", "tool"));
  const doctor = await diagnose(root, "1.18.0");
  assert.equal(doctor.status, "healthy");
  assert.deepEqual(await inspect(root), {
    installed: true,
    files: [
      "agents/developer.md", "agents/orchestrator.md", "agents/reviewer.md",
      "commands/oek-plan.md", "commands/oek-review.md",
      "skills/delivery-gates/SKILL.md", "skills/independent-review/SKILL.md",
      "skills/repository-discovery/SKILL.md", "skills/tdd-evidence/SKILL.md",
    ],
    scope: "custom",
  });
});

test("corrupt v2 manifests use resolver quarantine locations, not rejected ownership", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-corrupt-v2-quarantine-"));
  await install({ root, scope: "custom" });
  const manifestPath = join(root, ".opencode-engineering-kit-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.files = { "attacker/owned.md": "a".repeat(64) };
  await writeFile(manifestPath, JSON.stringify(manifest));
  await mkdir(join(root, "attacker", ".opencode-engineering-kit-quarantine-attacker"), { recursive: true });
  await mkdir(join(root, "agents", ".opencode-engineering-kit-quarantine-real"), { recursive: true });
  const inspected = await inspect(root);
  assert.ok(inspected.quarantines?.includes("agents/.opencode-engineering-kit-quarantine-real"));
  assert.ok(!inspected.quarantines?.includes("attacker/.opencode-engineering-kit-quarantine-attacker"));
  const doctor = await diagnose(root, "1.18.0");
  assert.ok(doctor.checks.some(check => check.id === "recovery-required:agents/.opencode-engineering-kit-quarantine-real"));
  assert.ok(!doctor.checks.some(check => check.id === "recovery-required:attacker/.opencode-engineering-kit-quarantine-attacker"));
});

test("doctor emits ordered structured semantic checks, enforces registry semver, permissions, and report privacy", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-structured-"));
  await install({ root, scope: "custom" });
  const healthy = await diagnose(root, "1.18.0") as unknown as { code: number; checks: StructuredCheck[] };
  assert.equal(healthy.code, 0);
  assert.ok(healthy.checks.every(check => typeof check === "object" && "id" in check && "status" in check));
  assert.deepEqual(healthy.checks.map(check => check.id).slice(0, 4), ["opencode:supported", "registry:valid", "bundle:resolved:core", "manifest:v2"]);
  assert.ok(healthy.checks.some(check => check.id === "agent:permissions:valid:orchestrator"));
  assert.ok(healthy.checks.some(check => check.id === "agent:permissions:valid:developer"));
  assert.ok(healthy.checks.some(check => check.id === "agent:permissions:valid:reviewer"));
  assert.equal((await diagnose(root, "1.18.0-beta.1") as unknown as { checks: StructuredCheck[] }).checks[0].id, "opencode:unsupported");
  assert.equal((await diagnose(root, "invalid") as unknown as { checks: StructuredCheck[] }).checks[0].id, "opencode:unsupported");
  assert.doesNotMatch(JSON.stringify(healthy), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const orchestrator = await readFile(join(root, "agents", "orchestrator.md"), "utf8");
  await replaceOwnedCommand(root, "agents/orchestrator.md", orchestrator.replace("  edit: deny", "  write: allow\n  edit: deny"));
  assert.ok((await diagnose(root, "1.18.0")).checks.some(check => check.id === "agent:permissions:invalid:orchestrator"));
});

test("doctor rejects unsafe role permissions and preserves prerelease detector tokens", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-permissions-")); await install({ root, scope: "custom" });
  for (const role of ["orchestrator", "reviewer"] as const) {
    const relative = `agents/${role}.md`;
    const original = await readFile(join(root, relative), "utf8");
    assert.ok((await diagnose(root, "1.18.0")).checks.some(item => item.id === `agent:permissions:valid:${role}`));
    const mutated = original.replace("  edit: deny", "  todowrite: allow\n  edit: deny");
    assert.notEqual(mutated, original);
    assert.equal(mutated.replace("  todowrite: allow\n", ""), original);
    await replaceOwnedCommand(root, relative, mutated);
    const report = await diagnose(root, "1.18.0");
    assert.ok(report.checks.some(item => item.id === `agent:permissions:invalid:${role}`));
    assert.ok(!report.checks.some(item => item.id === `agent:permissions:valid:${role}`));
    await replaceOwnedCommand(root, relative, original);
  }
  for (const [relative, replacement, check] of [
    ["agents/orchestrator.md", "    intruder: allow", "agent:permissions:invalid:orchestrator"],
    ["agents/reviewer.md", "  task: allow", "agent:permissions:invalid:reviewer"],
    ["agents/developer.md", "  bash: allow", "agent:permissions:invalid:developer"],
  ] as const) {
    const original = await readFile(join(root, relative), "utf8");
    await replaceOwnedCommand(root, relative, original.replace(/  task: deny|    reviewer: allow|  bash:\n/, replacement));
    assert.ok((await diagnose(root, "1.18.0")).checks.some(item => item.id === check));
    await replaceOwnedCommand(root, relative, original);
  }
  const developer = await readFile(join(root, "agents/developer.md"), "utf8");
  await replaceOwnedCommand(root, "agents/developer.md", developer.replace("  todowrite: allow", "  todowrite: deny"));
  assert.ok((await diagnose(root, "1.18.0")).checks.some(item => item.id === "agent:permissions:invalid:developer"));
  await replaceOwnedCommand(root, "agents/developer.md", developer);
  assert.equal((await diagnose(root, undefined, async () => "1.18.0-beta.1")).checks[0].id, "opencode:unsupported");
  assert.equal((await diagnose(root, undefined, async () => "1.18.0 malformed")).checks[0].id, "opencode:unsupported");
  assert.equal((await diagnose(root, undefined, async () => "1.18.0")).checks[0].id, "opencode:supported");
  assert.equal((await diagnose(root, undefined, async () => "2.0.0")).checks[0].id, "opencode:unsupported");
});

test("doctor checks both bounded scope layouts after a corrupt manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-project-corrupt-")); await install({ root, scope: "project" });
  await writeFile(join(root, ".opencode-engineering-kit-manifest.json"), "corrupt");
  assert.ok((await diagnose(root, "1.18.0")).checks.some(item => item.id === "artifact:modified:.opencode/agents/developer.md"));
});

test("doctor reports registry and recovery scan failures as structured checks", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-failure-seams-"));
  const diagnoseWith = diagnose as unknown as (root: string, version: string, detector: undefined, dependencies: { loadRegistry?: () => Promise<never>; lstat?: () => Promise<never> }) => Promise<{ checks: StructuredCheck[] }>;
  const registry = await diagnoseWith(root, "1.18.0", undefined, { loadRegistry: async () => { throw new Error("test"); } });
  assert.ok(registry.checks.some(check => check.id === "registry:invalid"));
  const recovery = await diagnoseWith(root, "1.18.0", undefined, { lstat: async () => { const error = Object.assign(new Error("test"), { code: "EIO" }); throw error; } });
  assert.ok(recovery.checks.some(check => check.id === "recovery:scan:error"));
});

test("doctor rejects reordered and duplicate ordered permission rules", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-doctor-permission-order-")); await install({ root, scope: "custom" });
  const cases = [
    ["agents/developer.md", (text: string) => text.replace('    "*": allow\n    ".git/**": deny', '    ".git/**": deny\n    "*": allow')],
    ["agents/developer.md", (text: string) => text.replace('    "*": deny\n    "git status --short": allow', '    "git status --short": allow\n    "*": deny')],
    ["agents/developer.md", (text: string) => text.replace('    ".env": deny', '    ".env": deny\n    ".env": deny')],
    ["agents/developer.md", (text: string) => text.replace('  edit:', '  edit:\n    "*": allow\n  edit:')],
  ] as const;
  for (const [relative, mutate] of cases) {
    const original = await readFile(join(root, relative), "utf8"); await replaceOwnedCommand(root, relative, mutate(original));
    assert.ok((await diagnose(root, "1.18.0")).checks.some(check => check.id === "agent:permissions:invalid:developer"));
    await replaceOwnedCommand(root, relative, original);
  }
});
