import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { link, lstat, mkdir, open, readdir, readFile, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { sanitizeEvent } from "./sanitize-events.mjs";

const names = new Map([["oek-plan", "orchestrator"], ["oek-review", "reviewer"]]);
const forbiddenTools = new Set(["bash", "edit", "write", "patch", "apply_patch", "task"]);
const defaults = Object.freeze({ maxLine: 64 * 1024, maxOutput: 8 * 1024 * 1024, maxEvents: 10_000, cleanupEntries: 10_000, cleanupBytes: 8 * 1024 * 1024, terminationGraceMs: 1_000, closeWaitMs: 1_000 });
export const commandDefaults = defaults;
const sameInode = (left, right) => left.dev === right.dev && left.ino === right.ino;
const same = (left, right) => sameInode(left, right) && left.mode === right.mode;
const sameFile = (left, right) => same(left, right) && left.isFile() && right.isFile() && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
const canonicalAttach = value => typeof value === "string" && /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.test(value) && Number(value.slice(value.lastIndexOf(":") + 1)) <= 65_535 ? value : undefined;

// This is deliberately conservative, not an atomic hostile-process sandbox. Node path APIs
// cannot exclude a same-UID process racing every lstat, and a descendant may daemonize out of
// a POSIX group. Those are outside OEK's trusted-agent model; within it we fail closed.
async function rootOnly(value) {
  if (typeof value !== "string" || !isAbsolute(value)) throw new Error("Root must be an explicit temporary directory");
  const root = resolve(value); const rel = relative(resolve(tmpdir()), root);
  if (!rel || rel === ".." || rel.split(sep).includes("..")) throw new Error("Root must be an explicit temporary directory");
  const ancestors = []; let current = resolve(tmpdir());
  for (const part of rel.split(sep)) { current = resolve(current, part); const stat = await lstat(current); if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Root must not contain a symlink"); ancestors.push({ path: current, stat }); }
  return { root, ancestors };
}

async function snapshot(root, excluded = new Set()) {
  const entries = [];
  async function walk(path) {
    if (excluded.has(path)) return;
    const stat = await lstat(path); const name = relative(root, path) || ".";
    if (stat.isSymbolicLink()) throw new Error("Snapshot rejects symlinks");
    if (stat.isFile()) { if (stat.size > defaults.maxOutput) throw new Error("Snapshot byte budget exceeded"); const bytes = await readFile(path); const after = await lstat(path); if (!same(stat, after) || stat.size !== after.size) throw new Error("Snapshot changed during read"); entries.push(`${name}:f:${stat.mode}:${stat.size}:${createHash("sha256").update(bytes).digest("hex")}`); return; }
    if (!stat.isDirectory()) throw new Error("Snapshot rejects special entries");
    entries.push(`${name}:d:${stat.mode}`); for (const child of (await readdir(path)).sort()) await walk(join(path, child));
    if (!same(stat, await lstat(path))) throw new Error("Snapshot changed during traversal");
  }
  await walk(root); return JSON.stringify(entries);
}

async function evidenceSnapshot(path) { try { return { exists: true, value: await snapshot(path) }; } catch (error) { if (error?.code === "ENOENT") return { exists: false }; throw error; } }
async function unchangedEvidence(path, before) { const after = await evidenceSnapshot(path); if (after.exists !== before.exists || after.value !== before.value) throw new Error("Command changed evidence"); }

async function createState(root) {
  const uid = process.getuid?.();
  for (let attempt = 0; attempt < 8; attempt++) {
    const path = join(root, `.dogfood-command-state-${randomBytes(18).toString("base64url")}`);
    try { await mkdir(path, { mode: 0o700 }); const stat = await lstat(path); if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid)) throw new Error("Unable to create private command state"); return { path, stat }; }
    catch (error) { if (error?.code !== "EEXIST") throw error; }
  }
  throw new Error("Unable to create private command state");
}

async function proveOwned(state, ancestors) {
  for (const ancestor of ancestors) { const stat = await lstat(ancestor.path); if (stat.isSymbolicLink() || !stat.isDirectory() || !same(stat, ancestor.stat)) throw new Error("Command state cleanup cannot be proved safe"); }
  const stat = await lstat(state.path);
  if (stat.isSymbolicLink() || !stat.isDirectory() || !same(stat, state.stat) || stat.uid !== state.stat.uid) throw new Error("Command state cleanup cannot be proved safe");
}

async function cleanupState(state, ancestors, limits, beforeDelete) {
  await proveOwned(state, ancestors); const entries = []; let bytes = 0n; let count = 0;
  async function walk(path) {
    await proveOwned(state, ancestors); const stat = await lstat(path, { bigint: true });
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw new Error("Command state cleanup rejects unsafe entry");
    if (++count > limits.cleanupEntries || (bytes += stat.isFile() ? stat.size : 0n) > BigInt(limits.cleanupBytes)) throw new Error("Command state cleanup budget exceeded");
    if (stat.isDirectory()) { for (const child of (await readdir(path)).sort()) await walk(join(path, child)); }
    entries.push({ path, stat, directory: stat.isDirectory() });
  }
  await walk(state.path);
  // Enumerate first, then only unlink the exact regular files and rmdir the exact directories.
  for (const entry of entries) {
    await beforeDelete?.(entry.path);
    await proveOwned(state, ancestors); const now = await lstat(entry.path, { bigint: true });
    if (now.isSymbolicLink() || now.isDirectory() !== entry.directory || (!now.isFile() && !now.isDirectory()) || (entry.directory ? !same(now, entry.stat) : !sameFile(now, entry.stat))) throw new Error("Command state cleanup changed concurrently");
    if (entry.directory) { if ((await readdir(entry.path)).length) throw new Error("Command state cleanup changed concurrently"); await rmdir(entry.path); } else await unlink(entry.path);
  }
}

function execute(executable, args, options, expectedAgent, timeoutMs, limits) {
  return new Promise((resolvePromise, reject) => {
    let child; let closed = false; let settled = false; let failure; let timeout; let termTimer; let killTimer; let closeTimer; let outputBytes = 0; let lineBytes = 0; let pieces = []; let eventCount = 0; let toolEvents = 0; let completed = false; let routed = false; let routedCompletion = false;
    const groupGone = () => { if (!child?.pid || process.platform === "win32") return closed; try { process.kill(-child.pid, 0); return false; } catch (error) { return error?.code === "ESRCH"; } };
    const signal = value => { try { if (child?.pid && process.platform !== "win32") process.kill(-child.pid, value); else child?.kill(value); } catch { /* best effort for the owned child/group */ } };
    const clear = () => { clearTimeout(timeout); clearTimeout(termTimer); clearTimeout(killTimer); clearTimeout(closeTimer); child?.stdout?.removeListener("data", consume); };
    const settle = error => { if (settled) return; settled = true; clear(); if (error) reject(error); else resolvePromise({ eventCount, toolEvents }); };
    const abort = error => {
      if (failure) return; failure = error;
      if (!child) return settle(error);
      signal("SIGTERM");
      termTimer = setTimeout(() => { if (closed && groupGone()) return settle(failure); signal("SIGKILL"); killTimer = setTimeout(() => { if (closed && groupGone()) settle(failure); else settle(new Error("OpenCode command did not close")); }, limits.closeWaitMs); }, limits.terminationGraceMs);
    };
    const consumeLine = () => {
      if (!lineBytes) return abort(new Error("OpenCode emitted an invalid event")); let raw;
      try { const buffer = Buffer.concat(pieces, lineBytes); raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer); } catch { return abort(new Error("OpenCode emitted an invalid event")); }
      pieces = []; lineBytes = 0; let event; try { event = sanitizeEvent(JSON.parse(raw)); } catch { return abort(new Error("OpenCode emitted an invalid event")); }
      if (!event || event.type === "invalid" || event.status === "error") return abort(new Error("OpenCode emitted an invalid event"));
      if (event.agent === expectedAgent) routed = true;
      if (event.type === "step_finish" || event.type === "run.completed") { completed = true; if (event.agent === expectedAgent) routedCompletion = true; }
      if (event.tool) { toolEvents++; if (event.tool.status !== "success" || forbiddenTools.has(event.tool.name)) return abort(new Error("OpenCode emitted an unsafe tool event")); }
      if (++eventCount > limits.maxEvents) abort(new Error("OpenCode emitted too many events"));
    };
    const consume = chunk => { if (failure) return; outputBytes += chunk.length; if (outputBytes > limits.maxOutput) return abort(new Error("OpenCode output exceeded budget")); let start = 0; for (let index = 0; index < chunk.length; index++) if (chunk[index] === 10) { const part = chunk.subarray(start, index); lineBytes += part.length; if (lineBytes > limits.maxLine) return abort(new Error("OpenCode output exceeded budget")); pieces.push(part); consumeLine(); start = index + 1; if (failure) return; } const part = chunk.subarray(start); lineBytes += part.length; if (lineBytes > limits.maxLine) return abort(new Error("OpenCode output exceeded budget")); if (part.length) pieces.push(part); };
    timeout = setTimeout(() => abort(new Error("OpenCode command timed out")), timeoutMs);
    try { child = (options.spawnImpl ?? spawn)(executable, args, { cwd: options.cwd, env: options.env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "ignore"] }); } catch { return abort(new Error("OpenCode command failed")); }
    child.stdout.on("data", consume);
    child.once("error", () => abort(new Error("OpenCode command failed")));
    child.once("close", code => { closed = true; if (!failure && lineBytes) consumeLine(); if (!failure && (!completed || !routed || !routedCompletion || code !== 0)) abort(new Error("OpenCode command failed")); else if (!failure && groupGone()) settle(); else if (failure && groupGone()) settle(failure); });
  });
}

async function publishReceipt(root, receipt, install = link, verify) {
  const evidence = join(root, ".dogfood-evidence"); let stat;
  try { stat = await lstat(evidence); } catch (error) { if (error?.code !== "ENOENT") throw error; await mkdir(evidence, { mode: 0o700 }); stat = await lstat(evidence); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Command receipt cannot be published safely");
  const final = join(evidence, `command-receipt-${receipt.command}.json`); const stage = join(evidence, `.command-receipt-${receipt.command}-${randomBytes(18).toString("base64url")}`); let staged;
  try {
    const handle = await open(stage, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify(receipt)); staged = await handle.stat({ bigint: true }); } finally { await handle.close(); }
    const named = await lstat(stage, { bigint: true }); if (named.isSymbolicLink() || !sameFile(named, staged)) throw new Error("Command receipt cannot be published safely");
    await install(stage, final);
    const installed = await lstat(final, { bigint: true }); if (installed.isSymbolicLink() || !same(installed, staged) || !installed.isFile() || installed.size !== staged.size) throw new Error("Command receipt cannot be published safely");
    await verify?.(final);
    const verified = await lstat(final, { bigint: true }); if (verified.isSymbolicLink() || !same(verified, staged) || !verified.isFile() || verified.size !== staged.size) throw new Error("Command receipt cannot be published safely");
    const current = await lstat(stage, { bigint: true }); if (!same(current, staged) || !current.isFile() || current.size !== staged.size) throw new Error("Command receipt cannot be published safely"); await unlink(stage);
  } catch (error) {
    try { if (staged) { const finalStat = await lstat(final, { bigint: true }); if (sameInode(finalStat, staged)) await unlink(final); } } catch { /* A concurrent final belongs to its creator. */ }
    try { const stageStat = staged && await lstat(stage, { bigint: true }); if (stageStat && sameInode(stageStat, staged)) await unlink(stage); } catch { /* A replacement is not ours to remove. */ }
    throw error;
  }
}

export async function runCommand(rootValue, executable, command, attach, options = {}) {
  const allowed = new Set(["timeoutMs", "limits", "terminationGraceMs", "closeWaitMs", "spawnImpl", "receiptInstall", "receiptVerify", "beforeCleanupDelete", "setupMkdir"]); const limitKeys = new Set(["maxLine", "maxOutput", "maxEvents", "cleanupEntries", "cleanupBytes"]);
  if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some(key => !allowed.has(key)) || (options.limits !== undefined && (!options.limits || typeof options.limits !== "object" || Array.isArray(options.limits) || Object.keys(options.limits).some(key => !limitKeys.has(key)))) || [options.timeoutMs, options.terminationGraceMs, options.closeWaitMs].some(value => value !== undefined && (!Number.isSafeInteger(value) || value <= 0 || value > 120_000)) || [options.spawnImpl, options.receiptInstall, options.receiptVerify, options.beforeCleanupDelete, options.setupMkdir].some(value => value !== undefined && typeof value !== "function")) throw new Error("Invalid command options");
  const limits = { ...defaults, ...(options.limits ?? {}), ...(options.terminationGraceMs !== undefined ? { terminationGraceMs: options.terminationGraceMs } : {}), ...(options.closeWaitMs !== undefined ? { closeWaitMs: options.closeWaitMs } : {}) };
  if (Object.values(limits).some(value => !Number.isSafeInteger(value) || value <= 0)) throw new Error("Invalid command options");
  const { root, ancestors } = await rootOnly(rootValue);
  if (typeof executable !== "string" || !isAbsolute(executable) || !names.has(command) || !canonicalAttach(attach)) throw new Error("Invalid command invocation");
  const executableStat = await lstat(executable); if (!executableStat.isFile() || executableStat.isSymbolicLink() || !(executableStat.mode & 0o111)) throw new Error("Invalid command invocation");
  const evidence = join(root, ".dogfood-evidence"); const before = await snapshot(root, new Set([evidence])); const evidenceBefore = await evidenceSnapshot(evidence);
  const state = await createState(root); const home = join(state.path, "home"); const config = join(state.path, "config"); const data = join(state.path, "data"); const cache = join(state.path, "cache");
  let audit; let primary;
  try { await Promise.all([home, config, data, cache, join(config, "opencode")].map(path => (options.setupMkdir ?? mkdir)(path, { recursive: true, mode: 0o700 }))); } catch (error) { primary = error; }
  if (!primary) try { audit = await execute(executable, ["--pure", "run", "--attach", attach, "--dir", root, "--command", command, "--format", "json"], { cwd: root, env: { HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_CACHE_HOME: cache, OPENCODE_CONFIG_DIR: join(config, "opencode"), OPENCODE_DISABLE_DEFAULT_PLUGINS: "true", OPENCODE_DISABLE_MODELS_FETCH: "true", OPENCODE_DISABLE_AUTOUPDATE: "true", OPENCODE_DISABLE_CLAUDE_CODE: "true", OPENCODE_DISABLE_EXTERNAL_SCANS: "true", OPENCODE_DISABLE_LSP_DOWNLOAD: "true" }, spawnImpl: options.spawnImpl }, names.get(command), options.timeoutMs ?? 120_000, limits); } catch (error) { primary = error; }
  let mutation; try { if (before !== await snapshot(root, new Set([state.path, evidence]))) mutation = new Error("Command changed the disposable root"); await unchangedEvidence(evidence, evidenceBefore); } catch { mutation = new Error("Command changed the disposable root"); }
  let cleanup; try { await cleanupState(state, ancestors, limits, options.beforeCleanupDelete); } catch (error) { cleanup = error; }
  if (mutation) throw mutation; if (primary) throw primary; if (cleanup) throw cleanup;
  if (before !== await snapshot(root, new Set([evidence]))) throw new Error("Command changed the disposable root");
  const receipt = { schemaVersion: 1, status: "unchanged", command, agent: names.get(command), eventCount: audit.eventCount, toolEvents: audit.toolEvents, executionId: randomBytes(24).toString("base64url") };
  await publishReceipt(root, receipt, options.receiptInstall, options.receiptVerify); return receipt;
}

if (import.meta.url === `file://${process.argv[1]}`) { const args = process.argv.slice(2); try { if (args.length !== 8 || args[0] !== "--root" || args[2] !== "--opencode" || args[4] !== "--attach" || args[6] !== "--command") throw new Error("Usage: command.mjs --root TEMPORARY_DIRECTORY --opencode ABSOLUTE_PATH --attach http://127.0.0.1:PORT --command oek-plan|oek-review"); process.stdout.write(`${JSON.stringify(await runCommand(args[1], args[3], args[7], args[5]))}\n`); } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : "Command failed"}\n`); process.exitCode = 2; } }
