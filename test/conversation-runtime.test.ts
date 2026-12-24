/// <reference lib="es2024.promise" />
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness } from "@earendil-works/pi-durable";
import { createApp } from "../server/app.ts";
import { DbxMcpClient } from "../server/dbxMcpClient.ts";
import { validateNativeSql } from "../server/nativeSql.ts";
import { PiRunner } from "../server/piRunner.ts";
import type { RecoverySnapshot, RunReference } from "../server/runRecovery.ts";
import type { MvpEvent, MvpResult, SchemaEvidence } from "../server/types.ts";
import { fixtureAgent } from "../scripts/fixture-agent.ts";

async function fixture(t: TestContext) {
  let now = Date.now();
  const server = createApp(() => now).listen(0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port + "/api/mvp";
  const post = (path: string, body: unknown, extraHeaders: Record<string, string> = {}) => fetch(base + path, {
    method: "POST", headers: { "content-type": "application/json", ...extraHeaders }, body: JSON.stringify(body),
  });
  const start = async (question: string, parent?: RunReference) => {
    const response = await post("/turns", { question, parent });
    assert.equal(response.status, 202);
    return await response.json() as RunReference;
  };
  const open = ({ runId, accessToken }: RunReference, after = 0, extraHeaders: Record<string, string> = {}) =>
    fetch(base + "/runs/" + runId + "/events?" + new URLSearchParams({ accessToken, after: String(after) }), { headers: extraHeaders });
  const events = async (run: RunReference, after = 0, extraHeaders: Record<string, string> = {}): Promise<MvpEvent[]> => {
    const response = await open(run, after, extraHeaders);
    assert.equal(response.status, 200);
    return [...(await response.text()).matchAll(/^id: \d+\ndata: (.+)$/gm)].map(([, data]) => JSON.parse(data));
  };
  return { base, post, start, open, events, advance: (ms: number) => { now += ms; } };
}

test("ordinary questions and replies retain real Pi roles beyond four turns, with authorized sibling branches", { timeout: 15000 }, async (t) => {
  const { post, start, events, open, advance } = await fixture(t);
  const dialogues = new Map<string, string[]>();
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const dialogue = messages.filter(m => m.role === "user" || m.role === "assistant").map(m =>
      typeof m.content === "string" ? m.content : m.content.map(part => part.type === "text" ? part.text : "").join(""));
    const question = dialogue.at(-1)!;
    dialogues.set(question, dialogue);
    return fauxAssistantMessage(question === "统计记录" ? "时间范围是什么？" : "收到" + question);
  });
  const parent = await start("统计记录");
  const initial = await events(parent);
  assert.equal(initial.at(-1)?.type, "run.completed");
  assert.equal(initial.at(-1)?.data.answer, "时间范围是什么？");
  assert.equal(initial.some(e => ["view.ready", "tool.started"].includes(e.type)), false);
  assert.equal((await post("/turns", { question: "追问", parent: { ...parent, accessToken: randomUUID() } })).status, 403);
  assert.equal((await post("/turns", { question: "追问", parent: { runId: parent.runId } })).status, 400);
  advance(6 * 60_000);
  assert.equal((await open(parent)).status, 404);
  const branches = await Promise.all(["今天", "昨天"].map(async (question) => {
    const branch = await start(question, parent);
    assert.equal((await events(branch)).at(-1)?.data.answer, "收到" + question);
    assert.deepEqual(dialogues.get(question), ["统计记录", "时间范围是什么？", question]);
    return branch;
  }));
  let cursor = branches[0];
  const expected = ["统计记录", "时间范围是什么？", "今天", "收到今天"];
  for (const text of ["一", "二", "三", "四", "五"]) {
    cursor = await start(text, cursor);
    assert.equal((await events(cursor)).at(-1)?.type, "run.completed");
    assert.deepEqual(dialogues.get(text), [...expected, text]);
    expected.push(text, "收到" + text);
  }
  await events(await start("独立会话"));
  assert.deepEqual(dialogues.get("独立会话"), ["独立会话"]);
  advance(60 * 60_000);
  assert.equal((await post("/turns", { question: "追问", parent: cursor })).status, 404);
});

test("the model can answer a validated query in text, then request a new view on a separate branch", { timeout: 15000 }, async (t) => {
  const { start, events } = await fixture(t);
  const describe = t.mock.method(DbxMcpClient.prototype, "schemaDescribe", async () =>
    ({ source: "dbx", tables: [{ name: "facts", columns: [{ name: "id" }] }] }));
  const executions: unknown[] = [];
  t.mock.method(DbxMcpClient.prototype, "executeSql", async (args: Parameters<typeof validateNativeSql>[0], evidence?: SchemaEvidence) => {
    validateNativeSql(args, evidence);
    executions.push(args);
    return { columns: ["n"], rows: [[7]], rowCount: 1, complete: true };
  });
  const sql = "SELECT COUNT(*) AS n FROM facts WHERE id > ?";
  const parameters = [{ type: "int", value: 10 }];
  let oldId = "";
  let steps = 0;
  let inheritedTool = false;
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    if (++steps > 15) return fauxAssistantMessage("模拟场景异常");
    const last = messages.at(-1)!;
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
      fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
    const render = (resultId: string) => call("render_openui", {
      resultId, layout: [{ items: [{ kind: "metric", label: "记录数", field: "n" }] }],
    });
    if (last.role === "user") {
      if (oldId) {
        inheritedTool = messages.some(m => m.role === "toolResult" && m.toolName === "validate_result");
        return render(oldId);
      }
      return call("schema_describe", { tables: ["facts"] });
    }
    assert.equal(last.role, "toolResult");
    const receipt = last.details as { executionId?: string; resultId?: string; ok?: boolean; blocked?: boolean };
    if (last.toolName === "render_openui" && receipt.ok === false) return call("execute_sql", { sql, parameters });
    if (last.toolName === "execute_sql" && !receipt.executionId) return call("schema_describe", { tables: ["facts"] });
    if (last.toolName === "schema_describe") return call("execute_sql", { sql, parameters });
    if (last.toolName === "execute_sql") return call("validate_result", { executionId: receipt.executionId! });
    if (last.toolName === "validate_result") {
      if (oldId) return render(receipt.resultId!);
      oldId = receipt.resultId!;
    }
    return fauxAssistantMessage("共 7 条记录。");
  });
  const first = await start("统计记录");
  const output = await events(first);
  assert.equal(output.at(-1)?.data.answer, "共 7 条记录。");
  assert.ok(oldId);
  assert.equal(output.some(e => e.type === "view.ready"), false);
  const next = await events(await start("展示指标", first));
  assert.ok(inheritedTool);
  assert.equal(describe.mock.callCount(), 2);
  assert.equal(executions.length, 2);
  assert.partialDeepStrictEqual(executions[1], { sql, parameters });
  const views = next.filter(e => e.type === "view.ready");
  assert.equal(views.length, 1);
  assert.notEqual((views[0].data.result as MvpResult).resultId, oldId);
  assert.match(String(views[0].data.openui), /Metric.*7/);
  assert.equal(next.at(-1)?.type, "run.completed");
  assert.doesNotMatch(JSON.stringify(next), /SELECT COUNT|parameters|executionId|previewRows/);
});

for (const confirmed of [true, false]) {
  test("SSE disconnect leaves work active and stop awaits confirmation " + confirmed, { timeout: 10000 }, async (t) => {
    const { base, post, events, open } = await fixture(t);
    const pending = Promise.withResolvers<Awaited<ReturnType<PiRunner["run"]>>>();
    const stop = Promise.withResolvers<boolean>();
    t.mock.method(PiRunner.prototype, "run", () => pending.promise);
    const cancel = t.mock.method(PiRunner.prototype, "cancel", () => stop.promise);
    const branch = t.mock.method(PiRunner.prototype, "branch", () => ({ release() {} }));
    const ref = randomUUID();
    const submitted = await post("/turns", { question: "统计记录", recoveryRef: ref });
    const parent = await submitted.json() as RunReference;
    const cookie = submitted.headers.get("set-cookie")!.split(";")[0]!;
    const recover = async () => (await (await fetch(base + "/recovery/" + ref, { headers: { cookie } })).json()) as RecoverySnapshot;
    const path = "/runs/" + parent.runId + "/stop";
    assert.equal((await open(parent)).status, 403);
    assert.equal((await post(path, parent)).status, 403);
    const response = await open(parent, 0, { cookie });
    await response.body!.cancel();
    assert.equal((await post(path, { accessToken: randomUUID() })).status, 403);
    assert.equal((await post("/turns", { question: "继续", parent }, { cookie })).status, 409);
    assert.equal(cancel.mock.callCount(), 0);
    for (let i = 0; i < 2; ++i) assert.equal((await post(path, parent, { cookie })).status, 202);
    assert.equal(cancel.mock.callCount(), 1);
    pending.resolve({ status: "ready", answer: "迟到的回答", evidence: [], result: {
      resultId: "r", complete: true, columns: [], rows: [], rowCount: 0,
      openui: "late view", validation: { ok: true, checks: [], warnings: [], errors: [] },
    } });
    const active = await recover();
    assert.ok("events" in active);
    assert.equal(active.events.at(-1)?.type, "run.stopping");
    stop.resolve(confirmed);
    const last = confirmed ? "run.stopped" : "run.stop_unconfirmed";
    const resumed = await events(parent, active.events.at(-1)!.id, { cookie });
    assert.deepEqual(resumed.map(e => e.type), [last]);
    const restored = await recover();
    assert.ok("events" in restored);
    assert.deepEqual(restored.events.map(e => e.type), ["run.started", "agent.started", "run.stopping", last]);
    assert.equal(restored.activeWaitMs, null);
    assert.equal(branch.mock.callCount(), 0);
    assert.equal((await post("/turns", { question: "继续", parent }, { cookie })).status, 409);
    assert.equal((await post(path, parent, { cookie })).status, 409);
  });
}

test("cross-origin requests cannot submit or access a run", { timeout: 10000 }, async (t) => {
  const { base, start } = await fixture(t);
  const origin = "https://untrusted.example";
  const rejected = await fetch(base + "/turns", {
    method: "POST", headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ question: "跨站请求" }),
  });
  assert.equal(rejected.status, 404);

  const run = await start("普通问题");
  const stream = await fetch(base + "/runs/" + run.runId + "/events?accessToken=" + encodeURIComponent(run.accessToken), {
    headers: { origin },
  });
  assert.equal(stream.status, 404);
  const stop = await fetch(base + "/runs/" + run.runId + "/stop", {
    method: "POST", headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ accessToken: run.accessToken }),
  });
  assert.equal(stop.status, 404);
});

test("provider and setup errors remain private and cannot publish branches", { timeout: 10000 }, async (t) => {
  const { post, start, events } = await fixture(t);
  const open = Harness.open.bind(Harness);
  let setupFailure = false;
  t.mock.method(Harness, "open", async (...[storage, options, context]: Parameters<typeof Harness.open>) => {
    if (setupFailure) throw new Error("private setup fixture detail");
    return open(storage, { ...options, models: createModels() }, context);
  });
  for (const expectedCode of ["model_response_failed", undefined]) {
    setupFailure = expectedCode === undefined;
    const parent = await start("统计记录数");
    const output = await events(parent);
    const failure = output.at(-1)!;
    assert.equal(failure.type, "run.failed");
    assert.equal(failure.data.code, expectedCode);
    assert.doesNotMatch(JSON.stringify(output), /private setup fixture detail|No model is configured|is not available/);
    assert.equal((await post("/turns", { question: "继续", parent })).status, 409);
  }
});
