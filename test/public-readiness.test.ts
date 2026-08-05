import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

const root = process.cwd();
const legacy = ["aek", "agent-engineering-kit", "Agent Engineering Kit"];

function runPublicReadiness(environment: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["scripts/check-public-readiness.mjs"], {
      cwd: root,
      env: { ...process.env, ...environment },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, output }));
  });
}

test("public-readiness audits an untracked, non-ignored public file", async () => {
  const name = `.public-readiness-untracked-fixture-${randomUUID()}.txt`;
  const file = join(root, name);
  let created = false;
  try {
    await writeFile(file, "agent-engineering-kit\n", { flag: "wx" });
    created = true;
    const git = await new Promise<string>((resolve, reject) => {
      const child = spawn("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
      let output = "";
      child.stdout.on("data", chunk => { output += chunk; });
      child.on("error", reject);
      child.on("close", code => code === 0 ? resolve(output) : reject(new Error(`git ls-files failed with ${code}`)));
    });
    const files = git.split("\0");
    assert.ok(files.includes("package.json"));
    assert.ok(files.includes(name));
    const result = await runPublicReadiness();
    assert.notEqual(result.code, 0);
    assert.match(result.output, new RegExp(`legacy public content: ${name}`));
  } finally {
    if (created) await rm(file, { force: true });
  }
});

test("public-readiness audits its own content outside the legacy regex declaration", { concurrency: false }, async () => {
  const checker = join(root, "scripts/check-public-readiness.mjs");
  const original = await readFile(checker);
  try {
    await writeFile(checker, Buffer.concat([original, Buffer.from("\n// legacy AEK identity: agent-engineering-kit\n")]));
    const result = await runPublicReadiness();
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /legacy public content: scripts\/check-public-readiness\.mjs/);
  } finally {
    await writeFile(checker, original);
  }
});

test("public package metadata and package contents use the OEK identity", async () => {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "opencode-engineering-kit");
  assert.ok(!("private" in pkg));
  assert.equal(pkg.license, "Apache-2.0");
  assert.equal(typeof pkg.description, "string");
  assert.ok(pkg.keywords.includes("opencode"));
  assert.deepEqual(pkg.author, { name: "Álvaro Maraver", url: "https://github.com/almaro90" });
  assert.equal(pkg.repository.url, "git+https://github.com/almaro90/opencode-engineering-kit.git");
  assert.equal(pkg.bugs.url, "https://github.com/almaro90/opencode-engineering-kit/issues");
  assert.equal(pkg.homepage, "https://github.com/almaro90/opencode-engineering-kit#readme");
  assert.deepEqual(pkg.bin, { oek: "dist/index.js", "opencode-engineering-kit": "dist/index.js" });
  assert.deepEqual(pkg.publishConfig, { access: "public", provenance: true });
  assert.equal(pkg.scripts.prepack, "npm run build");
  assert.match(pkg.scripts.test, /--test-concurrency=1/);
  for (const file of ["README.md", "LICENSE", "SECURITY.md", "CONTRIBUTING.md", "CHANGELOG.md"]) await access(join(root, file));
});

test("public-readiness scans the tree and extracted package with configured Gitleaks", { concurrency: false }, async () => {
  const fixture = await mkdtemp(join(tmpdir(), "oek-gitleaks-fixture-"));
  const log = join(fixture, "calls.jsonl");
  const binary = join(fixture, "gitleaks");
  await writeFile(binary, `#!${process.execPath}
const { appendFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const dir = args[0] === "dir" ? args[1] : undefined;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, dir, packageJsonExists: dir !== undefined && existsSync(join(dir, "package.json")) }) + "\\n");
`);
  await chmod(binary, 0o755);
  try {
    const result = await runPublicReadiness({ GITLEAKS_BIN: binary });
    assert.equal(result.code, 0, result.output);
    const calls = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { args: string[]; dir?: string; packageJsonExists: boolean });
    const dirCalls = calls.filter(call => call.args[0] === "dir");
    assert.deepEqual(calls[0].args, ["--version"]);
    assert.equal(dirCalls.length, 2);
    assert.deepEqual(dirCalls[0].args, ["dir", root, "--redact=100"]);
    assert.deepEqual(dirCalls[1].args.slice(0, 1), ["dir"]);
    assert.ok(dirCalls[1].args.includes("--redact=100"));
    assert.equal(dirCalls[1].dir, dirCalls[1].args[1]);
    assert.notEqual(dirCalls[1].dir, root);
    assert.ok(dirCalls[1].dir?.endsWith(join("extracted", "package")));
    assert.match(dirCalls[1].dir ?? "", new RegExp(`${join(tmpdir(), "oek-public-readiness-").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^/]+/extracted/package$`));
    assert.equal(dirCalls[1].packageJsonExists, true);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("public-readiness fails closed when the configured Gitleaks binary is unavailable", async () => {
  const missing = join(tmpdir(), `oek-missing-gitleaks-${randomUUID()}`);
  const result = await runPublicReadiness({ GITLEAKS_BIN: missing });
  assert.notEqual(result.code, 0);
  assert.match(result.output, /gitleaks unavailable: install Gitleaks or set GITLEAKS_BIN to an executable/);
});

test("LICENSE contains the complete official Apache License 2.0 text", async () => {
  const license = await readFile(join(root, "LICENSE"), "utf8");
  assert.match(license, /Notwithstanding the above, nothing herein shall supersede or modify\n      the terms of any separate license agreement you may have executed\n      with Licensor regarding such Contributions\./);
  assert.match(license, /APPENDIX: How to apply the Apache License to your work\./);
  assert.match(license, /Copyright \[yyyy\] \[name of copyright owner\]/);
  assert.match(license, /limitations under the License\.\s*$/);
});

test("runtime and registry use only OEK names", async () => {
  const registry = JSON.parse(await readFile(join(root, "registry/oek.registry.json"), "utf8"));
  assert.equal(registry.name, "opencode-engineering-kit");
  assert.deepEqual(registry.components.filter((component: { type: string }) => component.type === "command").map((component: { name: string }) => component.name).sort(), ["oek-plan", "oek-review"]);
  await access(join(root, "registry/oek.registry.schema.json"));
  await access(join(root, "components/commands/oek-plan.md"));
  await access(join(root, "components/commands/oek-review.md"));
  const source = await Promise.all(["src/cli.ts", "src/manifest.ts", "src/paths.ts", "src/registry.ts", "src/templates.ts"].map(file => readFile(join(root, file), "utf8")));
  assert.match(source.join("\n"), /Usage: oek/);
  assert.match(source.join("\n"), /\.opencode-engineering-kit-manifest\.json/);
  assert.match(source.join("\n"), /\.opencode-engineering-kit-quarantine-/);
  assert.doesNotMatch(source.join("\n"), /aek-plan|aek-review|agent-engineering-kit/);
});

test("public tracked files contain no legacy identity outside this regression assertion", async () => {
  const ignore = await readFile(join(root, ".gitignore"), "utf8");
  assert.match(ignore, /^\.hermes\/$/m);
  try {
    assert.deepEqual(await readdir(join(root, ".hermes/plans")), []);
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
  }
  for (const legacyFile of ["registry/aek.registry.json", "registry/aek.registry.schema.json", "components/commands/aek-plan.md", "components/commands/aek-review.md"]) {
    await assert.rejects(access(join(root, legacyFile)));
  }
  const [readme, ...docs] = await Promise.all(["README.md", "docs/workflow.md", "docs/security-model.md", "docs/doctor-output.md", "docs/dogfood.md", "docs/architecture/opencode-conformance.md", "docs/integrations/ocx.md"].map(file => readFile(join(root, file), "utf8")));
  assert.match(readme, /old private AEK prerelease.*old CLI to uninstall it manually/i);
  docs.unshift(readme.replace(/the old private AEK prerelease, use its old CLI to uninstall it manually before\ninstalling OEK\./, ""));
  for (const text of docs) for (const value of legacy) assert.doesNotMatch(text, new RegExp(value, "i"));
});
