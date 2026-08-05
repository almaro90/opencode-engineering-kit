import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate } from "./generate-ocx-registry.mjs";

async function files(directory, prefix = "") { const entries = await readdir(directory, { withFileTypes: true }); return (await Promise.all(entries.map(entry => entry.isDirectory() ? files(join(directory, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]))).flat().sort(); }
const output = await mkdtemp(join(tmpdir(), "oek-ocx-drift-"));
try {
  await generate(output); const committed = new URL("../registry/ocx/", import.meta.url).pathname;
  assert.deepEqual(await files(output), await files(committed));
  for (const file of await files(output)) assert.equal(await readFile(join(output, file), "utf8"), await readFile(join(committed, file), "utf8"), `OCX output drift: ${file}`);
} finally { await rm(output, { recursive: true, force: true }); }
