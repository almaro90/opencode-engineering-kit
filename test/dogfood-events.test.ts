import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

const scripts = join(process.cwd(), "scripts", "dogfood");

function runScript(script: string, input: string | Array<string | Buffer>, args: string[] = []): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(scripts, script), ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
    for (const chunk of Array.isArray(input) ? input : [input]) child.stdin.write(chunk);
    child.stdin.end();
  });
}

test("sanitizer enforces prospective global event and exact JSONL byte budgets", async () => {
  const event = { type: "error", timestamp: 1 };
  const line = '{"type":"error","category":"error","timestamp":1,"status":"error"}\n';
  const input = `${JSON.stringify(event)}\n`.repeat(3);
  const exactEvents = await runScript("sanitize-events.mjs", input, ["--max-events", "2", "--max-output-bytes", "1000"]);
  assert.equal(exactEvents.code, 2);
  assert.equal(exactEvents.stdout, line.repeat(2));
  assert.doesNotMatch(exactEvents.stderr, /2|1000/);
  const exactBytes = await runScript("sanitize-events.mjs", `${JSON.stringify(event)}\n`, ["--max-events", "1", "--max-output-bytes", String(Buffer.byteLength(line))]);
  assert.equal(exactBytes.code, 0, exactBytes.stderr);
  assert.equal(exactBytes.stdout, line);
  const excessByte = await runScript("sanitize-events.mjs", `${JSON.stringify(event)}\n${JSON.stringify(event)}\n`, ["--max-events", "2", "--max-output-bytes", String(2 * Buffer.byteLength(line) - 1)]);
  assert.equal(excessByte.code, 2);
  assert.equal(excessByte.stdout, line);
  assert.match(excessByte.stderr, /Sanitized evidence budget exceeded/);
});

test("sanitizer budgets only emitted records and rejects malformed limits without leaks", async () => {
  const marker = "OVER_BUDGET_RAW_SECRET";
  const input = [
    { type: "text", payload: marker.repeat(10_000) },
    { type: "reasoning", payload: marker.repeat(10_000) },
    { type: "unknown", payload: marker },
    { type: "error", timestamp: 1, prompt: marker },
  ].map(value => JSON.stringify(value)).join("\n") + "\n";
  const result = await runScript("sanitize-events.mjs", input, ["--max-events", "1", "--max-output-bytes", "1000"]);
  assert.equal(result.code, 2);
  assert.deepEqual(result.stdout.trim().split("\n").map(line => JSON.parse(line)), [{ type: "invalid", category: "error", status: "error" }]);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, new RegExp(marker));
  for (const args of [
    ["--max-events", "0", "--max-output-bytes", "1"],
    ["--max-events", "-1", "--max-output-bytes", "1"],
    ["--max-events", "1.5", "--max-output-bytes", "1"],
    ["--max-events", "9007199254740992", "--max-output-bytes", "1"],
    ["--max-events", "not-a-number", "--max-output-bytes", "1"],
    ["--max-events", "1", "--max-events", "2"],
    ["--unknown", "1", "--max-output-bytes", "1"],
  ]) {
    const malformed = await runScript("sanitize-events.mjs", "", args);
    assert.equal(malformed.code, 2);
    assert.equal(malformed.stdout, "");
    assert.equal(malformed.stderr, "Invalid sanitizer options\n");
  }
});

test("programmatic sanitizer and runner limits fail closed without reflecting invalid values", async () => {
  const sanitizer = await import(`file://${join(scripts, "sanitize-events.mjs")}`);
  const runner = await import(`file://${join(scripts, "run.mjs")}`);
  const invalidLimits: unknown[] = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "not-a-number", Number.NaN];
  const sink = () => new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  for (const key of ["maxEvents", "maxOutputBytes"] as const) {
    for (const value of invalidLimits) {
      await assert.rejects(sanitizer.sanitizeStream(Readable.from([]), sink(), { [key]: value }), error => error instanceof Error && error.message === "Invalid sanitizer options");
      await assert.rejects(runner.runLive("/not-used", { [key]: value }), error => error instanceof Error && error.message === "Invalid evidence budget options");
    }
  }
  await assert.rejects(sanitizer.sanitizeStream(Readable.from([]), sink(), { unknown: "UNTRUSTED_OPTION_VALUE" }), error => error instanceof Error && error.message === "Invalid sanitizer options");
});

function runRunner(root: string, executable: string, mode: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(scripts, "run.mjs"), "--root", root, "--opencode", executable, ...mode], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject); child.on("close", code => resolvePromise({ code, stdout, stderr }));
  });
}

test("sanitizer reconstructs an allowlisted record and fails closed without raw markers", async () => {
  const markers = ["PROMPT_SECRET", "MESSAGE_SECRET", "REASONING_SECRET", "SOURCE_SECRET", "PATCH_SECRET", "FILE_SECRET", "COMMAND_SECRET", "OUTPUT_SECRET", "PAYLOAD_SECRET", "ENV_SECRET", "TOKEN_SECRET", "/outside/disposable"];
  const input = `${JSON.stringify({
    type: "tool.completed", sessionID: "session_123", delegationId: "delegation_456", role: "developer", provider: "openai", model: "safe-model", timestamp: "2026-08-02T20:21:21.000Z",
    tool: { name: "write", status: "success", input: { marker: "PAYLOAD_SECRET" }, output: "OUTPUT_SECRET", command: "COMMAND_SECRET" },
    prompt: "PROMPT_SECRET", messages: "MESSAGE_SECRET", reasoning: "REASONING_SECRET", source: "SOURCE_SECRET", patch: "PATCH_SECRET", file: "FILE_SECRET", env: "ENV_SECRET", tokens: "TOKEN_SECRET", path: "/outside/disposable",
  })}\nnot-json\n${JSON.stringify({ type: "unknown.event", prompt: "PROMPT_SECRET" })}\n`;
  const result = await runScript("sanitize-events.mjs", input);
  assert.equal(result.code, 0, result.stderr);
  const output = result.stdout.trim();
  for (const marker of markers) assert.doesNotMatch(output, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.deepEqual(output.split("\n").map(line => JSON.parse(line)), [
    { type: "tool.completed", category: "tool", sessionId: "session_123", delegationId: "delegation_456", role: "developer", provider: "openai", model: "safe-model", timestamp: "2026-08-02T20:21:21.000Z", tool: { name: "write", status: "success" } },
    { type: "invalid", category: "error", status: "error" },
    { type: "invalid", category: "error", status: "error" },
  ]);
});

test("sanitizer recognizes OpenCode JSON event parts without retaining text or reasoning", async () => {
  const { sanitizeEvent } = await import(`file://${join(scripts, "sanitize-events.mjs")}`);
  assert.equal(sanitizeEvent({ type: "text", part: { text: "TEXT_SECRET" } }), undefined);
  assert.equal(sanitizeEvent({ type: "reasoning", part: { text: "REASONING_SECRET" } }), undefined);
  const input = [
    { type: "step_start", timestamp: 1722620000000, part: { sessionID: "ses_1", messageID: "msg_1", type: "step-start" } },
    { type: "tool_use", timestamp: 1722620000100, part: { sessionID: "ses_1", type: "tool", tool: "bash", state: { status: "completed", input: "ARGS_SECRET", output: "OUTPUT_SECRET" } } },
    { type: "tool_use", timestamp: 1722620000200, part: { sessionID: "ses_1", type: "tool", tool: "read", state: { status: "error", error: "ERROR_SECRET" } } },
    { type: "text", timestamp: 1722620000300, part: { text: "TEXT_SECRET" } },
    { type: "reasoning", timestamp: 1722620000400, part: { text: "REASONING_SECRET" } },
    { type: "error", timestamp: 1722620000500, error: { message: "ERROR_SECRET" } },
  ].map(value => JSON.stringify(value)).join("\n");
  const result = await runScript("sanitize-events.mjs", `${input}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n").map(line => JSON.parse(line)), [
    { type: "step_start", category: "step", timestamp: 1722620000000, sessionId: "ses_1" },
    { type: "tool_use", category: "tool", timestamp: 1722620000100, sessionId: "ses_1", tool: { name: "bash", status: "success" } },
    { type: "tool_use", category: "tool", timestamp: 1722620000200, sessionId: "ses_1", tool: { name: "read", status: "error" } },
    { type: "error", category: "error", timestamp: 1722620000500, status: "error" },
  ]);
  assert.doesNotMatch(result.stdout, /TEXT_SECRET|REASONING_SECRET|ARGS_SECRET|OUTPUT_SECRET|ERROR_SECRET/);
});

test("sanitizer reconstructs only allowlisted task delegation fields", async () => {
  const secret = "TASK_SECRET";
  const events = [
    { type: "tool_use", timestamp: 1, part: { sessionID: "parent_1", type: "tool", tool: "task", state: { status: "completed", input: { subagent_type: "developer", description: secret, prompt: secret }, metadata: { sessionId: "child_1", unknown: secret }, output: secret } } },
    { type: "tool_use", timestamp: 2, part: { sessionID: "parent_1", type: "tool", tool: "task", state: { status: "error", input: { subagent_type: "reviewer", prompt: secret }, metadata: { sessionId: "child_2", model: secret, parentSessionId: secret, truncated: true, unknown: secret } } } },
    { type: "tool_use", timestamp: 3, part: { sessionID: "parent_1", type: "tool", tool: "task", state: { status: "completed", input: { subagent_type: "operator" }, metadata: { sessionId: "not valid" } } } },
    { type: "tool_use", timestamp: 4, part: { sessionID: "parent_1", type: "tool", tool: "bash", state: { status: "completed", input: { subagent_type: "developer", prompt: secret }, metadata: { sessionId: "child_3" } } } },
  ];
  const result = await runScript("sanitize-events.mjs", `${events.map(event => JSON.stringify(event)).join("\n")}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout, new RegExp(secret));
  assert.deepEqual(result.stdout.trim().split("\n").map(line => JSON.parse(line)), [
    { type: "tool_use", category: "tool", timestamp: 1, sessionId: "parent_1", role: "developer", delegationId: "child_1", tool: { name: "task", status: "success" } },
    { type: "tool_use", category: "tool", timestamp: 2, sessionId: "parent_1", role: "reviewer", delegationId: "child_2", tool: { name: "task", status: "error" } },
    { type: "tool_use", category: "tool", timestamp: 3, sessionId: "parent_1", tool: { name: "task", status: "success" } },
    { type: "tool_use", category: "tool", timestamp: 4, sessionId: "parent_1", tool: { name: "bash", status: "success" } },
  ]);
});

test("sanitizer discards huge text and reasoning while invalidating huge unknown records", async () => {
  const marker = "HUGE_SECRET_MARKER";
  const input = `${JSON.stringify({ type: "text", payload: marker + "x".repeat(2_000_000) })}\n${JSON.stringify({ type: "reasoning", payload: marker + "x".repeat(2_000_000) })}\n${JSON.stringify({ type: "unknown", payload: marker + "x".repeat(2_000_000) })}\n${JSON.stringify({ type: "error", timestamp: 2 })}\n`;
  const result = await runScript("sanitize-events.mjs", input);
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout, new RegExp(marker));
  assert.ok(result.stdout.length < 300);
  assert.deepEqual(result.stdout.trim().split("\n").map(line => JSON.parse(line)), [
    { type: "invalid", category: "error", status: "error" },
    { type: "error", category: "error", timestamp: 2, status: "error" },
  ]);
});

test("sanitizer validates oversized JSON before discarding only its effective sensitive type", async () => {
  const huge = "HUGE_SECRET_MARKER".repeat(10_000);
  const lines = [
    `{"payload":"${huge}","type":"text"}`,
    `{"type":"reasoning","payload":"${huge}",`,
    `{"type":"text","payload":"${huge}","type":"unknown"}`,
    `{"type":"unknown","payload":"${huge}","type":"reasoning"}`,
  ];
  const result = await runScript("sanitize-events.mjs", [
    lines[0].slice(0, 47_000), lines[0].slice(47_000), "\n", '{"type":"error","timestamp":1}\n',
    `${lines[1]}\n`, '{"type":"error","timestamp":2}\n', `${lines[2]}\n`, '{"type":"error","timestamp":3}\n', `${lines[3]}\n`, '{"type":"error","timestamp":4}\n',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /HUGE_SECRET_MARKER/);
  assert.deepEqual(result.stdout.trim().split("\n").map(line => JSON.parse(line)), [
    { type: "error", category: "error", timestamp: 1, status: "error" },
    { type: "invalid", category: "error", status: "error" },
    { type: "error", category: "error", timestamp: 2, status: "error" },
    { type: "invalid", category: "error", status: "error" },
    { type: "error", category: "error", timestamp: 3, status: "error" },
    { type: "error", category: "error", timestamp: 4, status: "error" },
  ]);
});

test("sanitizer rejects malformed oversized numeric sensitive payloads while discarding valid ones", async () => {
  const hugeNumber = "1".repeat(70_000);
  const input = [
    `{"type":"text","payload":${hugeNumber}.}`,
    `{"type":"reasoning","payload":${hugeNumber}e}`,
    `{"type":"text","payload":${hugeNumber}e+}`,
    `{"type":"text","payload":${hugeNumber}}`,
  ].join("\n") + "\n";
  const result = await runScript("sanitize-events.mjs", input);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n").map(line => JSON.parse(line)), [
    { type: "invalid", category: "error", status: "error" },
    { type: "invalid", category: "error", status: "error" },
    { type: "invalid", category: "error", status: "error" },
  ]);
});

test("sanitizer emits one invalid event for invalid UTF-8 at EOF without a newline", async () => {
  const marker = "UTF8_EOF_SECRET";
  const result = await runScript("sanitize-events.mjs", [Buffer.from(`{"type":"text","payload":"${marker}`, "utf8"), Buffer.from([0xff])]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, '{"type":"invalid","category":"error","status":"error"}\n');
  assert.doesNotMatch(result.stdout, new RegExp(marker));
});

test("sanitizer fails closed for legacy task delegations", async () => {
  const secret = "LEGACY_TASK_SECRET";
  const events = [
    { type: "tool.completed", role: "operator", delegationId: "bad id", tool: { name: "task", status: "success", output: secret }, prompt: secret, metadata: { secret } },
    { type: "tool.completed", role: "admin", delegationId: "also bad", tool: { name: "task", status: "error", input: secret }, unknown: secret },
    { type: "tool.completed", role: "developer", delegationId: "child_1", tool: { name: "task", status: "permission-denied", output: secret }, metadata: { secret } },
    { type: "tool.completed", role: "reviewer", delegationId: "child_2", tool: { name: "task", status: "success", prompt: secret }, unknown: secret },
  ];
  const result = await runScript("sanitize-events.mjs", `${events.map(event => JSON.stringify(event)).join("\n")}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout, new RegExp(secret));
  assert.deepEqual(result.stdout.trim().split("\n").map(line => JSON.parse(line)), [
    { type: "tool.completed", category: "tool", tool: { name: "task", status: "success" } },
    { type: "tool.completed", category: "tool", tool: { name: "task", status: "error" } },
    { type: "tool.completed", category: "tool", role: "developer", delegationId: "child_1", tool: { name: "task", status: "permission-denied" } },
    { type: "tool.completed", category: "tool", role: "reviewer", delegationId: "child_2", tool: { name: "task", status: "success" } },
  ]);
});

test("sanitizer rejects malformed oversized JSON and recovers framing at EOF and invalid UTF-8", async () => {
  const huge = "x".repeat(70_000);
  const malformed = [
    `{"type":"text","payload":"${huge}",}`,
    `[{"type":"reasoning","payload":"${huge}"},]`,
    `{"type":"text","payload":"${huge}" ]`,
    `{\u00a0"type":"text","payload":"${huge}"}`,
    `{"type":"text","payload":${"1".repeat(70_000)}x}`,
    `${"[".repeat(300)}"type"${"]".repeat(300)}`,
  ];
  const input: Array<string | Buffer> = [
    ...malformed.map(line => `${line}\n`),
    '{"type":"unknown"}', "\n", '{"type":"error","timestamp":7}', "\n", '{"type":"text","payload":"secret"}',
    Buffer.from([0x7b, 0x22, 0x74, 0x79, 0x70, 0x65, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d, 0x0a]), '{"type":"error","timestamp":8}\n',
    Buffer.from('{"type":"error","timestamp":', "utf8"), Buffer.from("9}\n", "utf8"),
  ];
  const result = await runScript("sanitize-events.mjs", input);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n").map(line => JSON.parse(line)), [
    ...malformed.map(() => ({ type: "invalid", category: "error", status: "error" })),
    { type: "invalid", category: "error", status: "error" },
    { type: "error", category: "error", timestamp: 7, status: "error" },
    { type: "invalid", category: "error", status: "error" },
    { type: "error", category: "error", timestamp: 8, status: "error" },
    { type: "error", category: "error", timestamp: 9, status: "error" },
  ]);
});

test("summarizer reports only operational counts, duration, cycles, and verdict", async () => {
  const events = [
    { type: "run.started", category: "run", timestamp: "2026-08-02T20:21:21.000Z", role: "orchestrator" },
    { type: "tool.completed", category: "tool", role: "developer", delegationId: "d1", tool: { name: "write", status: "success" } },
    { type: "tool.completed", category: "tool", role: "developer", delegationId: "d1", tool: { name: "bash", status: "permission-denied" } },
    { type: "review.verdict", category: "verdict", role: "reviewer", verdict: "pass" },
    { type: "run.completed", category: "run", timestamp: "2026-08-02T20:21:31.000Z", correctionCycles: 1 },
  ].map(event => JSON.stringify(event)).join("\n");
  const result = await runScript("summarize-events.mjs", `${events}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    durationMs: 10000, roles: {}, delegations: {}, tools: { write: 1, bash: 1 }, denials: 1, errors: 0, reviewerToDeveloperTransitions: 0, correctionCycles: 1, verdict: "pass",
  });
});

test("summarizer reports reviewer-to-developer transitions without inferring correction cycles", async () => {
  const events = [
    { category: "tool", role: "developer", delegationId: "dev_1", tool: { name: "task", status: "success" } },
    { category: "tool", role: "reviewer", delegationId: "review_1", tool: { name: "task", status: "success" } },
    { category: "tool", role: "developer", delegationId: "dev_2", tool: { name: "task", status: "success" } },
    { category: "tool", role: "reviewer", delegationId: "review_2", tool: { name: "task", status: "success" } },
    { category: "tool", role: "developer", delegationId: "ignored_error", tool: { name: "task", status: "error" } },
    { category: "tool", role: "developer", delegationId: "ignored_bash", tool: { name: "bash", status: "success" } },
  ].map(event => JSON.stringify(event)).join("\n");
  const result = await runScript("summarize-events.mjs", `${events}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    durationMs: 0, roles: { developer: 3, reviewer: 2 }, delegations: { dev_1: 1, review_1: 1, dev_2: 1, review_2: 1, ignored_error: 1 }, tools: { task: 5, bash: 1 }, denials: 0, errors: 1, reviewerToDeveloperTransitions: 1,
  });
});

test("summarizer retains the maximum valid explicit correction cycle count", async () => {
  const events = [
    { category: "tool", role: "reviewer", tool: { name: "task", status: "success" } },
    { category: "tool", role: "developer", tool: { name: "task", status: "success" } },
    { category: "run", correctionCycles: 2 },
  ].map(event => JSON.stringify(event)).join("\n");
  const result = await runScript("summarize-events.mjs", `${events}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).correctionCycles, 2);
  assert.equal(JSON.parse(result.stdout).reviewerToDeveloperTransitions, 1);
});

test("summarizer resets a completed task sequence when its role is absent", async () => {
  const events = [
    { category: "tool", role: "reviewer", tool: { name: "task", status: "success" } },
    { category: "tool", tool: { name: "task", status: "success" } },
    { category: "tool", role: "developer", tool: { name: "task", status: "success" } },
  ].map(event => JSON.stringify(event)).join("\n");
  const result = await runScript("summarize-events.mjs", `${events}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).correctionCycles, undefined);
  assert.equal(JSON.parse(result.stdout).reviewerToDeveloperTransitions, 0);
});

test("summarizer accepts numeric timestamps while consuming a large chunked event stream", async () => {
  const events = Array.from({ length: 20_000 }, (_, index) => JSON.stringify({ category: "run", timestamp: index, role: "worker" })).join("\n");
  const result = await runScript("summarize-events.mjs", `${events}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    durationMs: 19_999, roles: {}, delegations: {}, tools: {}, denials: 0, errors: 0, reviewerToDeveloperTransitions: 0,
  });
});

test("summarizer keeps observed transitions separate from explicit correction evidence in batch and stream modes", async () => {
  const { summarize, summarizeStream } = await import(`file://${join(scripts, "summarize-events.mjs")}`);
  const events = [
    { category: "tool", role: "reviewer", delegationId: "review_1", tool: { name: "task", status: "success" } },
    { category: "tool", role: "developer", delegationId: "dev_1", tool: { name: "task", status: "success" } },
    { category: "tool", role: "reviewer", delegationId: "review_2", tool: { name: "task", status: "success" } },
    { category: "tool", role: "developer", delegationId: "failed_dev", tool: { name: "task", status: "error" } },
    { category: "tool", role: "developer", delegationId: "dev_2", tool: { name: "task", status: "success" } },
    { category: "tool", role: "reviewer", delegationId: "review_3", tool: { name: "task", status: "success" } },
    { category: "tool", tool: { name: "task", status: "success" } },
    { category: "tool", role: "developer", delegationId: "after_reset", tool: { name: "task", status: "success" } },
    { category: "tool", role: "reviewer", delegationId: "review_4", tool: { name: "task", status: "success" } },
    { category: "tool", tool: { name: "bash", status: "success" } },
    { category: "tool", role: "developer", delegationId: "dev_3", tool: { name: "task", status: "success" } },
  ];
  const expected = {
    durationMs: 0, roles: { reviewer: 4, developer: 5 }, delegations: { review_1: 1, dev_1: 1, review_2: 1, failed_dev: 1, dev_2: 1, review_3: 1, after_reset: 1, review_4: 1, dev_3: 1 }, tools: { task: 10, bash: 1 }, denials: 0, errors: 1, reviewerToDeveloperTransitions: 3,
  };
  const chunks: Buffer[] = [];
  const output = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  const assertBatchAndStream = async (summaryEvents: object[], summaryExpected: object) => {
    assert.deepEqual(summarize(summaryEvents), summaryExpected);
    chunks.length = 0;
    const jsonl = `${summaryEvents.map(event => JSON.stringify(event)).join("\n")}\n`;
    await summarizeStream(Readable.from([Buffer.from(jsonl.slice(0, 137)), Buffer.from(jsonl.slice(137))]), output);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf8")), summaryExpected);
  };
  await assertBatchAndStream(events, expected);
  const explicitEvents = [...events, { category: "run", correctionCycles: 0 }];
  const explicitExpected = { ...expected, correctionCycles: 0 };
  await assertBatchAndStream(explicitEvents, explicitExpected);
  const inclusiveLimitEvents = [...events, { category: "run", correctionCycles: 1_000_000 }];
  const inclusiveLimitExpected = { ...expected, correctionCycles: 1_000_000 };
  await assertBatchAndStream(inclusiveLimitEvents, inclusiveLimitExpected);
  assert.deepEqual(summarize([{ category: "run", correctionCycles: 2 }, { category: "run", correctionCycles: 7 }, { category: "run", correctionCycles: "9" }, { category: "run", correctionCycles: 1_000_001 }]), {
    durationMs: 0, roles: {}, delegations: {}, tools: {}, denials: 0, errors: 0, reviewerToDeveloperTransitions: 0, correctionCycles: 7,
  });
  assert.deepEqual(summarize([{ category: "run", correctionCycles: -1 }, { category: "run", correctionCycles: Number.MAX_SAFE_INTEGER + 1 }]), {
    durationMs: 0, roles: {}, delegations: {}, tools: {}, denials: 0, errors: 0, reviewerToDeveloperTransitions: 0,
  });
});

test("live runner exposes a non-executing help contract", async () => {
  const result = await runScript("run.mjs", "");
  assert.equal(result.code, 2);
  assert.match(result.stderr, /Usage: run\.mjs --root TEMPORARY_DIRECTORY --opencode ABSOLUTE_PATH/);
});

test("runner uses the public orchestrator contract, isolated env, and sanitized pipeline", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-root-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-fake-"));
  const fake = join(fakeDirectory, "opencode"); const observed = join(fakeDirectory, "observed.json");
  try {
    await writeFile(fake, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env })); process.stdout.write(JSON.stringify({ type: 'step_start', timestamp: 1, part: { sessionID: 's1', type: 'step-start' } }) + '\\n');\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    process.env.DOGFOOD_INHERITED_MARKER = "must-not-leak";
    const result = await runner.runLive(root, { executable: fake, timeoutMs: 5000 });
    const invocation = JSON.parse(await readFile(observed, "utf8"));
    assert.deepEqual(invocation.argv, ["--pure", "run", "--agent", "orchestrator", "--format", "json", "Read TASK.md and follow it."]);
    assert.equal(invocation.cwd, root); assert.equal(invocation.env.DOGFOOD_INHERITED_MARKER, undefined);
    assert.equal(invocation.env.HOME.startsWith(root), true);
    assert.match(result, /^dogfood-results\/run-[0-9a-f-]+$/);
    assert.doesNotMatch(await readFile(join(root, result, "dogfood-events.jsonl"), "utf8"), /Read TASK|must-not-leak/);
  } finally { delete process.env.DOGFOOD_INHERITED_MARKER; await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner CLI attaches only to a canonical loopback URL without forwarding credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-attach-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-attach-fake-"));
  const fake = join(fakeDirectory, "opencode"); const observed = join(fakeDirectory, "observed.json");
  try {
    await writeFile(fake, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env })); process.stdout.write(JSON.stringify({ type: 'error', timestamp: 1 }) + '\\n');\n`);
    await chmod(fake, 0o755);
    process.env.DOGFOOD_ATTACH_INHERITED_TOKEN = "must-not-leak";
    for (const attach of [
      "http://example.test:8080", "http://127.0.0.1:8080@evil.test", "http://user:pass@127.0.0.1:8080",
      "http://127.0.0.1:8080/path", "http://127.0.0.1:8080/?query", "http://127.0.0.1:8080/#hash",
      "http://127.0.0.1", "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.1:not-a-port",
    ]) {
      const result = await runRunner(root, fake, ["--attach", attach]);
      assert.equal(result.code, 2, `${attach}: ${result.stderr}`);
    }
    for (const mode of [
      [],
      ["--attach", "http://127.0.0.1:8080", "--existing-config", join(root, "compatible-config")],
      ["--existing-config", join(root, "compatible-config"), "--attach", "http://127.0.0.1:8080"],
      ["--attach", "http://127.0.0.1:8080", "unexpected"],
    ]) {
      const result = await runRunner(root, fake, mode);
      assert.equal(result.code, 2, `${mode.join(" ")}: ${result.stderr}`);
    }
    await assert.rejects(access(observed));
    const result = await runRunner(root, fake, ["--attach", "http://127.0.0.1:8080"]);
    assert.equal(result.code, 0, result.stderr);
    const invocation = JSON.parse(await readFile(observed, "utf8"));
    assert.deepEqual(invocation.argv, ["--pure", "run", "--attach", "http://127.0.0.1:8080", "--dir", root, "--agent", "orchestrator", "--format", "json", "Read TASK.md and follow it."]);
    assert.equal(invocation.env.DOGFOOD_ATTACH_INHERITED_TOKEN, undefined);
    assert.equal(invocation.env.HOME.startsWith(root), true);
  } finally { delete process.env.DOGFOOD_ATTACH_INHERITED_TOKEN; await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner CLI accepts explicit loopback boundary ports", async () => {
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-attach-ports-fake-"));
  const fake = join(fakeDirectory, "opencode"); const observed = join(fakeDirectory, "observed.json");
  const roots: string[] = [];
  try {
    await writeFile(fake, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ argv: process.argv.slice(2) })); process.stdout.write(JSON.stringify({ type: 'error', timestamp: 1 }) + '\\n');\n`);
    await chmod(fake, 0o755);
    for (const port of [1, 80, 65_535]) {
      const root = await mkdtemp(join(tmpdir(), "oek-run-attach-port-"));
      roots.push(root);
      const url = `http://127.0.0.1:${port}`;
      const result = await runRunner(root, fake, ["--attach", url]);
      assert.equal(result.code, 0, `${url}: ${result.stderr}`);
      const invocation = JSON.parse(await readFile(observed, "utf8"));
      if (port === 80) assert.deepEqual(invocation.argv, ["--pure", "run", "--attach", url, "--dir", root, "--agent", "orchestrator", "--format", "json", "Read TASK.md and follow it."]);
    }
  } finally { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner publishes ordered complete results only after slow output and rejects stale or failed runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-lifecycle-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-lifecycle-fake-"));
  const fake = join(fakeDirectory, "opencode");
  const runner = await import(`file://${join(scripts, "run.mjs")}`);
  try {
    const lines = Array.from({ length: 200 }, (_, index) => JSON.stringify({ type: "error", timestamp: index })).join("\n");
    await writeFile(fake, `#!${process.execPath}\nconst lines = ${JSON.stringify(lines)}.split('\\n'); let i = 0; const tick = () => { if (i === lines.length) return; process.stdout.write(lines[i++] + '\\n'); setTimeout(tick, 1); }; tick();\n`);
    await chmod(fake, 0o755);
    const result = await runner.runLive(root, { executable: fake, timeoutMs: 5_000 });
    const events = (await readFile(join(root, result, "dogfood-events.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events.length, 200);
    assert.deepEqual(events.map(event => event.timestamp), Array.from({ length: 200 }, (_, index) => index));
    await assert.rejects(runner.runLive(root, { executable: fake, timeoutMs: 5_000 }), /EEXIST/);
    await access(join(root, result, "dogfood-report.json"));
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner times out without publishing partial output or reflecting raw stderr", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-timeout-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-timeout-fake-"));
  const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'text', secret: 'RAW_STDOUT_SECRET' }) + '\\n'); process.stderr.write('RAW_STDERR_SECRET'); setInterval(() => {}, 1000);\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    await assert.rejects(runner.runLive(root, { executable: fake, timeoutMs: 100 }), error => error instanceof Error && error.name === "DogfoodTimeoutError");
    await assert.rejects(access(join(root, "dogfood-results")));
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner budget failures close children, remove only staging, and do not publish", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-budget-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-budget-fake-"));
  const fake = join(fakeDirectory, "opencode"); const marker = "RUNNER_BUDGET_RAW_SECRET";
  try {
    await writeFile(join(root, "concurrent-marker"), "PRESERVE_ME");
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'error', timestamp: 1, prompt: ${JSON.stringify(marker)} }) + '\\n' + JSON.stringify({ type: 'error', timestamp: 2, prompt: ${JSON.stringify(marker)} }) + '\\n'); setInterval(() => {}, 1000);\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    for (const budgets of [{ maxEvents: 1 }, { maxOutputBytes: 1 }]) {
      const children: number[] = []; const closes: Promise<void>[] = [];
      let rejection: Error | undefined;
      await assert.rejects(runner.runLive(root, {
        executable: fake, timeoutMs: 5_000, terminationGraceMs: 100, ...budgets,
        observeChildren: (created: Array<{ pid?: number; once: (event: string, listener: () => void) => void }>) => {
          children.push(...created.map(child => child.pid ?? 0));
          closes.push(...created.map(child => new Promise<void>(resolvePromise => child.once("close", resolvePromise))));
        },
      }), error => {
        assert.ok(error instanceof Error, "budget exhaustion must reject with an Error");
        rejection = error;
        return /Sanitized evidence budget exceeded|sanitizer failed/.test(error.message);
      });
      assert.ok(rejection);
      assert.doesNotMatch(rejection.message, new RegExp(marker));
      assert.doesNotMatch(rejection.name, new RegExp(marker));
      let serializedCause: string | undefined;
      try {
        serializedCause = JSON.stringify(rejection.cause);
      } catch { /* A non-serializable cause has no serializable representation to inspect. */ }
      if (serializedCause !== undefined) assert.doesNotMatch(serializedCause, new RegExp(marker));
      assert.equal(children.length, 3);
      await Promise.all(closes);
      assert.equal(await readFile(join(root, "concurrent-marker"), "utf8"), "PRESERVE_ME");
      await assert.rejects(access(join(root, "dogfood-results")));
      assert.equal((await readdir(root)).some(entry => entry.startsWith(".dogfood-stage-")), false);
    }
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner cancels a nonzero fake OpenCode after malformed huge output without finals", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-nonzero-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-nonzero-fake-"));
  const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write('{"broken":"' + 'HUGE_RAW_SECRET'.repeat(100000) + '\\n'); process.exit(9);\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    await assert.rejects(runner.runLive(root, { executable: fake, timeoutMs: 5_000 }), /OpenCode failed/);
    await assert.rejects(access(join(root, "dogfood-results")));
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner waits for a deliberately backpressured sanitized event sink", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-backpressure-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-backpressure-fake-"));
  const fake = join(fakeDirectory, "opencode");
  let writes = 0; let eventPending = false; let summaryBeforeDrain = false;
  try {
    const lines = Array.from({ length: 50 }, (_, index) => JSON.stringify({ type: "error", timestamp: index })).join("\\n");
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(lines)}.replace(/\\\\n/g, '\\n') + '\\n');\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    const started = Date.now();
    const result = await runner.runLive(root, {
      executable: fake,
      timeoutMs: 5_000,
      eventSinkFactory: (events: NodeJS.WritableStream) => new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) { writes++; eventPending = true; setTimeout(() => { events.write(chunk); eventPending = false; callback(); }, 80); } }),
      summarySinkFactory: (summary: NodeJS.WritableStream) => new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) { summaryBeforeDrain ||= eventPending; summary.write(chunk); callback(); } }),
    });
    assert.ok(writes > 0);
    assert.ok(Date.now() - started >= 80);
    assert.equal(summaryBeforeDrain, false);
    const events = (await readFile(join(root, result, "dogfood-events.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => event.timestamp), Array.from({ length: 50 }, (_, index) => index));
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner escalates after SIGTERM is ignored and returns within its bounded grace", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-kill-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-kill-fake-"));
  const fake = join(fakeDirectory, "opencode");
  try {
    const pid = join(fakeDirectory, "pid");
    await writeFile(fake, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pid)}, String(process.pid)); process.on('SIGTERM', () => {}); process.stdout.write(JSON.stringify({ type: 'error', timestamp: 1 }) + '\\n'); setTimeout(() => process.exit(0), 5000);\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    const started = Date.now();
    await assert.rejects(runner.runLive(root, { executable: fake, timeoutMs: 200, terminationGraceMs: 50 }), error => error instanceof Error && error.name === "DogfoodTimeoutError");
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_000, `runner took ${elapsed}ms to return`);
    const childPid = Number(await readFile(pid, "utf8"));
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
    await assert.rejects(access(join(root, "dogfood-results")));
    assert.equal((await readdir(root)).some(entry => entry.startsWith(".dogfood-stage-")), false);
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner removes unique staging after setup failure and preserves a publication race destination", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-setup-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-setup-fake-"));
  const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'error', timestamp: 1 }) + '\\n');\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    await writeFile(join(root, ".dogfood-state"), "not-a-directory");
    await assert.rejects(runner.runLive(root, { executable: fake }), /EEXIST|ENOTDIR/);
    assert.equal((await readdir(root)).some(entry => entry.startsWith(".dogfood-stage-")), false);
    await rm(join(root, ".dogfood-state"));
    const destination = join(root, "dogfood-results");
    await assert.rejects(runner.runLive(root, {
      executable: fake,
      beforePublish: async () => { await writeFile(destination, "DESTINATION_MARKER"); },
    }), /already exists/);
    assert.equal(await readFile(destination, "utf8"), "DESTINATION_MARKER");
    assert.equal((await readdir(root)).some(entry => entry.startsWith(".dogfood-stage-")), false);
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner rejects destroyed sinks promptly and removes only its staging directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-destroyed-sink-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-destroyed-sink-fake-"));
  const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'error', timestamp: 1 }) + '\\n'); setInterval(() => {}, 1000);\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    const started = Date.now();
    await assert.rejects(runner.runLive(root, {
      executable: fake, timeoutMs: 1_000, terminationGraceMs: 30,
      eventSinkFactory: () => { const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } }); sink.destroy(); return sink; },
    }), error => error instanceof Error && error.name !== "DogfoodTimeoutError");
    assert.ok(Date.now() - started < 500);
    assert.equal((await readdir(root)).some(entry => entry.startsWith(".dogfood-stage-")), false);
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner cleans staging when chmod setup fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-chmod-"));
  const runner = await import(`file://${join(scripts, "run.mjs")}`);
  try {
    await assert.rejects(runner.runLive(root, { chmodStage: async () => { throw new Error("chmod failed"); } }), /chmod failed/);
    assert.equal((await readdir(root)).some(entry => entry.startsWith(".dogfood-stage-")), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("runner preserves setup failure when staging cleanup also fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-cleanup-failure-"));
  const runner = await import(`file://${join(scripts, "run.mjs")}`);
  const setupFailure = new Error("setup failed"); const cleanupFailure = new Error("stage cleanup failed");
  try {
    await assert.rejects(runner.runLive(root, {
      chmodStage: async () => { throw setupFailure; },
      removeStage: async () => { throw cleanupFailure; },
    }), error => error instanceof AggregateError && error.cause === setupFailure && error.errors.includes(setupFailure) && error.errors.includes(cleanupFailure));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("runner publishes a unique result path and preserves concurrent publication content", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-publish-race-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-publish-race-fake-"));
  const fake = join(fakeDirectory, "opencode");
  const destination = join(root, "dogfood-results");
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'error', timestamp: 1 }) + '\\n');\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    await assert.rejects(runner.runLive(root, { executable: fake, beforePublish: async () => { await mkdir(destination); await writeFile(join(destination, "concurrent"), "BYTE_FOR_BYTE"); } }), /EEXIST/);
    assert.equal(await readFile(join(destination, "concurrent"), "utf8"), "BYTE_FOR_BYTE");
    await rm(destination, { recursive: true });
    const result = await runner.runLive(root, {
      executable: fake,
      afterReserve: async () => { await writeFile(join(destination, "marker"), "CONCURRENT_MARKER"); },
    });
    assert.match(result, /^dogfood-results\/run-[0-9a-f-]+$/);
    assert.equal(await readFile(join(destination, "marker"), "utf8"), "CONCURRENT_MARKER");
    await access(join(root, result, "dogfood-events.jsonl"));
    await access(join(root, result, "dogfood-report.json"));
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner CLI reports the successful relative result path", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-cli-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-cli-fake-"));
  const fake = join(fakeDirectory, "opencode");
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'error', timestamp: 1 }) + '\\n');\n`);
    await chmod(fake, 0o755);
    const config = join(root, "compatible-config"); await mkdir(config);
    const result = await runRunner(root, fake, ["--existing-config", config]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^dogfood-results\/run-[0-9a-f-]+\n$/);
    await access(join(root, result.stdout.trim(), "dogfood-report.json"));
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner validates existing configs without treating textual root prefixes as ownership", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-root-"));
  const foreign = `${root}-foreign`;
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-existing-config-fake-"));
  const fake = join(fakeDirectory, "opencode");
  const missing = join(foreign, "missing"); const file = join(foreign, "file"); const linked = join(foreign, "link");
  try {
    await mkdir(foreign); await writeFile(file, "FOREIGN_FILE"); await symlink(root, linked);
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'error', timestamp: 1 }) + '\\n');\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    for (const existingConfig of ["", null, false, 0]) {
      await assert.rejects(runner.runLive(root, { executable: fake, existingConfig }), /Existing OpenCode configuration/);
      await assert.rejects(runner.runLive(root, { executable: fake, attach: "http://127.0.0.1:8080", existingConfig }), /mutually exclusive/);
    }
    for (const config of [missing, file, linked]) {
      const cli = await runRunner(root, fake, ["--existing-config", config]);
      assert.equal(cli.code, 2, `${config}: ${cli.stderr}`);
      await assert.rejects(runner.runLive(root, { executable: fake, existingConfig: config }), /Existing OpenCode configuration/);
    }
    const before = await readdir(foreign);
    await runner.runLive(root, { executable: fake, existingConfig: foreign, timeoutMs: 5_000 });
    assert.deepEqual(await readdir(foreign), before);
  } finally { await rm(root, { recursive: true, force: true }); await rm(foreign, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("runner tears down every spawned child when post-spawn setup fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-post-spawn-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-post-spawn-fake-"));
  const fake = join(fakeDirectory, "opencode");
  const children: number[] = []; const closes: Promise<void>[] = [];
  try {
    await writeFile(fake, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    const started = Date.now();
    await assert.rejects(runner.runLive(root, {
      executable: fake, terminationGraceMs: 30,
      observeChildren: (created: Array<{ pid?: number; once: (event: string, listener: () => void) => void }>) => { children.push(...created.map(child => child.pid ?? 0)); closes.push(...created.map(child => new Promise<void>(resolvePromise => child.once("close", resolvePromise)))); },
      summarySinkFactory: () => { throw new Error("post-spawn setup failed"); },
      waitForChildren: async () => false,
    }), error => error instanceof AggregateError && error.cause instanceof Error && error.cause.message === "post-spawn setup failed");
    assert.ok(Date.now() - started < 500);
    assert.equal(children.length, 3);
    await Promise.all(closes);
    for (const pid of children) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal((await readdir(root)).some(entry => entry.startsWith(".dogfood-stage-")), false);
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});

test("failed rename preserves concurrent marker and an empty replacement reservation", async () => {
  const root = await mkdtemp(join(tmpdir(), "oek-run-rename-race-"));
  const fakeDirectory = await mkdtemp(join(tmpdir(), "oek-run-rename-race-fake-"));
  const fake = join(fakeDirectory, "opencode"); const destination = join(root, "dogfood-results");
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'error', timestamp: 1 }) + '\\n');\n`);
    await chmod(fake, 0o755);
    const runner = await import(`file://${join(scripts, "run.mjs")}`);
    await assert.rejects(runner.runLive(root, {
      executable: fake,
      afterReserve: async () => { await writeFile(join(destination, "marker"), "MARKER_BYTES"); },
      renameStage: async () => { throw new Error("rename failed"); },
    }), /rename failed/);
    assert.equal(await readFile(join(destination, "marker"), "utf8"), "MARKER_BYTES");
    assert.equal((await readdir(root)).some(entry => entry.startsWith(".dogfood-stage-")), false);
    await rm(destination, { recursive: true });
    await assert.rejects(runner.runLive(root, {
      executable: fake,
      afterReserve: async () => { const replacement = join(root, "replacement-reservation"); await mkdir(replacement); await rm(destination, { recursive: true }); await rename(replacement, destination); },
      renameStage: async () => { throw new Error("rename failed"); },
    }), /rename failed/);
    assert.deepEqual(await readdir(destination), []);
  } finally { await rm(root, { recursive: true, force: true }); await rm(fakeDirectory, { recursive: true, force: true }); }
});
