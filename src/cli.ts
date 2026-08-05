import { install } from "./commands/install.js";
import { inspect } from "./commands/inspect.js";
import { uninstall } from "./commands/uninstall.js";
import { diagnose } from "./commands/doctor.js";
import { variantDefaults } from "./templates.js";

export interface CliResult { code: number; stdout: string; stderr: string }
const help = "Usage: oek <install|inspect|doctor|uninstall> [options]\n\nInstall: install opencode --scope custom|global|project --root PATH [--dry-run] [--json] [--model-ROLE PROVIDER/MODEL] [--variant-orchestrator ID] [--variant-developer ID] [--variant-reviewer ID]\nVariants are provider-specific OpenCode IDs; defaults are high for every agent.\nCore bundle: 3 agents, 4 skills, and 2 native commands: oek-plan, oek-review.\nInstallation is create-only: no overwrite, update, or force; on collision review the destination and manually uninstall and reinstall.\nProject scope is recommended. Custom and global scopes require an explicit configuration root; --root is mandatory for every scope.\n";
type Options = Record<string, string | boolean>;
const allowed: Record<string, string[]> = { install: ["root", "scope", "dry-run", "json", "model-orchestrator", "model-developer", "model-reviewer", "variant-orchestrator", "variant-developer", "variant-reviewer"], inspect: ["root", "json"], doctor: ["root", "json", "opencode-version"], uninstall: ["root", "json", "dry-run"] };
function options(command: string, args: string[]): Options {
  const result: Options = {}; const bools = new Set(["dry-run", "json"]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]; if (!arg.startsWith("--") || arg === "--") throw new Error(`Unknown positional or option: ${arg}`);
    const key = arg.slice(2); if (!allowed[command]?.includes(key)) throw new Error(`Unknown option: ${arg}`);
    if (bools.has(key)) { if (result[key] || args[i + 1]?.startsWith("--") === false) throw new Error(`Boolean option must not have a value: ${arg}`); result[key] = true; }
    else { const value = args[++i]; if (!value || value.startsWith("--")) throw new Error(`Option requires a value: ${arg}`); result[key] = value; }
  }
  return result;
}
export async function runCli(args: string[]): Promise<CliResult> {
  if (!args.length || args.length === 1 && ["--help", "-h"].includes(args[0])) return { code: 0, stdout: help, stderr: "" };
  const [command, target] = args;
  if (!allowed[command]) return { code: 2, stdout: "", stderr: `Unknown command: ${command}\n${help}` };
  try {
    const tail = command === "install" ? args.slice(2) : args.slice(1); const opts = options(command, tail);
    if (command === "install") {
      if (target !== "opencode") throw new Error("install requires target 'opencode'");
      const root = String(opts.root ?? ""); const scope = opts.scope;
      if (!root || typeof scope !== "string" || !["custom", "global", "project"].includes(scope)) throw new Error("install requires --scope custom|global|project and --root PATH");
      const models = Object.fromEntries(["orchestrator", "developer", "reviewer"].flatMap(role => opts[`model-${role}`] ? [[role, String(opts[`model-${role}`])]] : []));
      const variants = Object.fromEntries(["orchestrator", "developer", "reviewer"].map(role => [role, opts[`variant-${role}`] ? String(opts[`variant-${role}`]) : variantDefaults[role as keyof typeof variantDefaults]]));
      const result = await install({ root, scope: scope as "custom" | "global" | "project", dryRun: opts["dry-run"] === true, models, variants });
      return { code: result.collisions.length ? 1 : 0, stdout: opts["dry-run"] === true ? formatInstall(result.actions, result.message, opts.json === true) : format(withoutActions(result), opts.json === true), stderr: "" };
    }
    const root = String(opts.root ?? ""); if (!root) throw new Error(`${command} requires --root PATH`);
    if (command === "inspect") { const result = await inspect(root); return { code: result.status === "recovery-required" ? 1 : result.status ? 2 : 0, stdout: format(result, opts.json === true), stderr: "" }; }
    if (command === "uninstall") return { code: 0, stdout: format(await uninstall(root, opts["dry-run"] === true), opts.json === true), stderr: "" };
    const version = opts["opencode-version"]; const report = await diagnose(root, typeof version === "string" ? version : undefined); return { code: report.code, stdout: formatDoctor(report, opts.json === true), stderr: "" };
  } catch (error) { return { code: 2, stdout: "", stderr: `Error: ${(error as Error).message}\n` }; }
}
function withoutActions(result: Awaited<ReturnType<typeof install>>): Omit<typeof result, "actions"> { const { actions, ...legacy } = result; void actions; return legacy; }
function formatInstall(actions: import("./commands/install.js").InstallAction[], message: string | undefined, json: boolean): string { return json ? `${JSON.stringify({ actions, ...(message ? { message } : {}) })}\n` : `${[...actions.map(action => `${action.action} ${action.path}`), ...(message ? [message] : [])].join("\n")}\n`; }
function formatDoctor(report: import("./commands/doctor.js").DoctorReport, json: boolean): string { return json ? `${JSON.stringify(report)}\n` : `${[...report.checks.map(item => `${item.status.toUpperCase()} ${item.id}`), ...(report.recovery ? [report.recovery] : [])].join("\n")}\n`; }
function format(value: unknown, json: boolean): string {
  if (json) return `${JSON.stringify(value)}\n`;
  if (value && typeof value === "object") return `${Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${Array.isArray(item) ? item.join(", ") : String(item)}`).join("\n")}\n`;
  return `${String(value)}\n`;
}
