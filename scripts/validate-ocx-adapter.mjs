import { access, lstat, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { generate } from "./generate-ocx-registry.mjs";

const binary = process.env.OCX_BIN;
if (!binary) throw new Error("OCX_BIN must explicitly name the OCX executable");
if (!isAbsolute(binary)) throw new Error("OCX_BIN must be an absolute executable path");
const info = await stat(binary); await access(binary, constants.X_OK);
if (!info.isFile()) throw new Error("OCX_BIN must point to an executable file");
function execute(args) { return new Promise((resolve, reject) => { let stdout = ""; const child = spawn(binary, args, { stdio: ["ignore", "pipe", "inherit"] }); child.stdout.on("data", data => { stdout += data; }); child.once("error", reject); child.once("exit", code => code === 0 ? resolve(stdout) : reject(new Error(`OCX ${args[0]} failed with exit code ${code}`))); }); }
function contained(base, path) { if (typeof path !== "string" || !path || isAbsolute(path) || path.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Invalid OCX component path"); const value = resolve(base, path); const valueRelative = relative(resolve(base), value); if (!valueRelative || valueRelative === ".." || valueRelative.startsWith("../") || isAbsolute(valueRelative)) throw new Error("Invalid OCX component path"); return value; }
function componentName(component) { if (!component || typeof component.name !== "string" || !/^[A-Za-z0-9_-]+$/.test(component.name) || !Array.isArray(component.files)) throw new Error("Invalid OCX component manifest"); return component.name; }
async function fileBytes(base, path, error) { const value = contained(base, path); try { let directory = resolve(base); if (!(await lstat(directory)).isDirectory()) throw new Error(); for (const part of path.split("/").slice(0, -1)) { directory = join(directory, part); if (!(await lstat(directory)).isDirectory()) throw new Error(); } if (!(await lstat(value)).isFile()) throw new Error(); return await readFile(value); } catch { throw new Error(error); } }
async function snapshot(fixture) { const manifest = JSON.parse(await fileBytes(fixture, "registry.jsonc", "Invalid OCX component manifest")); if (!Array.isArray(manifest.components)) throw new Error("Invalid OCX component manifest"); return Promise.all(manifest.components.map(async component => { const name = componentName(component); const files = await Promise.all(component.files.map(async file => { if (!file || typeof file.path !== "string") throw new Error("Invalid OCX component manifest"); return { path: file.path, bytes: await fileBytes(fixture, `files/${file.path}`, `OCX fixture missing component file: ${name}/${file.path}`) }; })); return { name, files }; })); }
const version = (await execute(["--version"])).trim();
if (version !== "2.0.14") throw new Error(`OCX version ${JSON.stringify(version)} is not the expected 2.0.14`);
const fixture = await mkdtemp(join(tmpdir(), "oek-ocx-validate-"));
try {
  await generate(fixture);
  const output = join(fixture, "build");
  const components = await snapshot(fixture);
  await execute(["build", fixture, "--out", output]);
  for (const file of ["index.json", ".well-known/ocx.json"]) await fileBytes(output, file, `OCX build missing ${file}`);
  for (const component of components) {
    const name = component.name;
    await fileBytes(output, `components/${name}.json`, `OCX build missing component packument: ${name}`);
    for (const file of component.files) {
      const path = file.path;
      const actual = await fileBytes(output, `components/${name}/${path}`, `OCX build missing built component file: ${name}/${path}`);
      if (!actual.equals(file.bytes)) throw new Error(`OCX built component file differs: ${name}/${path}`);
    }
  }
} finally { await rm(fixture, { recursive: true, force: true }); }
