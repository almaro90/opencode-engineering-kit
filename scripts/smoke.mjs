import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const root = await mkdtemp(join(tmpdir(), "oek-smoke-"));
try {
  const run = promisify(execFile);
  await run(process.execPath, ["dist/index.js", "install", "opencode", "--scope", "custom", "--root", root]);
  const { stdout } = await run(process.execPath, ["dist/index.js", "inspect", "--root", root, "--json"]);
  if (!JSON.parse(stdout).installed) throw new Error("built CLI did not inspect its installation");
  try {
    const { stdout } = await run(process.execPath, ["dist/index.js", "doctor", "--root", root, "--json"]);
    if (JSON.parse(stdout).status !== "healthy") throw new Error("doctor was not healthy with installed OpenCode");
  } catch (error) {
    const result = error;
    if (!result || typeof result !== "object" || !("code" in result) || result.code !== 1 || !("stdout" in result)) throw error;
    const report = JSON.parse(String(result.stdout));
    const missingOpenCode = report !== null && typeof report === "object" && report.status === "warning" && Array.isArray(report.checks)
      && report.checks.some(check => check !== null && typeof check === "object" && !Array.isArray(check) && check.id === "opencode:missing" && check.status === "warning");
    if (!missingOpenCode) throw error;
  }
} finally { await rm(root, { recursive: true, force: true }); }
