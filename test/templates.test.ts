import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";
import { defaults, renderAgentTemplate } from "../src/templates.js";

const root = new URL("../../", import.meta.url);

function trimmedLines(text: string) {
  return text.split("\n").map(line => line.trim());
}

function workflowActionReferences(lines: string[]) {
  return lines.flatMap(line => {
    const match = line.match(/^(?:-\s+)?uses:\s*([^\s#]+)(?:\s+#.*)?$/);
    return match ? [match[1]] : [];
  });
}

function assertImmutableActionReferences(lines: string[]) {
  const actions = workflowActionReferences(lines);
  assert.ok(actions.length > 0, "expected action references");
  for (const action of actions) if (!action.startsWith("./")) assert.match(action, /^[^@\s]+@[a-f0-9]{40}$/);
}

test("OpenCode agents use current permission keys, variant, and separated roles", async () => {
  const files = ["orchestrator", "developer", "reviewer"];
  for (const name of files) {
    const text = await readFile(new URL(`components/agents/${name}.md.tmpl`, root), "utf8");
    assert.match(text, /^---\n[\s\S]*model: "\{\{MODEL_[A-Z]+\}\}"[\s\S]*variant: \{\{VARIANT_[A-Z]+\}\}/);
    assert.match(text, /external_directory: deny/);
    assert.doesNotMatch(text, /^  (?:reasoning|write|delegate|git_destructive|secrets):/m);
  }
  const developer = await readFile(new URL("components/agents/developer.md.tmpl", root), "utf8");
  assert.match(developer, /read:\n(?:(?!\n  [a-z_]+:)[\s\S])*    "\*": allow\n(?:(?!\n  [a-z_]+:)[\s\S])*    "\.git\/\*\*": deny/);
  assert.match(developer, /edit:\n    "\*": allow[\s\S]*"\.git\/\*\*": deny/);
  assert.match(developer, /bash:\n    "\*": deny[\s\S]*"npm run check": allow/);
  assert.match(developer, /trusted workflow writer[\s\S]*outer sandbox/i);
  assert.doesNotMatch(developer, /"git diff\*"|"git log\*"/);
  assert.match(developer, /task: deny/);
  const orchestrator = await readFile(new URL("components/agents/orchestrator.md.tmpl", root), "utf8");
  assert.match(orchestrator, /mode: primary/);
  assert.match(orchestrator, /task:\n    "\*": deny\n    developer: allow\n    reviewer: allow/);
  for (const name of ["orchestrator", "reviewer"]) {
    const text = await readFile(new URL(`components/agents/${name}.md.tmpl`, root), "utf8");
    assert.match(text, /edit: deny/);
    assert.match(text, /bash: deny/);
    if (name === "reviewer") assert.match(text, /task: deny/);
  }
});

test("OpenCode agent permission maps deny .env-family files", async () => {
  const envDenyEntries = ["*.env", "**/*.env", "*.env.*", "**/*.env.*"];
  const permissionMap = (text: string, name: "read" | "edit") => {
    const match = text.match(new RegExp(`^  ${name}:\\n((?:    [^\\n]+\\n)+)`, "m"));
    assert.ok(match, `expected ${name} permission map`);
    return match[1];
  };

  for (const role of ["orchestrator", "developer", "reviewer"]) {
    const text = await readFile(new URL(`components/agents/${role}.md.tmpl`, root), "utf8");
    const read = permissionMap(text, "read");
    for (const entry of envDenyEntries) assert.match(read, new RegExp(`^    "${entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}": deny$`, "m"));
  }

  const developer = await readFile(new URL("components/agents/developer.md.tmpl", root), "utf8");
  const edit = permissionMap(developer, "edit");
  for (const entry of envDenyEntries) assert.match(edit, new RegExp(`^    "${entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}": deny$`, "m"));
});

test("native visual TDD tracking is limited to the developer child session", async () => {
  const developer = await readFile(new URL("components/agents/developer.md.tmpl", root), "utf8");
  const orchestrator = await readFile(new URL("components/agents/orchestrator.md.tmpl", root), "utf8");
  const reviewer = await readFile(new URL("components/agents/reviewer.md.tmpl", root), "utf8");
  const skill = await readFile(new URL("components/skills/tdd-evidence/SKILL.md", root), "utf8");
  const workflow = await readFile(new URL("docs/workflow.md", root), "utf8");

  assert.match(developer, /^  todowrite: allow$/m);
  assert.equal((developer.match(/^  todowrite: allow$/gm) ?? []).length, 1);
  assert.doesNotMatch(orchestrator, /^  todowrite:/m);
  assert.doesNotMatch(reviewer, /^  todowrite:/m);
  assert.match(developer, /applicable observable behavior work with a useful automated seam, load and follow `tdd-evidence`/i);

  const labels = ["🔴 RED — <focused behavior>", "🟢 GREEN — <minimum behavior>", "🔵 REFACTOR — preserve behavior", "✅ GATES — project verification"];
  const todoBlock = skill.match(/exactly these four ordered items:\n\n((?:\d+\. `[^`\n]+`\n)+)\nUse only/);
  assert.ok(todoBlock, "expected a numbered todo block before the status contract");
  const todoItems = todoBlock[1].trim().split("\n");
  assert.deepEqual(todoItems, labels.map((label, index) => `${index + 1}. \`${label}\``));
  assert.ok(todoItems.every(item => !/REVIEW/.test(item)), "the actual todo block has no REVIEW item");
  const statusClause = skill.match(/Use only ((?:`[^`]+`(?:, |, or )?)+) statuses/);
  assert.ok(statusClause, "expected an explicit allowed-status clause");
  assert.deepEqual([...statusClause[1].matchAll(/`([^`]+)`/g)].map(match => match[1]), ["pending", "in_progress", "completed"]);
  const lifecycle = skill.match(/Use only `pending`, `in_progress`, or `completed` statuses\. ([\s\S]*?) Do not fabricate RED/);
  assert.ok(lifecycle, "expected the complete tracker lifecycle contract");
  assert.equal(
    lifecycle[1],
    "Exactly one item is `in_progress` if and only if unfinished tracker work remains. After GATES completes, all four items are `completed` and zero are `in_progress`. Complete RED only after observing a meaningful expected focused failure; complete GREEN only after the focused test passes; complete REFACTOR only after behavior remains green; complete GATES only after required checks pass.",
  );
  assert.match(skill, /RED.*meaningful expected focused failure/i);
  assert.match(skill, /GREEN.*focused test passes/i);
  assert.match(skill, /REFACTOR.*behavior remains green/i);
  assert.match(skill, /GATES.*required checks pass/i);
  assert.match(skill, /Do not fabricate RED.*docs\/config-only.*useful automated seam/i);
  assert.match(skill, /must not include raw test output, prompts, secrets, credentials, or full commands/i);
  assert.match(skill, /Exact command, exit\/result, and concise evidence belong in the final report/i);
  assert.match(workflow, /developer child session/i);
  assert.match(workflow, /developer child session/i);
  assert.match(workflow, /final report remains evidence/i);
});

test("OpenCode conformance ADR records the Phase 0 contract", async () => {
  const adr = await readFile(new URL("docs/architecture/opencode-conformance.md", root), "utf8");
  assert.match(adr, /\.opencode\/agents\//);
  assert.match(adr, /\.opencode\/skills\//);
  assert.match(adr, /\.opencode\/commands\//);
  assert.match(adr, /declarative.*plugin.*optional|plugin.*optional.*declarative/is);
  assert.match(adr, /native command files map to.*oek-plan.*oek-review/is);
  assert.match(adr, /project scope writes canonical/is);
  assert.match(adr, /explicit root/i);
  assert.match(adr, /canonical installer contract/i);
  assert.match(adr, /OEK is OpenCode-only/i);
});

test("portable role guidance uses direct-access instructions and declares workflow guardrails", async () => {
  for (const name of ["developer", "orchestrator", "reviewer"]) {
    const text = await readFile(new URL(`kit/roles/${name}.md`, root), "utf8");
    assert.doesNotMatch(text, /\bnever\s+(reads?|writes?|accesses|performs?)/i);
    assert.match(text, /do not directly/i);
    assert.match(text, /(access secrets|mutate Git)/i);
    assert.match(text, /workflow guardrails, not a sandbox.*malicious.*compromised/i);
  }
});

test("CI whitespace gate selects a nonempty event-specific range", async () => {
  const workflow = await readFile(new URL(".github/workflows/ci.yml", root), "utf8");
  assert.doesNotMatch(
    workflow,
    /uses: actions\/setup-node@v\d+\n\s+with:\s*\{[^\n]*\$\{\{[^\n]*\}\}[^\n]*\}/,
  );
  assert.match(workflow, /if \[\[ "\$\{\{ github\.event_name \}\}" == "push" \]\]/);
  assert.match(workflow, /github\.event\.before/);
  assert.match(workflow, /github\.event\.pull_request\.base\.sha/);
  assert.match(workflow, /git hash-object -w -t tree \/dev\/null/);
  assert.match(workflow, /git diff --check "\$BASE" "\$HEAD"/);
});

test("CI pins GitHub Actions v7 to immutable revisions", async () => {
  const workflow = await readFile(new URL(".github/workflows/ci.yml", root), "utf8");
  assert.match(workflow, /^[ \t]*-[ \t]+uses[ \t]*:[ \t]*actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1[ \t]+#[ \t]*v7$/m);
  assert.match(workflow, /^[ \t]*-[ \t]+uses[ \t]*:[ \t]*actions\/setup-node@820762786026740c76f36085b0efc47a31fe5020[ \t]+#[ \t]*v7$/m);
});

test("CI verifies the pinned Gitleaks artifact before installation and readiness", async () => {
  const workflow = await readFile(new URL(".github/workflows/ci.yml", root), "utf8");
  const lines = trimmedLines(workflow);
  const archive = "ARCHIVE=\"$RUNNER_TEMP/gitleaks_8.30.1_linux_x64.tar.gz\"";
  const extractDirectory = "EXTRACT_DIR=\"$RUNNER_TEMP/gitleaks-extract\"";
  const installDirectory = "INSTALL_DIR=\"$RUNNER_TEMP/gitleaks-bin\"";
  const curl = "curl --fail --location --silent --show-error --output \"$ARCHIVE\" https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz";
  const checksum = "printf '%s  %s\\n' 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb \"$ARCHIVE\" | sha256sum --check -";
  const createExtractDirectory = "mkdir -p \"$EXTRACT_DIR\"";
  const extract = "tar -xzf \"$ARCHIVE\" -C \"$EXTRACT_DIR\" gitleaks";
  const createInstallDirectory = "mkdir -p \"$INSTALL_DIR\"";
  const install = "install -m 0755 \"$EXTRACT_DIR/gitleaks\" \"$INSTALL_DIR/gitleaks\"";
  const path = "printf '%s\\n' \"$INSTALL_DIR\" >> \"$GITHUB_PATH\"";
  const readiness = "- run: npm run check:public-readiness";
  assert.match(workflow, /set -euo pipefail/);
  assert.ok(lines.includes(archive), "Gitleaks archive must be downloaded under $RUNNER_TEMP");
  assert.ok(lines.includes(extractDirectory), "Gitleaks extraction must use a dedicated $RUNNER_TEMP directory");
  assert.ok(lines.includes(installDirectory), "Gitleaks installation must use a temporary directory");
  assert.deepEqual(lines.filter(line => line.startsWith("curl ")), [curl]);
  assert.deepEqual(lines.filter(line => line.startsWith("printf '%s  %s\\n'")), [checksum]);
  assert.deepEqual(lines.filter(line => line.startsWith("mkdir -p \"$EXTRACT_DIR\"")), [createExtractDirectory]);
  assert.deepEqual(lines.filter(line => line.startsWith("tar -xzf \"$ARCHIVE\"")), [extract]);
  assert.deepEqual(lines.filter(line => line.startsWith("mkdir -p \"$INSTALL_DIR\"")), [createInstallDirectory]);
  assert.deepEqual(lines.filter(line => line.startsWith("install -m 0755 \"$EXTRACT_DIR/gitleaks\"")), [install]);
  assert.deepEqual(lines.filter(line => line.includes("$GITHUB_PATH")), [path]);
  assert.doesNotMatch(workflow, /\/usr\/local\/bin/);
  assert.doesNotMatch(workflow, /--output gitleaks_8\.30\.1_linux_x64\.tar\.gz/);
  assert.doesNotMatch(workflow, /tar -xzf gitleaks_8\.30\.1_linux_x64\.tar\.gz/);
  const downloadIndex = lines.indexOf(curl);
  const checksumIndex = lines.indexOf(checksum);
  const extractIndex = lines.indexOf(extract);
  const installIndex = lines.indexOf(install);
  const pathIndex = lines.indexOf(path);
  const readinessIndex = lines.indexOf(readiness);
  assert.ok(downloadIndex < checksumIndex && checksumIndex < extractIndex && extractIndex < installIndex && installIndex < pathIndex && pathIndex < readinessIndex, "Gitleaks download, verification, installation, PATH, and readiness must be ordered");
});

test("CI pins every non-local action to an immutable SHA", async () => {
  const workflow = await readFile(new URL(".github/workflows/ci.yml", root), "utf8");
  assertImmutableActionReferences(trimmedLines(workflow));
  assert.throws(() => assertImmutableActionReferences(["uses: actions/checkout@v7"]));
  assert.throws(() => assertImmutableActionReferences(["- uses: actions/checkout@3D3C42E5AAC5BA805825DA76410C181273BA90B1"]));
  assert.doesNotThrow(() => assertImmutableActionReferences(["uses: ./local-action"]));
});

test("CI triggers run push and pull request workflows only for main", async () => {
  const workflow = await readFile(new URL(".github/workflows/ci.yml", root), "utf8");
  assert.match(
    workflow,
    /^on:\n  push:\n    branches:\n      - main\n  pull_request:\n    branches:\n      - main\njobs:/m,
  );
});

test("built package entrypoint has a runnable Node shebang and executable mode", async () => {
  const entrypoint = new URL("../index.js", import.meta.url);
  assert.match(await readFile(entrypoint, "utf8"), /^#!\/usr\/bin\/env node\n/);
  assert.ok((await stat(entrypoint)).mode & 0o111);
});

test("role defaults use the hardened model split", () => {
  assert.deepEqual(defaults, {
    orchestrator: "openai/gpt-5.6-sol",
    developer: "openai/gpt-5.6-terra",
    reviewer: "openai/gpt-5.6-sol",
  });
});
test("agent model rendering fails closed", () => { assert.equal(renderAgentTemplate("{{MODEL_DEVELOPER}}{{VARIANT_DEVELOPER}}", "developer", "test/model", "high"), "test/modelhigh"); assert.throws(() => renderAgentTemplate("{{MODEL_OTHER}}{{VARIANT_DEVELOPER}}", "developer", "test/model", "high")); assert.throws(() => renderAgentTemplate("{{MODEL_DEVELOPER}}{{MODEL_DEVELOPER}}", "developer", "test/model", "high")); });

test("agent templates require one role-specific variant placeholder and render variants safely", async () => {
  const semantics = await import("../runtime/template-semantics.mjs") as typeof import("../runtime/template-semantics.mjs") & { variantDefaults?: Record<string, string>; validVariant?: (value: string) => boolean };
  const render = renderAgentTemplate as unknown as (template: string, role: "orchestrator" | "developer" | "reviewer", model: string, variant: string) => string;
  assert.deepEqual(semantics.variantDefaults, { orchestrator: "high", developer: "high", reviewer: "high" });
  assert.equal(semantics.validVariant?.("provider.custom-variant_2"), true);
  assert.equal(semantics.validVariant?.(""), false);
  assert.equal(semantics.validVariant?.("bad\nvalue"), false);
  assert.equal(semantics.validVariant?.("{{VARIANT_DEVELOPER}}"), false);
  for (const role of ["orchestrator", "developer", "reviewer"] as const) {
    const text = await readFile(new URL(`components/agents/${role}.md.tmpl`, root), "utf8");
    assert.equal((text.match(new RegExp(`\\{\\{MODEL_${role.toUpperCase()}\\}\\}`, "g")) ?? []).length, 1);
    assert.equal((text.match(new RegExp(`\\{\\{VARIANT_${role.toUpperCase()}\\}\\}`, "g")) ?? []).length, 1);
    assert.equal(render(text, role, defaults[role], "high"), text.replace(`{{MODEL_${role.toUpperCase()}}}`, defaults[role]).replace(`{{VARIANT_${role.toUpperCase()}}}`, "high"));
  }
  for (const template of ["{{MODEL_DEVELOPER}}", "{{MODEL_DEVELOPER}}{{VARIANT_OTHER}}", "{{MODEL_OTHER}}{{VARIANT_DEVELOPER}}", "{{MODEL_DEVELOPER}}{{VARIANT_DEVELOPER}}{{VARIANT_DEVELOPER}}", "{{MODEL_DEVELOPER}}{{VARIANT_DEVELOPER}}{{MODEL_OTHER}}", "{{MODEL_DEVELOPER}}{{VARIANT_DEVELOPER}}{{UNKNOWN}}"])
    assert.throws(() => render(template, "developer", "test/model", "high"));
});
