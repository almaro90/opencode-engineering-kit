import { execFile } from "node:child_process";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const args = process.argv.slice(2);
const localTsc = resolve("node_modules", "typescript", "bin", "tsc");
const tsc = args.length === 2 && args[0] === "--tsc" ? resolve(args[1]) : localTsc;
if (args.length && (args.length !== 2 || args[0] !== "--tsc")) throw new Error("Usage: test.mjs [--tsc ABSOLUTE_PATH]");
const build = await mkdtemp(join(tmpdir(), "oek-dogfood-build-"));
const owned = await lstat(build);
const sameOwnedDirectory = stat => stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === owned.dev && stat.ino === owned.ino;
try {
  await promisify(execFile)(process.execPath, [tsc, "--noEmit", "false", "--outDir", build]);
  await promisify(execFile)(process.execPath, [join(build, "slugify.test.js")]);
} finally {
  // This pathname check prevents deleting a replacement. A same-UID actor can
  // still race lstat and rm or rename the owned directory beyond its pathname;
  // Node exposes no directory-handle unlink primitive to close those races.
  const current = await lstat(build).catch(error => error?.code === "ENOENT" ? undefined : Promise.reject(error));
  if (current && sameOwnedDirectory(current)) await rm(build, { recursive: true, force: true });
}
