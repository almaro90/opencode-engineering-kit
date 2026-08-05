import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = process.cwd();
const legacy = /\baek(?:[-_]|\b)|(?<!opencode-)agent-engineering-kit/i;
const allowedLegacy = new Set(["README.md", "test/public-readiness.test.ts"]);
const gitleaksBin = process.env.GITLEAKS_BIN || "gitleaks";
const gitleaksUnavailable = "gitleaks unavailable: install Gitleaks or set GITLEAKS_BIN to an executable";

function contentForLegacyAudit(file, content) {
  if (file !== "scripts/check-public-readiness.mjs") return content;
  const declaration = `const legacy = ${legacy};`;
  const lines = content.match(/[^\n]*(?:\n|$)/g) ?? [];
  const declarationLines = lines.filter(line => line === declaration || line === `${declaration}\n`);
  if (declarationLines.length !== 1) {
    throw new Error(`expected exactly one legacy regex declaration in ${file}; found ${declarationLines.length}`);
  }
  return lines.filter(line => line !== declaration && line !== `${declaration}\n`).join("");
}

async function command(file, args, options = {}) {
  return run(file, args, { cwd: root, maxBuffer: 10 * 1024 * 1024, ...options });
}

const audit = await command("npm", ["audit", "--audit-level=high"]);
if (audit.stderr) process.stderr.write(audit.stderr);
if (audit.stdout) process.stdout.write(audit.stdout);

const dryRun = await command("npm", ["pack", "--dry-run"]);
process.stdout.write(dryRun.stdout);

const publicFiles = (await command("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])).stdout.split("\0").filter(Boolean);
for (const file of publicFiles) {
  try { await access(join(root, file)); }
  catch (error) { if (error?.code === "ENOENT") continue; throw error; }
  if (file.startsWith(".hermes/")) throw new Error(`public release file: ${file}`);
  if (legacy.test(file)) throw new Error(`legacy public filename: ${file}`);
  const content = contentForLegacyAudit(file, await readFile(join(root, file), "utf8"));
  if (!allowedLegacy.has(file) && legacy.test(content)) throw new Error(`legacy public content: ${file}`);
}

const readme = await readFile(join(root, "README.md"), "utf8");
for (const link of readme.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)) {
  const target = link[1];
  if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) await access(resolve(root, target));
}

const temporary = await mkdtemp(join(tmpdir(), "oek-public-readiness-"));
try {
  const packed = JSON.parse((await command("npm", ["pack", "--pack-destination", temporary, "--json"])).stdout);
  if (!Array.isArray(packed) || packed.length !== 1 || packed[0]?.name !== "opencode-engineering-kit") throw new Error("unexpected pack identity");
  const tarball = join(temporary, packed[0].filename);
  const files = (await command("tar", ["-tzf", tarball])).stdout.trim().split("\n").filter(Boolean);
  if (!files.includes("package/package.json") || !files.includes("package/dist/index.js")) throw new Error("tarball lacks runtime identity files");
  process.stdout.write(`tarball: ${basename(tarball)}\nfiles:\n${files.join("\n")}\n`);
  const extracted = join(temporary, "extracted");
  await mkdir(extracted);
  await command("tar", ["-xzf", tarball, "-C", extracted]);
  const packageContent = join(extracted, "package");
  await access(join(packageContent, "package.json"));
  const installRoot = join(temporary, "install");
  await command("npm", ["install", "--prefix", installRoot, tarball]);
  for (const bin of ["oek", "opencode-engineering-kit"]) {
    const executable = join(installRoot, "node_modules", ".bin", bin);
    const result = await run(executable, ["--help"], { cwd: installRoot });
    if (!/Usage: oek/.test(result.stdout)) throw new Error(`${bin} help identity mismatch`);
    process.stdout.write(`${bin}: --help OK\n`);
  }
  try { await command(gitleaksBin, ["--version"]); }
  catch (error) {
    if (error?.code === "ENOENT") throw new Error(gitleaksUnavailable);
    else throw error;
  }
  await command(gitleaksBin, ["dir", root, "--redact=100"]);
  await command(gitleaksBin, ["dir", packageContent, "--redact=100"]);
  process.stdout.write("gitleaks: tree and extracted package scans OK\n");
} finally {
  await rm(temporary, { recursive: true, force: true });
}
