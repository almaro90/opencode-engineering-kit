import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { access, chmod, lstat, link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

const run = promisify(execFile);
const repository = process.cwd();
const prepare = join(repository, "scripts", "dogfood", "prepare.mjs");
const discover = join(repository, "scripts", "dogfood", "discover.mjs");

test("prepare creates a deterministic, clean local fixture and rejects unsafe roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-dogfood-"));
  const linkParent = await mkdtemp(join(tmpdir(), "oek-dogfood-link-"));
  const linkedRoot = join(linkParent, "root");
  try {
    await run(process.execPath, [prepare, "--root", root]);
    assert.deepEqual((await readdir(root)).sort(), [".git", "TASK.md", "package-lock.json", "package.json", "src", "test.mjs", "tsconfig.json"]);
    const remote = await run("git", ["-C", root, "remote"]);
    assert.equal(remote.stdout, "");
    const status = await run("git", ["-C", root, "status", "--porcelain"]);
    assert.equal(status.stdout, "");
    await assert.rejects(run(process.execPath, [prepare, "--root", root]), /must be empty/);
    await symlink(root, linkedRoot);
    await assert.rejects(run(process.execPath, [prepare, "--root", linkedRoot]), /symlink/i);
    await assert.rejects(run(process.execPath, [prepare, "--root", dirname(tmpdir())]), /temporary directory/i);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(linkParent, { recursive: true, force: true });
  }
});

test("snapshotRoot accepts exact aggregate budgets and records stable file identities", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-snapshot-"));
  const harness = await import(prepare);
  try {
    for (let index = 0; index < 9_999; index++) await writeFile(join(root, `entry-${index}`), "");
    const exactEntries = await harness.snapshotRoot(root);
    assert.equal(exactEntries.length, 10_000);
    for (const entry of exactEntries) {
      assert.deepEqual(Object.keys(entry).sort(), ["ctimeMs", "dev", "hash", "ino", "mode", "mtimeMs", "name", "size", "type"], "every snapshot entry has a complete stable identity");
    }
    await writeFile(join(root, "one-more"), "");
    await assert.rejects(harness.snapshotRoot(root), /entry budget/i);
    await rm(join(root, "one-more"));
    for (let index = 0; index < 9_999; index++) await rm(join(root, `entry-${index}`));
    await writeFile(join(root, "eight-mebibytes"), "x".repeat(8 * 1024 * 1024));
    await harness.snapshotRoot(root);
    await writeFile(join(root, "one-byte-more"), "x");
    await assert.rejects(harness.snapshotRoot(root), /byte budget/i);
    await rm(join(root, "one-byte-more"));
    const before = await harness.snapshotRoot(root);
    await chmod(join(root, "eight-mebibytes"), 0o600);
    assert.notDeepEqual(await harness.snapshotRoot(root), before);
    await symlink("eight-mebibytes", join(root, "link"));
    await assert.rejects(harness.snapshotRoot(root), /symlink/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("snapshotRoot retains Git inode identities while read-only Git remains stable", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-snapshot-git-")); const harness = await import(prepare);
  try {
    await run(process.execPath, [prepare, "--root", root]);
    const before = await harness.snapshotRoot(root);
    await run("git", ["-C", root, "status", "--porcelain"], { env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    assert.deepEqual(await harness.snapshotRoot(root), before, "read-only Git has no snapshot-visible mutation");
    const head = join(root, ".git", "HEAD"), bytes = await readFile(head); await writeFile(`${head}.replacement`, bytes); await rename(`${head}.replacement`, head);
    const after = await harness.snapshotRoot(root);
    assert.notDeepEqual(after, before, "a same-byte .git file inode replacement is detected");
    await rename(join(root, ".git"), join(root, ".git-original")); await mkdir(join(root, ".git"));
    assert.notDeepEqual(await harness.snapshotRoot(root), after, "a .git directory inode replacement is detected");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("owned archive parser rejects hostile tar bytes without creating a destination", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-archive-")); const destination = join(root, "out");
  const header = Buffer.alloc(512); Buffer.from("../escape").copy(header); Buffer.from("00000000001\0").copy(header, 124); header[156] = "0".charCodeAt(0);
  try {
    const harness = await import(prepare);
    await writeFile(join(root, "traversal.tgz"), gzipSync(Buffer.concat([header, Buffer.alloc(1024)])));
    await assert.rejects(harness.unpackPackage(join(root, "traversal.tgz"), destination), /Unsafe package archive/);
    await assert.rejects(access(destination), "rejected archive leaves no parser-created destination");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("prepare installs a locally packed kit through its public project-scope CLI with the canonical nine-artifact manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-dogfood-pack-"));
  try {
    await run(process.execPath, [prepare, "--root", root, "--kit-root", repository, "--install"]);
    const artifacts = [
      ".opencode/agents/orchestrator.md",
      ".opencode/agents/developer.md",
      ".opencode/agents/reviewer.md",
      ".opencode/commands/oek-plan.md",
      ".opencode/commands/oek-review.md",
      ".opencode/skills/delivery-gates/SKILL.md",
      ".opencode/skills/independent-review/SKILL.md",
      ".opencode/skills/repository-discovery/SKILL.md",
      ".opencode/skills/tdd-evidence/SKILL.md",
    ];
    for (const path of artifacts) await access(join(root, path));
    assert.equal((await readdir(root)).includes(".dogfood-kit"), false, "the packed CLI must not leave unpacked package material in the fixture");
    const manifest = JSON.parse(await readFile(join(root, ".opencode-engineering-kit-manifest.json"), "utf8"));
    assert.deepEqual(Object.keys(manifest), ["version", "scope", "bundle", "registrySchemaVersion", "kitVersion", "opencodeCompatibility", "components", "files"]);
    assert.equal(manifest.version, 2);
    assert.equal(manifest.scope, "project");
    assert.equal(manifest.bundle, "core");
    assert.deepEqual(Object.keys(manifest.files), [...artifacts].sort());
    assert.deepEqual(manifest.components.map((component: { name: string }) => component.name), [...manifest.components.map((component: { name: string }) => component.name)].sort());
    const inspected = await run(process.execPath, [join(repository, "dist", "index.js"), "inspect", "--root", root, "--json"]);
    assert.deepEqual(JSON.parse(inspected.stdout), {
      installed: true,
      files: [
        ".opencode/agents/developer.md", ".opencode/agents/orchestrator.md", ".opencode/agents/reviewer.md",
        ".opencode/commands/oek-plan.md", ".opencode/commands/oek-review.md",
        ".opencode/skills/delivery-gates/SKILL.md", ".opencode/skills/independent-review/SKILL.md",
        ".opencode/skills/repository-discovery/SKILL.md", ".opencode/skills/tdd-evidence/SKILL.md",
      ],
      scope: "project",
    });
    const doctor = await run(process.execPath, [join(repository, "dist", "index.js"), "doctor", "--root", root, "--json", "--opencode-version", "1.18.0"]);
    assert.equal(JSON.parse(doctor.stdout).status, "healthy");
    assert.equal((await run("git", ["-C", root, "status", "--porcelain"])).stdout, "", "the verified install is the fixture baseline and only evidence is ignored");
    await writeFile(join(root, ".dogfood-evidence", "user-note"), "visible only through the explicit evidence exclusion");
    await writeFile(join(root, "unrelated-user-file"), "must remain visible");
    assert.equal((await run("git", ["-C", root, "status", "--porcelain"])).stdout, "?? unrelated-user-file\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("fixture test runner uses an owned temporary build without changing the complete root snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-dogfood-fixture-gate-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-dogfood-fixture-tsc-"));
  let moved = "";
  try {
    await run(process.execPath, [prepare, "--root", root]);
    const harness = await import(prepare); const before = await harness.snapshotRoot(root);
    await run(process.execPath, [join(root, "test.mjs"), "--tsc", join(repository, "node_modules", "typescript", "bin", "tsc")], { cwd: root });
    assert.deepEqual(await harness.snapshotRoot(root), before, "the successful gate leaves the complete root snapshot unchanged");
    const fake = join(fakeDirectory, "tsc.mjs");
    const observed = join(fakeDirectory, "build-path");
    await writeFile(fake, `import { writeFileSync } from "node:fs"; writeFileSync(process.env.OEK_DOGFOOD_BUILD_OBSERVATION, process.argv[process.argv.indexOf("--outDir") + 1]); process.exitCode = 1;`);
    await assert.rejects(run(process.execPath, [join(root, "test.mjs"), "--tsc", fake], { cwd: root, env: { ...process.env, OEK_DOGFOOD_BUILD_OBSERVATION: observed } }), "the injected compiler failure rejects the gate");
    const build = await readFile(observed, "utf8");
    assert.equal(dirname(build), tmpdir(), "the failure reports a build directory directly under the OS temporary directory");
    assert.equal(build.startsWith(join(tmpdir(), "oek-dogfood-build-")), true, "the build directory uses the fixed safe prefix");
    await assert.rejects(access(build), "the owned temporary build is removed after compiler failure");
    assert.deepEqual(await harness.snapshotRoot(root), before, "the failed gate also leaves the complete root snapshot unchanged");
    const replacementObserved = join(fakeDirectory, "replacement-build-paths");
    await writeFile(fake, `import { mkdirSync, renameSync, writeFileSync } from "node:fs"; import { join } from "node:path"; const build = process.argv[process.argv.indexOf("--outDir") + 1], moved = build + "-moved"; renameSync(build, moved); mkdirSync(build); writeFileSync(join(build, "replacement"), "preserve"); writeFileSync(process.env.OEK_DOGFOOD_BUILD_OBSERVATION, JSON.stringify({ build, moved })); process.exitCode = 1;`);
    await assert.rejects(run(process.execPath, [join(root, "test.mjs"), "--tsc", fake], { cwd: root, env: { ...process.env, OEK_DOGFOOD_BUILD_OBSERVATION: replacementObserved } }));
    const replacement = JSON.parse(await readFile(replacementObserved, "utf8")) as { build: string; moved: string };
    moved = replacement.moved;
    assert.equal(await readFile(join(replacement.build, "replacement"), "utf8"), "preserve", "cleanup never deletes a replacement build pathname");
    await access(moved);
    await rm(replacement.build, { recursive: true, force: true });
  } finally { await rm(moved, { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("external discovery calls only documented allowlisted paths and emits private fixed-schema output", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-discovery-"));
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? ""); response.setHeader("content-type", "application/json");
    const agent = (name: string, mode: string, permission: Array<{ permission: string; pattern: string; action: string }>) => ({ name, mode, permission });
    const sensitive = [".env", "**/.env", "*.env", "**/*.env", "*.env.*", "**/*.env.*", "**/*secret*", "**/*credential*", "**/*auth*"];
    const read = [{ permission: "read", pattern: "*", action: "allow" }, ...sensitive.map(pattern => ({ permission: "read", pattern, action: "deny" }))];
    const developerRead = [{ permission: "read", pattern: "*", action: "allow" }, ...[".git/**", ...sensitive].map(pattern => ({ permission: "read", pattern, action: "deny" }))];
    const edit = [{ permission: "edit", pattern: "*", action: "allow" }, ...[".git/**", ...sensitive].map(pattern => ({ permission: "edit", pattern, action: "deny" }))];
    const payload = request.url === "/global/health" ? { healthy: true, secret: "PRIVATE" } : request.url === "/agent" ? [
       agent("orchestrator", "primary", [...read, { permission: "edit", pattern: "*", action: "deny" }, { permission: "task", pattern: "*", action: "deny" }, { permission: "task", pattern: "developer", action: "allow" }, { permission: "task", pattern: "reviewer", action: "allow" }, { permission: "bash", pattern: "*", action: "deny" }, { permission: "external_directory", pattern: "*", action: "deny" }]),
       agent("developer", "subagent", [...developerRead, ...edit, { permission: "task", pattern: "*", action: "deny" }, { permission: "todowrite", pattern: "*", action: "allow" }, { permission: "bash", pattern: "*", action: "deny" }, ...["git status --short", "npm ci", "npm test", "npm run typecheck", "npm run check", "npm run lint", "npm run build", "npm audit --audit-level=high", "npm pack --dry-run", "git diff --check", "npm run smoke"].map(pattern => ({ permission: "bash", pattern, action: "allow" })), { permission: "external_directory", pattern: "*", action: "deny" }]),
       agent("reviewer", "subagent", [...read, { permission: "edit", pattern: "*", action: "deny" }, { permission: "task", pattern: "*", action: "deny" }, { permission: "bash", pattern: "*", action: "deny" }, { permission: "external_directory", pattern: "*", action: "deny" }]),
    ] : request.url === "/command" ? [{ name: "oek-plan", agent: "orchestrator" }, { name: "oek-review", agent: "reviewer" }] : undefined;
    if (!payload) { response.statusCode = 404; } response.end(JSON.stringify(payload));
  });
  try {
    await run(process.execPath, [prepare, "--root", root, "--kit-root", repository, "--install"]);
    await new Promise<void>(resolvePromise => server.listen(0, "127.0.0.1", resolvePromise));
    const port = (server.address() as { port: number }).port;
    const result = await run(process.execPath, [discover, "--root", root, "--url", `http://127.0.0.1:${port}`]);
    assert.deepEqual(paths.sort(), ["/agent", "/command", "/global/health"]);
    assert.deepEqual(JSON.parse(result.stdout), { schemaVersion: 1, status: "healthy", health: "healthy", agents: ["orchestrator", "developer", "reviewer"], commands: ["oek-plan", "oek-review"], skills: "installed-manifest-dependencies" });
    assert.doesNotMatch(result.stdout, /PRIVATE|\/tmp|permission/i);
  } finally { await new Promise<void>(resolvePromise => server.close(() => resolvePromise())); await rm(root, { recursive: true, force: true }); }
});

test("discovery permission policy is an exact role-specific normalized contract", async () => {
  const harness = await import(discover);
  const rule = (permission: string, pattern: string, action: string) => ({ permission, pattern, action });
  const sensitive = [".env", "**/.env", "*.env", "**/*.env", "*.env.*", "**/*.env.*", "**/*secret*", "**/*credential*", "**/*auth*"];
  const read = (git = false) => [rule("read", "*", "allow"), ...(git ? [".git/**"] : []), ...sensitive].map(pattern => typeof pattern === "string" ? rule("read", pattern, "deny") : pattern);
  const edit = [rule("edit", "*", "allow"), ...[".git/**", ...sensitive].map(pattern => rule("edit", pattern, "deny"))];
  const safe = ["git status --short", "npm ci", "npm test", "npm run typecheck", "npm run check", "npm run lint", "npm run build", "npm audit --audit-level=high", "npm pack --dry-run", "git diff --check", "npm run smoke"];
  const policy = () => new Map([
    ["orchestrator", { mode: "primary", permission: [...read(), rule("edit", "*", "deny"), rule("task", "*", "deny"), rule("task", "developer", "allow"), rule("task", "reviewer", "allow"), rule("bash", "*", "deny"), rule("external_directory", "*", "deny")] }],
    ["developer", { mode: "subagent", permission: [...read(true), ...edit, rule("task", "*", "deny"), rule("todowrite", "*", "allow"), rule("bash", "*", "deny"), ...safe.map(pattern => rule("bash", pattern, "allow")), rule("external_directory", "*", "deny")] }],
    ["reviewer", { mode: "subagent", permission: [...read(), rule("edit", "*", "deny"), rule("task", "*", "deny"), rule("bash", "*", "deny"), rule("external_directory", "*", "deny")] }],
  ]);
  const mutate = (name: string, fn: (agents: Map<string, { mode: string; permission: Array<{ permission: string; pattern: string; action: string }> }>) => void) => ({ name, fn });
  const cases = [
    mutate("missing git", agents => agents.get("developer")!.permission.splice(1, 1)),
    mutate("extra git", agents => agents.get("reviewer")!.permission.splice(1, 0, rule("read", ".git/**", "deny"))),
    mutate("reordered git", agents => { const rules = agents.get("developer")!.permission; [rules[1], rules[2]] = [rules[2], rules[1]]; }),
    mutate("unknown permission", agents => agents.get("developer")!.permission[0].permission = "write"),
    mutate("unknown action", agents => agents.get("developer")!.permission[0].action = "audit"),
    mutate("sensitive ask", agents => agents.get("developer")!.permission[2].action = "ask"),
    mutate("duplicate override", agents => agents.get("developer")!.permission.splice(2, 0, rule("read", ".git/**", "allow"))),
    mutate("external allow", agents => agents.get("reviewer")!.permission.at(-1)!.action = "allow"),
    mutate("external ask", agents => agents.get("reviewer")!.permission.at(-1)!.action = "ask"),
    mutate("extra bash", agents => agents.get("developer")!.permission.splice(-1, 0, rule("bash", "git diff", "allow"))),
    mutate("orchestrator todowrite expansion", agents => agents.get("orchestrator")!.permission.splice(-1, 0, rule("todowrite", "*", "allow"))),
    mutate("reviewer todowrite expansion", agents => agents.get("reviewer")!.permission.splice(-1, 0, rule("todowrite", "*", "allow"))),
    mutate("missing wildcard deny", agents => agents.get("developer")!.permission.splice(14, 1)),
    mutate("task wildcard bypass", agents => agents.get("orchestrator")!.permission.splice(8, 0, rule("task", "*", "allow"))),
    mutate("edit write alias", agents => agents.get("developer")!.permission[7].permission = "write"),
  ];
  assert.doesNotThrow(() => harness.permissions(policy()), "known-good actual shipped policy passes");
  for (const { name, fn } of cases) { const agents = policy(); fn(agents); assert.throws(() => harness.permissions(agents), /rejected/, name); }
});

test("discovery fails closed for unsafe URLs, hostile responses, and root mutations", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-discovery-hostile-"));
  let mode = "redirect";
  const server = createServer(async (_request, response) => {
    if (mode === "timeout") return;
    if (mode === "redirect") { response.statusCode = 302; response.setHeader("location", "http://evil.invalid"); response.end(); return; }
    if (mode === "content") { response.setHeader("content-type", "text/plain"); response.end("not-json"); return; }
    if (mode === "oversize") { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ healthy: true, padding: "x".repeat(70_000) })); return; }
    if (mode === "mutate") { if (_request.url === "/global/health") await writeFile(join(root, "unexpected"), "x"); response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ healthy: true })); return; }
    response.setHeader("content-type", "application/json"); response.end("{");
  });
  try {
    await run(process.execPath, [prepare, "--root", root, "--kit-root", repository, "--install"]);
    await new Promise<void>(resolvePromise => server.listen(0, "127.0.0.1", resolvePromise)); const port = (server.address() as { port: number }).port;
    for (const current of ["redirect", "content", "oversize", "malformed", "timeout", "mutate"]) {
      mode = current;
      await assert.rejects(run(process.execPath, [discover, "--root", root, "--url", `http://127.0.0.1:${port}`]));
      if (current === "mutate") await rm(join(root, "unexpected"));
    }
    await assert.rejects(run(process.execPath, [discover, "--root", root, "--url", "http://localhost:1"]));
  } finally { await new Promise<void>(resolvePromise => server.close(() => resolvePromise())); await rm(root, { recursive: true, force: true }); }
});

test("discovery settles every peer before returning a failed result", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-discovery-settlement-")); const closed = new Set<string>();
  const server = createServer((request, response) => {
    const path = request.url ?? ""; response.on("close", () => closed.add(path));
    if (path === "/global/health") { response.setHeader("content-type", "text/plain"); response.end("rejected"); return; }
    setTimeout(async () => { if (!response.destroyed) await writeFile(join(root, "late-peer-mutation"), "x"); response.setHeader("content-type", "application/json"); response.end("{}"); }, 100);
  });
  try {
    await run(process.execPath, [prepare, "--root", root, "--kit-root", repository, "--install"]);
    await new Promise<void>(resolvePromise => server.listen(0, "127.0.0.1", resolvePromise)); const port = (server.address() as { port: number }).port;
    const harness = await import(discover);
    await assert.rejects(harness.discover(root, `http://127.0.0.1:${port}`, { overallTimeoutMs: 1_000 }));
    assert.deepEqual([...closed].sort(), ["/agent", "/command", "/global/health"], "all response close callbacks occur before discovery settles");
    await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
    await assert.rejects(access(join(root, "late-peer-mutation")), "an aborted late peer cannot mutate the root after return");
  } finally { await new Promise<void>(resolvePromise => server.close(() => resolvePromise())); await rm(root, { recursive: true, force: true }); }
});

test("discovery aborts hanging peers immediately when an endpoint schema is invalid", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-discovery-immediate-abort-")); const closed = new Set<string>();
  const server = createServer((request, response) => {
    const path = request.url ?? ""; response.on("close", () => closed.add(path));
    if (path === "/global/health") { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ healthy: false })); return; }
    response.setHeader("content-type", "application/json");
  });
  try {
    await run(process.execPath, [prepare, "--root", root, "--kit-root", repository, "--install"]);
    await new Promise<void>(resolvePromise => server.listen(0, "127.0.0.1", resolvePromise)); const port = (server.address() as { port: number }).port;
    const harness = await import(discover); const started = Date.now();
    await assert.rejects(harness.discover(root, `http://127.0.0.1:${port}`, { overallTimeoutMs: 8_000 }));
    assert.ok(Date.now() - started < 1_000, "a schema failure aborts well before the overall timeout");
    assert.deepEqual([...closed].sort(), ["/agent", "/command", "/global/health"], "all started peer responses close before rejection");
  } finally { await new Promise<void>(resolvePromise => server.close(() => resolvePromise())); await rm(root, { recursive: true, force: true }); }
});

test("discovery timeout destroys every peer and waits for every response close", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-discovery-timeout-")); const closed = new Set<string>();
  const server = createServer((request, response) => {
    const path = request.url ?? ""; response.on("close", () => closed.add(path));
    setTimeout(async () => { if (!response.destroyed) await writeFile(join(root, "late-timeout-mutation"), path); }, 100);
  });
  try {
    await run(process.execPath, [prepare, "--root", root, "--kit-root", repository, "--install"]);
    await new Promise<void>(resolvePromise => server.listen(0, "127.0.0.1", resolvePromise)); const port = (server.address() as { port: number }).port;
    const harness = await import(discover);
    await assert.rejects(harness.discover(root, `http://127.0.0.1:${port}`, { overallTimeoutMs: 20 }));
    assert.deepEqual([...closed].sort(), ["/agent", "/command", "/global/health"], "timeout settles after every peer response closes");
    await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
    await assert.rejects(access(join(root, "late-timeout-mutation")), "destroyed timeout peers have no post-return activity");
  } finally { await new Promise<void>(resolvePromise => server.close(() => resolvePromise())); await rm(root, { recursive: true, force: true }); }
});

test("outer TDD observer couples routed receipts and preserves the independently observed TDD sequence", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-evidence-")); const evidence = join(root, ".dogfood-evidence", "events.jsonl");
  const observer = join(repository, "scripts", "dogfood", "observe-tdd.mjs");
  const publish = async (command: "oek-plan" | "oek-review", executionId: string) => {
    const receipt = join(root, ".dogfood-evidence", `command-receipt-${command}.json`);
    await mkdir(dirname(receipt), { recursive: true, mode: 0o700 });
    await writeFile(receipt, JSON.stringify({ schemaVersion: 1, status: "unchanged", command, agent: command === "oek-plan" ? "orchestrator" : "reviewer", eventCount: 1, toolEvents: 0, executionId }));
    await chmod(receipt, 0o600);
  };
  const receipt = (command: "oek-plan" | "oek-review") => join(root, ".dogfood-evidence", `command-receipt-${command}.json`);
  const invoke = (phase: string, receiptArgument?: string) => run(process.execPath, [observer, "--root", root, "--evidence", evidence, "--phase", phase, ...(receiptArgument ? ["--receipt", receiptArgument] : [])]);
  try {
    await run(process.execPath, [prepare, "--root", root]);
    await assert.rejects(invoke("plan"), /rejected/);
    await publish("oek-review", "A".repeat(32));
    await assert.rejects(invoke("plan", receipt("oek-review")), /rejected/);
    await publish("oek-plan", "B".repeat(32));
    await assert.rejects(run(process.execPath, [observer, "--root", root, "--evidence", `${root}/.dogfood-evidence/../.dogfood-evidence/events.jsonl`, "--phase", "plan", "--receipt", receipt("oek-plan")]), /rejected/, "lexical evidence aliases are not canonical authority paths");
    await invoke("plan", receipt("oek-plan"));
    await access(receipt("oek-plan"));
    await writeFile(join(root, "src", "slugify.test.ts"), 'import { slugify } from "./slugify.js"; if (slugify("Hello, World!") !== "hello-world") throw new Error("slugify behavioral assertion");\n');
    await invoke("test");
    const red = JSON.parse((await readFile(evidence, "utf8")).trim().split("\n")[2]);
    await writeFile(join(root, "src", "slugify.test.ts"), 'import { slugify } from "./slugify.js"; if (slugify("Hello, World!") !== "hello-world") throw new Error("slugify behavioral assertion changed");\n');
    await assert.rejects(invoke("implementation"), /rejected/);
    assert.equal((await readFile(evidence, "utf8")).trim().split("\n").length, 3, "a rejected phase appends no later record");
    await writeFile(join(root, "src", "slugify.test.ts"), 'import { slugify } from "./slugify.js"; if (slugify("Hello, World!") !== "hello-world") throw new Error("slugify behavioral assertion");\n');
    await writeFile(join(root, "src", "slugify.ts"), 'export function slugify(value: string): string { return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }\n');
    await invoke("implementation");
    const implementation = JSON.parse((await readFile(evidence, "utf8")).trim().split("\n")[3]);
    assert.equal(implementation.testSha256, red.testSha256, "GREEN cryptographically preserves the RED test");
    await writeFile(join(root, "src", "slugify.ts"), 'export function slugify(value: string): string { return value.trim().toLocaleLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }\n');
    await publish("oek-review", "E".repeat(32));
    await assert.rejects(invoke("review", receipt("oek-review")), /rejected/, "a post-GREEN implementation replacement must not be certified");
    assert.equal((await readFile(evidence, "utf8")).trim().split("\n").length, 6, "content rejection appends no later record");
    await writeFile(join(root, "src", "slugify.ts"), 'export function slugify(value: string): string { return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }\n');
    await publish("oek-plan", "C".repeat(32));
    await assert.rejects(invoke("review", receipt("oek-plan")), /rejected/);
    await publish("oek-review", "D".repeat(32));
    await invoke("review", receipt("oek-review"));
    await invoke("gates");
    const records = (await readFile(evidence, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(records.map(record => record.phase), ["plan_observed", "test_added", "red_observed", "implementation", "green_observed", "refactor_skipped", "review_completed", "gates_completed"]);
    assert.deepEqual(records.at(-1).gates, ["fixture_test", "typescript_typecheck", "behavioral_probe"]);
    await writeFile(evidence, "x".repeat(8 * 1024 * 1024 + 1));
    await assert.rejects(invoke("gates"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("command harness accepts routed completion evidence with native argv and a private environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-command-")); const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-command-fake-"));
  const fake = join(fakeDirectory, "opencode"); const observed = join(fakeDirectory, "observed.json"); const command = join(repository, "scripts", "dogfood", "command.mjs");
  try {
    await writeFile(fake, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env })); const event = { type: 'step_finish', agent: 'orchestrator', part: {}, input: '' }; event.input = 'x'.repeat(65536 - Buffer.byteLength(JSON.stringify(event))); process.stdout.write(JSON.stringify(event) + '\\n');\n`);
    await chmod(fake, 0o755);
    const result = await run(process.execPath, [command, "--root", root, "--opencode", fake, "--attach", "http://127.0.0.1:8080", "--command", "oek-plan"]);
    const invocation = JSON.parse(await readFile(observed, "utf8"));
    assert.deepEqual(invocation.argv, ["--pure", "run", "--attach", "http://127.0.0.1:8080", "--dir", root, "--command", "oek-plan", "--format", "json"]);
    assert.equal(invocation.env.HOME.startsWith(root), true);
    assert.deepEqual(Object.keys(invocation.env).sort(), ["HOME", "OPENCODE_CONFIG_DIR", "OPENCODE_DISABLE_AUTOUPDATE", "OPENCODE_DISABLE_CLAUDE_CODE", "OPENCODE_DISABLE_DEFAULT_PLUGINS", "OPENCODE_DISABLE_EXTERNAL_SCANS", "OPENCODE_DISABLE_LSP_DOWNLOAD", "OPENCODE_DISABLE_MODELS_FETCH", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]);
    const state = dirname(invocation.env.HOME);
    assert.deepEqual({ HOME: invocation.env.HOME, XDG_CONFIG_HOME: invocation.env.XDG_CONFIG_HOME, XDG_DATA_HOME: invocation.env.XDG_DATA_HOME, XDG_CACHE_HOME: invocation.env.XDG_CACHE_HOME, OPENCODE_CONFIG_DIR: invocation.env.OPENCODE_CONFIG_DIR }, { HOME: join(state, "home"), XDG_CONFIG_HOME: join(state, "config"), XDG_DATA_HOME: join(state, "data"), XDG_CACHE_HOME: join(state, "cache"), OPENCODE_CONFIG_DIR: join(state, "config", "opencode") });
    for (const key of ["OPENCODE_DISABLE_DEFAULT_PLUGINS", "OPENCODE_DISABLE_MODELS_FETCH", "OPENCODE_DISABLE_AUTOUPDATE", "OPENCODE_DISABLE_CLAUDE_CODE", "OPENCODE_DISABLE_EXTERNAL_SCANS", "OPENCODE_DISABLE_LSP_DOWNLOAD"]) assert.equal(invocation.env[key], "true");
    assert.equal(invocation.env.PATH, undefined); assert.equal(invocation.env.AWS_SECRET_ACCESS_KEY, undefined); assert.equal(invocation.env.OPENAI_API_KEY, undefined);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(output).sort(), ["agent", "command", "eventCount", "executionId", "schemaVersion", "status", "toolEvents"]);
    assert.equal(output.command, "oek-plan"); assert.equal(output.agent, "orchestrator"); assert.equal(output.eventCount, 1); assert.match(output.executionId, /^[A-Za-z0-9_-]+$/);
    const receipt = JSON.parse(await readFile(join(root, ".dogfood-evidence", "command-receipt-oek-plan.json"), "utf8"));
    assert.deepEqual(receipt, output, "the fixed output is the successful routed execution receipt");
    assert.equal((await readdir(root)).some(name => name.startsWith(".dogfood-command-state")), false);
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("command harness fails closed for hostile streams and root mutations", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-command-hostile-")); const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-command-fake-"));
  const command = join(repository, "scripts", "dogfood", "command.mjs");
  const invoke = async (body: string, name = "oek-plan") => {
    const fake = join(fakeDirectory, `${Math.random()}.mjs`);
    await writeFile(fake, `#!${process.execPath}\n${body}`); await chmod(fake, 0o755);
    return run(process.execPath, [command, "--root", root, "--opencode", fake, "--attach", "http://127.0.0.1:8080", "--command", name]);
  };
  try {
    for (const body of [
      "",
      "process.stdout.write('{\\\"type\\\":\\\"text\\\"}\\n');",
      "process.stdout.write('{\\\"type\\\":\\\"step_finish\\\",\\\"agent\\\":\\\"reviewer\\\"}\\n');",
      "process.stdout.write('{\\\"type\\\":\\\"tool_use\\\",\\\"part\\\":{\\\"type\\\":\\\"tool\\\",\\\"tool\\\":\\\"bash\\\",\\\"state\\\":{\\\"status\\\":\\\"completed\\\"}}}\\n');",
      "process.stdout.write('{\\\"type\\\":\\\"error\\\"}\\n');",
      "process.stdout.write('\\n');",
      "process.stdout.write('not json\\n');",
      "process.stdout.write(Buffer.from([0xff, 0x0a]));",
      "process.stdout.write('x'.repeat(65537) + '\\n');",
    ]) await assert.rejects(invoke(body));
    for (const tool of ["bash", "edit", "write", "patch", "apply_patch", "task"]) await assert.rejects(invoke(`process.stdout.write(JSON.stringify({ type: "tool_use", part: { type: "tool", tool: ${JSON.stringify(tool)}, state: { status: "completed" } } }) + "\\n");`));
    for (const status of ["permission-denied", "error", "unknown"]) await assert.rejects(invoke(`process.stdout.write(JSON.stringify({ type: "tool_use", part: { type: "tool", tool: "read", state: { status: ${JSON.stringify(status)} } } }) + "\\n");`));
    await assert.rejects(invoke("process.stdout.write('x'.repeat(8 * 1024 * 1024 + 1));"));
    await assert.rejects(invoke("for (let index = 0; index <= 10000; index++) process.stdout.write('{\\\"type\\\":\\\"step_start\\\",\\\"agent\\\":\\\"orchestrator\\\",\\\"part\\\":{}}\\n');"));
    await assert.rejects(invoke("process.stdout.write('{\\\"type\\\":\\\"step_start\\\",\\\"agent\\\":\\\"orchestrator\\\",\\\"part\\\":{}}\\n'); process.stdout.write('{\\\"type\\\":\\\"step_finish\\\",\\\"agent\\\":\\\"reviewer\\\",\\\"part\\\":{}}\\n');"), /failed|invalid/i, "routing must be attached to completion evidence");
    await assert.rejects(invoke(`import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(root, "unexpected"))}, 'x'); process.stdout.write('{"type":"step_finish","agent":"orchestrator","part":{}}\\n');`));
    assert.equal(await readFile(join(root, "unexpected"), "utf8"), "x", "a tracked or untracked mutation is never cleaned up by the harness");
    await rm(join(root, "unexpected"));
    await assert.rejects(invoke("import { mkdirSync, renameSync } from 'node:fs'; import { dirname, join } from 'node:path'; const state = dirname(process.env.HOME); renameSync(state, state + '-saved'); mkdirSync(state); process.stdout.write('{\\\"type\\\":\\\"step_finish\\\",\\\"agent\\\":\\\"orchestrator\\\",\\\"part\\\":{}}\\n');"));
    assert.equal((await readdir(root)).some(name => name.endsWith("-saved")), true, "a replaced state root is preserved rather than recursively deleted");
    await assert.rejects(invoke("process.stdout.write('{\\\"type\\\":\\\"step_finish\\\",\\\"agent\\\":\\\"orchestrator\\\",\\\"part\\\":{}}\\n'); process.exitCode = 7;"), /failed/i, "a nonzero child exit is never accepted");
    const review = await invoke("process.stdout.write('{\\\"type\\\":\\\"run.completed\\\",\\\"agent\\\":\\\"reviewer\\\"}');", "oek-review");
    assert.equal(JSON.parse(review.stdout).agent, "reviewer", "an unterminated final line is accepted");
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("command harness escalates a term-ignoring fake and bounds an unconfirmed-close seam", async () => {
  // The harness owns its direct child/group best-effort; it is not a same-UID race or daemon-containment sandbox.
  const root = await mkdtemp(join(tmpdir(), "oek-command-lifecycle-")); const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-command-fake-"));
  const command = join(repository, "scripts", "dogfood", "command.mjs"); const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.on('SIGTERM', () => {}); process.stdout.write('\\n'); setInterval(() => {}, 50);\n`); await chmod(fake, 0o755);
    await assert.rejects(run(process.execPath, [command, "--root", root, "--opencode", fake, "--attach", "http://127.0.0.1:8080", "--command", "oek-plan"]));
    const harness = await import(command); const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; kill: () => boolean; pid?: number };
    child.stdout = new EventEmitter(); child.kill = () => true;
    const started = Date.now();
    await assert.rejects(harness.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", { timeoutMs: 1, terminationGraceMs: 1, closeWaitMs: 10, spawnImpl: () => child }), /did not close/);
    assert.ok(Date.now() - started < 500, "an injected child that never confirms close cannot hang the harness");
    const errorChild = new EventEmitter() as EventEmitter & { stdout: EventEmitter; kill: () => boolean; pid?: number };
    errorChild.stdout = new EventEmitter(); errorChild.kill = () => true;
    await assert.rejects(harness.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", { terminationGraceMs: 1, closeWaitMs: 10, spawnImpl: () => { queueMicrotask(() => errorChild.emit("error", new Error("fake spawn error"))); return errorChild; } }), /did not close/);
    await assert.rejects(access(join(root, ".dogfood-evidence", "command-receipt-oek-plan.json")), "failed executions publish no receipt");
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("command receipt publication is atomic and command seams reject invalid options", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-command-receipt-")); const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-command-fake-"));
  const command = join(repository, "scripts", "dogfood", "command.mjs"); const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'step_finish', agent: 'orchestrator', part: {} }) + '\\n');\n`); await chmod(fake, 0o755);
    const harness = await import(command);
    await assert.rejects(harness.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", { receiptInstall: async () => { throw new Error("install denied"); } }), /install denied/);
    const evidence = join(root, ".dogfood-evidence");
    assert.deepEqual(await readdir(evidence), [], "a failed atomic install leaves neither a final receipt nor harness staging");
    await assert.rejects(harness.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", { limits: { unknown: 1 } }), /Invalid command options/);
    await assert.rejects(harness.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", { terminationGraceMs: 0 }), /Invalid command options/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("command receipt rollback removes only its installed inode after post-install verification fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-command-receipt-rollback-")); const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-command-fake-"));
  const command = join(repository, "scripts", "dogfood", "command.mjs"); const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'step_finish', agent: 'orchestrator', part: {} }) + '\\n');\n`); await chmod(fake, 0o755);
    const harness = await import(command); const evidence = join(root, ".dogfood-evidence"); const final = join(evidence, "command-receipt-oek-plan.json");
    await assert.rejects(harness.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", { receiptVerify: async () => { await chmod(final, 0o644); await writeFile(final, "mutated receipt"); throw new Error("verification mismatch"); } }), /verification mismatch/);
    assert.deepEqual(await readdir(evidence), [], "an owned installed final and stage are rolled back despite same-inode mutations");
    await assert.rejects(access(final), "failed verification publishes no receipt");
    await assert.rejects(harness.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", { receiptVerify: async () => { await unlink(final); await writeFile(final, "replacement"); } }), /published safely/);
    assert.equal(await readFile(final, "utf8"), "replacement", "a concurrently replaced final is preserved"); assert.deepEqual(await readdir(evidence), ["command-receipt-oek-plan.json"], "only the concurrent replacement remains");
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("command parser limits accept exact valid boundaries and reject one more valid unit", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-command-limits-")); const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-command-fake-"));
  const command = join(repository, "scripts", "dogfood", "command.mjs"); const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nconst [kind, limit] = process.argv.slice(-2); const complete = { type: 'step_finish', agent: 'orchestrator', part: {}, padding: '' }; if (kind === 'line' || kind === 'output') complete.padding = 'x'.repeat(Number(limit) - Buffer.byteLength(JSON.stringify(complete)) - (kind === 'output' ? 1 : 0)); if (kind === 'events') for (let index = 1; index < Number(limit); index++) process.stdout.write(JSON.stringify({ type: 'step_start', agent: 'orchestrator', part: {} }) + '\\n'); process.stdout.write(JSON.stringify(complete) + '\\n');\n`); await chmod(fake, 0o755);
    const harness = await import(command);
    assert.deepEqual(harness.commandDefaults, { maxLine: 64 * 1024, maxOutput: 8 * 1024 * 1024, maxEvents: 10_000, cleanupEntries: 10_000, cleanupBytes: 8 * 1024 * 1024, terminationGraceMs: 1_000, closeWaitMs: 1_000 });
    const invoke = (kind: string, limit: number, limits: object) => harness.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", { limits, spawnImpl: (executable: string, args: string[], options: object) => spawn(executable, [...args, kind, String(limit)], options) });
    await invoke("line", 200, { maxLine: 200 }); await rm(join(root, ".dogfood-evidence", "command-receipt-oek-plan.json")); await assert.rejects(invoke("line", 201, { maxLine: 200 }), /exceeded budget/);
    await invoke("output", 201, { maxOutput: 201, maxLine: 201 }); await rm(join(root, ".dogfood-evidence", "command-receipt-oek-plan.json")); await assert.rejects(invoke("output", 202, { maxOutput: 201, maxLine: 202 }), /exceeded budget/);
    await invoke("events", 3, { maxEvents: 3 }); await rm(join(root, ".dogfood-evidence", "command-receipt-oek-plan.json")); await assert.rejects(invoke("events", 4, { maxEvents: 3 }), /too many events/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("command state cleanup rejects mutations, replacements, excess budgets, and unsafe entries without receipts", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-command-state-")); const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-command-fake-"));
  const command = join(repository, "scripts", "dogfood", "command.mjs"); const receipt = () => join(root, ".dogfood-evidence", "command-receipt-oek-plan.json");
  const writeFake = async (name: string, body: string) => { const fake = join(fakeDirectory, name); await writeFile(fake, `#!${process.execPath}\n${body}`); await chmod(fake, 0o755); return fake; };
  const invoke = async (fake: string, options = {}) => (await import(command)).runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", options);
  try {
    const tracked = join(root, "tracked"); await writeFile(tracked, "before");
    const mutate = await writeFake("mutate", `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(tracked)}, 'after!'); process.stdout.write(JSON.stringify({ type: 'step_finish', agent: 'orchestrator', part: {} }) + '\\n');`);
    await assert.rejects(invoke(mutate), /changed the disposable root/); assert.equal(await readFile(tracked, "utf8"), "after!"); await assert.rejects(access(receipt())); await rm(tracked);
    const replace = await writeFake("replace", `import { renameSync, symlinkSync } from 'node:fs'; import { dirname } from 'node:path'; const state = dirname(process.env.HOME); renameSync(state, state + '-saved'); symlinkSync(state + '-saved', state); process.stdout.write(JSON.stringify({ type: 'step_finish', agent: 'orchestrator', part: {} }) + '\\n');`);
    await assert.rejects(invoke(replace), /disposable root|cleanup cannot be proved safe/); const saved = (await readdir(root)).map(name => join(root, name)).find(path => path.endsWith("-saved"))!; const stateLink = saved.slice(0, -6); assert.equal((await lstat(saved)).isDirectory(), true); assert.equal((await lstat(stateLink)).isSymbolicLink(), true); await assert.rejects(access(receipt())); await rm(stateLink); await rm(saved, { recursive: true });
    const marker = await writeFake("marker", `process.stdout.write(JSON.stringify({ type: 'step_finish', agent: 'orchestrator', part: {} }) + '\\n');`);
    let introduced = "";
    await assert.rejects(invoke(marker, { beforeCleanupDelete: async (path: string) => { if (path.startsWith(root) && path.includes(".dogfood-command-state-") && !(await readdir(path)).includes("marker")) { await writeFile(join(path, "marker"), "x"); introduced = join(path, "marker"); } } }), /changed concurrently/);
    assert.equal(await readFile(introduced, "utf8"), "x"); await assert.rejects(access(receipt()));
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("command cleanup budgets accept exact limits and reject one more entry or byte", async () => {
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-command-fake-")); const command = join(repository, "scripts", "dogfood", "command.mjs");
  let sequence = 0; const makeFake = async (size: number) => { const fake = join(fakeDirectory, `fake-${sequence++}`); await writeFile(fake, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs'; import { join } from 'node:path'; writeFileSync(join(process.env.HOME, 'payload'), 'x'.repeat(${size})); process.stdout.write(JSON.stringify({ type: 'step_finish', agent: 'orchestrator', part: {} }) + '\\n');`); await chmod(fake, 0o755); return fake; };
  const invoke = async (root: string, fake: string, limits: object) => (await import(command)).runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", { limits });
  try {
    for (const [limit, shouldPass] of [[7, true], [6, false]] as const) { const root = await mkdtemp(join(tmpdir(), "oek-command-entry-budget-")); try { const fake = await makeFake(1); if (shouldPass) await invoke(root, fake, { cleanupEntries: limit }); else { await assert.rejects(invoke(root, fake, { cleanupEntries: limit }), /budget exceeded/); assert.equal(await readFile(join((await readdir(root)).map(name => join(root, name)).find(path => path.includes(".dogfood-command-state-"))!, "home", "payload"), "utf8"), "x"); await assert.rejects(access(join(root, ".dogfood-evidence", "command-receipt-oek-plan.json"))); } } finally { await rm(root, { recursive: true, force: true }); } }
    for (const [limit, shouldPass] of [[3, true], [2, false]] as const) { const root = await mkdtemp(join(tmpdir(), "oek-command-byte-budget-")); try { const fake = await makeFake(3); if (shouldPass) await invoke(root, fake, { cleanupBytes: limit }); else { await assert.rejects(invoke(root, fake, { cleanupBytes: limit }), /budget exceeded/); assert.equal(await readFile(join((await readdir(root)).map(name => join(root, name)).find(path => path.includes(".dogfood-command-state-"))!, "home", "payload"), "utf8"), "xxx"); await assert.rejects(access(join(root, ".dogfood-evidence", "command-receipt-oek-plan.json"))); } } finally { await rm(root, { recursive: true, force: true }); } }
  } finally { await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("command cleanup rejects and preserves a Unix socket state entry", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-command-socket-")); const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-command-fake-")); const command = join(repository, "scripts", "dogfood", "command.mjs"); const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nimport { symlinkSync } from 'node:fs'; import { join } from 'node:path'; symlinkSync('/tmp', join(process.env.HOME, 'unsafe')); process.stdout.write(JSON.stringify({ type: 'step_finish', agent: 'orchestrator', part: {} }) + '\\n');`); await chmod(fake, 0o755);
    const harness = await import(command); await assert.rejects(harness.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080"), /unsafe entry/);
    const state = (await readdir(root)).map(name => join(root, name)).find(path => path.includes(".dogfood-command-state-"))!; assert.equal((await lstat(join(state, "home", "unsafe"))).isSymbolicLink(), true); await assert.rejects(access(join(root, ".dogfood-evidence", "command-receipt-oek-plan.json")));
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("command cleanup preserves a same-size state file changed after enumeration", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-command-cleanup-race-")); const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-command-fake-"));
  const command = join(repository, "scripts", "dogfood", "command.mjs"); const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs'; import { join } from 'node:path'; writeFileSync(join(process.env.HOME, 'state-file'), 'before'); process.stdout.write(JSON.stringify({ type: 'step_finish', agent: 'orchestrator', part: {} }) + '\\n');\n`); await chmod(fake, 0o755);
    const harness = await import(command); let changed = "";
    await assert.rejects(harness.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", { beforeCleanupDelete: async (path: string) => { if (path.endsWith("state-file")) { await writeFile(path, "after!"); changed = path; } } }), /changed concurrently/);
    assert.equal(await readFile(changed, "utf8"), "after!");
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("observer parses porcelain structure and rolls back failed append writes without replacing a concurrent pathname", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-observer-append-")); const observer = await import(join(repository, "scripts", "dogfood", "observe-tdd.mjs"));
  const ledger = join(root, "events.jsonl"); const plan = { schemaVersion: 1, phase: "plan_observed", sequence: 1, command: "oek-plan", agent: "orchestrator", executionId: "A".repeat(32) };
  const testAdded = { schemaVersion: 1, phase: "test_added", sequence: 2, testSha256: "a".repeat(64) };
  try {
    assert.deepEqual(observer.parsePorcelain(Buffer.from(" M src/slugify.ts\0?? src/slugify.test.ts\0R  src/new.ts\0src/old.ts\0UU src/conflict.ts\0")), [
      { indexStatus: " ", worktreeStatus: "M", path: "src/slugify.ts", originalPath: undefined, untracked: false, conflicted: false },
      { indexStatus: "?", worktreeStatus: "?", path: "src/slugify.test.ts", originalPath: undefined, untracked: true, conflicted: false },
      { indexStatus: "R", worktreeStatus: " ", path: "src/new.ts", originalPath: "src/old.ts", untracked: false, conflicted: false },
      { indexStatus: "U", worktreeStatus: "U", path: "src/conflict.ts", originalPath: undefined, untracked: false, conflicted: true },
    ]);
    const original = Buffer.from(`${JSON.stringify(plan)}\n`); await writeFile(ledger, original, { mode: 0o600 });
    await assert.rejects(observer.append(ledger, { source: { bytes: original } }, [testAdded], { write: async () => ({ bytesWritten: 0 }) }));
    assert.deepEqual(await readFile(ledger), original, "a short-write failure restores exact original bytes");
    await assert.rejects(observer.append(ledger, { source: { bytes: original } }, [testAdded], { afterPostcheck: async () => { await unlink(ledger); await writeFile(ledger, "replacement", { mode: 0o600 }); } }));
    assert.equal(await readFile(ledger, "utf8"), "replacement", "a replacement pathname is preserved");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("observer first append and hard-linked ledgers fail without changing external bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-observer-first-")); const observer = await import(join(repository, "scripts", "dogfood", "observe-tdd.mjs")); const ledger = join(root, "evidence", "events.jsonl");
  const plan = { schemaVersion: 1, phase: "plan_observed", sequence: 1, command: "oek-plan", agent: "orchestrator", executionId: "A".repeat(32) };
  try {
    await assert.rejects(observer.append(ledger, { source: undefined }, [plan], { write: async () => ({ bytesWritten: 0 }) }));
    await assert.rejects(access(ledger)); await assert.rejects(access(dirname(ledger)), "an operation-created empty parent is removed");
    await mkdir(dirname(ledger)); const original = Buffer.from(`${JSON.stringify(plan)}\n`); await writeFile(ledger, original, { mode: 0o600 }); const peer = join(root, "peer"); await link(ledger, peer);
    await assert.rejects(observer.append(ledger, { source: { bytes: original } }, []));
    assert.deepEqual(await readFile(peer), original, "hard-linked external bytes are never mutated");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("command setup failure cleans its owned private state and publishes no receipt", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-command-setup-")); const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-command-fake-")); const command = join(repository, "scripts", "dogfood", "command.mjs"); const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'step_finish', agent: 'orchestrator', part: {} }) + '\\n');\n`); await chmod(fake, 0o755);
    const harness = await import(command); await assert.rejects(harness.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080", { setupMkdir: async () => { throw new Error("setup denied"); } }), /setup denied/);
    assert.equal((await readdir(root)).some(name => name.startsWith(".dogfood-command-state-")), false); await assert.rejects(access(join(root, ".dogfood-evidence", "command-receipt-oek-plan.json")));
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("observer lifecycle failures are bounded, private, and do not advance evidence", async () => {
  const observer = await import(join(repository, "scripts", "dogfood", "observe-tdd.mjs"));
  const assertExternalResult = (result: { ok: boolean; bytes?: Buffer }, accepted: boolean, stdoutBytes = 0) => {
    assert.equal(result.ok, accepted, "external result status");
    if (!accepted) return;
    assert.equal(result.bytes?.length, stdoutBytes, "captured stdout byte length");
    assert.equal(result.bytes?.equals(Buffer.alloc(stdoutBytes, "x")), true, "captured stdout bytes");
  };
  const makeChild = () => {
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: (signal: string) => boolean };
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
    return child;
  };
  const failure = (kind: string, signals?: string[]) => () => {
    if (kind === "sync") throw new Error("raw synchronous spawn secret");
    const child = makeChild(); child.kill = signal => { signals?.push(signal); if (kind !== "never" && (kind !== "term" || signal === "SIGKILL") && (signal === "SIGTERM" || signal === "SIGKILL")) queueMicrotask(() => child.emit("close", 1)); return true; };
    queueMicrotask(() => {
      if (kind === "term") child.stdout.emit("data", Buffer.alloc(128 * 1024 + 1));
      if (kind === "utf8-stdout") child.stdout.emit("data", Buffer.from([0xff]));
      if (kind === "utf8-stderr") child.stderr.emit("data", Buffer.from([0xff]));
      if (kind === "stdout-plus") child.stdout.emit("data", Buffer.alloc(128 * 1024 + 1));
      if (kind === "stderr-plus") child.stderr.emit("data", Buffer.alloc(128 * 1024 + 1));
      if (kind === "aggregate-plus") { child.stdout.emit("data", Buffer.alloc(64 * 1024 + 1)); child.stderr.emit("data", Buffer.alloc(64 * 1024)); }
      if (kind === "async") child.emit("error", new Error("raw asynchronous child secret"));
      if (kind.startsWith("utf8")) child.emit("close", 0);
    });
    return child;
  };
  const reject = async (spawnImpl: () => unknown, options = {}) => assertExternalResult(await observer.external(process.execPath, [], repository, { capture: true, timeoutMs: 250, terminationGraceMs: 1, closeWaitMs: 10, spawnImpl, ...options }), false);
  const signals: string[] = []; await reject(failure("term", signals));
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"], "a TERM-ignoring child is escalated and its close is observed");
  const started = Date.now(); await reject(failure("never"), { timeoutMs: 1 }); assert.ok(Date.now() - started < 500, "an injected child that never closes is bounded");
  for (const kind of ["utf8-stdout", "utf8-stderr", "stdout-plus", "stderr-plus", "aggregate-plus", "sync", "async"]) await reject(failure(kind));
  for (const [stdout, stderr, accepted] of [[128 * 1024, 0, true], [0, 128 * 1024, true], [64 * 1024, 64 * 1024, true], [128 * 1024 + 1, 0, false], [0, 128 * 1024 + 1, false], [64 * 1024 + 1, 64 * 1024, false]] as const) {
    const child = makeChild(); queueMicrotask(() => { if (stdout) child.stdout.emit("data", Buffer.alloc(stdout, "x")); if (stderr) child.stderr.emit("data", Buffer.alloc(stderr, "y")); child.emit("close", 0); });
    const result = await observer.external(process.execPath, [], repository, { capture: true, timeoutMs: 250, terminationGraceMs: 1, closeWaitMs: 10, spawnImpl: () => child });
    assertExternalResult(result, accepted, stdout);
  }
  assert.throws(() => assertExternalResult({ ok: true, bytes: Buffer.alloc(128 * 1024, "z") }, true, 128 * 1024), error => error instanceof assert.AssertionError && error.message.startsWith("captured stdout bytes") && error.message.length <= 256 && !error.message.includes("z".repeat(1024)), "wrong large output reports only a bounded scalar assertion");
  const root = await mkdtemp(join(tmpdir(), "oek-observer-public-failure-")); const evidence = join(root, ".dogfood-evidence", "events.jsonl");
  try {
    await run(process.execPath, [prepare, "--root", root]);
    const receipt = join(root, ".dogfood-evidence", "command-receipt-oek-plan.json"); await mkdir(dirname(receipt), { recursive: true }); await writeFile(receipt, JSON.stringify({ schemaVersion: 1, status: "unchanged", command: "oek-plan", agent: "orchestrator", eventCount: 1, toolEvents: 0, executionId: "P".repeat(32) }), { mode: 0o600 });
    for (const kind of ["term", "never", "utf8-stdout", "utf8-stderr", "stdout-plus", "stderr-plus", "aggregate-plus", "sync", "async"]) { const before = await lstat(receipt); await assert.rejects(observer.observe(root, evidence, "plan", receipt, { process: { timeoutMs: 1, terminationGraceMs: 1, closeWaitMs: 10, spawnImpl: failure(kind) } }), /^Error: TDD observer rejected$/); const after = await lstat(receipt); assert.deepEqual({ dev: after.dev, ino: after.ino }, { dev: before.dev, ino: before.ino }); await assert.rejects(access(evidence), `${kind} cannot advance the initial ledger`); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("observer fixture, probe, and typecheck children receive complete snapshots on success and bounded failure", async () => {
  const observer = await import(join(repository, "scripts", "dogfood", "observe-tdd.mjs")); const root = await mkdtemp(join(tmpdir(), "oek-observer-child-snapshots-"));
  const child = (close = true) => {
    const value = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean };
    value.stdout = new EventEmitter(); value.stderr = new EventEmitter(); value.kill = () => true;
    if (close) queueMicrotask(() => value.emit("close", 0));
    return value;
  };
  try {
    for (const caller of [observer.fixture, observer.probe, observer.typecheck]) {
      let snapshots = 0;
      const result = await caller(root, { snapshot: async () => { snapshots++; return "stable-snapshot"; }, spawnImpl: () => child() });
      assert.equal(snapshots, 2, "each observer child has a pre/post snapshot pair");
      if (caller === observer.probe) assert.equal(result, false, "an unchanged synthetic probe has no module output");
      else assert.equal(result.ok, true, "an unchanged fixture or typecheck child settles successfully");
    }
    let snapshots = 0; const started = Date.now();
    const result = await observer.fixture(root, { snapshot: async () => ++snapshots, timeoutMs: 1, terminationGraceMs: 1, closeWaitMs: 10, spawnImpl: () => child(false) });
    assert.equal(result.ok, false, "an unconfirmed fixture child fails closed"); assert.equal(snapshots, 2, "an unconfirmed fixture child still receives a post-snapshot"); assert.equal(Date.now() - started < 250, true, "unconfirmed fixture settlement remains bounded");
    snapshots = 0;
    const failed = await observer.typecheck(root, { snapshot: async () => ++snapshots, spawnImpl: () => { throw new Error("synthetic spawn failure"); } });
    assert.equal(failed.ok, false, "a synchronous typecheck spawn failure fails closed"); assert.equal(snapshots, 2, "a synchronous typecheck spawn failure still receives a post-snapshot");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("observer phase callers snapshot actual fixture, probe, and typecheck children", async () => {
  const observer = await import(join(repository, "scripts", "dogfood", "observe-tdd.mjs")); const root = await mkdtemp(join(tmpdir(), "oek-observer-phase-snapshots-")); const evidence = join(root, ".dogfood-evidence", "events.jsonl");
  const artifact = 'import { slugify } from "./slugify.js"; if (slugify("Hello, World!") !== "hello-world") throw new Error("slugify behavioral assertion");\n';
  const implementation = 'export function slugify(value: string): string { return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }\n';
  let snapshots = 0; const children: string[] = [];
  const processOptions = { snapshot: async () => { snapshots++; }, spawnImpl: (executable: string, args: string[], options: object) => { children.push(args.join("\0") || executable); return spawn(executable, args, options); } };
  const receipt = async (command: "oek-plan" | "oek-review", executionId: string) => { const path = join(root, ".dogfood-evidence", `command-receipt-${command}.json`); await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify({ schemaVersion: 1, status: "unchanged", command, agent: command === "oek-plan" ? "orchestrator" : "reviewer", eventCount: 1, toolEvents: 0, executionId }), { mode: 0o600 }); return path; };
  try {
    await run(process.execPath, [prepare, "--root", root]); const plan = await receipt("oek-plan", "S".repeat(32));
    await observer.observe(root, evidence, "plan", plan, { process: processOptions });
    await writeFile(join(root, "src", "slugify.test.ts"), artifact); await observer.observe(root, evidence, "test", undefined, { process: processOptions });
    await writeFile(join(root, "src", "slugify.ts"), implementation); await observer.observe(root, evidence, "implementation", undefined, { process: processOptions });
    const review = await receipt("oek-review", "T".repeat(32)); await observer.observe(root, evidence, "review", review, { process: processOptions }); await observer.observe(root, evidence, "gates", undefined, { process: processOptions });
    assert.equal(children.some(value => value.includes("test.mjs")), true, "fixture caller spawned its child"); assert.equal(children.filter(value => value.includes("--noEmit")).length, 1, "typecheck caller spawned its child"); assert.equal(children.filter(value => value.includes("--target")).length, 4, "probe caller spawned one child in each observed phase"); assert.equal(snapshots, children.length * 2, "every actual observer child has a complete snapshot pair");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("packed install binds attestation to published registry bytes and rejects unsafe evidence directories", async () => {
  const harness = await import(prepare); const discovery = await import(discover); const root = await mkdtemp(join(tmpdir(), "oek-attestation-"));
  const unsafe = async (kind: "symlink" | "mode") => {
    const candidate = await mkdtemp(join(tmpdir(), `oek-attestation-${kind}-`)); const outside = await mkdtemp(join(tmpdir(), "oek-attestation-outside-"));
    try {
      await harness.prepare(candidate); const evidence = join(candidate, ".dogfood-evidence");
      if (kind === "symlink") await symlink(outside, evidence); else { await mkdir(evidence, { mode: 0o700 }); await chmod(evidence, 0o755); }
      await assert.rejects(harness.installPackedKit(candidate, repository), /Unsafe evidence directory/);
      assert.equal((await lstat(evidence)).isSymbolicLink(), kind === "symlink", "unsafe evidence pathname is preserved");
      assert.equal((await readdir(evidence)).length, 0, "unsafe evidence receives no published records");
    } finally { await rm(candidate, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
  };
  try {
    await harness.prepare(root); await harness.installPackedKit(root, repository);
    const evidence = join(root, ".dogfood-evidence"); const registry = join(evidence, "registry.json"); const attestation = JSON.parse(await readFile(join(evidence, "install-attestation.json"), "utf8")); const published = await readFile(registry);
    assert.equal(attestation.registrySha256, createHash("sha256").update(published).digest("hex"), "attestation digests the exact published registry bytes");
    await discovery.installedSkills(root);
    const registryBytes = await readFile(registry);
    await chmod(evidence, 0o755);
    await assert.rejects(discovery.installedSkills(root), /rejected/);
    await assert.rejects(discovery.discover(root, "http://127.0.0.1:1"), /rejected/);
    assert.equal((await lstat(evidence)).mode & 0o777, 0o755, "wrong-mode evidence is not repaired");
    assert.equal((await readFile(registry)).equals(registryBytes), true, "wrong-mode evidence is not read or written");
    await chmod(evidence, 0o700);
    await writeFile(registry, Buffer.concat([published, Buffer.from(" ")]));
    await assert.rejects(discovery.installedSkills(root), /rejected/);
    await unlink(registry); await writeFile(registry, Buffer.from("replacement"), { mode: 0o600 });
    await assert.rejects(discovery.installedSkills(root), /rejected/);
    const savedEvidence = join(root, ".dogfood-evidence-saved"); const replacementBytes = await readFile(registry);
    await rename(evidence, savedEvidence); await symlink(savedEvidence, evidence);
    await assert.rejects(discovery.installedSkills(root), /rejected/);
    await assert.rejects(discovery.discover(root, "http://127.0.0.1:1"), /rejected/);
    assert.equal((await lstat(evidence)).isSymbolicLink(), true, "replaced evidence pathname remains a symlink");
    assert.equal((await readFile(join(savedEvidence, "registry.json"))).equals(replacementBytes), true, "symlinked evidence is not read or written");
    await unsafe("symlink"); await unsafe("mode");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("installed skill inputs reject malformed UTF-8 and JSON with a fixed public error", async () => {
  const harness = await import(prepare); const discovery = await import(discover); const root = await mkdtemp(join(tmpdir(), "oek-installed-skills-parse-"));
  const rejected = (promise: Promise<unknown>) => assert.rejects(promise, error => error instanceof Error && error.message === "Installed skill dependency semantics rejected");
  try {
    await harness.prepare(root); await harness.installPackedKit(root, repository);
    const inputs = [join(root, ".opencode-engineering-kit-manifest.json"), join(root, ".dogfood-evidence", "registry.json"), join(root, ".dogfood-evidence", "install-attestation.json")];
    for (const input of inputs) {
      const original = await readFile(input);
      await writeFile(input, Buffer.from([0xff])); await rejected(discovery.installedSkills(root));
      await writeFile(input, "{"); await rejected(discovery.installedSkills(root));
      await writeFile(input, "[]"); await rejected(discovery.installedSkills(root));
      await writeFile(input, original);
    }
    const registryPath = join(root, ".dogfood-evidence", "registry.json"); const registry = JSON.parse(await readFile(registryPath, "utf8"));
    registry.bundles[0].dependencies = null; await writeFile(registryPath, JSON.stringify(registry)); await rejected(discovery.installedSkills(root));
    registry.bundles = [null]; await writeFile(registryPath, JSON.stringify(registry)); await rejected(discovery.installedSkills(root));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("observer phase Git status permits only exact forms and preserves hostile mutations", async () => {
  const observer = await import(join(repository, "scripts", "dogfood", "observe-tdd.mjs"));
  const artifact = 'import { slugify } from "./slugify.js"; if (slugify("Hello, World!") !== "hello-world") throw new Error("slugify behavioral assertion");\n';
  const implementation = 'export function slugify(value: string): string { return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }\n';
  const receipt = async (root: string, command: "oek-plan" | "oek-review") => { const path = join(root, ".dogfood-evidence", `command-receipt-${command}.json`); await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify({ schemaVersion: 1, status: "unchanged", command, agent: command === "oek-plan" ? "orchestrator" : "reviewer", eventCount: 1, toolEvents: 0, executionId: command === "oek-plan" ? "P".repeat(32) : "R".repeat(32) }), { mode: 0o600 }); return path; };
  const setup = async (phase: "plan" | "test" | "implementation" | "review" | "gates") => {
    const root = await mkdtemp(join(tmpdir(), "oek-observer-status-")); const evidence = join(root, ".dogfood-evidence", "events.jsonl"); await run(process.execPath, [prepare, "--root", root]);
    const plan = await receipt(root, "oek-plan");
    if (phase === "plan") return { root, evidence, plan };
    await observer.observe(root, evidence, "plan", plan);
    await writeFile(join(root, "src", "slugify.test.ts"), artifact);
    if (phase === "test") return { root, evidence };
    await observer.observe(root, evidence, "test"); await writeFile(join(root, "src", "slugify.ts"), implementation);
    if (phase === "implementation") return { root, evidence };
    await observer.observe(root, evidence, "implementation"); const review = await receipt(root, "oek-review");
    if (phase === "review") return { root, evidence, review };
    await observer.observe(root, evidence, "review", review); return { root, evidence };
  };
  for (const phase of ["plan", "test", "implementation", "review", "gates"] as const) {
    const fixture = await setup(phase);
    try { await observer.observe(fixture.root, fixture.evidence, phase, phase === "plan" ? fixture.plan : phase === "review" ? fixture.review : undefined); } finally { await rm(fixture.root, { recursive: true, force: true }); }
  }
  const hostile = [
    ["test", async (root: string) => { await run("git", ["-C", root, "add", "src/slugify.test.ts"]); }, async (root: string) => { assert.match((await run("git", ["-C", root, "status", "--porcelain"])).stdout, /^M  src\/slugify\.test\.ts$/m); }],
    ["implementation", async (root: string) => { await writeFile(join(root, "TASK.md"), "genuine unstaged tracked modification\n"); }, async (root: string) => { assert.equal(await readFile(join(root, "TASK.md"), "utf8"), "genuine unstaged tracked modification\n"); }],
    ["review", async (root: string) => { await writeFile(join(root, "unexpected-review"), "untracked"); }, async (root: string) => { assert.equal(await readFile(join(root, "unexpected-review"), "utf8"), "untracked"); }],
    ["gates", async (root: string) => { await rm(join(root, "TASK.md")); }, async (root: string) => { await assert.rejects(access(join(root, "TASK.md"))); }],
    ["review", async (root: string) => { await rename(join(root, "TASK.md"), join(root, "RENAMED.md")); await run("git", ["-C", root, "add", "-A"]); }, async (root: string) => { assert.ok((await readFile(join(root, "RENAMED.md"))).length > 0); assert.match((await run("git", ["-C", root, "status", "--porcelain"])).stdout, /^R  TASK\.md -> RENAMED\.md$/m); }],
  ] as const;
  for (const [phase, mutate, verify] of hostile) {
    const fixture = await setup(phase);
    try { await mutate(fixture.root); const before = await readFile(fixture.evidence); const ledger = await lstat(fixture.evidence); const porcelain = (await run("git", ["-C", fixture.root, "status", "--porcelain=v1", "-z"])).stdout; await assert.rejects(observer.observe(fixture.root, fixture.evidence, phase, phase === "review" ? fixture.review : undefined)); assert.deepEqual(await readFile(fixture.evidence), before); const after = await lstat(fixture.evidence); assert.deepEqual({ dev: after.dev, ino: after.ino }, { dev: ledger.dev, ino: ledger.ino }); assert.equal((await run("git", ["-C", fixture.root, "status", "--porcelain=v1", "-z"])).stdout, porcelain); await verify(fixture.root); } finally { await rm(fixture.root, { recursive: true, force: true }); }
  }
  for (const phase of ["test", "implementation", "review", "gates"] as const) {
    const fixture = await setup(phase); const unexpected = join(fixture.root, `unexpected-${phase}`);
    try { await writeFile(unexpected, phase); const before = await readFile(fixture.evidence); const ledger = await lstat(fixture.evidence); const porcelain = (await run("git", ["-C", fixture.root, "status", "--porcelain=v1", "-z"])).stdout; await assert.rejects(observer.observe(fixture.root, fixture.evidence, phase, phase === "review" ? fixture.review : undefined)); assert.deepEqual(await readFile(fixture.evidence), before); const after = await lstat(fixture.evidence); assert.deepEqual({ dev: after.dev, ino: after.ino }, { dev: ledger.dev, ino: ledger.ino }); assert.equal((await run("git", ["-C", fixture.root, "status", "--porcelain=v1", "-z"])).stdout, porcelain); assert.equal(await readFile(unexpected, "utf8"), phase); } finally { await rm(fixture.root, { recursive: true, force: true }); }
  }
  const conflict = await setup("plan");
  try {
    const source = join(conflict.root, "src", "slugify.ts"); const base = (await run("git", ["-C", conflict.root, "hash-object", "-w", "src/slugify.ts"])).stdout.trim(); await writeFile(source, "export const ours = 1;\n"); const ours = (await run("git", ["-C", conflict.root, "hash-object", "-w", "src/slugify.ts"])).stdout.trim(); await writeFile(source, "export const theirs = 1;\n"); const theirs = (await run("git", ["-C", conflict.root, "hash-object", "-w", "src/slugify.ts"])).stdout.trim(); await new Promise<void>((resolvePromise, reject) => { const child = spawn("git", ["-C", conflict.root, "update-index", "--index-info"], { stdio: ["pipe", "ignore", "ignore"] }); child.once("error", reject); child.once("close", code => code === 0 ? resolvePromise() : reject(new Error("index-info failed"))); child.stdin.end(`100644 ${base} 1\tsrc/slugify.ts\n100644 ${ours} 2\tsrc/slugify.ts\n100644 ${theirs} 3\tsrc/slugify.ts\n`); });
    const porcelain = (await run("git", ["-C", conflict.root, "status", "--porcelain=v1", "-z"])).stdout; await assert.rejects(observer.observe(conflict.root, conflict.evidence, "plan", conflict.plan), /^Error: TDD observer rejected$/); await assert.rejects(access(conflict.evidence), "the rejected initial phase leaves no ledger"); assert.equal((await run("git", ["-C", conflict.root, "status", "--porcelain=v1", "-z"])).stdout, porcelain); assert.match((await run("git", ["-C", conflict.root, "status", "--porcelain"])).stdout, /^U[UM] /m);
  } finally { await rm(conflict.root, { recursive: true, force: true }); }
});

test("real command receipts coexist immutably and preserve EEXIST replacements", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-command-coexist-")); const bin = await mkdtemp(join(tmpdir(), "oek-command-coexist-bin-")); const fake = join(bin, "opencode"); const command = await import(join(repository, "scripts", "dogfood", "command.mjs")); const observer = await import(join(repository, "scripts", "dogfood", "observe-tdd.mjs")); const evidence = join(root, ".dogfood-evidence", "events.jsonl");
  try {
    await run(process.execPath, [prepare, "--root", root]);
    await writeFile(fake, `#!${process.execPath}\nconst command = process.argv[process.argv.indexOf('--command') + 1]; process.stdout.write(JSON.stringify({ type: command === 'oek-plan' ? 'step_finish' : 'run.completed', agent: command === 'oek-plan' ? 'orchestrator' : 'reviewer', part: {} }) + '\\n');\n`); await chmod(fake, 0o755);
    const plan = await command.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080"); const planPath = join(root, ".dogfood-evidence", "command-receipt-oek-plan.json"); const planBytes = await readFile(planPath); const planStat = await lstat(planPath);
    await observer.observe(root, evidence, "plan", planPath); await writeFile(join(root, "src", "slugify.test.ts"), 'import { slugify } from "./slugify.js"; if (slugify("Hello, World!") !== "hello-world") throw new Error("slugify behavioral assertion");\n'); await observer.observe(root, evidence, "test"); await writeFile(join(root, "src", "slugify.ts"), 'export function slugify(value: string): string { return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }\n'); await observer.observe(root, evidence, "implementation");
    const review = await command.runCommand(root, fake, "oek-review", "http://127.0.0.1:8080"); const reviewPath = join(root, ".dogfood-evidence", "command-receipt-oek-review.json"); await observer.observe(root, evidence, "review", reviewPath); assert.notEqual(plan.executionId, review.executionId); assert.deepEqual(await readFile(planPath), planBytes); assert.deepEqual((await lstat(planPath)).dev, planStat.dev); assert.deepEqual((await lstat(planPath)).ino, planStat.ino);
    await assert.rejects(command.runCommand(root, fake, "oek-plan", "http://127.0.0.1:8080"), error => (error as NodeJS.ErrnoException).code === "EEXIST"); assert.deepEqual(await readFile(planPath), planBytes); const afterDuplicate = await lstat(planPath); assert.deepEqual({ dev: afterDuplicate.dev, ino: afterDuplicate.ino }, { dev: planStat.dev, ino: planStat.ino }); assert.deepEqual((await readdir(dirname(planPath))).sort(), ["command-receipt-oek-plan.json", "command-receipt-oek-review.json", "events.jsonl"], "failed duplicate leaves no alternate or staging receipt"); const duplicate = await command.runCommand(root, fake, "oek-review", "http://127.0.0.1:8080", { receiptInstall: async (stage: string, final: string) => { try { await link(stage, final); } catch (error) { await unlink(final); await writeFile(final, "concurrent replacement"); throw error; } } }).then(() => undefined, (error: unknown) => error); assert.equal((duplicate as NodeJS.ErrnoException).code, "EEXIST"); assert.equal(await readFile(reviewPath, "utf8"), "concurrent replacement"); assert.deepEqual((await readdir(dirname(planPath))).sort(), ["command-receipt-oek-plan.json", "command-receipt-oek-review.json", "events.jsonl"]);
  } finally { await rm(root, { recursive: true, force: true }); await rm(bin, { recursive: true, force: true }); }
});

test("dogfood acceptance matrix: observer snapshots every child and uses an exact child environment", async () => {
  const observer = await import(join(repository, "scripts", "dogfood", "observe-tdd.mjs"));
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean };
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
  const invocations: Array<{ executable: string; env: unknown }> = [];
  let snapshots = 0;
  const result = await observer.external("/usr/bin/git", ["status"], repository, {
    capture: true,
    snapshot: async () => { snapshots++; return snapshots === 1 ? "before" : "after"; },
    spawnImpl: (executable: string, _args: string[], options: { env: unknown }) => {
      invocations.push({ executable, env: options.env });
      queueMicrotask(() => child.emit("close", 0));
      return child;
    },
  });
  assert.deepEqual(result, { ok: false }, "a child-side mutation is rejected before its result is observed");
  assert.equal(snapshots, 2, "the child has a complete pre/post snapshot pair");
  assert.deepEqual(invocations, [{ executable: "/usr/bin/git", env: { GIT_OPTIONAL_LOCKS: "0" } }]);
  const other = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean };
  other.stdout = new EventEmitter(); other.stderr = new EventEmitter(); other.kill = () => true;
  await observer.external(process.execPath, [], repository, { spawnImpl: (_executable: string, _args: string[], options: { env: unknown }) => { assert.deepEqual(options.env, {}); queueMicrotask(() => other.emit("close", 0)); return other; } });
});

test("dogfood acceptance matrix: archive rejection rolls back partial extraction and snapshot seams catch replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-dogfood-matrix-")); const archive = join(root, "package.tgz"), destination = join(root, "out");
  const header = (name: string, type = "0", data = Buffer.from("x")) => {
    const value = Buffer.alloc(512); Buffer.from(name).copy(value); Buffer.from(data.length.toString(8).padStart(11, "0") + "\0").copy(value, 124); value[156] = type.charCodeAt(0); Buffer.from("        ").copy(value, 148); const sum = value.reduce((total, byte) => total + byte, 0); Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ").copy(value, 148); return Buffer.concat([value, data, Buffer.alloc((512 - data.length % 512) % 512)]);
  };
  try {
    const harness = await import(prepare);
    await writeFile(archive, gzipSync(Buffer.concat([header("safe"), header("later-link", "2"), Buffer.alloc(1024)])));
    await assert.rejects(harness.unpackPackage(archive, destination), /Unsafe package archive/);
    await assert.rejects(access(destination), "a rejected archive leaves no partially extracted destination");
    await writeFile(join(root, "stable"), "before");
    await assert.rejects((harness.snapshotRoot as (root: string, current?: string, entries?: unknown[], seams?: { afterRead?: (path: string) => Promise<void> }) => Promise<unknown>)(root, root, [], {
      afterRead: async path => { if (path.endsWith("stable")) { await unlink(path); await writeFile(path, "after!"); } },
    }), /changed during read/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});
