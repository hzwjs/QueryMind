import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createQueryController } from "../src/client/queryState.ts";
import { createKnowledgeClient, KnowledgeRequestError } from "../src/client/knowledgeApi.ts";
import { progressReceipt } from "../server/runRecovery.ts";
function runHandle() {
  return { runId: randomUUID(), accessToken: randomUUID() };
}

function mockTransport(recovery?: Parameters<typeof createQueryController>[0]["recovery"]) {
  const posts: Array<{
    path: string;
    body: { question?: string; accessToken?: string; parent?: ReturnType<typeof runHandle>; recoveryRef?: string };
    signal: AbortSignal | null | undefined;
    respond: (response: Response) => void;
    reject: (error: Error) => void;
  }> = [];
  const streams: Stream[] = [];
  const client = createQueryController({
    recovery,
    post(input, init) {
      return new Promise((respond, reject) => {
        posts.push({ path: String(input), body: JSON.parse(String(init?.body)), signal: init?.signal, respond, reject });
      });
    },
    openEvents(url) {
      const stream = new Stream(url);
      streams.push(stream);
      return stream;
    },
  });
  async function start(question = "统计记录数", handle = runHandle()) {
    client.submit(question);
    posts.at(-1)!.respond(runResponse(handle));
    await setImmediate();
    return streams.at(-1)!;
  }
  return { client, posts, streams, start };
}

class Stream extends EventTarget {
  onmessage: EventSource["onmessage"] = null;
  onerror: EventSource["onerror"] = null;
  closed = false;
  after: string | null;

  constructor(url: string) {
    super();
    this.after = new URL(url, "http://localhost").searchParams.get("after");
  }

  close() { this.closed = true; }

  event(id: number, type: string, data: Record<string, unknown> = {}) {
    this.onmessage?.call(this as unknown as EventSource, new MessageEvent("message", {
      data: JSON.stringify({ id, type, data }),
    }));
  }

  progress(...lines: string[]) {
    this.dispatchEvent(new MessageEvent("pi.progress", { data: JSON.stringify({ lines }) }));
  }

  break() { this.onerror?.call(this as unknown as EventSource, new Event("error")); }
}

function runResponse(handle = runHandle()) {
  return Response.json(handle, { status: 202 });
}

function mockRecovery() {
  const ref = randomUUID();
  const requests: Array<{ path: string; signal?: AbortSignal | null; respond: (response: Response) => void }> = [];
  const saved: Array<{ ref: string | undefined; keepDraft: boolean }> = [];
  const nextRef = randomUUID();
  const recovery: NonNullable<Parameters<typeof createQueryController>[0]["recovery"]> = {
    initial: { ref },
    fetch(path, init) {
      return new Promise((respond) => requests.push({ path: String(path), signal: init?.signal, respond }));
    },
    newRef: () => nextRef,
    begin(nextRef, keepDraft) { saved.push({ ref: nextRef, keepDraft }); },
    forgetRef() { saved.push({ ref: undefined, keepDraft: true }); },
  };
  return { ref, requests, recovery, saved, nextRef };
}

test("a restored completed branch can accept fresh followups without replaying its expired parent", async () => {
  const { requests, recovery, saved, nextRef } = mockRecovery();
  const { client, posts, streams } = mockTransport(recovery);
  const handle = runHandle();
  client.restore();
  requests[0].respond(Response.json({
    run: handle, hasParent: true, question: "其中的记录数", startedAt: 2, waitMs: 900, previous: [],
    published: { openui: "original result", answer: "已有记录", question: "其中的记录数", evidence: [] },
  }));
  await setImmediate();
  const state = client.getSnapshot();
  assert.equal(state.phase, "completed");
  assert.equal(state.openui, "original result");
  assert.equal(state.retryable, false);
  assert.equal(state.historyUnavailable, true);
  client.retry();
  assert.equal(client.getSnapshot(), state);
  assert.ok(!JSON.stringify(state).includes(handle.accessToken));
  assert.equal(streams.length, 0);
  assert.equal(posts.length, 0);
  client.submit("其中按月分组", "followup");
  assert.deepEqual(posts[0].body, { question: "其中按月分组", parent: handle, recoveryRef: nextRef });
  assert.deepEqual(saved, [{ ref: nextRef, keepDraft: false }]);
  assert.equal(client.getSnapshot().openui, null);
  assert.equal(client.getSnapshot().previous[0].openui, "original result");
  posts[0].respond(runResponse());
  await setImmediate();
  streams[0].event(1, "run.failed");
  client.retry(state.id);
  assert.equal(posts.length, 1);
});

function historyTurn(index: number) {
  return {
    transcript: { question: `问题 ${index}`, answer: `结论 ${index}`, openui: `图表 ${index}`, evidence: [] },
    startedAt: index, waitMs: 10 + index, hasParent: index > 1,
  };
}

function publishedHistory(run: ReturnType<typeof runHandle>, olderRef: string) {
  const latest = historyTurn(10);
  return {
    run, hasParent: true, question: latest.transcript.question, startedAt: latest.startedAt, waitMs: latest.waitMs,
    published: latest.transcript, previous: [6, 7, 8, 9].map(historyTurn), olderRef,
  };
}

test("publishes recent turns before loading older pages and prepends history across a followup", async () => {
  const { requests, recovery } = mockRecovery();
  const { client, posts, streams } = mockTransport(recovery);
  const handle = runHandle();
  const [olderRef, oldestRef] = [randomUUID(), randomUUID()];
  client.restore();
  requests[0].respond(Response.json(publishedHistory(handle, olderRef)));
  await setImmediate();
  const recent = client.getSnapshot();
  assert.equal(recent.phase, "completed");
  assert.equal(recent.openui, "图表 10");
  assert.deepEqual(recent.previous.map(({ openui }) => openui), ["图表 6", "图表 7", "图表 8", "图表 9"]);
  assert.equal(requests[1].path, `/api/mvp/recovery/${olderRef}?history=older`);
  assert.equal(posts.length, 0);
  assert.equal(streams.length, 0);

  client.submit("新增追问", "followup");
  assert.deepEqual(posts[0].body.parent, handle);
  assert.equal(client.getSnapshot().openui, null);
  requests[1].respond(Response.json({ previous: [2, 3, 4, 5].map(historyTurn), olderRef: oldestRef }));
  await setImmediate();
  assert.equal(requests[2].path, `/api/mvp/recovery/${oldestRef}?history=older`);
  requests[2].respond(Response.json({ previous: [historyTurn(1)] }));
  await setImmediate();
  const state = client.getSnapshot();
  assert.deepEqual(state.previous.map(({ question, openui, waitMs }) => [question, openui, waitMs]),
    Array.from({ length: 10 }, (_, index) => [`问题 ${index + 1}`, `图表 ${index + 1}`, 11 + index]));
  assert.deepEqual(state.previous.slice(5, 9), recent.previous);
  assert.equal(state.previous[9].id, recent.id);
  assert.equal(state.question, "新增追问");
  assert.equal(state.openui, null);
  assert.doesNotMatch(JSON.stringify(state), new RegExp(handle.accessToken));
  assert.equal(posts.length, 1);
});

test("unavailable, canceled or repeated history pages cannot replace the current result", async () => {
  for (const outcome of ["unavailable", "canceled", "repeated"] as const) {
    const { requests, recovery } = mockRecovery();
    const { client, posts } = mockTransport(recovery);
    const olderRef = randomUUID();
    client.restore();
    requests[0].respond(Response.json(publishedHistory(runHandle(), olderRef)));
    await setImmediate();
    if (outcome === "canceled") {
      client.reset();
      assert.equal(requests[1].signal?.aborted, true);
    }
    requests[1].respond(outcome === "unavailable" ? new Response(null, { status: 503 })
      : Response.json({ previous: [historyTurn(5)], olderRef: outcome === "repeated" ? olderRef : undefined }));
    await setImmediate();
    const state = client.getSnapshot();
    assert.equal(state.phase, outcome === "canceled" ? "idle" : "completed");
    assert.equal(state.openui, outcome === "canceled" ? null : "图表 10");
    assert.equal(state.previous.length, outcome === "canceled" ? 0 : outcome === "unavailable" ? 4 : 5);
    assert.equal(state.historyUnavailable, outcome === "canceled" ? undefined : true);
    assert.equal(requests.length, 2);
    assert.equal(posts.length, 0);
  }
});

test("reconnecting uses the original display identities for the retained suffix of prior turns", async () => {
  const { requests, recovery } = mockRecovery();
  const { client, posts, streams } = mockTransport({ ...recovery, initial: {} });
  const handles = [runHandle(), runHandle(), runHandle(), runHandle()];
  for (const [index, handle] of handles.entries()) {
    client.submit("查这一组记录", index === 0 ? "new" : "followup");
    posts.at(-1)!.respond(runResponse(handle));
    await setImmediate();
    if (index < 3) {
      streams.at(-1)!.event(1, "view.ready", { openui: "view" });
      streams.at(-1)!.event(2, "run.completed", { answer: `记录数为 ${index + 1}` });
    }
  }
  const before = client.getSnapshot();
  assert.equal(before.previous.length, 3);
  streams.at(-1)!.break();
  client.reconnect();
  requests[0].respond(Response.json({
    run: handles[3], hasParent: true, parent: handles[2], question: before.question, startedAt: before.startedAt,
    waitMs: 1, activeWaitMs: 10,
    previous: before.previous.slice(1).map(({ question, answer }, index) => ({
      transcript: { question, answer, evidence: [], openui: `older view ${index}` },
      startedAt: index + 1, waitMs: 105 + index, hasParent: true,
    })),
    events: [
      { id: 1, type: "run.started", data: { runId: handles[3].runId } },
      { id: 2, type: "tool.started", data: { tool: "schema_search" } },
    ],
  }));
  await setImmediate();
  const after = client.getSnapshot();
  assert.equal(after.id, before.id);
  assert.deepEqual(after.previous.map(({ id }) => id), before.previous.slice(1).map(({ id }) => id));
  assert.deepEqual(after.previous.map(({ openui, waitMs }) => [openui, waitMs]), [["older view 0", 105], ["older view 1", 106]]);
});

test("an expired or reset restoration cannot become an independent query", async () => {
  const { requests, recovery, saved } = mockRecovery();
  const { client, streams, posts } = mockTransport(recovery);
  client.restore();
  requests[0].respond(new Response(null, { status: 404 }));
  await setImmediate();
  assert.equal(client.getSnapshot().phase, "failed");
  assert.equal(client.getSnapshot().openui, null);
  assert.equal(client.getSnapshot().error?.primaryAction, "edit");
  assert.deepEqual(saved, [{ ref: undefined, keepDraft: true }]);
  client.retry();
  assert.equal(posts.length, 0);
  assert.equal(streams.length, 0);

  const fresh = mockTransport(recovery);
  fresh.client.restore();
  fresh.client.reset();
  assert.equal(requests[1].signal?.aborted, true);
  requests[1].respond(Response.json({ run: runHandle() }));
  await setImmediate();
  assert.equal(fresh.client.getSnapshot().phase, "idle");
  assert.equal(fresh.streams.length, 0);
});

test("publishes only a completed result and isolates a fresh query from prior callbacks", async () => {
  const { client, posts, streams, start } = mockTransport();
  const first = await start("  统计记录数  ");
  assert.equal(posts[0].path, "/api/mvp/turns");
  assert.equal(posts[0].body.question, "统计记录数");
  assert.equal(client.getSnapshot().question, "统计记录数");
  first.progress("第一轮进度");
  first.event(1, "view.ready", { openui: "first result" });
  assert.equal(client.getSnapshot().openui, null);
  assert.deepEqual(client.getSnapshot().previous, []);
  first.event(2, "run.completed", { answer: "查询完成。" });
  assert.equal(client.getSnapshot().openui, "first result");
  assert.equal(first.closed, true);
  await start("查询另一个范围");
  assert.equal(streams.length, 2);
  assert.equal(client.getSnapshot().phase, "running");
  first.event(3, "view.ready", { openui: "stale result" });
  first.progress("第一轮迟到的进度");
  first.event(4, "run.completed", { answer: "过期答复" });
  first.break();
  assert.equal(client.getSnapshot().openui, null);
  assert.deepEqual(client.getSnapshot().previous, []);
  assert.equal(client.getSnapshot().question, "查询另一个范围");
  assert.equal(client.getSnapshot().phase, "running");
  assert.equal(client.getSnapshot().progress, undefined);
});

test("accepts one submission and ignores a delayed POST response after reset", async () => {
  const { client, posts, streams, start } = mockTransport();
  client.submit("问题一");
  client.submit("问题二");
  assert.equal(posts.length, 1);
  assert.equal(client.getSnapshot().question, "问题一");
  client.reset();
  assert.equal(posts[0].signal?.aborted, true);
  await start("新问题");
  posts[0].respond(runResponse());
  await setImmediate();
  assert.equal(streams.length, 1);
  assert.equal(client.getSnapshot().question, "新问题");
});

test("resumes from the last event after disconnect and discards duplicate events", async () => {
  const { client, posts, streams, start } = mockTransport();
  const first = await start();
  first.event(1, "tool.started", { tool: "execute_sql" });
  first.event(2, "view.ready", { openui: "verified result" });
  first.progress("原流的进度");
  assert.deepEqual(client.getSnapshot().progress, ["原流的进度"]);
  first.break();
  assert.equal(client.getSnapshot().phase, "disconnected");
  assert.equal(client.getSnapshot().progress, undefined);
  assert.equal(client.getSnapshot().openui, null);
  assert.equal(first.closed, true);
  client.reconnect();
  client.reconnect();
  const resumed = streams[1];
  assert.equal(resumed.after, "2");
  assert.equal(client.getSnapshot().progress, undefined);
  assert.equal(streams.length, 2);
  assert.equal(posts.length, 1);
  resumed.event(2, "view.ready", { openui: "duplicate to discard" });
  first.event(3, "run.failed");
  first.progress("迟到的进度");
  assert.equal(client.getSnapshot().progress, undefined);
  resumed.event(3, "tool.result", { tool: "execute_sql" });
  resumed.event(4, "run.completed");
  assert.equal(client.getSnapshot().openui, "verified result");
  assert.equal(client.getSnapshot().progress, undefined);
});

test("a missing event cannot be skipped when resuming a result stream", async () => {
  const { client, streams, start } = mockTransport();
  const first = await start();
  first.event(1, "agent.started");
  first.event(3, "run.completed", { answer: "out of order" });
  assert.equal(client.getSnapshot().phase, "disconnected");
  assert.equal(client.getSnapshot().answer, "");
  client.reconnect();
  assert.equal(streams[1].after, "1");
  streams[1].event(2, "view.ready", { openui: "recovered view" });
  streams[1].event(3, "run.completed", { answer: "recovered" });
  assert.equal(client.getSnapshot().phase, "completed");
  assert.equal(client.getSnapshot().openui, "recovered view");
});

test("discards tool details and unpublished results on failure", async () => {
  const { client, start } = mockTransport();
  const stream = await start();
  stream.event(1, "tool.started", { tool: "schema_search", args: { query: "opaque details" } });
  stream.event(2, "tool.result", { tool: "schema_search", result: { message: "opaque details" } });
  stream.event(3, "tool.started", { tool: "schema_search" });
  stream.event(4, "tool.result", { tool: "schema_search" });
  stream.event(5, "tool.started", { tool: "validate_result" });
  stream.event(6, "tool.result", { tool: "validate_result", result: { ok: false, errors: ["opaque details"] } });
  stream.event(7, "tool.started", { tool: "render_openui" });
  stream.event(8, "view.ready", { openui: "unpublished result" });
  stream.progress("准备展示");
  assert.deepEqual(client.getSnapshot().progress, ["准备展示"]);
  stream.event(9, "run.failed", { error: "opaque details", code: "presentation_failed" });
  assert.equal(client.getSnapshot().openui, null);
  assert.equal(client.getSnapshot().phase, "failed");
  assert.match(client.getSnapshot().error?.message ?? "", /结果视图生成失败/);
  assert.equal(client.getSnapshot().error?.primaryAction, "retry");
  assert.equal(client.getSnapshot().progress, undefined);
  assert.doesNotMatch(JSON.stringify(client.getSnapshot()), /opaque details|unpublished result/);
});

test("requires an explicit retry for a service failure and preserves the followup parent", async () => {
  const { client, posts, streams, start } = mockTransport();
  const parent = runHandle();
  const initial = await start("统计记录数", parent);
  initial.event(1, "view.ready", { openui: "prior view" });
  initial.event(2, "run.completed", { answer: "此前有记录。" });
  client.submit("查看补充记录", "followup");
  posts.at(-1)!.respond(runResponse());
  await setImmediate();
  streams[1].event(1, "run.failed", { error: "opaque service error" });
  assert.deepEqual(client.getSnapshot().error, { message: "本轮问答未完成。请重试原问题。", primaryAction: "retry" });
  assert.equal(client.getSnapshot().openui, null);
  assert.equal(client.getSnapshot().previous.length, 1);
  assert.equal(posts.length, 2);
  client.retry();
  assert.equal(posts.length, 3);
  assert.deepEqual(posts.at(-1)!.body, { question: "查看补充记录", parent });
  assert.equal(client.getSnapshot().error, null);
});

test("gives technical failures a specific retry message without exposing internal errors", async () => {
  for (const [code, message] of [
    ["sql_invalid", "这次未能生成可执行的查询。"],
    ["dbx_query_failed", "查询数据时出错，未能取得结果。"],
    ["validation_failed", "查询结果未通过核对，无法提供答案。"],
    ["model_response_failed", "分析服务未能给出答复，可以重试。"],
  ]) {
    const { client, posts, start } = mockTransport();
    const stream = await start();
    stream.event(1, "run.failed", { error: "opaque internal details", code });
    assert.deepEqual(client.getSnapshot().error, { message, primaryAction: "retry" });
    assert.equal(posts.length, 1);
    assert.doesNotMatch(JSON.stringify(client.getSnapshot()), /opaque internal details/);
  }
});

test("model capacity failures distinguish input size and output exhaustion without automatic replay", async () => {
  for (const [code, message] of [
    ["model_request_too_large", "请求超过模型的输入容量。请缩小资料范围或开启新会话。"],
    ["model_output_limit", "回答超过长度上限。请缩小范围，或把问题分成几步。"],
  ]) {
    const { client, posts, start } = mockTransport();
    const stream = await start();
    stream.event(1, "run.failed", { error: "opaque internal details", code });
    assert.deepEqual(client.getSnapshot().error, { message, primaryAction: "edit" });
    assert.equal(posts.length, 1);
  }
});

test("editing a failed followup keeps its branch and rejects oversized revisions before sending", async () => {
  const { recovery, saved } = mockRecovery();
  const { client, posts, streams, start } = mockTransport({ ...recovery, initial: {} });
  const parent = runHandle();
  const prior = await start("统计记录数", parent);
  prior.event(1, "view.ready", { openui: "previous view" });
  prior.event(2, "run.completed", { answer: "此前有记录。" });
  client.submit("查看补充记录", "followup");
  posts.at(-1)!.respond(runResponse());
  await setImmediate();
  streams.at(-1)!.event(1, "run.failed");
  assert.equal(client.getSnapshot().phase, "failed");
  const count = posts.length;
  client.submit("文".repeat(22_000), "revision");
  assert.equal(posts.length, count);
  assert.equal(client.getSnapshot().error?.primaryAction, "edit");
  assert.match(client.getSnapshot().error?.message ?? "", /问题过长/);
  client.submit("改查上月补充记录", "revision");
  assert.equal(posts.length, count + 1);
  assert.equal(posts.at(-1)!.path, "/api/mvp/turns");
  assert.equal(posts.at(-1)!.body.question, "改查上月补充记录");
  assert.deepEqual(posts.at(-1)!.body.parent, parent);
  assert.equal(saved.at(-1)?.keepDraft, true);
  posts.at(-1)!.respond(new Response(null, { status: 404 }));
  await setImmediate();
  assert.equal(client.getSnapshot().error?.parentUnavailable, true);
  client.submit("这条修改仍属于原追问", "revision");
  assert.equal(posts.length, count + 1);
  client.submit("改为独立查询", "new");
  assert.deepEqual(posts.at(-1)!.body, { question: "改为独立查询", recoveryRef: saved.at(-1)!.ref });
});

test("prioritizes editing for evidence and request errors that need a new question", async () => {
  const { client, posts, start } = mockTransport();
  const stream = await start();
  stream.event(1, "run.failed", { code: "evidence_insufficient" });
  assert.equal(client.getSnapshot().error?.primaryAction, "edit");
  assert.match(client.getSnapshot().error?.message ?? "", /请编辑问题/);
  client.submit("另一条问题", "new");
  posts.at(-1)!.respond(new Response(null, { status: 413 }));
  await setImmediate();
  assert.equal(client.getSnapshot().error?.primaryAction, "edit");
  assert.match(client.getSnapshot().error?.message ?? "", /问题过长/);
  for (const status of [403, 404]) {
    const previous = await start();
    previous.event(1, "view.ready", { openui: "verified view" });
    previous.event(2, "run.completed");
    client.submit("另一条追问", "followup");
    posts.at(-1)!.respond(new Response(null, { status }));
    await setImmediate();
    assert.equal(client.getSnapshot().error?.primaryAction, "edit");
    assert.match(client.getSnapshot().error?.message ?? "", /在新会话中编辑问题/);
  }
});

test("appends Pi progress batches in order without losing repeated text or tool names", async () => {
  const { client, posts, streams } = mockTransport();
  client.submit("查找记录");
  assert.equal(client.getSnapshot().progress, undefined);
  posts[0].respond(runResponse());
  await setImmediate();
  const stream = streams[0];
  stream.event(1, "run.state", { status: "inspecting", runId: "internal identifier", tool: "repo_search" });
  assert.equal(client.getSnapshot().progress, undefined);
  const text = "  我先核对可用字段。\n再执行查询。  ";
  const first = [text, "schema_search", "已找到字段。", "schema_describe"];
  const second = ["schema_search", "schema_search", text];
  stream.progress(text, "schema_search", " \n ", "已找到字段。", "schema_describe");
  const firstSnapshot = client.getSnapshot();
  stream.progress(...second);
  stream.progress("execute_sql");
  const lines = [...first, ...second, "execute_sql"];
  assert.deepEqual(firstSnapshot.progress, first);
  assert.deepEqual(client.getSnapshot().progress, lines);
  const snapshot = client.getSnapshot();
  for (const data of [
    "invalid JSON", "null", '{"text": "旧事件形状"}', '{"lines": ""}',
    '{"lines": ["无效批次", 42]}', '{"lines": ["", "  "]}', '{"lines": []}',
  ]) {
    stream.dispatchEvent(new MessageEvent("pi.progress", { data }));
  }
  assert.equal(client.getSnapshot(), snapshot);
  stream.event(2, "tool.started", { tool: "schema_search", args: { query: "private details" } });
  stream.event(3, "tool.result", { tool: "schema_search", result: { tables: ["private details"] } });
  stream.event(4, "tool.started", { tool: "schema_search" });
  assert.deepEqual(client.getSnapshot().progress, lines);
  assert.doesNotMatch(JSON.stringify(client.getSnapshot()), /private details|internal identifier/);
  stream.event(5, "run.completed", { answer: "这是答复。" });
  stream.progress("迟到的进度");
  assert.equal(client.getSnapshot().phase, "completed");
  assert.equal(client.getSnapshot().answer, "这是答复。");
  assert.equal(client.getSnapshot().progress, undefined);
});

test("catalog receipts preserve safe counts without exposing database names", () => {
  const cases = [
    { result: { ok: true, databaseCount: 3, databases: ["opaque database"] }, count: 3 },
    { result: { ok: true, databaseCount: 0 }, count: 0 },
    { result: { ok: false, message: "opaque diagnostic" }, count: undefined },
    { result: { databaseCount: "opaque" }, count: undefined },
  ];
  for (const { result, count } of cases) {
    const receipt = progressReceipt(result);
    assert.equal(receipt?.databaseCount, count);
    assert.equal(receipt?.ok, "ok" in result ? result.ok : undefined);
    assert.doesNotMatch(JSON.stringify(receipt), /opaque|databases/);
  }
});

test("uses the recovered cursor without deriving progress from replayed tool events", async () => {
  const { requests, recovery } = mockRecovery();
  const { client, posts, streams } = mockTransport(recovery);
  const handle = runHandle();
  const match = { path: "docs/rules.md", excerpt: "rule definition" };
  client.restore();
  requests[0].respond(Response.json({
    run: handle, hasParent: false, question: "统计记录数", previous: [], startedAt: 1, waitMs: 0,
    events: [
      { id: 1, type: "run.started", data: { runId: handle.runId } },
      { id: 2, type: "tool.started", data: { tool: "schema_search" } },
      { id: 3, type: "tool.started", data: { tool: "repo_search" } },
      { id: 4, type: "tool.result", data: { tool: "repo_search", result: { matches: [match] } } },
      { id: 5, type: "tool.result", data: { tool: "schema_search", result: { tables: [{ name: "entries" }] } } },
    ],
    activeWaitMs: 450,
  }));
  await setImmediate();
  assert.equal(posts.length, 0);
  assert.equal(streams.length, 1);
  assert.equal(streams[0].after, "5");
  assert.equal(client.getSnapshot().progress, undefined);
  streams[0].progress("我读到了业务定义。", "repo_search");
  streams[0].event(6, "tool.started", { tool: "repo_search" });
  streams[0].event(7, "tool.result", {
    tool: "repo_search",
    result: { matches: [match, { ...match, path: "docs/glossary.md" }] },
  });
  assert.deepEqual(client.getSnapshot().progress, ["我读到了业务定义。", "repo_search"]);
  assert.doesNotMatch(JSON.stringify(client.getSnapshot()), /rule definition|docs\//);
});

test("passes current and original parent handles only for followups and retries", async () => {
  const { client, posts, streams, start } = mockTransport();
  const firstHandle = runHandle();
  const secondHandle = runHandle();
  const thirdHandle = runHandle();
  const first = await start("查看记录总数", firstHandle);
  first.event(1, "run.completed", { answer: "要看哪个范围？" });
  function complete(stream: Stream, id: number, answer: string) {
    stream.event(id, "view.ready", { openui: "view" });
    stream.event(id + 1, "run.completed", { answer });
  }
  client.submit("再看各组如何分布", "followup");
  assert.deepEqual(posts.at(-1)!.body, { question: "再看各组如何分布", parent: firstHandle });
  assert.deepEqual(client.getSnapshot().previous.map((turn) => [turn.question, turn.answer]), [
    ["查看记录总数", "要看哪个范围？"],
  ]);
  assert.equal(client.getSnapshot().openui, null);
  first.event(3, "run.failed");
  assert.equal(client.getSnapshot().phase, "running");
  posts.at(-1)!.respond(runResponse(secondHandle));
  await setImmediate();
  complete(streams[1], 1, "第二个回答");
  client.submit("其中 A 组呢", "followup");
  assert.deepEqual(posts.at(-1)!.body, { question: "其中 A 组呢", parent: secondHandle });
  posts.at(-1)!.respond(runResponse(thirdHandle));
  await setImmediate();
  complete(streams[2], 1, "第三个回答");
  const snapshot = JSON.stringify(client.getSnapshot());
  for (const handle of [firstHandle, secondHandle, thirdHandle]) {
    assert.equal(snapshot.includes(handle.runId), false);
    assert.equal(snapshot.includes(handle.accessToken), false);
  }
  const completeState = client.getSnapshot();
  const postCount = posts.length;
  client.retry(completeState.previous[1].id);
  assert.equal(posts.length, postCount);
  assert.equal(client.getSnapshot(), completeState);
  client.retry();
  assert.deepEqual(posts.at(-1)!.body, { question: "其中 A 组呢", parent: secondHandle });
  posts.at(-1)!.respond(new Response(null, { status: 404 }));
  await setImmediate();
  assert.equal(client.getSnapshot().phase, "failed");
  assert.match(client.getSnapshot().error?.message ?? "", /上一轮问答已过期/);
  assert.equal(client.getSnapshot().question, "其中 A 组呢");
  assert.deepEqual(client.getSnapshot().previous, completeState.previous);
  const count = posts.length;
  client.retry();
  assert.equal(posts.length, count);
  client.submit("查看此前独立问题", "new");
  assert.deepEqual(posts.at(-1)!.body, { question: "查看此前独立问题" });
  assert.deepEqual(client.getSnapshot().previous, []);
});

test("finishes a plain answer with citations and continues via a normal conversation turn", async () => {
  const { client, posts, streams, start } = mockTransport();
  const parent = runHandle();
  const stream = await start("统计记录数。", parent);
  stream.event(1, "run.completed", { answer: "采用哪个日期范围？", evidence: [
    { source: "repository", ref: "repository/docs/sample.md#L1-L2" },
    { source: "repository", ref: "repository/docs/sample.md#L1-L2" },
    { source: "repository", ref: "repository/docs/sample.md#L5-L7" },
    { source: "dbx", ref: "not a repository citation" },
  ] });
  assert.equal(client.getSnapshot().phase, "completed");
  assert.equal(client.getSnapshot().openui, null);
  assert.equal(client.getSnapshot().viewUnavailable, undefined);
  assert.deepEqual(client.getSnapshot().sources, [{ path: "docs/sample.md", ranges: ["L1-L2", "L5-L7"] }]);
  client.submit("上个月。", "followup");
  assert.equal(posts[1].path, "/api/mvp/turns");
  assert.deepEqual(posts[1].body, { question: "上个月。", parent });
  assert.equal(client.getSnapshot().previous[0].answer, "采用哪个日期范围？");
  assert.equal(client.getSnapshot().previous[0].openui, undefined);
  posts[1].respond(runResponse());
  await setImmediate();
  streams[1].event(1, "run.completed", { answer: "上个月有 42 条记录。" });
  assert.equal(client.getSnapshot().answer, "上个月有 42 条记录。");
});

test("refresh distinguishes a reply without a view from a view that expired", async () => {
  for (const [openui, expected] of [[undefined, false], [null, true]] as const) {
    const { requests, recovery } = mockRecovery();
    const { client, posts, streams } = mockTransport(recovery);
    client.restore();
    requests[0].respond(Response.json({
      run: runHandle(), question: "问题", hasParent: true, previous: [historyTurn(1)], startedAt: 1, waitMs: 20,
      published: { question: "问题", answer: "回答", evidence: [], openui },
    }));
    await setImmediate();
    assert.equal(client.getSnapshot().phase, "completed");
    assert.equal(client.getSnapshot().answer, "回答");
    assert.equal(client.getSnapshot().openui, null);
    assert.equal(client.getSnapshot().viewUnavailable, expected);
    assert.equal(streams.length, 0);
    assert.equal(posts.length, 0);
  }
});

test("asks the server to stop once and waits for the terminal event", async () => {
  for (const type of ["stopped", "stop_unconfirmed"] as const) {
    const { client, posts, start } = mockTransport();
    const handle = runHandle();
    const stream = await start("看所有记录", handle);
    stream.event(1, "view.ready", { openui: "unpublished result" });
    stream.progress("查询进度");
    const stopping = client.stop();
    void client.stop();
    assert.equal(client.getSnapshot().phase, "stopping");
    assert.equal(client.getSnapshot().progress, undefined);
    assert.equal(posts.length, 2);
    assert.equal(posts[1].path, `/api/mvp/runs/${handle.runId}/stop`);
    assert.deepEqual(posts[1].body, { accessToken: handle.accessToken });
    posts[1].respond(new Response(null, { status: 202 }));
    await stopping;
    assert.equal(stream.closed, false);
    assert.equal(client.getSnapshot().phase, "stopping");
    stream.event(2, "run.stopping");
    stream.progress("停止后的进度");
    stream.event(3, "tool.started", { tool: "execute_sql" });
    assert.equal(client.getSnapshot().progress, undefined);
    stream.event(4, `run.${type}`);
    assert.equal(stream.closed, true);
    assert.equal(client.getSnapshot().phase, type);
    assert.equal(client.getSnapshot().openui, null);
    assert.equal(client.getSnapshot().waitStartedAt, null);
    assert.match(client.getSnapshot().error?.message ?? "", type === "stopped" ? /本轮已停止/ : /后台查询停止情况未确认/);
    assert.equal(posts.length, 2);
    client.retry();
    if (type === "stopped") assert.deepEqual(posts[2].body, { question: "看所有记录" });
    else {
      assert.equal(client.getSnapshot().readOnly, true);
      assert.equal(posts.length, 2);
    }
  }
});

test("permits retry after a failed stop POST and honors completion racing the next stop", async () => {
  const { client, posts, start } = mockTransport();
  const stream = await start();
  const first = client.stop();
  posts[1].reject(new Error("stop response unavailable"));
  await first;
  assert.equal(client.getSnapshot().phase, "running");
  assert.match(client.getSnapshot().error?.message ?? "", /未收到停止回执/);
  assert.equal(stream.closed, false);

  const second = client.stop();
  posts[2].respond(new Response(null, { status: 409 }));
  await second;
  stream.event(1, "view.ready", { openui: "committed result" });
  stream.event(2, "run.completed", { answer: "结果已生成。" });
  assert.equal(client.getSnapshot().phase, "completed");
  assert.equal(client.getSnapshot().openui, "committed result");
  assert.equal(client.getSnapshot().error, null);
});

test("restores a pending stop then observes an unconfirmed outcome without posting another request", async () => {
  const { requests, recovery } = mockRecovery();
  const { client, posts, streams } = mockTransport(recovery);
  const run = runHandle();
  client.restore();
  requests[0].respond(Response.json({
    run, hasParent: false, question: "统计记录", previous: [], startedAt: 1, waitMs: 0, activeWaitMs: 500,
    events: [
      { id: 1, type: "run.started", data: { runId: run.runId } },
      { id: 2, type: "run.stopping", data: {} },
    ],
  }));
  await setImmediate();
  assert.equal(client.getSnapshot().phase, "stopping");
  assert.equal(streams[0].after, "2");
  assert.ok(client.getSnapshot().waitStartedAt);
  streams[0].event(3, "run.stop_unconfirmed");
  assert.equal(client.getSnapshot().phase, "stop_unconfirmed");
  assert.equal(posts.length, 0);
});

test("uses the original recovery reference when a lost submission response becomes a saved answer", async () => {
  const { requests, recovery, saved, nextRef } = mockRecovery();
  const { client, posts, streams } = mockTransport({ ...recovery, initial: {} });
  client.submit("查看已受理的内容", "new");
  posts[0].reject(new TypeError("network failure"));
  await setImmediate();
  assert.equal(requests[0].path, `/api/mvp/recovery/${nextRef}`);
  requests[0].respond(new Response(null, { status: 404 }));
  await setImmediate();
  assert.equal(client.getSnapshot().phase, "disconnected");
  assert.match(client.getSnapshot().error?.message ?? "", /提交状态待确认/);
  assert.equal(client.getSnapshot().question, "查看已受理的内容");
  assert.deepEqual(saved, [{ ref: nextRef, keepDraft: false }]);
  client.retry();
  client.reconnect();
  await setImmediate();
  const handle = runHandle();
  requests[1].respond(Response.json({ run: handle, question: "已受理的内容", startedAt: 1, waitMs: 5,
    previous: [], hasParent: false, published: {
      question: "已受理的内容", answer: "原回答", openui: "原图", evidence: [],
    },
  }));
  await setImmediate();
  assert.equal(requests[1].path, requests[0].path);
  assert.equal(client.getSnapshot().openui, "原图");
  assert.equal(posts.length, 1);
  assert.equal(streams.length, 0);
  client.submit("追问", "followup");
  assert.deepEqual(posts[1].body.parent, handle);
});

test("reuses an unadmitted request only on explicit retry without changing the question or parent", async () => {
  const { requests, recovery, ref, nextRef } = mockRecovery();
  const first = mockTransport(recovery);
  const second = mockTransport(recovery);
  const handle = runHandle(), parent = runHandle();
  const snapshot = Response.json({ run: handle, parent, hasParent: true, question: "追问内容",
    startedAt: 1, waitMs: 0, activeWaitMs: null, previous: [], events: [
      { id: 1, type: "run.started", data: { runId: handle.runId } },
      { id: 2, type: "run.failed", data: { code: "not_admitted" } },
    ],
  });
  first.client.restore();
  second.client.restore();
  requests[0].respond(snapshot.clone());
  requests[1].respond(snapshot);
  await setImmediate();
  for (const context of [first, second]) assert.equal(context.posts.length, 0);
  assert.match(first.client.getSnapshot().error?.message ?? "", /未受理/);
  first.client.retry();
  second.client.submit("更改追问", "revision");
  assert.deepEqual(first.posts[0].body, { question: "追问内容", parent, recoveryRef: ref });
  assert.deepEqual(second.posts[0].body, { question: "更改追问", parent, recoveryRef: nextRef });
});

test("read-only trees block same-tree submission and show distinct execution and interruption outcomes", async () => {
  for (const code of ["execution_unconfirmed", "interrupted"] as const) {
    const { client, posts, start } = mockTransport();
    const stream = await start();
    stream.event(1, "run.failed", { code });
    assert.equal(client.getSnapshot().phase, "failed");
    assert.match(client.getSnapshot().error?.message ?? "", code === "interrupted" ? /服务中断/ : /原查询可能正在执行/);
    assert.equal(Boolean(client.getSnapshot().readOnly), code === "execution_unconfirmed");
    client.retry();
    assert.equal(posts.length, code === "interrupted" ? 2 : 1);
  }

  const { client, posts, start } = mockTransport();
  const stream = await start();
  stream.event(1, "run.completed", { answer: "已有回答" });
  client.submit("追加问题", "followup");
  posts[1].respond(Response.json({ code: "tree_read_only" }, { status: 409 }));
  await setImmediate();
  assert.equal(client.getSnapshot().readOnly, true);
  assert.match(client.getSnapshot().error?.message ?? "", /原查询可能正在执行/);
  client.submit("在本会话重查", "new");
  client.retry();
  assert.equal(posts.length, 2);
  assert.equal(client.getSnapshot().previous[0].answer, "已有回答");
});

test("reports Agent memory reads in progress without exposing retrieved text", async () => {
  const { client, start } = mockTransport();
  const stream = await start();
  stream.progress("memory_read");
  stream.event(1, "tool.started", { tool: "memory_read" });
  assert.deepEqual(client.getSnapshot().progress, ["memory_read"]);
  stream.event(2, "tool.result", { tool: "memory_read", result: { text: "只供 Agent 读取的正文" } });
  assert.deepEqual(client.getSnapshot().progress, ["memory_read"]);
  assert.doesNotMatch(JSON.stringify(client.getSnapshot()), /只供 Agent/);
});

test("shows the history tool name without storing retrieved history", async () => {
  const { client, start } = mockTransport();
  const stream = await start();
  stream.progress("memory_search");
  stream.event(1, "tool.started", { tool: "memory_search" });
  assert.deepEqual(client.getSnapshot().progress, ["memory_search"]);
  stream.event(2, "tool.result", { tool: "memory_search", result: {
    ok: true, hitCount: 2, complete: false, query: "内部检索词", matches: ["会话原话"],
  } });
  assert.deepEqual(client.getSnapshot().progress, ["memory_search"]);
  assert.doesNotMatch(JSON.stringify(client.getSnapshot()), /内部检索词|会话原话/);
  stream.progress("memory_search");
  stream.event(3, "tool.started", { tool: "memory_search" });
  stream.event(4, "tool.result", { tool: "memory_search", result: { hitCount: 0, complete: true } });
  assert.deepEqual(client.getSnapshot().progress, ["memory_search", "memory_search"]);
});

test("preserves versioned citations across a follow-up and clears results if its knowledge becomes unavailable", async () => {
  const ref = randomUUID();
  const { client, posts, start, streams } = mockTransport({
    initial: {}, newRef: () => ref,
    async fetch() { throw new Error("A terminal access error must not replay a conversation"); },
    begin() {}, forgetRef() {},
  });
  const citation = { id: "knowledge-example", title: "示例定义", scope: "personal", action: "read", version: 4 };
  const initial = await start("查阅示例定义");
  initial.event(1, "view.ready", { openui: "先前结果视图" });
  initial.event(2, "run.completed", { answer: "先前答复", knowledge: [citation] });
  assert.deepEqual(client.getSnapshot().knowledge, [citation]);
  client.submit("在刚才定义上补充", "followup");
  posts[1].respond(runResponse());
  await setImmediate();
  assert.deepEqual(client.getSnapshot().previous[0].knowledge, [citation]);
  streams[1].event(1, "run.failed", { code: "knowledge_unavailable" });
  assert.equal(client.getSnapshot().phase, "failed");
  assert.equal(client.getSnapshot().retryable, false);
  assert.deepEqual(client.getSnapshot().previous, []);
  assert.equal(client.getSnapshot().knowledge, undefined);
  assert.equal(client.getSnapshot().openui, null);
  client.retry();
  assert.equal(posts.length, 2);
});

test("clears revoked results while preserving the actual outcome of a stop", async () => {
  for (const phase of ["stopped", "stop_unconfirmed"] as const) {
    const { requests, recovery, saved } = mockRecovery();
    const { client, posts, streams } = mockTransport(recovery);
    client.restore();
    requests[0].respond(Response.json({
      run: runHandle(), question: "先前的提问", startedAt: 1, waitMs: 30, hasParent: false, previous: [],
      published: { question: "先前的提问", answer: "不应保留的回答", openui: "不应保留的视图", evidence: [],
        knowledge: [{ id: "knowledge-example", title: "不应保留的引用", scope: "personal", action: "read", version: 1 }] },
    }));
    await setImmediate();
    assert.equal(client.getSnapshot().knowledge?.length, 1);
    client.submit("依赖这份依据的追问", "followup");
    posts[0].respond(runResponse());
    await setImmediate();
    assert.equal(client.getSnapshot().previous[0].openui, "不应保留的视图");
    const stream = streams[0];
    stream.progress("不应保留的进度");
    assert.deepEqual(client.getSnapshot().progress, ["不应保留的进度"]);
    client.recheckKnowledgeAccess(true);
    assert.deepEqual(client.getSnapshot().previous, []);
    assert.equal(client.getSnapshot().progress, undefined);
    stream.progress("权限复核间到达的进度");
    stream.event(1, "tool.started", { tool: "schema_search" });
    assert.equal(client.getSnapshot().progress, undefined);
    stream.event(2, "view.ready", { openui: "也不应保留的新视图" });
    stream.event(3, "run.stopping");
    stream.event(4, `run.${phase}`, { code: "knowledge_unavailable" });
    stream.event(5, "run.completed", { answer: "不应保留的迟到答复" });

    const state = client.getSnapshot();
    assert.equal(state.phase, phase);
    assert.equal(state.retryable, false);
    assert.equal(Boolean(state.readOnly), phase === "stop_unconfirmed");
    assert.deepEqual(state.previous, []);
    assert.equal(state.openui, null);
    assert.equal(state.knowledge, undefined);
    assert.doesNotMatch(JSON.stringify(state), /不应保留/);
    assert.match(state.error?.message ?? "", /知识依据已无法访问/);
    if (phase === "stopped") assert.match(state.error?.message ?? "", /本轮已停止/);
    else {
      assert.match(state.error?.message ?? "", /停止情况未确认/);
      assert.doesNotMatch(state.error?.message ?? "", /本轮已停止/);
    }
    assert.equal(stream.closed, true);
    assert.deepEqual(saved.at(-1), { ref: undefined, keepDraft: true });
    client.submit("沿用已失权的会话", "followup");
    client.retry();
    client.restore();
    assert.equal(posts.length, 1);
    assert.equal(requests.length, 1);
  }
});

test("an oversized knowledge correction asks the user to shorten the addition and keep the original", async () => {
  const api = createKnowledgeClient(async () => new Response(null, { status: 413 }));
  await assert.rejects(api.change("knowledge-example", {
    action: "correct", baseVersion: 1, body: "原文和新增内容", reason: "补充依据",
  }), (error) => error instanceof KnowledgeRequestError && error.status === 413 && /保留原文.*缩短新增/.test(error.message));
});

test("a failed validation invalidates a buffered view without blocking a text answer", async () => {
  const { client, start } = mockTransport();
  const stream = await start();
  stream.event(1, "view.ready", { openui: "past result" });
  stream.event(2, "tool.started", { tool: "validate_result" });
  stream.event(3, "tool.result", { tool: "validate_result", result: { ok: false } });
  stream.event(4, "run.completed", { answer: "这次结果无法核实。" });
  assert.equal(client.getSnapshot().phase, "completed");
  assert.equal(client.getSnapshot().openui, null);
});

test("rate-limited model runs offer a manual retry without exposing the provider error", async () => {
  const { client, start, posts } = mockTransport();
  const stream = await start("核对示例记录");
  stream.event(1, "run.failed", { code: "model_rate_limited", error: "供应商内部诊断文本" });
  assert.equal(client.getSnapshot().phase, "failed");
  assert.deepEqual(client.getSnapshot().error, {
    message: "模型服务返回 429。请检查可用额度，或等待限流解除后重试。",
    primaryAction: "retry",
  });
  assert.doesNotMatch(JSON.stringify(client.getSnapshot()), /供应商内部诊断文本/);
  await setImmediate();
  assert.equal(posts.length, 1);
  assert.equal(client.retry(), true);
  assert.equal(posts.length, 2);
  assert.equal(posts[1].body.question, "核对示例记录");
});
