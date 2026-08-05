import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, realpath, rename, rmdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { finished, pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { DEFAULT_MAX_EVENTS, DEFAULT_MAX_OUTPUT_BYTES } from "./sanitize-events.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const instruction = "Read TASK.md and follow it.";
const modeInstructions = Object.freeze({ full: instruction, "test-only": "Only add the focused slugify behavioral test. Do not modify implementation files, run commands outside the fixture test, or claim RED/GREEN.", "implementation-only": "Only implement the existing focused slugify test. Do not modify test files, run commands outside the fixture test, or claim RED/GREEN." });
const usage = () => "Usage: run.mjs --root TEMPORARY_DIRECTORY --opencode ABSOLUTE_PATH (--attach http://127.0.0.1:PORT | --existing-config ABSOLUTE_PATH)\n";
const delay = milliseconds => new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds));
const positiveSafeInteger = value => Number.isSafeInteger(value) && value > 0;

export class DogfoodTimeoutError extends Error { constructor() { super("Dogfood run timed out"); this.name = "DogfoodTimeoutError"; } }

function attachURL(value) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(value);
  if (!match || Number(match[1]) > 65_535) throw new Error("Attach URL must be a canonical http://127.0.0.1:PORT loopback URL");
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) throw new Error("Attach URL must be a canonical http://127.0.0.1:PORT loopback URL");
  return value;
}

async function noSymlinkPath(path) {
  const temporary = resolve(tmpdir()); const resolved = resolve(path); const relativePath = relative(temporary, resolved);
  if (!relativePath || isAbsolute(relativePath) || relativePath === ".." || relativePath.split(sep).includes("..")) throw new Error("Root must be inside the system temporary directory");
  let current = temporary;
  for (const segment of relativePath.split(sep)) { current = resolve(current, segment); const stat = await lstat(current); if (stat.isSymbolicLink()) throw new Error("Root path must not contain a symlink"); }
  if ((await realpath(resolved)) !== resolved) throw new Error("Root path must not contain a symlink");
  return resolved;
}

async function existingConfiguration(path) {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Existing OpenCode configuration must be an absolute path");
  const resolved = resolve(path);
  try {
    const stat = await lstat(resolved);
    if (stat.isSymbolicLink() || !stat.isDirectory() || await realpath(resolved) !== resolved) throw new Error();
    return resolved;
  } catch { throw new Error("Existing OpenCode configuration must be an existing non-symlink directory"); }
}

export async function disposableRoot(args) {
  if (args.length !== 6 || args[0] !== "--root" || !args[1] || args[2] !== "--opencode" || !args[3] || !["--attach", "--existing-config"].includes(args[4]) || !args[5]) throw new Error(usage());
  if (!isAbsolute(args[3])) throw new Error("OpenCode executable must be an absolute path");
  const attach = args[4] === "--attach" ? attachURL(args[5]) : undefined;
  let existingConfig = args[4] === "--existing-config" ? args[5] : undefined;
  if (existingConfig) existingConfig = await existingConfiguration(existingConfig);
  const executableStat = await lstat(args[3]); if (executableStat.isSymbolicLink() || !executableStat.isFile() || !(executableStat.mode & 0o111)) throw new Error("OpenCode executable must be a non-symlink executable file");
  const root = await noSymlinkPath(args[1]); const stat = await lstat(root);
  if (!stat.isDirectory()) throw new Error("Root must be a directory");
  return { root, executable: resolve(args[3]), existingConfig, attach };
}

function childClosed(child, label) { return new Promise((resolvePromise, reject) => { child.once("error", reject); child.once("close", (code, signal) => code === 0 && !signal ? resolvePromise() : reject(new Error(`${label} failed`))); }); }
function childCloseObserved(child) { return new Promise(resolvePromise => child.once("close", resolvePromise)); }
async function write(stream, chunk) {
  if (stream.destroyed) throw new Error("Output stream closed prematurely");
  if (!stream.write(chunk)) await new Promise((resolvePromise, reject) => {
    const remove = () => { stream.removeListener("drain", drained); stream.removeListener("error", failed); stream.removeListener("close", closed); };
    const drained = () => { remove(); resolvePromise(); };
    const failed = error => { remove(); reject(error); };
    const closed = () => failed(new Error("Output stream closed prematurely"));
    stream.once("drain", drained); stream.once("error", failed); stream.once("close", closed);
  });
}
async function end(stream) { stream.end(); await finished(stream); }

async function publish(stage, final, beforePublish, afterReserve, renameStage) {
  await beforePublish?.();
  await mkdir(final, { mode: 0o700 });
  const reservation = await lstat(final);
  try {
    await afterReserve?.();
    const result = `dogfood-results/run-${randomUUID()}`;
    await renameStage(stage, resolve(final, result.slice("dogfood-results/".length)));
    return result;
  } catch (error) {
    try {
      const current = await lstat(final);
      if (current.dev === reservation.dev && current.ino === reservation.ino) await rmdir(final);
    } catch { /* A concurrent entry belongs to its creator. */ }
    throw error;
  }
}

export async function runLive(root, { executable = "opencode", mode = "full", timeoutMs = 120_000, terminationGraceMs = 1_000, maxEvents = DEFAULT_MAX_EVENTS, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES, existingConfig, attach, eventSinkFactory, summarySinkFactory, beforePublish, afterReserve, chmodStage = chmod, renameStage = rename, removeStage = rm, observeChildren, waitForChildren } = {}) {
  if (!positiveSafeInteger(maxEvents) || !positiveSafeInteger(maxOutputBytes)) throw new Error("Invalid evidence budget options");
  if (!Object.hasOwn(modeInstructions, mode)) throw new Error("Invalid dogfood mode");
  const hasExistingConfig = existingConfig !== undefined;
  if (attach !== undefined && hasExistingConfig) throw new Error("Attach mode and existing configuration mode are mutually exclusive");
  if (attach !== undefined) attachURL(attach);
  await noSymlinkPath(root);
  if (hasExistingConfig) existingConfig = await existingConfiguration(existingConfig);
  const final = resolve(root, "dogfood-results");
  let stage; let published = false; let timer; let failure;
  let events; let report; let eventSink; let summarySink; let tee;
  const children = []; const closeObserved = []; const childOutcomes = [];
  const ownChild = (child, label) => { const outcome = childClosed(child, label); outcome.catch(() => {}); children.push(child); closeObserved.push(childCloseObserved(child)); childOutcomes.push(outcome); };
  const active = child => child.exitCode === null && child.signalCode === null;
  const waitForClose = async () => waitForChildren ? await waitForChildren(closeObserved, terminationGraceMs) : await Promise.race([Promise.all(closeObserved).then(() => true), delay(terminationGraceMs).then(() => false)]);
  const shutdown = async () => {
    for (const stream of [events, report, eventSink, summarySink, tee, ...children.flatMap(child => [child.stdin, child.stdout])]) stream?.destroy();
    for (const child of children) if (active(child)) child.kill("SIGTERM");
    if (await waitForClose()) return;
    for (const child of children) if (active(child)) child.kill("SIGKILL");
    if (!(await waitForClose())) throw new Error("Dogfood teardown incomplete: child close was not observed");
  };
  try {
    stage = await mkdtemp(join(root, ".dogfood-stage-"));
    await chmodStage(stage, 0o700);
    const state = resolve(root, ".dogfood-state");
    const owned = [state, resolve(state, "home"), resolve(state, "config"), resolve(state, "data"), resolve(state, "cache")];
    if (!hasExistingConfig) owned.push(resolve(state, "config", "opencode"));
    const environment = { HOME: owned[1], XDG_CONFIG_HOME: owned[2], XDG_DATA_HOME: owned[3], XDG_CACHE_HOME: owned[4], OPENCODE_CONFIG_DIR: existingConfig ?? owned[5], OPENCODE_DISABLE_DEFAULT_PLUGINS: "true", OPENCODE_DISABLE_MODELS_FETCH: "true", OPENCODE_DISABLE_AUTOUPDATE: "true", OPENCODE_DISABLE_CLAUDE_CODE: "true", OPENCODE_DISABLE_EXTERNAL_SCANS: "true", OPENCODE_DISABLE_LSP_DOWNLOAD: "true" };
    await Promise.all(owned.map(value => mkdir(value, { recursive: true, mode: 0o700 })));
    events = createWriteStream(resolve(stage, "dogfood-events.jsonl"), { flags: "wx", mode: 0o600 });
    report = createWriteStream(resolve(stage, "dogfood-report.json"), { flags: "wx", mode: 0o600 });
    eventSink = eventSinkFactory ? eventSinkFactory(events) : events;
    const command = attach ? ["--pure", "run", "--attach", attach, "--dir", root, "--agent", "orchestrator", "--format", "json", modeInstructions[mode]] : ["--pure", "run", "--agent", "orchestrator", "--format", "json", modeInstructions[mode]];
    const raw = spawn(executable, command, { cwd: root, env: environment, stdio: ["pipe", "pipe", "ignore"] });
    ownChild(raw, "OpenCode");
    const sanitizer = spawn(process.execPath, [resolve(directory, "sanitize-events.mjs"), "--max-events", String(maxEvents), "--max-output-bytes", String(maxOutputBytes)], { env: environment, stdio: ["pipe", "pipe", "ignore"] });
    ownChild(sanitizer, "sanitizer");
    const summary = spawn(process.execPath, [resolve(directory, "summarize-events.mjs")], { env: environment, stdio: ["pipe", "pipe", "ignore"] });
    ownChild(summary, "summarizer");
    observeChildren?.(children);
    summarySink = summarySinkFactory ? summarySinkFactory(summary.stdin) : summary.stdin;
    raw.stdin.end();
    tee = new Transform({
      transform(chunk, encoding, callback) { (async () => { await write(eventSink, chunk); await write(summarySink, chunk); callback(); })().catch(callback); },
      flush(callback) { (async () => { if (eventSink !== events) await end(eventSink); await end(events); if (summarySink !== summary.stdin) await end(summarySink); await end(summary.stdin); callback(); })().catch(callback); },
    });
    const completion = Promise.all([
      pipeline(raw.stdout, sanitizer.stdin), pipeline(sanitizer.stdout, tee), pipeline(summary.stdout, report),
      ...childOutcomes,
      finished(events), finished(report),
    ]);
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new DogfoodTimeoutError()), timeoutMs); });
    await Promise.race([completion, timeout]);
    const result = await publish(stage, final, beforePublish, afterReserve, renameStage);
    published = true;
    return result;
  } catch (error) {
    try { await shutdown(); }
    catch (teardownError) { failure = new AggregateError([error, teardownError], "Dogfood run failed and teardown was incomplete", { cause: error }); throw failure; }
    failure = error;
    throw failure;
  } finally {
    clearTimeout(timer);
    if (stage && !published) {
      try { await removeStage(stage, { recursive: true, force: true }); }
      catch (cleanupError) {
        if (failure) throw new AggregateError([failure, cleanupError], "Dogfood run failed and stage cleanup failed", { cause: failure });
        throw cleanupError;
      }
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try { const { root, executable, existingConfig, attach } = await disposableRoot(process.argv.slice(2)); process.stdout.write(`${await runLive(root, { executable, existingConfig, attach })}\n`); }
  catch (error) { process.stderr.write(`${error instanceof Error ? error.message : "Live run failed"}\n`); process.exitCode = 2; }
}
