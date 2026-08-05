import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../", import.meta.url);
test("all portable skills are valid Agent Skills", async () => {
  for (const name of ["repository-discovery", "tdd-evidence", "independent-review", "delivery-gates"]) {
    const text = await readFile(new URL(`components/skills/${name}/SKILL.md`, root), "utf8");
    assert.match(text, /^---\nname: [a-z0-9-]+\ndescription: .+\n---/);
  }
});
