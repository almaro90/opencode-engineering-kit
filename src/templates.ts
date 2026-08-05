import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadRegistry, type Component } from "./registry.js";
import { resolveBundle } from "./resolver.js";
import { defaults, renderAgentTemplate, validModel, validVariant, variantDefaults } from "../runtime/template-semantics.mjs";

export { defaults, renderAgentTemplate, validModel, validVariant, variantDefaults };
export const agents = ["orchestrator", "developer", "reviewer"] as const;
export const skills = ["repository-discovery", "tdd-evidence", "independent-review", "delivery-gates"] as const;
export const commands = ["oek-plan", "oek-review"] as const;
export type Agent = typeof agents[number];
const assetRoot = new URL("../", import.meta.url);
async function component(name: string, type: Component["type"]): Promise<Component> { const registry = await loadRegistry(); const resolved = resolveBundle(registry, "core").find(item => item.name === name && item.type === type); const found = registry.components.find(item => item.name === resolved?.name); if (!found || found.files.length !== 1) throw new Error("Invalid component template"); return found; }
export async function agentTemplate(role: Agent, model: string, variant = variantDefaults[role]): Promise<string> {
  if (!validModel(model)) throw new Error("Invalid model ID");
  if (!validVariant(variant)) throw new Error("Invalid variant ID");
  const source = (await component(role, "agent")).files[0]; if (!source.endsWith(".md.tmpl")) throw new Error("Invalid agent template");
  return renderAgentTemplate(await readFile(new URL(source, assetRoot), "utf8"), role, model, variant);
}
export async function skillTemplate(name: typeof skills[number]): Promise<string> {
  const source = (await component(name, "skill")).files[0]; if (!source.endsWith("/SKILL.md")) throw new Error("Invalid skill template"); return readFile(new URL(source, assetRoot), "utf8");
}
export async function commandTemplate(name: typeof commands[number]): Promise<string> {
  const source = (await component(name, "command")).files[0]; if (!source.startsWith("components/commands/") || !source.endsWith(".md")) throw new Error("Invalid command template"); return readFile(new URL(source, assetRoot), "utf8");
}
export function assetsAvailable(): string { return fileURLToPath(assetRoot); }
