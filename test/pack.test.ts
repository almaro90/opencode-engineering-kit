import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

test("npm pack ships only runtime assets and its bin can install and inspect", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "oek-pack-")); const root = await mkdtemp(join(tmpdir(), "oek-packed-root-")); const run = promisify(execFile);
  try {
    const { stdout } = await run("npm", ["pack", "--pack-destination", temporary, "--json"]);
    const pack = JSON.parse(stdout)[0]; const files = pack.files.map((file: { path: string }) => file.path);
    assert.ok(files.includes("dist/index.js")); assert.ok(files.includes("README.md"));
    assert.ok(files.includes("dist/components/agents/developer.md.tmpl"));
    assert.ok(files.includes("dist/components/commands/oek-plan.md"));
    assert.ok(files.includes("dist/components/commands/oek-review.md"));
    assert.ok(files.includes("dist/registry/oek.registry.json"));
    assert.ok(files.includes("dist/registry/ocx/registry.jsonc"));
    assert.ok(files.includes("dist/runtime/template-semantics.mjs"));
    assert.ok(files.includes("dist/runtime/template-semantics.d.mts"));
    assert.ok(!files.some((file: string) => file.startsWith("src/") || file.startsWith("test/") || file.startsWith(".github/")));
    assert.ok(!files.some((file: string) => file.startsWith("dist/test/")));
    const extracted = join(temporary, "package"); await run("tar", ["-xzf", join(temporary, pack.filename), "-C", temporary]);
    const tarballFiles = (await run("tar", ["-tzf", join(temporary, pack.filename)])).stdout.trim().split("\n");
    const readme = await readFile("README.md", "utf8");
    const relativeLinks = [...readme.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)]
      .map(link => link[1])
      .filter(target => !/^[a-z][a-z0-9+.-]*:/i.test(target));
    for (const target of relativeLinks) assert.ok(tarballFiles.includes(`package/${target}`), `README package link missing from tarball: ${target}`);
    await run(process.execPath, [join(extracted, "dist/index.js"), "install", "opencode", "--scope", "custom", "--root", root]);
    const { stdout: inspected } = await run(process.execPath, [join(extracted, "dist/index.js"), "inspect", "--root", root, "--json"]);
    assert.ok(JSON.parse(inspected).installed);
    try {
      const { stdout } = await run(process.execPath, [join(extracted, "dist/index.js"), "doctor", "--root", root, "--json"]);
      assert.equal(JSON.parse(stdout).status, "healthy");
    } catch (error) {
      assert.equal((error as { code?: number }).code, 1);
      assert.ok(JSON.parse(String((error as { stdout?: string }).stdout)).checks.some((check: { id: string }) => check.id === "opencode:missing"));
    }
  } finally { await rm(temporary, { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); }
});
