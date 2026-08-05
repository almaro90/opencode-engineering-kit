import { once } from "node:events";

const identifiers = /^[A-Za-z0-9_.:-]{1,128}$/;
export const DEFAULT_MAX_EVENTS = 10_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 65_536;
const legacyKinds = new Map([["run.started", "run"], ["run.completed", "run"], ["tool.completed", "tool"], ["review.verdict", "verdict"], ["review.correction", "correction"]]);
const toolStatuses = new Set(["success", "error", "permission-denied"]);
const verdicts = new Set(["pass", "fail", "needs-correction"]);
const invalid = () => ({ type: "invalid", category: "error", status: "error" });
const identifier = value => typeof value === "string" && identifiers.test(value) ? value : undefined;
const count = value => Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : undefined;
const timestamp = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) ? value : undefined;
const positiveSafeInteger = value => Number.isSafeInteger(value) && value > 0;

function validatedOptions(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("Invalid sanitizer options");
  const allowed = new Set(["maxLineBytes", "maxEvents", "maxOutputBytes"]);
  if (Object.keys(options).some(key => !allowed.has(key))) throw new Error("Invalid sanitizer options");
  const result = {
    maxLineBytes: options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
    maxEvents: options.maxEvents ?? DEFAULT_MAX_EVENTS,
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
  };
  if (!Object.values(result).every(positiveSafeInteger)) throw new Error("Invalid sanitizer options");
  return result;
}

function cliOptions(args) {
  if (args.length === 0) return {};
  if (args.length !== 4) throw new Error("Invalid sanitizer options");
  const result = {};
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]];
    const key = flag === "--max-events" ? "maxEvents" : flag === "--max-output-bytes" ? "maxOutputBytes" : undefined;
    if (!key || key in result || !/^[1-9][0-9]*$/.test(value)) throw new Error("Invalid sanitizer options");
    const limit = Number(value);
    if (!positiveSafeInteger(limit)) throw new Error("Invalid sanitizer options");
    result[key] = limit;
  }
  if (!("maxEvents" in result) || !("maxOutputBytes" in result)) throw new Error("Invalid sanitizer options");
  return result;
}

function common(value, type, category, part) {
  const result = { type, category };
  const at = timestamp(value.timestamp); if (at !== undefined) result.timestamp = at;
  for (const [key, source] of [["sessionId", part?.sessionID ?? value.sessionID ?? value.sessionId], ["delegationId", part?.delegationID ?? value.delegationId], ["role", value.role], ["agent", value.agent], ["provider", value.provider], ["model", value.model]]) {
    const item = identifier(source); if (item) result[key] = item;
  }
  return result;
}

function taskEvent(value, type, status, role, delegationId, sessionSource) {
  const result = { type, category: "tool" };
  const at = timestamp(value.timestamp); if (at !== undefined) result.timestamp = at;
  const sessionId = identifier(sessionSource ?? value.sessionID ?? value.sessionId); if (sessionId) result.sessionId = sessionId;
  if (role === "developer" || role === "reviewer") result.role = role;
  const delegation = identifier(delegationId); if (delegation) result.delegationId = delegation;
  result.tool = { name: "task", status };
  return result;
}

export function sanitizeEvent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.type !== "string") return invalid();
  if (value.type === "text" || value.type === "reasoning") return undefined;
  if (value.type === "step_start" || value.type === "step_finish") {
    if (!value.part || typeof value.part !== "object" || Array.isArray(value.part)) return invalid();
    return common(value, value.type, "step", value.part);
  }
  if (value.type === "tool_use") {
    const part = value.part;
    if (!part || typeof part !== "object" || Array.isArray(part) || part.type !== "tool" || !part.state || typeof part.state !== "object") return invalid();
    const name = identifier(part.tool);
    const status = part.state.status === "completed" ? "success" : part.state.status === "error" ? "error" : part.state.status === "permission-denied" ? "permission-denied" : undefined;
    if (!name || !status) return invalid();
    if (name === "task") {
      const input = part.state.input;
      const role = input && typeof input === "object" && !Array.isArray(input) && (input.subagent_type === "developer" || input.subagent_type === "reviewer") ? input.subagent_type : undefined;
      const metadata = part.state.metadata;
      const delegationId = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? identifier(metadata.sessionId) : undefined;
      return taskEvent(value, "tool_use", status, role, delegationId, part.sessionID);
    }
    return { ...common(value, "tool_use", "tool", part), tool: { name, status } };
  }
  if (value.type === "error") return { ...common(value, "error", "error"), status: "error" };
  const category = legacyKinds.get(value.type);
  if (!category) return invalid();
  if (category === "tool") {
    const name = value.tool && typeof value.tool === "object" ? identifier(value.tool.name) : undefined;
    const status = value.tool && typeof value.tool === "object" && toolStatuses.has(value.tool.status) ? value.tool.status : undefined;
    if (!name || !status) return invalid();
    if (name === "task") return taskEvent(value, value.type, status, value.role, value.delegationId);
  }
  const result = common(value, value.type, category);
  if (category === "tool") result.tool = { name: identifier(value.tool.name), status: value.tool.status };
  const cycles = count(value.correctionCycles); if (cycles !== undefined) result.correctionCycles = cycles;
  if (category === "verdict") { if (!verdicts.has(value.verdict)) return invalid(); result.verdict = value.verdict; }
  return result;
}

class JsonLine {
  constructor() { this.stack = []; this.root = "value"; this.token = undefined; this.type = undefined; this.bad = false; }
  value(value) { const parent = this.stack.at(-1); if (!parent) { if (this.root !== "value") return this.bad = true; this.root = "done"; return; } if (parent.kind === "object" && parent.state === "value") { if (this.stack.length === 1 && parent.key === "type") this.type = value; parent.state = "comma"; } else if (parent.kind === "array" && parent.state === "value") parent.state = "comma"; else this.bad = true; }
  start(ch) { const parent = this.stack.at(-1); const expected = !parent ? this.root === "value" : parent.state === "value";
    if (!expected) return this.bad = true;
    if (ch === "{") { if (this.stack.length >= 128) return this.bad = true; this.stack.push({ kind: "object", state: "key", key: "" }); return; }
    if (ch === "[") { if (this.stack.length >= 128) return this.bad = true; this.stack.push({ kind: "array", state: "value" }); return; }
    if (ch === '"') { this.token = { kind: "string", value: "", escape: "" }; return; }
    if (ch === "-") { this.token = { kind: "number", value: ch, state: "minus" }; return; }
    if (ch === "0") { this.token = { kind: "number", value: ch, state: "zero" }; return; }
    if (/[1-9]/.test(ch)) { this.token = { kind: "number", value: ch, state: "int" }; return; }
    if (/[tfn]/.test(ch)) { this.token = { kind: "literal", value: ch }; return; }
    this.bad = true;
  }
  append(value) { if (this.token.value.length <= 16) this.token.value += value; }
  close(ch) { const frame = this.stack.pop(); if (!frame || (ch === "}" && frame.kind !== "object") || (ch === "]" && frame.kind !== "array") || (frame.kind === "object" && !["key", "comma"].includes(frame.state)) || (frame.kind === "array" && !["value", "comma"].includes(frame.state))) return this.bad = true; this.value(undefined); }
  feed(ch) { if (this.bad) return; if (this.token) return this.feedToken(ch);
    if (/[ \t\r\n]/.test(ch)) return; const frame = this.stack.at(-1);
    if (frame?.kind === "object") { if (frame.state === "key") { if (ch === "}") return this.close(ch); if (ch === '"') { this.token = { kind: "key", value: "", escape: "" }; return; } return this.bad = true; } if (frame.state === "colon") { if (ch !== ":") return this.bad = true; frame.state = "value"; return; } if (frame.state === "comma") { if (ch === "}") return this.close(ch); if (ch === ",") { frame.state = "afterComma"; return; } return this.bad = true; } if (frame.state === "afterComma") { if (ch === '"') { this.token = { kind: "key", value: "", escape: "" }; return; } return this.bad = true; } }
    if (frame?.kind === "array" && frame.state === "comma") { if (ch === "]") return this.close(ch); if (ch === ",") { frame.state = "afterComma"; return; } return this.bad = true; }
    if (frame?.kind === "array" && frame.state === "afterComma") return this.start(ch);
    if (ch === "}" || ch === "]") return this.close(ch); this.start(ch);
  }
  feedToken(ch) { const token = this.token;
    if (token.kind === "string" || token.kind === "key") { if (token.escape) { if (token.escape === "u") { if (!/^[0-9a-fA-F]$/.test(ch)) return this.bad = true; token.escape += ch; if (token.escape.length === 5) { this.append(String.fromCharCode(parseInt(token.escape.slice(1), 16))); token.escape = ""; } return; } const escapes = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }; if (ch === "u") { token.escape = "u"; return; } if (!(ch in escapes)) return this.bad = true; this.append(escapes[ch]); token.escape = ""; return; } if (ch === "\\") { token.escape = "x"; return; } if (ch === '"') { this.token = undefined; const frame = this.stack.at(-1); if (token.kind === "key") { frame.key = token.value; frame.state = "colon"; } else this.value(token.value); return; } if (ch < " ") return this.bad = true; this.append(ch); return; }
    if (token.kind === "number") {
      const digit = /[0-9]/.test(ch);
      if (token.state === "minus") { if (!digit) return this.bad = true; token.state = ch === "0" ? "zero" : "int"; this.append(ch); return; }
      if (token.state === "zero") { if (digit) return this.bad = true; if (ch === ".") { token.state = "dot"; this.append(ch); return; } if (ch === "e" || ch === "E") { token.state = "exp"; this.append(ch); return; } }
      else if (token.state === "int") { if (digit) { this.append(ch); return; } if (ch === ".") { token.state = "dot"; this.append(ch); return; } if (ch === "e" || ch === "E") { token.state = "exp"; this.append(ch); return; } }
      else if (token.state === "dot") { if (!digit) return this.bad = true; token.state = "fraction"; this.append(ch); return; }
      else if (token.state === "fraction") { if (digit) { this.append(ch); return; } if (ch === "e" || ch === "E") { token.state = "exp"; this.append(ch); return; } }
      else if (token.state === "exp") { if (ch === "+" || ch === "-") { token.state = "expSign"; this.append(ch); return; } if (digit) { token.state = "expDigits"; this.append(ch); return; } return this.bad = true; }
      else if (token.state === "expSign") { if (!digit) return this.bad = true; token.state = "expDigits"; this.append(ch); return; }
      else if (token.state === "expDigits" && digit) { this.append(ch); return; }
      if (!new Set(["zero", "int", "fraction", "expDigits"]).has(token.state)) return this.bad = true;
      this.token = undefined; this.value(undefined); return this.feed(ch);
    }
    if (/[A-Za-z]/.test(ch)) { this.append(ch); return; } if (!["true", "false", "null"].includes(token.value)) return this.bad = true; this.token = undefined; this.value(undefined); this.feed(ch);
  }
  finish() { if (this.token?.kind === "number") { if (!new Set(["zero", "int", "fraction", "expDigits"]).has(this.token.state)) this.bad = true; else { this.token = undefined; this.value(undefined); } } if (this.bad || this.token || this.stack.length || this.root !== "done") return invalid(); return this.type === "text" || this.type === "reasoning" ? undefined : invalid(); }
}

export async function sanitizeStream(input, output, options = {}) {
  const { maxLineBytes, maxEvents, maxOutputBytes } = validatedOptions(options);
  let emittedEvents = 0; let emittedBytes = 0;
  const emit = async value => {
    if (value === undefined) return;
    const jsonl = `${JSON.stringify(value)}\n`;
    const bytes = Buffer.byteLength(jsonl);
    if (emittedEvents + 1 > maxEvents || emittedBytes + bytes > maxOutputBytes) throw new Error("Sanitized evidence budget exceeded");
    emittedEvents++; emittedBytes += bytes;
    if (!output.write(jsonl)) await once(output, "drain");
  };
  let decoder = new TextDecoder("utf-8", { fatal: true }); let line = new JsonLine(); let raw = ""; let invalidUtf8 = false;
  const complete = async () => { let event; if (invalidUtf8) line.bad = true; if (raw !== undefined) try { event = JSON.parse(raw.replace(/\r$/, "")); } catch {} await emit(raw === undefined ? line.finish() : sanitizeEvent(event)); line = new JsonLine(); raw = ""; invalidUtf8 = false; decoder = new TextDecoder("utf-8", { fatal: true }); };
  const consume = async ch => { if (ch === "\n") return complete(); line.feed(ch); if (raw !== undefined) { raw += ch; if (Buffer.byteLength(raw) > maxLineBytes) raw = undefined; } };
  for await (const chunk of input) { let start = 0; for (let index = 0; index <= chunk.length; index++) if (index === chunk.length || chunk[index] === 10) { try { if (!invalidUtf8) for (const ch of decoder.decode(chunk.subarray(start, index), { stream: true })) await consume(ch); } catch { invalidUtf8 = true; raw = undefined; decoder = new TextDecoder("utf-8", { fatal: true }); } if (index < chunk.length) { try { if (!invalidUtf8) for (const ch of decoder.decode()) await consume(ch); } catch { invalidUtf8 = true; } await complete(); } start = index + 1; } }
  try { if (!invalidUtf8) for (const ch of decoder.decode()) await consume(ch); } catch { invalidUtf8 = true; raw = undefined; }
  if (invalidUtf8 || line.root !== "value" || line.stack.length || line.token || line.bad) await complete();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try { await sanitizeStream(process.stdin, process.stdout, cliOptions(process.argv.slice(2))); }
  catch (error) { process.stderr.write(`${error instanceof Error && ["Invalid sanitizer options", "Sanitized evidence budget exceeded"].includes(error.message) ? error.message : "Sanitizer failed"}\n`); process.exitCode = 2; }
}
