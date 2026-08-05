import { execFile } from "node:child_process";
import { cp, lstat, mkdir, readdir, readFile, rm, writeFile, link, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const fixture = resolve(dirname(fileURLToPath(import.meta.url)), "fixture");
const gitExecutable = "/usr/bin/git";
const gitEnvironment = { GIT_OPTIONAL_LOCKS: "0" };
const childEnvironment = { PATH: "/usr/local/bin:/usr/bin:/bin" };

function rootFromArguments(args) {
  if ((args.length !== 2 && args.length !== 5) || args[0] !== "--root" || !args[1]) throw new Error("Usage: prepare.mjs --root TEMPORARY_DIRECTORY [--kit-root CURRENT_REPOSITORY --install]");
  if (args.length === 5 && (args[2] !== "--kit-root" || !args[3] || args[4] !== "--install")) throw new Error("Usage: prepare.mjs --root TEMPORARY_DIRECTORY [--kit-root CURRENT_REPOSITORY --install]");
  const root = resolve(args[1]);
  const temporary = resolve(tmpdir());
  const pathFromTemporary = relative(temporary, root);
  if (!pathFromTemporary || pathFromTemporary.startsWith("..") || pathFromTemporary.includes("../")) throw new Error("Destination must be inside the system temporary directory");
  return { root, kitRoot: args[3] };
}

export async function prepare(root) {
  const temporary = resolve(tmpdir()); const parts = relative(temporary, root).split("/"); let ancestor = temporary;
  for (const part of parts) { ancestor = join(ancestor, part); const ancestorStat = await lstat(ancestor); if (ancestorStat.isSymbolicLink()) throw new Error("Destination root must not contain a symlink"); }
  const stat = await lstat(root).catch(error => {
    if (error.code === "ENOENT") throw new Error("Destination root must be a caller-provided temporary directory");
    throw error;
  });
  if (stat.isSymbolicLink()) throw new Error("Destination root must not be a symlink");
  if (!stat.isDirectory()) throw new Error("Destination root must be a directory");
  if ((await readdir(root)).length) throw new Error("Destination root must be empty");
  await cp(fixture, root, { recursive: true, dereference: false, errorOnExist: true });
  const git = (args, options = {}) => run(gitExecutable, args, { ...options, env: gitEnvironment });
  await git(["init", "--quiet", root]);
  await git(["-C", root, "add", "--all"]);
  await git(["-C", root, "-c", "user.name=Disposable Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture baseline"]);
  // Prime the fixture index under the owned no-lock invocation. Subsequent
  // read-only status probes have no index refresh work to perform.
  await git(["-C", root, "status", "--porcelain=v1", "-z"]);
  return root;
}

export async function snapshotRoot(root, current = root, entries = [], seams = {}) {
  const canonicalRoot = resolve(root); const canonicalCurrent = resolve(current);
  if (canonicalCurrent !== canonicalRoot && !canonicalCurrent.startsWith(`${canonicalRoot}/`)) throw new Error("Snapshot path escapes root");
  if (entries.length >= 10_000) throw new Error("Snapshot entry budget exceeded");
  const stat = await lstat(canonicalCurrent); const name = relative(canonicalRoot, canonicalCurrent) || ".";
  if (stat.isSymbolicLink()) throw new Error("Snapshot rejects symlinks");
  const identity = value => [value.dev, value.ino, value.mode, value.size, value.mtimeMs, value.ctimeMs].join(":");
  if (stat.isFile()) {
    const used = entries.reduce((total, entry) => total + (entry.type === "file" ? entry.size : 0), 0);
    if (used + stat.size > 8 * 1024 * 1024) throw new Error("Snapshot byte budget exceeded");
    const bytes = await readFile(canonicalCurrent); await seams.afterRead?.(canonicalCurrent); const after = await lstat(canonicalCurrent);
    if (identity(stat) !== identity(after) || bytes.length !== stat.size) throw new Error("Snapshot changed during read");
    const entry = { name, type: "file", mode: stat.mode, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, hash: createHash("sha256").update(bytes).digest("hex") };
    entries.push(entry); return entries;
  }
  if (!stat.isDirectory()) throw new Error("Snapshot rejects special entries");
  const entry = { name, type: "directory", mode: stat.mode, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, hash: "directory" }; entries.push(entry);
  const children = (await readdir(canonicalCurrent)).sort(); for (const child of children) await snapshotRoot(canonicalRoot, join(canonicalCurrent, child), entries, seams);
  const after = await lstat(canonicalCurrent); if (identity(stat) !== identity(after)) throw new Error("Snapshot changed during traversal");
  return entries;
}

const artifacts = [".opencode/agents/developer.md", ".opencode/agents/orchestrator.md", ".opencode/agents/reviewer.md", ".opencode/commands/oek-plan.md", ".opencode/commands/oek-review.md", ".opencode/skills/delivery-gates/SKILL.md", ".opencode/skills/independent-review/SKILL.md", ".opencode/skills/repository-discovery/SKILL.md", ".opencode/skills/tdd-evidence/SKILL.md"];
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const strictJson = bytes => { const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); return JSON.parse(text); };
async function child(file, args, cwd) {
  const output = await run(file, args, { cwd, encoding: "buffer", maxBuffer: 1024 * 1024, env: file === gitExecutable ? gitEnvironment : childEnvironment });
  return { stdout: Buffer.from(output.stdout), stderr: Buffer.from(output.stderr) };
}
function tarString(bytes, start, length) { const end = bytes.indexOf(0, start); return bytes.subarray(start, end === -1 || end > start + length ? start + length : end).toString("utf8"); }
export async function unpackPackage(archive, destination) {
  let created = false;
  try {
   await mkdir(destination, { mode: 0o700 }); created = true;
   const compressed = await readFile(archive); if (compressed.length > 8 * 1024 * 1024) throw new Error("Unsafe package archive");
   let bytes; try { bytes = gunzipSync(compressed, { maxOutputLength: 32 * 1024 * 1024 }); } catch { throw new Error("Unsafe package archive"); } let offset = 0; let ended = false;
   while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512); if (header.every(byte => byte === 0)) { ended = true; break; }
    const name = tarString(header, 0, 100); const prefix = tarString(header, 345, 155); const path = prefix ? `${prefix}/${name}` : name;
    const size = Number.parseInt(tarString(header, 124, 12).trim() || "0", 8); const type = String.fromCharCode(header[156] || 48);
    const stored = Number.parseInt(tarString(header, 148, 8).trim() || "0", 8); const check = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (!Number.isSafeInteger(stored) || stored !== check || !path || path.startsWith("/") || path.split("/").some(part => !part || part === "." || part === "..") || !Number.isSafeInteger(size) || size < 0 || offset + 512 + size > bytes.length || !["0", "\0", "5"].includes(type)) throw new Error("Unsafe package archive");
    const target = resolve(destination, path); if (!target.startsWith(`${resolve(destination)}/`)) throw new Error("Unsafe package archive");
    if (type === "5") await mkdir(target, { recursive: true, mode: 0o700 });
    else { await mkdir(dirname(target), { recursive: true, mode: 0o700 }); await writeFile(target, bytes.subarray(offset + 512, offset + 512 + size), { flag: "wx", mode: 0o600 }); }
    offset += 512 + Math.ceil(size / 512) * 512; if (offset > bytes.length) throw new Error("Unsafe package archive");
   }
   if (!ended || offset + 1024 > bytes.length || !bytes.subarray(offset, offset + 1024).every(byte => byte === 0) || bytes.subarray(offset + 1024).some(byte => byte !== 0)) throw new Error("Unsafe package archive");
  } catch (error) { if (created) await rm(destination, { recursive: true, force: true }); throw error; }
}
const identities = stat => ["dev", "ino", "mode", "size", "mtimeMs", "ctimeMs"].map(key => stat[key]);
async function stableFile(root, relativePath) {
  const base = resolve(root); const absolute = resolve(base, relativePath); if (!relativePath || absolute !== base && !absolute.startsWith(`${base}/`)) throw new Error("Unsafe installed artifact");
  const chain = [base]; let current = base; for (const part of relative(relativePath.startsWith("/") ? base : base, absolute).split("/")) if (part) { current = join(current, part); chain.push(current); }
  const before = await Promise.all(chain.map(lstat)); if (before.some((stat, index) => stat.isSymbolicLink() || (index < before.length - 1 && !stat.isDirectory())) || before.at(-1).nlink !== 1) throw new Error("Unsafe installed artifact"); const leaf = before.at(-1); if (!leaf.isFile()) throw new Error("Unsafe installed artifact");
  const bytes = await readFile(absolute); const after = await Promise.all(chain.map(lstat)); if (before.some((stat, index) => identities(stat).some((value, key) => value !== identities(after[index])[key])) || bytes.length !== leaf.size) throw new Error("Installed artifact changed during read"); return bytes;
}
function registryCore(bytes) { const registry = strictJson(bytes); const expected = [{ name: "orchestrator", type: "agent" }, { name: "developer", type: "agent" }, { name: "reviewer", type: "agent" }, { name: "oek-plan", type: "command" }, { name: "oek-review", type: "command" }, { name: "delivery-gates", type: "skill" }, { name: "independent-review", type: "skill" }, { name: "repository-discovery", type: "skill" }, { name: "tdd-evidence", type: "skill" }].sort((a, b) => a.name.localeCompare(b.name)); if (!registry || registry.schemaVersion !== 1 || registry.name !== "opencode-engineering-kit" || typeof registry.version !== "string" || typeof registry.opencode !== "string" || !Array.isArray(registry.components) || !Array.isArray(registry.bundles)) throw new Error("Packed registry is invalid"); const components = registry.components.map(component => ({ name: component?.name, type: component?.type })).sort((a, b) => String(a.name).localeCompare(String(b.name))); if (JSON.stringify(components) !== JSON.stringify(expected) || registry.bundles.length !== 1 || registry.bundles[0]?.name !== "core" || JSON.stringify([...registry.bundles[0].dependencies].sort()) !== JSON.stringify(expected.map(component => component.name))) throw new Error("Packed registry is invalid"); return registry; }
async function validateInstalled(root, registryBytes) {
  const manifestBytes = await stableFile(root, ".opencode-engineering-kit-manifest.json"); const manifest = strictJson(manifestBytes); const registry = registryCore(registryBytes); const expectedComponents = registry.components.map(component => ({ name: component.name, type: component.type })).sort((a, b) => a.name.localeCompare(b.name)); const keys = ["version", "scope", "bundle", "registrySchemaVersion", "kitVersion", "opencodeCompatibility", "components", "files"];
  if (!manifest || JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(keys.sort()) || manifest.version !== 2 || manifest.scope !== "project" || manifest.bundle !== "core" || manifest.registrySchemaVersion !== registry.schemaVersion || manifest.kitVersion !== registry.version || manifest.opencodeCompatibility !== registry.opencode || JSON.stringify(manifest.components) !== JSON.stringify(expectedComponents) || JSON.stringify(Object.keys(manifest.files ?? {}).sort()) !== JSON.stringify(artifacts)) throw new Error("Installed manifest is not canonical");
  for (const path of artifacts) { const bytes = await stableFile(root, path); if (manifest.files[path] !== hash(bytes)) throw new Error("Installed artifact checksum mismatch"); }
  return { manifestBytes, manifest, registryBytes };
}
async function evidenceDirectory(root) {
  const evidence = join(root, ".dogfood-evidence"); let created = false;
  try { await lstat(evidence); } catch (error) { if (error?.code !== "ENOENT") throw error; await mkdir(evidence, { mode: 0o700 }); created = true; }
  const stat = await lstat(evidence);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700) throw new Error("Unsafe evidence directory");
  const again = await lstat(evidence);
  if (again.dev !== stat.dev || again.ino !== stat.ino || again.mode !== stat.mode || again.mtimeMs !== stat.mtimeMs || again.ctimeMs !== stat.ctimeMs || (!created && !again.isDirectory())) throw new Error("Unsafe evidence directory");
  return evidence;
}
async function publish(evidence, name, encoded) {
  const stage = join(evidence, `.${name}-${process.pid}-${Date.now()}`), final = join(evidence, name);
  await writeFile(stage, encoded, { flag: "wx", mode: 0o600 }); const staged = await lstat(stage);
  let installed;
  try { await link(stage, final); const result = await lstat(final); if (result.dev !== staged.dev || result.ino !== staged.ino || result.nlink !== 2 || (result.mode & 0o777) !== 0o600 || result.size !== encoded.length || !Buffer.from(await readFile(final)).equals(encoded)) throw new Error("Attestation was not published safely"); installed = { dev: result.dev, ino: result.ino }; }
  finally { await unlink(stage).catch(() => {}); }
  if (installed) { const finalStat = await lstat(final); if (finalStat.dev !== installed.dev || finalStat.ino !== installed.ino || finalStat.nlink !== 1 || (finalStat.mode & 0o777) !== 0o600 || finalStat.size !== encoded.length || !Buffer.from(await readFile(final)).equals(encoded)) throw new Error("Attestation was not published safely"); }
}
async function attest(root, manifestBytes, manifest, registryBytes) {
  const evidence = await evidenceDirectory(root);
  const value = { schemaVersion: 1, manifestSha256: hash(manifestBytes), registrySha256: hash(registryBytes), registrySchemaVersion: manifest.registrySchemaVersion, registryVersion: manifest.kitVersion, bundle: manifest.bundle, kitVersion: manifest.kitVersion, artifactCount: artifacts.length, artifacts };
  await publish(evidence, "registry.json", registryBytes);
  await publish(evidence, "install-attestation.json", Buffer.from(JSON.stringify(value)));
}
async function baselineInstalled(root) {
  const exclude = join(root, ".git", "info", "exclude");
  const existing = await readFile(exclude, "utf8");
  if (!existing.split("\n").includes("/.dogfood-evidence/")) await writeFile(exclude, `${existing}${existing.endsWith("\n") ? "" : "\n"}/.dogfood-evidence/\n`, { mode: 0o600 });
  await child(gitExecutable, ["-C", root, "add", "--", ".opencode-engineering-kit-manifest.json", ...artifacts], root);
  await child(gitExecutable, ["-C", root, "-c", "user.name=Disposable Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "verified packed install"], root);
  await child(gitExecutable, ["-C", root, "status", "--porcelain=v1", "-z"], root);
}

export async function installPackedKit(root, kitRoot) {
  if (resolve(kitRoot) !== resolve(process.cwd())) throw new Error("Kit root must be the current repository");
  await evidenceDirectory(root);
  const packing = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(join(tmpdir(), "oek-dogfood-package-")));
  try {
    await child("npm", ["run", "build"], kitRoot);
    const { stdout } = await child("npm", ["pack", "--pack-destination", packing, "--json"], kitRoot);
    const packed = strictJson(stdout); if (!Array.isArray(packed) || packed.length !== 1 || !packed[0] || typeof packed[0].filename !== "string" || packed[0].filename !== basename(packed[0].filename) || !packed[0].filename.endsWith(".tgz")) throw new Error("Invalid npm pack output");
    const packageFile = join(packing, packed[0].filename);
    const unpacked = join(packing, "unpacked");
    await unpackPackage(packageFile, unpacked);
    const cli = join(unpacked, "package", "dist", "index.js"); const registryBytes = await stableFile(unpacked, "package/dist/registry/oek.registry.json"); registryCore(registryBytes);
    const before = await snapshotRoot(root);
    await child(process.execPath, [cli, "install", "opencode", "--scope", "project", "--root", root, "--dry-run"], unpacked);
    const after = await snapshotRoot(root);
    if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error("Dry-run changed the disposable root");
    await child(process.execPath, [cli, "install", "opencode", "--scope", "project", "--root", root], unpacked);
    const inspect = strictJson((await child(process.execPath, [cli, "inspect", "--root", root, "--json"], unpacked)).stdout);
    if (JSON.stringify(inspect) !== JSON.stringify({ installed: true, files: artifacts, scope: "project" })) throw new Error("Packed inspect contract rejected");
    const doctor = strictJson((await child(process.execPath, [cli, "doctor", "--root", root, "--json", "--opencode-version", "1.18.0"], unpacked)).stdout);
    if (!doctor || JSON.stringify(Object.keys(doctor).sort()) !== JSON.stringify(["checks", "code", "status"]) || doctor.code !== 0 || doctor.status !== "healthy" || !Array.isArray(doctor.checks) || doctor.checks.some(check => !check || JSON.stringify(Object.keys(check).sort()) !== JSON.stringify(["id", "status"]) || check.status !== "pass")) throw new Error("Packed doctor contract rejected");
    const { manifestBytes, manifest } = await validateInstalled(root, registryBytes); await attest(root, manifestBytes, manifest, registryBytes); await baselineInstalled(root);
  } finally { await rm(packing, { recursive: true, force: true }); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { root, kitRoot } = rootFromArguments(process.argv.slice(2));
    await prepare(root);
    if (kitRoot) await installPackedKit(root, kitRoot);
  }
  catch (error) { process.stderr.write(`Error: ${error.message}\n`); process.exitCode = 2; }
}
