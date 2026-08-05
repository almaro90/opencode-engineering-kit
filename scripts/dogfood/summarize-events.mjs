import { once } from "node:events";

function increment(counts, key) { if (typeof key === "string") counts.set(key, (counts.get(key) ?? 0) + 1); }

export function summarize(events) {
  const state = accumulator();
  for (const event of events) add(state, event);
  return report(state);
}

function accumulator() { return { roles: new Map(), delegations: new Map(), tools: new Map(), denials: 0, errors: 0, explicitCorrectionCycles: undefined, reviewerToDeveloperTransitions: 0, lastCompletedTaskRole: undefined, verdict: undefined, minimum: undefined, maximum: undefined }; }
function add(state, event) {
    if (!event || typeof event !== "object") return;
    if (event.tool && typeof event.tool === "object") {
      increment(state.tools, event.tool.name);
      if (event.tool.status === "permission-denied") state.denials++;
      if (event.tool.status === "error") state.errors++;
      if (event.tool.name === "task") {
        increment(state.roles, event.role); increment(state.delegations, event.delegationId);
        if (event.tool.status === "success" && (event.role === "developer" || event.role === "reviewer")) {
          if (state.lastCompletedTaskRole === "reviewer" && event.role === "developer") state.reviewerToDeveloperTransitions++;
          state.lastCompletedTaskRole = event.role;
        } else if (event.tool.status === "success") state.lastCompletedTaskRole = undefined;
      }
    }
    if (event.category === "error") state.errors++;
    if (Number.isSafeInteger(event.correctionCycles) && event.correctionCycles >= 0 && event.correctionCycles <= 1_000_000) state.explicitCorrectionCycles = state.explicitCorrectionCycles === undefined ? event.correctionCycles : Math.max(state.explicitCorrectionCycles, event.correctionCycles);
    if (typeof event.verdict === "string") state.verdict = event.verdict;
    const timestamp = typeof event.timestamp === "number" && Number.isFinite(event.timestamp) ? event.timestamp : typeof event.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
    if (!Number.isNaN(timestamp)) { state.minimum = state.minimum === undefined ? timestamp : Math.min(state.minimum, timestamp); state.maximum = state.maximum === undefined ? timestamp : Math.max(state.maximum, timestamp); }
}
function report(state) {
  const result = { durationMs: state.minimum === undefined || state.maximum === undefined ? 0 : state.maximum - state.minimum, roles: Object.fromEntries(state.roles), delegations: Object.fromEntries(state.delegations), tools: Object.fromEntries(state.tools), denials: state.denials, errors: state.errors, reviewerToDeveloperTransitions: state.reviewerToDeveloperTransitions };
  if (state.explicitCorrectionCycles !== undefined) result.correctionCycles = state.explicitCorrectionCycles;
  return state.verdict ? { ...result, verdict: state.verdict } : result;
}

export async function summarizeStream(input, output, maxLineBytes = 65536) {
  let line = Buffer.alloc(0); let discarded = false; const state = accumulator();
  for await (const chunk of input) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset); const end = newline === -1 ? chunk.length : newline;
      let emittedOversize = false;
      if (discarded) { if (newline !== -1) { add(state, { category: "error" }); discarded = false; emittedOversize = true; } }
      else if (line.length + end - offset > maxLineBytes) { line = Buffer.alloc(0); discarded = true; if (newline !== -1) { add(state, { category: "error" }); discarded = false; emittedOversize = true; } }
      else if (end > offset) line = Buffer.concat([line, chunk.subarray(offset, end)]);
      if (newline === -1) break;
      if (!discarded && !emittedOversize) { try { add(state, JSON.parse(line.toString("utf8").replace(/\r$/, ""))); } catch { add(state, { category: "error" }); } line = Buffer.alloc(0); }
      offset = newline + 1;
    }
  }
  if (discarded) add(state, { category: "error" });
  else if (line.length) { try { add(state, JSON.parse(line.toString("utf8").replace(/\r$/, ""))); } catch { add(state, { category: "error" }); } }
  if (!output.write(`${JSON.stringify(report(state))}\n`)) await once(output, "drain");
}

if (import.meta.url === `file://${process.argv[1]}`) summarizeStream(process.stdin, process.stdout).catch(() => { process.exitCode = 2; });
