import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { snapshotRoot } from "./prepare.mjs";

const phases = ["plan", "test", "implementation", "review", "gates"];
const recordsByPhase = { plan: ["plan_observed"], test: ["test_added", "red_observed"], implementation: ["implementation", "green_observed", "refactor_skipped"], review: ["review_completed"], gates: ["gates_completed"] };
const order = phases.flatMap(phase => recordsByPhase[phase]);
const maxBytes = 8 * 1024 * 1024, maxRecords = 10_000, maxOutput = 128 * 1024, timeoutMs = 30_000;
const tsc = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules", "typescript", "bin", "tsc");
const artifact = 'import { slugify } from "./slugify.js"; if (slugify("Hello, World!") !== "hello-world") throw new Error("slugify behavioral assertion");\n';
const fail = () => { throw new Error("TDD observer rejected"); };
const sha = value => createHash("sha256").update(value).digest("hex");
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const exact = (value, names) => value && typeof value === "object" && !Array.isArray(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...names].sort());
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const text = bytes => { try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { fail(); } };
const parse = bytes => { try { return JSON.parse(text(bytes)); } catch { fail(); } };

async function rootOnly(value) {
  if (typeof value !== "string" || !isAbsolute(value)) fail(); const root = resolve(value), rel = relative(resolve(tmpdir()), root);
  if (!rel || rel === ".." || rel.split(sep).includes("..")) fail(); let current = resolve(tmpdir());
  for (const part of rel.split(sep)) { current = join(current, part); const stat = await lstat(current); if (!stat.isDirectory() || stat.isSymbolicLink()) fail(); }
  return root;
}
async function file(path) { const before = await lstat(path); if (!before.isFile() || before.isSymbolicLink()) fail(); const bytes = await readFile(path); const after = await lstat(path); if (!same(before, after) || before.size !== after.size) fail(); return { bytes, stat: after, hash: sha(bytes) }; }
function receipt(bytes, command, agent) { const value = parse(bytes); if (!exact(value, ["schemaVersion", "status", "command", "agent", "eventCount", "toolEvents", "executionId"]) || value.schemaVersion !== 1 || value.status !== "unchanged" || value.command !== command || value.agent !== agent || !Number.isSafeInteger(value.eventCount) || value.eventCount < 1 || value.eventCount > maxRecords || !Number.isSafeInteger(value.toolEvents) || value.toolEvents < 0 || value.toolEvents > value.eventCount || typeof value.executionId !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(value.executionId)) fail(); return value; }
function validate(record, index) {
  const phase = order[index], base = ["schemaVersion", "phase", "sequence"], command = phase === "plan_observed" || phase === "review_completed", hash = ["test_added", "red_observed", "implementation", "green_observed"].includes(phase), accepted = ["implementation", "green_observed", "review_completed", "gates_completed"].includes(phase);
  if (!phase || !exact(record, [...base, ...(command ? ["command", "agent", "executionId"] : []), ...(hash ? ["testSha256"] : []), ...(accepted ? ["acceptedSha256"] : []), ...(phase === "gates_completed" ? ["gates"] : [])]) || record.schemaVersion !== 1 || record.phase !== phase || record.sequence !== index + 1) fail();
  if (command && (record.command !== (phase === "plan_observed" ? "oek-plan" : "oek-review") || record.agent !== (phase === "plan_observed" ? "orchestrator" : "reviewer") || !/^[A-Za-z0-9_-]{32}$/.test(record.executionId))) fail();
  if (hash && (typeof record.testSha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.testSha256))) fail(); if (accepted && (typeof record.acceptedSha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.acceptedSha256))) fail();
  if (phase === "gates_completed" && !equal(record.gates, ["fixture_test", "typescript_typecheck", "behavioral_probe"])) fail();
}
function ledger(bytes) { if (bytes.length > maxBytes) fail(); if (!bytes.length) return []; const source = text(bytes); if (!source.endsWith("\n")) fail(); const rows = source.slice(0, -1).split("\n"); if (rows.length > maxRecords || rows.some(row => !row)) fail(); const result = rows.map(row => { try { return JSON.parse(row); } catch { fail(); } }); result.forEach(validate); return result; }
async function readLedger(path) { try { return { source: await file(path) }; } catch (error) { if (error?.code === "ENOENT") return { source: undefined }; throw error; } }

export async function external(executable, args, cwd, options = {}) {
  if (!isAbsolute(executable) || !Array.isArray(args) || !args.every(value => typeof value === "string") || !options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some(key => !new Set(["capture", "spawnImpl", "timeoutMs", "terminationGraceMs", "closeWaitMs", "snapshot"]).has(key)) || (options.capture !== undefined && typeof options.capture !== "boolean") || (options.spawnImpl !== undefined && typeof options.spawnImpl !== "function") || (options.snapshot !== undefined && typeof options.snapshot !== "function") || [options.timeoutMs, options.terminationGraceMs, options.closeWaitMs].some(value => value !== undefined && (!Number.isSafeInteger(value) || value <= 0 || value > 120_000))) fail(); let baseline;
  if (options.snapshot) try { baseline = await options.snapshot(); } catch { return { ok: false }; } const streams = [[], []], sizes = [0, 0]; let total = 0, child, closed = false, failed = false, retaining = true, term, kill, wait;
  return new Promise(resolveResult => {
    let settled = false;
    // A close timeout cannot prove that an escaped child is inert. Take the post
    // snapshot anyway, then fail closed rather than returning an accepted result.
    const finish = async ok => { if (settled) return; settled = true; clearTimeout(term); clearTimeout(kill); clearTimeout(wait); try { if (options.snapshot && JSON.stringify(baseline) !== JSON.stringify(await options.snapshot())) failed = true; } catch { failed = true; } resolveResult(ok && closed && !failed ? { ok: true, bytes: options.capture ? Buffer.concat(streams[0]) : undefined } : { ok: false }); };
    const abort = () => { if (failed) return; failed = true; retaining = false; streams[0] = []; streams[1] = []; try { child?.kill("SIGTERM"); } catch {} term = setTimeout(() => { try { child?.kill("SIGKILL"); } catch {} kill = setTimeout(() => { if (!closed) void finish(false); }, options.closeWaitMs ?? 1_000); }, options.terminationGraceMs ?? 1_000); };
    try { child = (options.spawnImpl ?? spawn)(executable, args, { cwd, env: executable === "/usr/bin/git" ? { GIT_OPTIONAL_LOCKS: "0" } : {}, shell: false, stdio: ["ignore", "pipe", "pipe"] }); } catch { void finish(false); return; }
    [child.stdout, child.stderr].forEach((stream, index) => stream?.on("data", chunk => { if (!retaining) return; total += chunk.length; sizes[index] += chunk.length; if (total > maxOutput || sizes[index] > maxOutput) return abort(); streams[index].push(chunk); }));
    child.once("error", abort); child.once("close", code => { closed = true; if (!failed) for (const chunks of streams) { try { new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); } catch { failed = true; } } void finish(code === 0); });
    wait = setTimeout(abort, options.timeoutMs ?? timeoutMs);
  });
}
export function parsePorcelain(bytes) {
  const parts = text(bytes).split("\0"); if (parts.at(-1) !== "") fail(); const entries = [];
  for (let index = 0; index < parts.length - 1; index++) { const row = parts[index]; if (row.length < 4 || row[2] !== " ") fail(); const indexStatus = row[0], worktreeStatus = row[1], path = row.slice(3); if (!path) fail(); const renamed = "RC".includes(indexStatus) || "RC".includes(worktreeStatus); const originalPath = renamed ? parts[++index] : undefined; if (renamed && !originalPath) fail(); entries.push({ indexStatus, worktreeStatus, path, originalPath, untracked: indexStatus === "?" && worktreeStatus === "?", conflicted: new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]).has(`${indexStatus}${worktreeStatus}`) }); }
  return entries.filter(entry => entry.path !== ".dogfood-evidence" && !entry.path.startsWith(".dogfood-evidence/") && (!entry.originalPath || entry.originalPath !== ".dogfood-evidence") && (!entry.originalPath || !entry.originalPath.startsWith(".dogfood-evidence/")));
}
async function gitStatus(root, options) {
  const result = await external("/usr/bin/git", ["status", "--porcelain=v1", "-z"], root, { capture: true, ...options }); if (!result.ok || !result.bytes) fail(); return parsePorcelain(result.bytes);
}
async function gitShow(root, options) { const result = await external("/usr/bin/git", ["show", "HEAD:src/slugify.ts"], root, { capture: true, ...options }); if (!result.ok || !result.bytes) fail(); return result.bytes; }
function allowed(entries, paths, policy) { if (!equal([...new Set(entries.flatMap(entry => [entry.path, ...(entry.originalPath ? [entry.originalPath] : [])]))].sort(), paths)) return false; return entries.every(entry => !entry.conflicted && !entry.originalPath && (entry.indexStatus === " " || entry.indexStatus === "?") && (policy === "red" || entry.worktreeStatus !== " ")); }
export async function probe(root, options = {}) { const output = await mkdtemp(join(tmpdir(), "oek-probe-")); try { if (!(await external(process.execPath, [tsc, "--target", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext", "--outDir", output, join(root, "src", "slugify.ts")], root, options)).ok) return false; const module = await import(`${pathToFileURL(join(output, "slugify.js")).href}?${Date.now()}`); return typeof module.slugify === "function" && module.slugify("Hello, World!") === "hello-world"; } catch { return false; } finally { await rm(output, { recursive: true, force: true }); } }
export async function fixture(root, options = {}) { return external(process.execPath, [join(root, "test.mjs"), "--tsc", tsc], root, options); }
export async function typecheck(root, options = {}) { return external(process.execPath, [tsc, "--noEmit"], root, options); }
async function content(root) { const test = await file(join(root, "src", "slugify.test.ts")), implementation = await file(join(root, "src", "slugify.ts")); return { test, acceptedSha256: sha(Buffer.concat([Buffer.from("src/slugify.test.ts\0"), test.bytes, Buffer.from("\0src/slugify.ts\0"), implementation.bytes])) }; }

export async function append(path, prior, additions, seams = {}) {
  const payload = Buffer.from(additions.map(JSON.stringify).join("\n") + "\n"), parent = dirname(path); let madeParent = false;
  try { await lstat(parent); } catch (error) { if (error?.code !== "ENOENT") throw error; await mkdir(parent, { mode: 0o700 }); madeParent = true; }
  const handle = await open(path, prior.source ? "r+" : "wx+", 0o600); let original, owned = false, madeFile = !prior.source;
  try { original = await handle.stat({ bigint: true }); const named = await lstat(path, { bigint: true }); if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n || !same(original, named) || (original.mode & 0o777n) !== 0o600n) fail(); const existing = Buffer.alloc(Number(original.size)); if (existing.length) await handle.read(existing, 0, existing.length, 0); if (!prior.source ? existing.length : !existing.equals(prior.source.bytes)) fail(); const previous = ledger(existing); if (existing.length + payload.length > maxBytes || previous.length + additions.length > maxRecords) fail(); owned = true; let offset = 0; while (offset < payload.length) { const written = await (seams.write ?? handle.write.bind(handle))(payload, offset, payload.length - offset, existing.length + offset); if (!written || !Number.isSafeInteger(written.bytesWritten) || written.bytesWritten <= 0 || written.bytesWritten > payload.length - offset) fail(); offset += written.bytesWritten; } await seams.afterWrite?.(path); await handle.sync(); const full = Buffer.alloc(existing.length + payload.length); if (full.length) await handle.read(full, 0, full.length, 0); const prospective = ledger(full); if (!equal(prospective, [...previous, ...additions])) fail(); await seams.afterPostcheck?.(path); const current = await lstat(path, { bigint: true }); if (!same(current, original)) fail(); return prospective; }
  catch (error) { if (owned) { try { const current = await lstat(path, { bigint: true }), opened = await handle.stat({ bigint: true }); if (same(current, original) && same(opened, original)) { if (madeFile) { await unlink(path); if (madeParent) await rmdir(parent); } else { await handle.truncate(original.size); await handle.sync(); } } } catch {} } throw error; }
  finally { await handle.close(); }
}

export async function observe(rootValue, evidenceValue, phase, receiptValue, options = {}) {
  if (!phases.includes(phase)) fail(); const root = await rootOnly(rootValue), directory = join(root, ".dogfood-evidence"), evidence = join(directory, "events.jsonl"); if (!isAbsolute(evidenceValue) || evidenceValue !== evidence) fail();
  const receiptNeeded = phase === "plan" || phase === "review", command = phase === "plan" ? "oek-plan" : "oek-review", receiptPath = join(directory, `command-receipt-${command}.json`); if (receiptNeeded !== (typeof receiptValue === "string") || receiptNeeded && (!isAbsolute(receiptValue) || receiptValue !== receiptPath)) fail();
  const prior = await readLedger(evidence), priorRecords = prior.source ? ledger(prior.source.bytes) : [], required = phases.slice(0, phases.indexOf(phase)).flatMap(name => recordsByPhase[name]); if (!equal(priorRecords.map(record => record.phase), required)) fail();
  const requestedSnapshot = options.process?.snapshot;
  const observedProcess = { ...options.process, snapshot: async () => { await requestedSnapshot?.(); return snapshotRoot(root, root, []); } };
  const observationBaseline = await snapshotRoot(root, root, []), status = await gitStatus(root, observedProcess); if (!equal(observationBaseline, await snapshotRoot(root, root, []))) fail(); let claim; if (receiptNeeded) { const source = await file(receiptPath); if ((source.stat.mode & 0o777) !== 0o600 || source.stat.nlink !== 1 || await realpath(receiptPath) !== receiptPath) fail(); claim = receipt(source.bytes, command, command === "oek-plan" ? "orchestrator" : "reviewer"); if (priorRecords.some(record => record.executionId === claim.executionId)) fail(); }
  let additions;
  if (phase === "plan") { if (status.length) fail(); additions = [{ schemaVersion: 1, phase: "plan_observed", sequence: 1, command, agent: claim.agent, executionId: claim.executionId }]; }
  if (phase === "test") { const source = await file(join(root, "src", "slugify.test.ts")), baseline = await gitShow(root, observedProcess), implementation = await file(join(root, "src", "slugify.ts")); if (!allowed(status, ["src/slugify.test.ts"], "red") || !implementation.bytes.equals(baseline) || text(source.bytes) !== artifact || (await fixture(root, observedProcess)).ok || await probe(root, observedProcess)) fail(); additions = ["test_added", "red_observed"].map((phase, index) => ({ schemaVersion: 1, phase, sequence: priorRecords.length + index + 1, testSha256: source.hash })); }
  if (phase === "implementation") { const value = await content(root); if (!allowed(status, ["src/slugify.test.ts", "src/slugify.ts"], "final") || text(value.test.bytes) !== artifact || value.test.hash !== priorRecords.at(-1)?.testSha256 || !(await fixture(root, observedProcess)).ok || !(await probe(root, observedProcess))) fail(); additions = ["implementation", "green_observed", "refactor_skipped"].map((phase, index) => phase === "refactor_skipped" ? ({ schemaVersion: 1, phase, sequence: priorRecords.length + index + 1 }) : ({ schemaVersion: 1, phase, sequence: priorRecords.length + index + 1, testSha256: value.test.hash, acceptedSha256: value.acceptedSha256 })); }
  if (phase === "review") { const value = await content(root); if (!allowed(status, ["src/slugify.test.ts", "src/slugify.ts"], "final") || value.acceptedSha256 !== priorRecords.find(record => record.phase === "green_observed")?.acceptedSha256 || !(await probe(root, observedProcess))) fail(); additions = [{ schemaVersion: 1, phase: "review_completed", sequence: priorRecords.length + 1, command, agent: claim.agent, executionId: claim.executionId, acceptedSha256: value.acceptedSha256 }]; }
  if (phase === "gates") { const value = await content(root); if (!allowed(status, ["src/slugify.test.ts", "src/slugify.ts"], "final") || value.test.hash !== priorRecords.find(record => record.phase === "red_observed")?.testSha256 || value.acceptedSha256 !== priorRecords.find(record => record.phase === "review_completed")?.acceptedSha256 || !(await fixture(root, observedProcess)).ok || !(await typecheck(root, observedProcess)).ok || !(await probe(root, observedProcess))) fail(); additions = [{ schemaVersion: 1, phase: "gates_completed", sequence: priorRecords.length + 1, gates: ["fixture_test", "typescript_typecheck", "behavioral_probe"], acceptedSha256: value.acceptedSha256 }]; }
  const before = await snapshotRoot(root, root, []); if (!additions || !equal(before, await snapshotRoot(root, root, [])) || !equal(status, await gitStatus(root, observedProcess)) || !equal(before, await snapshotRoot(root, root, []))) fail(); await append(evidence, prior, additions, options); return { schemaVersion: 1, status: "observed", records: priorRecords.length + additions.length };
}
if (import.meta.url === `file://${process.argv[1]}`) { try { const args = process.argv.slice(2); if ((args.length !== 6 && args.length !== 8) || args[0] !== "--root" || args[2] !== "--evidence" || args[4] !== "--phase" || (args.length === 8 && args[6] !== "--receipt")) fail(); process.stdout.write(`${JSON.stringify(await observe(args[1], args[3], args[5], args[7]))}\n`); } catch { process.stderr.write("TDD observer rejected\n"); process.exitCode = 2; } }
