import { chmod, cp, mkdir, rm, writeFile } from "node:fs/promises";

await rm("dist/adapters", { recursive: true, force: true });
await rm("dist/kit/skills", { recursive: true, force: true });
await rm("dist/components", { recursive: true, force: true });
await rm("dist/registry", { recursive: true, force: true });
await rm("dist/runtime", { recursive: true, force: true });
await mkdir("dist", { recursive: true });
await cp("components", "dist/components", { recursive: true });
await cp("registry", "dist/registry", { recursive: true });
await cp("runtime", "dist/runtime", { recursive: true });
await writeFile("dist/index.js", '#!/usr/bin/env node\nimport "./src/index.js";\n');
await chmod("dist/index.js", 0o755);
