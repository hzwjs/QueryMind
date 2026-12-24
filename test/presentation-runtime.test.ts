import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { DbxMcpClient } from "../server/dbxMcpClient.ts";
import { PiRunner } from "../server/piRunner.ts";
import type { StructuredResult } from "../server/types.ts";

type Details = { executionId?: string; resultId?: string; ok?: boolean; code?: string; rows?: unknown[][] };
type Step = (last: Details, context: TranscriptContext) => ReturnType<typeof fauxToolCall> | ReturnType<typeof fauxToolCall>[];
const sql = "SELECT COUNT(*) AS n FROM facts";
const analyze = [
  () => fauxToolCall("schema_describe", { tables: ["facts"] }),
  () => fauxToolCall("execute_sql", { sql }),
  ({ executionId }: Details) => fauxToolCall("validate_result", { executionId: executionId! }),
];
const render = (resultId: string, field = "n", kind: "metric" | "table" = "table") => fauxToolCall("render_openui", {
  resultId, layout: [{ items: [kind === "metric"
    ? { kind, label: "记录数", field }
    : { kind, columns: [{ field }] },
  ] }],
});

async function runScript(t: TestContext, steps: Step[], finalAnswer?: string,
  execute: (sql: string) => StructuredResult = () => ({ columns: ["n"], rows: [[6]], rowCount: 1, complete: true })) {
  const contexts: TranscriptContext[] = [];
  const sqlCalls = t.mock.method(DbxMcpClient.prototype, "executeSql", async ({ sql }: { sql: string }) => execute(sql));
  t.mock.method(DbxMcpClient.prototype, "schemaDescribe", async () => ({
    source: "dbx", tables: [{ name: "facts", columns: [{ name: "id" }] }],
  }));
  t.mock.method(fixtureAgent, "respond", async (context: TranscriptContext) => {
    contexts.push(context);
    const last = context.messages.at(-1);
    const details: Details = last?.role === "toolResult" ? (last.details as Details | undefined) ?? {} : {};
    const calls = steps.shift()?.(details, context);
    if (calls) return fauxAssistantMessage(calls, { stopReason: "toolUse" });
    if (finalAnswer !== undefined) return fauxAssistantMessage(finalAnswer);
    const latest = [...context.messages].reverse().find((message) => message.role === "toolResult" &&
      (message.toolName === "execute_sql" || message.toolName === "validate_result"));
    const preview = latest?.role === "toolResult" ? (latest.details as Details | undefined)?.rows : undefined;
    const count = preview?.[0]?.[0];
    return fauxAssistantMessage(typeof count === "number" ? `有 ${count} 条记录。` : "还没有经过校验的计数。");
  });
  const runner = new PiRunner();
  t.after(() => runner.close());
  const outputs: Record<string, Details[]> = {};
  const calls: string[] = [];
  const output = await runner.run("统计记录数", {
    onToolStart(tool) { calls.push(tool); },
    onToolResult(tool, data) { (outputs[tool] ??= []).push(data as Details); },
  });
  return { ...output, calls, outputs, contexts, sqlCalls };
}

test("the agent may finish with text after querying and validating", async (t) => {
  const { result, answer, status, outputs, calls } = await runScript(t, [...analyze]);
  assert.deepEqual(calls, ["schema_describe", "execute_sql", "validate_result"]);
  assert.equal(answer, "有 6 条记录。");
  assert.equal(status, "ready");
  assert.ok(result);
  assert.equal(result.openui, undefined);
  assert.deepEqual(outputs.validate_result[0]?.rows, [[6]]);
  assert.deepEqual(result.rows, [[6]]);
});

test("the agent may finish with text before validating an execution", async (t) => {
  const { result, answer, status, contexts } = await runScript(t, analyze.slice(0, 2));
  assert.equal(answer, "还没有经过校验的计数。");
  assert.equal(status, "ready");
  assert.equal(result, undefined);
  assert.deepEqual(contexts.at(-1)?.messages.filter((message) => message.role === "user").map(({ content }) => content), ["统计记录数"]);
});

test("a turn without an answer or view fails without a query attachment", async (t) => {
  const { status, result, answer, outputs } = await runScript(t, [...analyze], "");
  assert.equal(outputs.validate_result[0]?.ok, true);
  assert.equal(status, "failed");
  assert.equal(answer, "");
  assert.equal(result, undefined);
});

test("invalid binding is repairable using the same result with a different layout", async (t) => {
  let id = "";
  const { result, outputs, sqlCalls, answer } = await runScript(t, [
    ...analyze,
    ({ resultId }) => render(id = resultId!, "wrong"),
    () => render(id, "n", "metric"),
    () => render(id),
  ]);
  assert.equal(sqlCalls.mock.callCount(), 1);
  assert.equal(outputs.validate_result.length, 1);
  assert.deepEqual(outputs.render_openui.map(({ ok }) => ok), [false, true, true]);
  assert.ok(result);
  assert.match(result.openui!, /Table\(/);
  assert.doesNotMatch(result.openui!, /Metric\(/);
  assert.equal(answer, "有 6 条记录。");
});

test("only explicit successful validation may authorize a view", async (t) => {
  const { result, outputs, status } = await runScript(t, [
    ...analyze.slice(0, 2),
    ({ executionId }) => render(executionId!),
  ]);
  assert.equal(outputs.render_openui[0].code, "render_invalid");
  assert.equal(result, undefined);
  assert.equal(status, "ready");
});

test("a replacement execution keeps old data readable without reauthorizing its view", async (t) => {
  let resultId = "", executionId = "";
  const { result, outputs, sqlCalls } = await runScript(t, [
    ...analyze.slice(0, 2),
    (receipt) => fauxToolCall("validate_result", { executionId: executionId = receipt.executionId! }),
    (receipt) => render(resultId = receipt.resultId!),
    () => fauxToolCall("memory_read", { ref: resultId, read: { rowStart: 1, rowEnd: 2 } }),
    () => fauxToolCall("memory_read", { ref: executionId, read: { mode: "info" } }),
    () => fauxToolCall("execute_sql", { sql }),
    () => fauxToolCall("memory_read", { ref: resultId }),
    () => fauxToolCall("memory_read", { ref: executionId }),
    () => render(resultId),
  ]);
  assert.equal(sqlCalls.mock.callCount(), 2);
  assert.deepEqual(outputs.memory_read.map(({ ok, code }) => code ?? ok), [true, true, true, true]);
  assert.equal(outputs.render_openui[1].code, "render_invalid");
  assert.equal(result, undefined);
});

test("a replacement query invalidates the previous validation and view", async (t) => {
  let id = "";
  const { result, outputs, sqlCalls } = await runScript(t, [
    ...analyze, ({ resultId }) => render(id = resultId!),
    () => fauxToolCall("execute_sql", { sql }),
    () => render(id),
  ]);
  assert.equal(sqlCalls.mock.callCount(), 2);
  assert.equal(outputs.render_openui[1].code, "render_invalid");
  assert.equal(result, undefined);
});

test("a successful reread of the same execution keeps the validated version and its rendered view", async (t) => {
  let executionId = "";
  const { answer, result, outputs, sqlCalls } = await runScript(t, [
    ...analyze.slice(0, 2),
    (details) => fauxToolCall("validate_result", { executionId: executionId = details.executionId! }),
    ({ resultId }) => render(resultId!),
    () => fauxToolCall("validate_result", { executionId, read: { rowStart: 1, columns: ["n"] } }),
  ]);
  assert.equal(answer, "有 6 条记录。");
  assert.equal(sqlCalls.mock.callCount(), 1);
  assert.equal(outputs.validate_result.length, 2);
  assert.equal(outputs.validate_result[0].resultId, outputs.validate_result[1].resultId);
  assert.equal(result?.resultId, outputs.validate_result[0].resultId);
  assert.match(result!.openui!, /DataTable\(/);
});

const sqlB = "SELECT COUNT(id) AS n FROM facts";
const check = (executionId: string) => fauxToolCall("validate_result", { executionId });
const runBoth = () => [fauxToolCall("execute_sql", { sql }), fauxToolCall("execute_sql", { sql: sqlB })];
function executionIds({ messages }: TranscriptContext) {
  return messages.flatMap((message) => message.role === "toolResult" && message.toolName === "execute_sql"
    ? [(message.details as Details).executionId!] : []);
}
function queryRows(statement: string) {
  return { columns: ["n"], rows: statement === sql ? [[1], [2], [3], [4]] : [[9]],
    rowCount: statement === sql ? 4 : 1, complete: true };
}

test("the same model message may execute two queries and then validate each execution", async (t) => {
  let first = "", second = "";
  const { result, outputs, sqlCalls } = await runScript(t, [
    analyze[0]!, runBoth,
    (_, context) => {
      [first, second] = executionIds(context);
      return fauxToolCall("memory_read", { ref: first, read: { rowStart: 1 } });
    },
    () => [check(first), check(second)],
    ({ resultId }) => render(resultId!),
  ], "核验完成。", queryRows);
  assert.equal(sqlCalls.mock.callCount(), 2);
  assert.notEqual(first, second);
  assert.equal(outputs.memory_read[0].code, "read_invalid");
  assert.deepEqual(outputs.validate_result.map(({ rows }) => rows), [[[1], [2], [3], [4]], [[9]]]);
  assert.notEqual(outputs.validate_result[0].resultId, outputs.validate_result[1].resultId);
  assert.equal(result?.resultId, outputs.validate_result[1].resultId);
  assert.match(result?.openui ?? "", /DataTable/);
});

test("validating past executions after rendering the latest leaves the current view bound", async (t) => {
  let first = "", latestResult = "";
  const { result, outputs, sqlCalls } = await runScript(t, [
    analyze[0]!, runBoth,
    (_, context) => {
      const [a, b] = executionIds(context);
      first = a;
      return check(b);
    },
    ({ resultId }) => render(latestResult = resultId!),
    () => check(first),
    () => check(first),
  ], "两次核验完成。", queryRows);
  assert.equal(sqlCalls.mock.callCount(), 2);
  assert.deepEqual(outputs.validate_result.map(({ ok }) => ok), [true, true, true]);
  assert.equal(outputs.validate_result[1].resultId, outputs.validate_result[2].resultId);
  assert.equal(result?.resultId, latestResult);
  assert.deepEqual(result?.rows, [[9]]);
  assert.match(result?.openui ?? "", /DataTable/);
});

test("a past validated result can be read but cannot be rendered in place of the latest result", async (t) => {
  let first = "", firstResult = "", latestResult = "";
  const { result, outputs, sqlCalls } = await runScript(t, [
    analyze[0]!, runBoth,
    (_, context) => {
      const [a, b] = executionIds(context);
      first = a;
      return check(b);
    },
    ({ resultId }) => render(latestResult = resultId!),
    () => check(first),
    ({ resultId }) => fauxToolCall("memory_read", { ref: firstResult = resultId! }),
    () => render(firstResult),
    () => render(latestResult),
  ], "核验完成。", queryRows);
  assert.equal(sqlCalls.mock.callCount(), 2);
  assert.equal(outputs.memory_read[0].ok, true);
  assert.deepEqual(outputs.render_openui.map(({ ok, code }) => code ?? ok), [true, "render_invalid", true]);
  assert.equal(result?.resultId, latestResult);
});

test("a failed replacement query withdraws the view but prior executions still validate for reading", async (t) => {
  let first = "", original = "";
  const { result, outputs, sqlCalls } = await runScript(t, [
    ...analyze.slice(0, 2),
    ({ executionId }) => check(first = executionId!),
    ({ resultId }) => render(original = resultId!),
    () => fauxToolCall("execute_sql", { sql: sqlB }),
    () => check(first),
    () => render(original),
  ], "已核对先前数据。", (statement) => {
    if (statement === sqlB) throw new Error("fixture source failure");
    return queryRows(statement);
  });
  assert.equal(sqlCalls.mock.callCount(), 2);
  assert.equal(outputs.execute_sql[1].code, "dbx_query_failed");
  assert.deepEqual(outputs.validate_result.map(({ resultId }) => resultId), [original, original]);
  assert.equal(outputs.render_openui[1].code, "render_invalid");
  assert.equal(result, undefined);
});

test("failed validation of a past incomplete execution withdraws the current view", async (t) => {
  let first = "", latestResult = "";
  const { result, outputs, sqlCalls } = await runScript(t, [
    analyze[0]!, runBoth,
    (_, context) => {
      const [a, b] = executionIds(context);
      first = a;
      return check(b);
    },
    ({ resultId }) => render(latestResult = resultId!),
    () => check(first),
    () => check(first),
    () => fauxToolCall("memory_read", { ref: latestResult }),
    () => render(latestResult),
  ], "早前数据不完整。", (statement) => ({ ...queryRows(statement), complete: statement !== sql }));
  assert.equal(sqlCalls.mock.callCount(), 2);
  assert.deepEqual(outputs.validate_result.map(({ code }) => code), [undefined, "validation_failed", "validation_failed"]);
  assert.equal(outputs.memory_read[0].ok, true);
  assert.equal(outputs.render_openui[1].code, "render_invalid");
  assert.equal(result, undefined);
});

for (const tool of ["execute_sql", "validate_result", "render_openui"] as const) {
  test(`Pi rejecting malformed ${tool} arguments invalidates the old view`, async (t) => {
    const { result, contexts } = await runScript(t, [
      ...analyze, ({ resultId }) => render(resultId!),
      () => fauxToolCall(tool, {}),
    ]);
    if (tool === "render_openui") {
      assert.equal(result?.validation?.ok, true);
      assert.equal(result?.openui, undefined);
    } else {
      assert.equal(result, undefined);
    }
    const rejection = contexts.at(-1)?.messages.at(-1);
    assert.ok(rejection?.role === "toolResult" && rejection.isError);
  });
}

test("failed validation withdraws display authorization and preserves readback", async (t) => {
  let id = "";
  const { result, outputs } = await runScript(t, [
    ...analyze, ({ resultId }) => render(id = resultId!),
    () => fauxToolCall("validate_result", { executionId: "unknown" }),
    () => fauxToolCall("memory_read", { ref: id }),
    () => render(id),
  ]);
  assert.equal(outputs.validate_result[1].code, "execution_mismatch");
  assert.equal(outputs.memory_read[0].ok, true);
  assert.equal(outputs.render_openui[1].code, "render_invalid");
  assert.equal(result, undefined);
});

test("Pi defaults allow repeated calls and do not inject product instructions", async (t) => {
  const previous = process.env.QUERYMIND_MAX_EXECUTIONS;
  process.env.QUERYMIND_MAX_EXECUTIONS = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.QUERYMIND_MAX_EXECUTIONS;
    else process.env.QUERYMIND_MAX_EXECUTIONS = previous;
  });
  const { contexts, result, sqlCalls } = await runScript(t, [
    analyze[0]!, ...Array.from({ length: 8 }, () => analyze[1]!),
    analyze[2]!,
  ]);
  assert.equal(sqlCalls.mock.callCount(), 8);
  assert.equal(result?.validation?.ok, true);
  const system = JSON.stringify(contexts[0].messages.filter((message) => message.role === "system"));
  assert.doesNotMatch(system, /QueryPlan|ask_clarification|querymind.prior-turns/);
});

test("a follow-up inherits the conversation but cannot reuse schema, execution or view authorization", async (t) => {
  const first = new PiRunner(), next = new PiRunner();
  t.after(async () => { await Promise.all([first.close(), next.close()]); });
  const output: Record<string, Details> = {};
  const callbacks = {
    onToolStart() {},
    onToolResult(tool: string, value: unknown) { output[tool] = value as Details; },
  };
  const { result } = await first.run("统计记录数", callbacks);
  const branch = first.branch();
  t.after(() => branch.release());
  const oldExecution = output.execute_sql.executionId!;
  assert.ok(result?.openui);
  assert.ok(result.resultId);
  await first.close();
  const responseCalls = [
    render(result.resultId, "row_count"),
    fauxToolCall("validate_result", { executionId: oldExecution }),
    fauxToolCall("execute_sql", { sql: "SELECT COUNT(*) AS row_count FROM facts" }),
  ];
  t.mock.method(fixtureAgent, "respond", async () => {
    const call = responseCalls.shift();
    return call ? fauxAssistantMessage(call, { stopReason: "toolUse" }) : fauxAssistantMessage("需要核对本轮表结构。");
  });
  const followUp = await next.run("继续核对", callbacks, branch);
  assert.equal(followUp.status, "ready");
  assert.equal(followUp.result, undefined);
  assert.equal(output.render_openui.code, "render_invalid");
  assert.equal(output.validate_result.code, "execution_mismatch");
  assert.equal(output.execute_sql.code, "schema_describe_required");
});
