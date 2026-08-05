import { constants, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname, parse, resolve, sep } from "node:path";

export type FaultPoint = "before-write" | "after-write" | "before-replace" | "after-verify" | "before-cleanup" | "before-manifest";
let faultHook: ((point: FaultPoint, relative: string) => Promise<void> | void) | undefined;
/** Test-only deterministic interruption point; never set by the CLI. */
export function setFaultHookForTest(hook?: typeof faultHook): void { faultHook = hook; }
export async function faultForTest(point: FaultPoint, relative: string): Promise<void> { await faultHook?.(point, relative); }

export function contained(root: string, relative: string): string {
  if (!relative || relative.includes("\0") || relative.startsWith("/") || relative.split(/[\\/]/).some(part => part === ".." || !part)) throw new Error("Invalid path");
  const base = resolve(root); const full = resolve(base, relative);
  if (!full.startsWith(`${base}${sep}`)) throw new Error("Path traversal rejected");
  return full;
}
export async function assertSafeRoot(root: string): Promise<void> {
  const absolute = resolve(root);
  for (let current = absolute;; current = dirname(current)) {
    const stat = await lstat(current).catch(() => undefined);
    if (!stat) throw new Error("Destination root does not exist");
    if (stat.isSymbolicLink()) throw new Error("Symlink destination rejected");
    if (current === absolute && !stat.isDirectory()) throw new Error("Destination root must be a directory");
    if (current === parse(current).root) return;
  }
}
export async function assertNoSymlink(root: string, relative: string): Promise<void> {
  await assertSafeRoot(root);
  for (let i = 1, parts = relative.split("/"); i <= parts.length; i++) {
    const stat = await lstat(contained(root, parts.slice(0, i).join("/"))).catch(() => undefined);
    if (stat?.isSymbolicLink()) throw new Error("Symlink destination rejected");
  }
}
export function hasErrorCode(error: unknown, code: string): boolean { return typeof error === "object" && error !== null && "code" in error && error.code === code; }
export interface FileIdentity { dev: number; ino: number }
interface StableFile { handle: FileHandle; content: Buffer; stat: Stats }
async function stableFile(path: string): Promise<StableFile | undefined> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Destination must be a regular file");
    return { handle, content: await handle.readFile(), stat };
  } catch (error) { await handle?.close(); if (hasErrorCode(error, "ENOENT")) return undefined; throw error; }
}
export async function safeRead(root: string, relative: string): Promise<Buffer | undefined> {
  return (await safeReadWithIdentity(root, relative))?.content;
}
export async function safeReadWithIdentity(root: string, relative: string): Promise<{ content: Buffer; identity: FileIdentity } | undefined> {
  await assertNoSymlink(root, relative);
  const file = await stableFile(contained(root, relative));
  if (!file) return undefined;
  await file.handle.close(); return { content: file.content, identity: { dev: file.stat.dev, ino: file.stat.ino } };
}
async function parents(root: string, relative: string): Promise<void> { await mkdir(dirname(contained(root, relative)), { recursive: true }); await assertNoSymlink(root, relative); }
async function removeCreatedIfSame(root: string, relative: string, created: Stats, expected: Buffer): Promise<boolean> {
  const destination = contained(root, relative); const directory = await quarantine(root, relative); const previous = `${directory}/previous`;
  await rename(destination, previous);
  const isolated = await stableFile(previous); const ours = !!isolated && same(isolated.stat, created) && isolated.content.equals(expected);
  await isolated?.handle.close();
  if (!ours) {
    // link is create-only, so a concurrent replacement cannot be overwritten while restoring.
    if (!await lstat(destination).catch(() => undefined)) {
      try { await link(previous, destination); await rm(previous); } catch { /* retain quarantine as recovery evidence */ }
    }
    return false;
  }
  await rm(directory, { recursive: true, force: true }); return true;
}
/** Creates an artifact only when its final destination remains absent. */
export async function createOnly(root: string, relative: string, content: string): Promise<FileIdentity> {
  await parents(root, relative); await faultForTest("before-write", relative);
  const destination = contained(root, relative); let handle: FileHandle | undefined; let created: Stats | undefined;
  try {
    handle = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = await handle.stat(); await handle.writeFile(content); await handle.sync(); await handle.close(); handle = undefined;
    await faultForTest("after-write", relative);
    return { dev: created.dev, ino: created.ino };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (created && !await removeCreatedIfSame(root, relative, created, Buffer.from(content))) throw new Error(`${(error as Error).message}; recovery required: created artifact was replaced`);
    throw error;
  }
}
function same(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean { return a.dev === b.dev && a.ino === b.ino; }
async function quarantine(root: string, relative: string): Promise<string> {
  const directory = contained(root, `${dirname(relative) === "." ? "" : `${dirname(relative)}/`}.opencode-engineering-kit-quarantine-${randomUUID()}`);
  await mkdir(directory, { mode: 0o700 }); return directory;
}
/** Removes only the exact checked file, retaining a quarantine if recovery is required. */
export async function removeIfUnchanged(root: string, relative: string, expected: string, identity?: FileIdentity): Promise<boolean> {
  const destination = contained(root, relative); const file = await stableFile(destination);
  if (!file) return false;
  try {
    if (file.content.toString() !== expected || (identity && !same(file.stat, identity))) return false;
    await faultForTest("before-replace", relative);
    const directory = await quarantine(root, relative); const previous = `${directory}/previous`;
    await rename(destination, previous);
    const isolated = await stableFile(previous);
    const unchanged = !!isolated && isolated.content.toString() === expected && same(isolated.stat, file.stat);
    await isolated?.handle.close();
    if (!unchanged) {
      if (!await lstat(destination).catch(() => undefined)) await rename(previous, destination);
      return false;
    }
    await faultForTest("after-verify", relative);
    if (await lstat(destination).catch(() => undefined)) return false;
    await faultForTest("before-cleanup", relative);
    await rm(directory, { recursive: true, force: true }); return true;
  } catch (error) {
    // Do not overwrite a concurrent replacement. Leaving the quarantine is intentional recovery evidence.
    throw error;
  } finally { await file.handle.close(); }
}
export async function withRootLock<T>(root: string, work: () => Promise<T>): Promise<T> { await assertSafeRoot(root); return work(); }
