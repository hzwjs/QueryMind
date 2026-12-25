import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { createApp } from "../server/app.ts";
import { ConversationStore, positionOf } from "../server/conversationStore.ts";
import { DbxMcpClient } from "../server/dbxMcpClient.ts";
import { AgentRead } from "../server/agentRead.ts";
import { PiRunner } from "../server/piRunner.ts";
import { inspectPiLearningRun } from "../server/piStorage.ts";
import { TurnTools } from "../server/piTools.ts";
import { HistoryIndex } from "../server/memorySearch.ts";
import type { RecoverySnapshot, RunReference } from "../server/runRecovery.ts";
import type { MvpEvent, MvpResult } from "../server/types.ts";
import { renderOpenUi } from "../server/openui.ts";

function numberedEvents(stream: string): MvpEvent[] {
  return [...stream.matchAll(/^id: \d+\ndata: (.+)$/gm)].map(([, data]) => JSON.parse(data));
}

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "querymind-directory-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function browser(t: TestContext) {
  const dir = await directory(t);
  let clock = 1_000;
  let port = 0;
  let cookie = "";
  let close = async () => {};
  async function restart() {
    await close();
    const app = createApp(() => clock, join(dir, "missing-client"), dir);
    const server = app.listen(port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    port = address.port;
    close = async () => {
      app.locals.learning?.close();
      const closing = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closing;
      app.locals.conversations.close();
    };
  }
  await restart();
  t.after(() => close());
  const request = (url: string, data?: unknown, owner = cookie, site = "same-origin", method = data ? "POST" : "GET") => fetch(
    `http://127.0.0.1:${port}/api/mvp/${url}`, {
      method, headers: { "content-type": "application/json", connection: "close", cookie: owner, "sec-fetch-site": site },
      body: data ? JSON.stringify(data) : undefined,
    });
  cookie = (await request("sessions")).headers.get("set-cookie")!.split(";")[0];
  const post = (text: string, recoveryRef?: string, parent?: RunReference) => request("turns", { question: text, parent, recoveryRef });
  const submit = async (text: string, ref?: string, parent?: RunReference) => {
    const response = await post(text, ref, parent);
    assert.equal(response.status, 202);
    return await response.json() as RunReference;
  };
  const path = ({ runId, accessToken }: RunReference) => `runs/${runId}/events?accessToken=${encodeURIComponent(accessToken)}`;
  const events = async (run: RunReference): Promise<MvpEvent[]> => {
    const response = await request(path(run));
    assert.equal(response.status, 200);
    return numberedEvents(await response.text());
  };
  const snapshot = async (ref: string) => {
    const response = await request("recovery/" + ref);
    assert.equal(response.status, 200);
    return await response.json() as RecoverySnapshot;
  };
  return { dir, request, events, submit, path, post, restart, snapshot, advance: () => { clock += 2 * 60 * 60_000; } };
}

test("oversized user messages return an editable request error without admitting a durable turn", async (t) => {
  const api = await browser(t);
  const ref = randomUUID();
  const response = await api.post("文".repeat(22_000), ref);
  assert.equal(response.status, 413);
  assert.equal((await api.request("recovery/" + ref)).status, 404);
  assert.deepEqual(await (await api.request("sessions")).json(), { sessions: [] });
});

test("browser identity recovers ten Pi turns, both branches and the same accepted request across server restart", async (t) => {
  const api = await browser(t);
  const modelCalls: string[][] = [];
  let transcript: TranscriptContext["messages"] = [];
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    transcript = messages;
    const questions = messages.flatMap((m) => m.role === "user" ? [String(m.content)] : []);
    modelCalls.push(questions);
    return fauxAssistantMessage("  回答 " + questions.at(-1) + "\n");
  });
  const refs = Array.from({ length: 10 }, () => randomUUID());
  const [root, duplicate] = await Promise.all([api.submit("起点", refs[0]), api.submit("起点", refs[0])]);
  assert.deepEqual(root, duplicate);
  assert.equal((await api.events(root)).at(-1)?.data.answer, "回答 起点");
  assert.equal(modelCalls.length, 1);
  let run = root;
  for (let i = 1; i < refs.length; i++) {
    run = await api.submit("条件" + i, refs[i], run);
    assert.equal((await api.events(run)).at(-1)?.type, "run.completed");
    api.advance();
  }
  const branch = await api.submit("纠正条件", randomUUID(), root);
  await api.events(branch);
  assert.deepEqual(modelCalls.at(-1), ["起点", "纠正条件"]);
  const before = await api.snapshot(refs[9]);
  assert.ok("published" in before);
  assert.equal(before.published.answer, "回答 条件9");
  assert.deepEqual(before.previous.map((row) => row.ref), refs.slice(5, 9));
  await api.restart();
  const restored = await api.snapshot(refs[9]);
  assert.deepEqual(restored, before);
  const older = await (await api.request("recovery/" + restored.olderRef + "?history=older")).json() as RecoverySnapshot;
  assert.deepEqual(older.previous.map((r) => r.ref), refs.slice(1, 5));
  const sessions = await (await api.request("sessions")).json() as { sessions: { ref: string; title: string }[] };
  assert.equal(sessions.sessions.length, 2);
  assert.equal(sessions.sessions.find((session) => session.ref === refs[9])?.title, "起点");
  assert.deepEqual(sessions.sessions.map(({ title }) => title).sort(), ["纠正条件", "起点"].sort());
  assert.equal((await api.events(run)).at(-1)?.data.answer, "回答 条件9");
  assert.deepEqual(await api.submit("起点", refs[0]), root);
  assert.equal((await api.post("冲突", refs[0])).status, 409);
  assert.equal((await api.post("起点", refs[0], run)).status, 409);
  assert.equal(modelCalls.length, 11);
  assert.equal((await api.request("recovery/" + refs[0], undefined, "")).status, 404);
  assert.equal((await api.request(api.path(run), undefined, "")).status, 404);
  assert.equal((await api.request("sessions", undefined, "", "cross-site")).status, 404);
  const outsider = (await api.request("sessions", undefined, "")).headers.get("set-cookie")!.split(";")[0];
  assert.deepEqual(await (await api.request("sessions", undefined, outsider)).json(), { sessions: [] });
  assert.equal((await api.request("turns", { question: "追问", parent: run, recoveryRef: randomUUID() }, outsider)).status, 403);
  const next = await api.submit("新增条件", randomUUID(), restored.run);
  const nextEvents = await api.events(next);
  assert.equal(nextEvents.at(-1)?.type, "run.completed");
  assert.equal(nextEvents.some(({ type }) => type === "tool.started"), false);
  assert.deepEqual(modelCalls.at(-1), ["起点", ...refs.slice(1).map((_, i) => "条件" + (i + 1)), "新增条件"]);
  assert.equal(modelCalls.length, 12);
  const description = getCurrentTools(transcript).find(({ name }) => name === "memory_read")?.description ?? "";
  assert.match(description, /持久保存/);
  assert.match(description, /用户纠正/);
  assert.match(description, /history=true[^。]*已发布问答/);
  assert.match(description, /memory_search 可跨会话检索/);
  assert.ok(getCurrentTools(transcript).some(({ name }) => name === "memory_search"));
  assert.match(description, /不会写入共享知识/);
  assert.match(description, /历史引用不授予/);
  const system = getCurrentSystemPrompt(transcript);
  assert.match(system, /组织用户可见回答/);
  assert.match(system, /默认面向非技术人员/);
  assert.match(system, /视图中的列名和单元格同样遵循技术名称规则/);
  assert.match(system, /状态码没有有据的业务名称时/);
  assert.match(system, /正文和视图都禁止出现原始代码/);
  assert.match(system, /正文不要完整重复视图中的明细/);
  assert.match(system, /标题独占一行，表格或图表放在后续独立行/);
  assert.match(system, /heading 不得与 table 或 chart 放在同一 items 数组/);
  assert.match(system, /标题与说明分别独占一行，表格和图表分别独占一行/);
  assert.match(system, /统计口径、时间名称和状态名称在正文与视图中保持一致/);
  assert.doesNotMatch(system, /created_at|申请时间/);
});

test("a Pi tool-rendered attachment survives closing its writer and replaying its events", async (t) => {
  const api = await browser(t);
  const ref = randomUUID();
  const run = await api.submit("统计记录数", ref);
  const events = await api.events(run);
  const view = events.find((event) => event.type === "view.ready")?.data.openui;
  assert.match(String(view), /42/);
  assert.equal(events.at(-1)?.type, "run.completed");
  await api.restart();
  const snapshot = await api.snapshot(ref);
  assert.ok("published" in snapshot);
  assert.equal(snapshot.published.openui, view);
  assert.deepEqual(await api.events(run), events);
});

test("live progress preserves Pi block order and leaves replay cursors intact", { timeout: 10_000 }, async (t) => {
  const api = await browser(t);
  const firstRound = Promise.withResolvers<void>();
  const secondRound = Promise.withResolvers<void>();
  const firstText = "  开始查阅。\n下一步。";
  const secondText = "继续核对。  ";
  t.after(() => { firstRound.resolve(); secondRound.resolve(); });
  let round = 0;
  t.mock.method(fixtureAgent, "respond", async () => {
    round += 1;
    if (round === 1) {
      await firstRound.promise;
      return fauxAssistantMessage([
        fauxText(firstText),
        fauxThinking("内部推理"),
        fauxToolCall("memory_search", { query: "内部参数" }),
        fauxText(secondText),
        fauxToolCall("memory_search", { query: "另一内部参数" }),
      ], { stopReason: "toolUse" });
    }
    if (round === 2) {
      await secondRound.promise;
      return fauxAssistantMessage(fauxToolCall("schema_databases", {}), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("正式回答", { stopReason: "toolUse" });
  });

  const run = await api.submit("核对历史来源", randomUUID());
  assert.equal((await api.request(api.path(run), undefined, "")).status, 403);
  const stream = await api.request(api.path(run));
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  firstRound.resolve();
  let received = "";
  let frames: string[];
  do {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    received += decoder.decode(chunk.value, { stream: true });
    frames = received.split("\n\n").slice(0, -1);
  } while (!frames.some((event) => event.startsWith("event: pi.progress")));

  const [preview] = frames.filter((event) => event.startsWith("event: pi.progress"));
  assert.equal(preview, `event: pi.progress\ndata: ${JSON.stringify({
    lines: [firstText, "memory_search", secondText, "memory_search"],
  })}`);
  const lastId = Number(frames.filter((event) => event.startsWith("id: ")).at(-1)?.match(/^id: (\d+)$/m)?.[1]);
  assert.ok(lastId >= 1);
  await reader.cancel();

  const replay = await api.request(`${api.path(run)}&after=${lastId}`);
  assert.equal(replay.status, 200);
  secondRound.resolve();
  const replayed = await replay.text();
  assert.deepEqual(replayed.split("\n\n").filter((event) => event.startsWith("event: pi.progress")), [
    'event: pi.progress\ndata: {"lines":["schema_databases"]}',
  ]);
  assert.doesNotMatch(replayed, /开始查阅|继续核对|内部推理|内部参数/);
  const events = numberedEvents(replayed);
  assert.ok(events.length > 0);
  assert.deepEqual(events.map(({ id }) => id), events.map((_, index) => lastId + index + 1));
  assert.ok(events.some(({ type, data }) => type === "tool.started" && data.tool === "schema_databases"));
  assert.equal(events.at(-1)?.type, "run.completed");
  assert.equal(events.at(-1)?.data.answer, "正式回答");
  const db = new DatabaseSync(join(api.dir, "directory.sqlite"), { readOnly: true });
  t.after(() => db.close());
  const journal = db.prepare("SELECT event FROM progress WHERE runId=?").all(run.runId);
  assert.ok(journal.length > 0);
  assert.doesNotMatch(JSON.stringify(journal), /pi\.progress|开始查阅|继续核对|内部推理|内部参数/);
});

test("active stream and stop require both grant and capability, and accepted stop wins publication", async (t) => {
  const api = await browser(t);
  const started = Promise.withResolvers<void>();
  t.mock.method(fixtureAgent, "respond", async (_: unknown, signal: AbortSignal) => {
    started.resolve();
    if (!signal.aborted) await once(signal, "abort");
    return fauxAssistantMessage([
      fauxText("迟到回答"),
      fauxToolCall("memory_search", { query: "迟到的请求" }),
    ], { stopReason: "toolUse" });
  });
  const ref = randomUUID();
  const run = await api.submit("暂停", ref);
  await started.promise;
  const deletion = await api.request("sessions/" + ref, undefined, undefined, undefined, "DELETE");
  assert.equal(deletion.status, 409);
  assert.deepEqual(await deletion.json(), { code: "session_busy" });
  const path = `runs/${run.runId}/stop`;
  assert.equal((await api.request(path, run, "")).status, 403);
  assert.equal((await api.request(api.path(run), undefined, "")).status, 403);
  assert.equal((await api.request(path, { accessToken: randomUUID() })).status, 403);
  const live = await api.request(api.path(run));
  assert.equal(live.status, 200);
  assert.equal((await api.request(path, run)).status, 202);
  assert.doesNotMatch(await live.text(), /event: pi\.progress|迟到回答/);
  const events = await api.events(run);
  assert.equal(events.at(-1)?.type, "run.stopped");
  assert.ok(!events.some((e) => e.type === "view.ready" || e.type === "run.completed"));
  await api.restart();
  assert.deepEqual(await api.events(run), events);
  assert.equal((await api.post("追问", randomUUID(), run)).status, 409);
});

for (const storage of ["durable", "memory"] as const) {
  test(`a change in data access scope at delivery blocks Pi progress for a ${storage} run`, { timeout: 10_000 }, async (t) => {
    const api = await browser(t);
    const pending = Promise.withResolvers<void>();
    t.after(() => pending.resolve());
    t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
      if (messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("完成");
      await pending.promise;
      return fauxAssistantMessage([
        fauxText("旧权限下生成的文字"),
        fauxToolCall("memory_search", { query: "历史资料" }),
      ], { stopReason: "toolUse" });
    });
    const send = TurnTools.prototype.showToolRoundProgress;
    const delivery = t.mock.method(TurnTools.prototype, "showToolRoundProgress", function (this: TurnTools, ...args: Parameters<typeof send>) {
      // Change the scope at the delivery boundary, then restore it for the rest of the turn.
      const scope = process.env.QUERYMIND_ACCESS_SCOPE;
      try {
        process.env.QUERYMIND_ACCESS_SCOPE = randomUUID();
        send.call(this, ...args);
      } finally {
        if (scope === undefined) delete process.env.QUERYMIND_ACCESS_SCOPE;
        else process.env.QUERYMIND_ACCESS_SCOPE = scope;
      }
    });
    const run = await api.submit("查询历史资料", storage === "durable" ? randomUUID() : undefined);
    const live = await api.request(api.path(run));
    assert.equal(live.status, 200);
    pending.resolve();
    const received = await live.text();
    assert.ok(delivery.mock.calls.some(({ arguments: [message] }) => message.stopReason === "toolUse"));
    assert.match(received, /"type":"run.completed"/);
    assert.doesNotMatch(received, /event: pi\.progress|旧权限下生成的文字/);
  });
}

test("session pins persist, sort before recent branches and follow only the selected continuation", async (t) => {
  const api = await browser(t);
  t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("完成"));
  const rootRef = randomUUID(), nextRef = randomUUID(), forkRef = randomUUID(), draftRef = randomUUID();
  const pin = (ref: string, pinned: boolean, owner?: string, site?: string) =>
    api.request("sessions/" + ref, { pinned }, owner, site, "PATCH");
  const getDirectory = async () => (await (await api.request("sessions")).json()).sessions as { ref: string; pinned?: true }[];
  const root = await api.submit("共享记录", rootRef);
  await api.events(root);
  assert.equal((await pin(rootRef, true, "")).status, 404);
  assert.equal((await pin(rootRef, true, undefined, "cross-site")).status, 404);
  assert.deepEqual(await (await pin(rootRef, true)).json(), { ok: true });

  api.advance();
  await api.events(await api.submit("追问", nextRef, root));
  const stale = await pin(rootRef, false);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { code: "session_stale" });
  api.advance();
  await api.events(await api.submit("另一分支", forkRef, root));
  await api.restart();
  let rows = await getDirectory();
  assert.deepEqual(rows.map(({ ref, pinned }) => [ref, pinned]), [[nextRef, true], [forkRef, undefined]]);
  const { matches } = await (await api.request("sessions/search", { query: "共享记录" })).json();
  assert.deepEqual(matches.map(({ ref, pinned }: { ref: string; pinned?: true }) => [ref, pinned]),
    [[nextRef, true], [forkRef, undefined]]);

  api.advance();
  const submission = await api.request("turns", { question: "置顶草稿", recoveryRef: draftRef, parent: root, pinned: true });
  assert.equal(submission.status, 202);
  await api.events(await submission.json());
  assert.deepEqual(await (await pin(nextRef, false)).json(), { ok: true });
  await api.restart();
  rows = await getDirectory();
  assert.deepEqual(rows.map(({ ref, pinned }) => [ref, pinned]), [[draftRef, true], [forkRef, undefined], [nextRef, undefined]]);
});

test("an explicit fork from the latest answer preserves both directory entries and advances either branch independently", async (t) => {
  const api = await browser(t);
  t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("完成"));
  const originalRef = randomUUID(), forkRef = randomUUID(), resumedRef = randomUUID();
  const original = await api.submit("初始会话", originalRef);
  await api.events(original);
  const patch = (ref: string, pinned: boolean) => api.request("sessions/" + ref, { pinned }, undefined, undefined, "PATCH");
  assert.equal((await patch(originalRef, true)).status, 200);
  const body = { question: "独立分支", recoveryRef: forkRef, parent: original, fork: true };
  assert.equal((await api.request("turns", { ...body, parent: undefined })).status, 400);
  assert.equal((await api.request("turns", body, "")).status, 403);
  api.advance();
  const fork = await api.request("turns", body);
  assert.equal(fork.status, 202);
  await api.events(await fork.json());
  await api.restart();
  type Entry = { ref: string; title: string; pinned?: true };
  const summary = (rows: Entry[]) => rows.map(({ ref, title, pinned }) => [ref, title, pinned]);
  const directory = async () => summary((await (await api.request("sessions")).json()).sessions);
  assert.deepEqual(await directory(), [[originalRef, "初始会话", true], [forkRef, "独立分支", undefined]]);
  const { matches } = await (await api.request("sessions/search", { query: "初始会话" })).json();
  assert.deepEqual(summary(matches), [[originalRef, "初始会话", true], [forkRef, "独立分支", undefined]]);

  assert.equal((await patch(forkRef, true)).status, 200);
  assert.equal((await patch(originalRef, false)).status, 200);
  assert.deepEqual(await directory(), [[forkRef, "独立分支", true], [originalRef, "初始会话", undefined]]);
  assert.equal((await patch(originalRef, true)).status, 200);
  api.advance();
  await api.events(await api.submit("接着聊", resumedRef, original));
  assert.deepEqual(await directory(), [[resumedRef, "初始会话", true], [forkRef, "独立分支", true]]);
  const removed = await api.request("sessions/" + resumedRef, undefined, undefined, undefined, "DELETE");
  assert.deepEqual(await removed.json(), { removedRefs: [resumedRef] });
  assert.deepEqual((await api.snapshot(forkRef)).previous.map(({ ref }) => ref), [originalRef]);
});

test("deleting either entry after a fork at the tip keeps the surviving entry and its shared answer", async (t) => {
  const api = await browser(t);
  t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("完成"));
  const originalRef = randomUUID(), forkRef = randomUUID(), survivorRef = randomUUID();
  const original = await api.submit("共同问答", originalRef);
  await api.events(original);
  const fork = async (ref: string) => {
    const response = await api.request("turns", { question: "分支记录", recoveryRef: ref, parent: original, fork: true });
    assert.equal(response.status, 202);
    await api.events(await response.json());
  };
  const remove = async (ref: string) => {
    const response = await api.request("sessions/" + ref, undefined, undefined, undefined, "DELETE");
    assert.equal(response.status, 200);
    return response.json();
  };
  const listRefs = async () => ((await (await api.request("sessions")).json()).sessions as { ref: string }[])
    .map(({ ref }) => ref);
  await fork(forkRef);
  assert.deepEqual(await remove(forkRef), { removedRefs: [forkRef] });
  assert.deepEqual(await listRefs(), [originalRef]);
  await fork(survivorRef);
  assert.deepEqual(await remove(originalRef), { removedRefs: [] });
  await api.restart();
  assert.deepEqual(await listRefs(), [survivorRef]);
  const { matches } = await (await api.request("sessions/search", { query: "共同问答" })).json();
  assert.deepEqual(matches.map(({ ref, matchedRef }: { ref: string; matchedRef: string }) => [ref, matchedRef]),
    [[survivorRef, originalRef]]);
  assert.deepEqual((await api.snapshot(survivorRef)).previous.map(({ ref }) => ref), [originalRef]);
  assert.deepEqual(await remove(survivorRef), { removedRefs: [survivorRef, originalRef] });
  assert.deepEqual(await listRefs(), []);
});

test("deleting a session removes its exclusive history while shared turns and published evidence survive", async (t) => {
  const api = await browser(t);
  const evidence = "排程依据 01873";
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    if (last?.role === "user" && last.content === evidence) {
      return fauxAssistantMessage(fauxToolCall("knowledge_write", {
        action: "create", title: "排程说明", body: "合成依据", sources: ["question"],
      }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("已记录");
  });
  const rootRef = randomUUID(), midRef = randomUUID(), leafRef = randomUUID(), siblingRef = randomUUID();
  const root = await api.submit("共享起点", rootRef);
  await api.events(root);
  const mid = await api.submit(evidence, midRef, root);
  const events = await api.events(mid);
  const [note] = events.at(-1)?.data.knowledge as { id: string }[];
  const leaf = await api.submit("目标会话", leafRef, mid);
  await api.events(leaf);
  await api.events(await api.submit("保留会话", siblingRef, root));
  const remove = (ref: string, owner?: string, site?: string) =>
    api.request("sessions/" + ref, undefined, owner, site, "DELETE");
  assert.equal((await remove(leafRef, "")).status, 404);
  assert.equal((await remove(leafRef, undefined, "cross-site")).status, 404);
  assert.equal((await remove(midRef)).status, 409);
  const removed = await remove(leafRef);
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { removedRefs: [leafRef, midRef] });
  assert.equal((await api.request(api.path(leaf))).status, 404);
  assert.equal((await api.post("重试删除轮", leafRef, mid)).status, 403);
  await api.restart();
  const { sessions } = await (await api.request("sessions")).json();
  assert.deepEqual(sessions.map(({ ref }: { ref: string }) => ref), [siblingRef]);
  assert.deepEqual(await (await api.request("sessions/search", { query: evidence })).json(), { matches: [], complete: true });
  const recovery = await api.request("recovery/" + midRef);
  assert.equal(recovery.status, 404);
  assert.deepEqual(await recovery.json(), { code: "session_deleted" });
  assert.equal((await api.request(api.path(mid))).status, 404);
  assert.equal((await api.post("无法续接", randomUUID(), leaf)).status, 403);
  assert.equal("published" in await api.snapshot(rootRef), true);
  assert.deepEqual((await api.snapshot(siblingRef)).previous.map(({ ref }) => ref), [rootRef]);
  assert.deepEqual(await (await api.request(`knowledge/${note.id}/versions/1/sources/1`)).json(), { text: evidence });
  assert.deepEqual(await (await remove(siblingRef)).json(), { removedRefs: [siblingRef, rootRef] });
  assert.equal((await api.post("共享起点", rootRef)).status, 404);
});

test("a visible session can be managed without removing turns needed by an excluded continuation", async (t) => {
  const api = await browser(t);
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    return last?.role === "user" && last.content === "补充说明"
      ? fauxAssistantMessage(fauxToolCall("knowledge_write", {
        action: "create", title: "补充记录", body: "示例内容", sources: ["question"],
      }), { stopReason: "toolUse" }) : fauxAssistantMessage("收到");
  });
  const firstRef = randomUUID(), nextRef = randomUUID();
  const first = await api.submit("原问题", firstRef);
  await api.events(first);
  const events = await api.events(await api.submit("补充说明", nextRef, first));
  const [note] = events.at(-1)?.data.knowledge as { id: string }[];
  const change = (action: string) => api.request("knowledge/" + note.id, { action, baseVersion: 1 });
  assert.equal((await change("exclude")).status, 200);
  const list = async () => (await (await api.request("sessions")).json()).sessions;
  assert.deepEqual((await list()).map((entry: { ref: string }) => entry.ref), [firstRef]);
  assert.equal((await api.request("sessions/" + firstRef, { pinned: true }, undefined, undefined, "PATCH")).status, 200);
  assert.equal((await list())[0].pinned, true);
  const removed = await api.request("sessions/" + firstRef, undefined, undefined, undefined, "DELETE");
  assert.deepEqual(await removed.json(), { removedRefs: [] });
  assert.deepEqual(await list(), []);
  assert.equal((await change("include")).status, 200);
  assert.deepEqual((await api.snapshot(nextRef)).previous.map(({ ref }) => ref), [firstRef]);
});

test("deleting an exclusive conversation promptly cancels its waiting research", async (t) => {
  const api = await browser(t);
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    if (messages.at(-1)?.role === "user") {
      return fauxAssistantMessage(fauxToolCall("learning_plan", {
        topic: "复核合成数据", when: "at", at: new Date(90_000).toISOString(), sources: ["question"],
      }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("研究已安排");
  });
  const ref = randomUUID();
  const events = await api.events(await api.submit("安排研究", ref));
  const [plan] = events.at(-1)?.data.learning as { id: string }[];
  const db = new DatabaseSync(join(api.dir, "directory.sqlite"), { readOnly: true });
  t.after(() => db.close());
  const planState = db.prepare("SELECT status,runId FROM learning_plans WHERE id=?");
  assert.equal(planState.get(plan.id)?.status, "waiting");
  let waiting = false;
  for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
    const runId = planState.get(plan.id)?.runId;
    waiting = typeof runId === "string" &&
      (await inspectPiLearningRun(join(api.dir, runId + ".sqlite"), runId))?.state === "waiting";
    if (!waiting) await delay(10);
  }
  assert.equal(waiting, true);
  const removed = await api.request("sessions/" + ref, undefined, undefined, undefined, "DELETE");
  assert.deepEqual(await removed.json(), { removedRefs: [ref] });
  for (let attempt = 0; attempt < 100 && planState.get(plan.id)?.status !== "canceled"; attempt++) await delay(10);
  assert.equal(planState.get(plan.id)?.status, "canceled");
  assert.equal((await api.request("learning/" + plan.id)).status, 404);
  assert.equal(model.mock.callCount(), 2);
});

async function staged(dir: string, t: TestContext) {
  let calls = 0;
  t.mock.method(fixtureAgent, "respond", async () => {
    calls++;
    return fauxAssistantMessage("生成的回答");
  });
  const store = new ConversationStore(dir);
  await store.ready;
  const owner = randomUUID(), ref = randomUUID();
  const run = store.claim(owner, ref, "原始问题");
  const archive = store.archive(run);
  const runner = new PiRunner(undefined, { runId: run.id, requestId: run.ref, file: store.file(run), archive });
  const job = runner.run(run.pendingQuestion!, { onToolStart() {}, onToolResult() {} });
  store.admitted(run, (await runner.admitted())!);
  const output = await job;
  await runner.close();
  return { store, owner, ref, run, archive, position: runner.position()!, output, calls: () => calls };
}

test("deletion invalidates previously issued history search references", async (t) => {
  const dir = await directory(t);
  const { store, owner, run, position, output } = await staged(dir, t);
  t.after(() => store.close());
  assert.equal(store.publish(run, position, output.answer), true);
  const archive = store.archive(store.claim(owner, randomUUID(), "查原来的记录"));
  const query = { query: "原始问题" };
  const found = await archive.searchHistory!(query);
  const { ref } = JSON.parse(found.text).matches[0];
  await archive.saveReadSource({ ...found, toolCallId: randomUUID() });
  assert.equal((await archive.readSource!(ref))?.text, query.query);
  assert.deepEqual(store.deleteSession(owner, run.ref), { removed: [{ id: run.id, ref: run.ref }] });
  assert.equal(await archive.readSource!(ref), undefined);
  assert.equal((await archive.searchHistory!(query)).text, "");
});

test("reconcile a completed Pi answer before product publication, including a large bound view, without model replay", async (t) => {
  const dir = await directory(t);
  const { store, owner, ref, run, archive, calls } = await staged(dir, t);
  assert.throws(() => new ConversationStore(dir), /locked/);
  const result: MvpResult = {
    resultId: randomUUID(), columns: ["value"], rows: [["长".repeat(200_000)]], rowCount: 1, complete: true,
    validation: { ok: true, checks: [], errors: [], warnings: [] },
  };
  result.openui = renderOpenUi(result, { resultId: result.resultId,
    layout: [{ items: [{ kind: "table", columns: [{ field: "value" }] }] }] });
  assert.ok(Buffer.byteLength(result.openui) > 512 * 1024);
  const viewSourceId = randomUUID();
  await archive.saveReadSource({ id: viewSourceId, kind: "render_openui", toolCallId: randomUUID(), text: result.openui,
    completeness: "complete", data: { metadata: { ok: true, resultId: result.resultId } } });
  archive.stageResult(result, [], viewSourceId);
  const sourceId = randomUUID();
  await archive.saveReadSource({ id: sourceId, kind: "file", toolCallId: randomUUID(), text: "全文", completeness: "complete" });
  store.close();
  const restored = new ConversationStore(dir);
  t.after(() => restored.close());
  await restored.ready;
  const row = restored.byRef(owner, ref)!;
  assert.ok(positionOf(row));
  const snap = await restored.snapshot(row);
  assert.ok("published" in snap);
  assert.equal(snap.published?.openui, result.openui);
  assert.equal(snap.published?.answer, "生成的回答");
  assert.equal(calls(), 1);
  const next = restored.claim(owner, randomUUID(), "引用", row);
  const scoped = restored.archive(next);
  const history = await scoped.listHistory();
  assert.deepEqual(history.map(({ kind }) => kind), ["user", "assistant", "render_openui", "file", "result", "view"]);
  const catalog = await scoped.listSourceInfo!();
  assert.equal(catalog.find((entry) => entry.kind === "view")?.bytes, Buffer.byteLength(result.openui));
  assert.deepEqual((await scoped.listHistory(true)).map(({ kind }) => kind), ["user", "assistant"]);
  assert.equal(scoped.isHistoryVisible!([run.id + "/user", run.id + "/assistant"]), true);
  assert.equal(scoped.isHistoryVisible!([randomUUID() + "/user"]), false);
  assert.deepEqual(scoped.visibleStoredSources!([sourceId, viewSourceId, run.id + "/user"]), new Set([sourceId, viewSourceId]));
  assert.equal((await scoped.readSource(sourceId))?.text, "全文");
  assert.equal((await scoped.readSource(run.id + "/view"))?.text, result.openui);
  for (const other of [owner, randomUUID()]) {
    const foreign = restored.archive(restored.claim(other, randomUUID(), "无关会话"));
    assert.deepEqual(foreign.visibleStoredSources!([sourceId, viewSourceId]), new Set());
    assert.equal(await foreign.readSource(sourceId), undefined);
    assert.equal(await foreign.readSource(run.id + "/user"), undefined);
    assert.equal(await foreign.readSource(run.id + "/view"), undefined);
  }
  const prior = process.env.QUERYMIND_ACCESS_SCOPE;
  try {
    process.env.QUERYMIND_ACCESS_SCOPE = randomUUID();
    assert.throws(() => scoped.visibleStoredSources!([sourceId]));
    await assert.rejects(scoped.readSource(sourceId));
    await assert.rejects(scoped.listHistory());
  } finally {
    if (prior == null) delete process.env.QUERYMIND_ACCESS_SCOPE;
    else process.env.QUERYMIND_ACCESS_SCOPE = prior;
  }
});

for (const failure of ["missing-result", "missing-view", "different-result", "foreign-view", "missing-view-pointer"] as const) {
  test("recovery suppresses the unpublished answer with a " + failure + " binding", async (t) => {
    const dir = await directory(t);
    const { store, owner, ref, run, archive, calls } = await staged(dir, t);
    const result: MvpResult = {
      resultId: randomUUID(), columns: ["item"], rows: [["示例"]], rowCount: 1, complete: true,
      validation: { ok: true, checks: [], errors: [], warnings: [] },
    };
    result.openui = renderOpenUi(result, { resultId: result.resultId,
      layout: [{ items: [{ kind: "table", columns: [{ field: "item" }] }] }] });
    const view = randomUUID();
    const sourceArchive = failure === "foreign-view" ? store.archive(store.claim(owner, randomUUID(), "另一棵树")) : archive;
    if (failure !== "missing-view") await sourceArchive.saveReadSource({
      id: view, kind: "render_openui", toolCallId: randomUUID(), text: result.openui, completeness: "complete",
      data: { metadata: { ok: true, resultId: failure === "different-result" ? randomUUID() : result.resultId } },
    });
    archive.stageResult(result, [], view);
    store.close();
    const db = new DatabaseSync(join(dir, "directory.sqlite"));
    if (failure === "missing-result") db.prepare("UPDATE runs SET attachment=NULL WHERE id=?").run(run.id);
    if (failure === "missing-view-pointer") db.prepare("UPDATE runs SET viewSourceId=NULL WHERE id=?").run(run.id);
    db.close();
    const restored = new ConversationStore(dir);
    t.after(() => restored.close());
    await restored.ready;
    const row = restored.byRef(owner, ref)!;
    assert.equal(row.state, "interrupted");
    const snapshot = await restored.snapshot(row);
    assert.ok(!("published" in snapshot));
    assert.ok(!JSON.stringify(snapshot).includes("生成的回答"));
    assert.equal(calls(), 1);
  });
}

test("a lost SQL receipt quarantines the whole tree before the agent ends the turn", async (t) => {
  const dir = await directory(t);
  const { store, run, position, output, owner } = await staged(dir, t);
  t.after(() => store.close());
  assert.ok(store.publish(run, position, output.answer));
  assert.ok(store.publish(run, position, output.answer));
  const parent = store.byId(owner, run.id)!;
  const a = store.archive(store.claim(owner, randomUUID(), "分支甲", parent));
  const b = store.archive(store.claim(owner, randomUUID(), "分支乙", parent));
  const receipt = { requestId: randomUUID(), structured: false, settled: false };
  a.recordQuery(receipt);
  assert.equal(store.readOnly(run.tree), false);
  a.recordQuery({ ...receipt, unconfirmed: true });
  assert.ok(store.readOnly(run.tree));
  assert.equal(b.executionBlocked!(), true);
  assert.throws(() => b.recordQuery({ ...receipt, requestId: randomUUID() }), /待确认/);
  assert.throws(() => store.claim(owner, randomUUID(), "未知状态", parent), /无法续接/);
  assert.ok(store.claim(owner, randomUUID(), "独立会话"));
});

test("grant and data-source changes isolate earlier runs without retaining launch arguments", async (t) => {
  const dir = await directory(t);
  const prior = { QUERYMIND_ACCESS_SCOPE: process.env.QUERYMIND_ACCESS_SCOPE, DBX_MCP_ARGS: process.env.DBX_MCP_ARGS, DBX_DATA_DIR: process.env.DBX_DATA_DIR };
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const args = JSON.stringify(["--profile", randomUUID()]);
  const version = randomUUID();
  const dataDir = join(dir, "dbx-a");
  process.env.QUERYMIND_ACCESS_SCOPE = version;
  process.env.DBX_MCP_ARGS = args;
  process.env.DBX_DATA_DIR = dataDir;
  const { store, run, owner, ref, position, output } = await staged(dir, t);
  assert.ok(store.publish(run, position, output.answer));
  store.close();
  const db = new DatabaseSync(join(dir, "directory.sqlite"), { readOnly: true });
  const scope = String(db.prepare("SELECT scope FROM runs").get()?.scope);
  db.close();
  assert.ok(scope && !scope.includes(version) && !scope.includes(JSON.parse(args)[1]));
  process.env.DBX_DATA_DIR = join(dir, "dbx-b");
  const profileChanged = new ConversationStore(dir);
  await profileChanged.ready;
  assert.deepEqual(profileChanged.directory(owner), []);
  profileChanged.close();
  process.env.DBX_DATA_DIR = dataDir;
  for (const [authorization, command] of [[randomUUID(), args], [version, JSON.stringify(["--profile", randomUUID()])]]) {
    process.env.QUERYMIND_ACCESS_SCOPE = authorization;
    process.env.DBX_MCP_ARGS = command;
    const other = new ConversationStore(dir);
    await other.ready;
    assert.deepEqual(other.directory(owner), []);
    assert.equal(other.byRef(owner, ref), undefined);
    assert.equal(other.byId(owner, run.id), undefined);
    other.close();
  }
  process.env.QUERYMIND_ACCESS_SCOPE = version;
  process.env.DBX_MCP_ARGS = args;
  const restored = new ConversationStore(dir);
  await restored.ready;
  assert.equal(restored.byRef(owner, ref)?.id, run.id);
  restored.close();
});

test("a public directory or an alias to it cannot host private storage", async (t) => {
  const dir = await directory(t);
  const publicDir = join(dir, "public");
  await mkdir(publicDir);
  await symlink(publicDir, join(dir, "alias"));
  const stateDir = join(publicDir, "private");
  assert.throws(() => createApp(Date.now, join(dir, "alias"), stateDir), /公开站点/);
  assert.deepEqual(await readdir(stateDir), []);
});

test("a missing repository does not prevent startup or inherit access when it reappears", async (t) => {
  const dir = await directory(t);
  const prior = process.env.QUERYMIND_REPO_ROOT;
  const repo = join(dir, "repository");
  process.env.QUERYMIND_REPO_ROOT = repo;
  t.after(() => {
    if (prior === undefined) delete process.env.QUERYMIND_REPO_ROOT;
    else process.env.QUERYMIND_REPO_ROOT = prior;
  });
  const store = new ConversationStore(join(dir, "state"));
  t.after(() => store.close());
  await store.ready;
  assert.ok(store.hasCurrentAccess());
  await mkdir(repo);
  assert.equal(store.hasCurrentAccess(), false);
  assert.throws(() => new ConversationStore(join(repo, "state")), /仓库/);
});

test("an unsendable Magpie request reports its capacity failure after restart without contacting the provider", async (t) => {
  const config: Record<string, string> = {
    QUERYMIND_MODE: "agent", QUERYMIND_LLM: "magpie", MAGPIE_MAX_REQUEST_BYTES: "1",
    MAGPIE_BASE_URL: "https://magpie.invalid/v1", MAGPIE_API_KEY: randomUUID(),
  };
  for (const [name, value] of Object.entries(config)) {
    const prior = process.env[name];
    t.after(() => {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    });
    process.env[name] = value;
  }
  let upstream = 0;
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : input).hostname === "127.0.0.1") return original(input, options);
    upstream++;
    return Response.json({}, { status: 400 });
  });
  const api = await browser(t);
  const run = await api.submit("一条普通消息", randomUUID());
  const failed = await api.events(run);
  assert.equal(failed.at(-1)?.type, "run.failed");
  assert.equal(failed.at(-1)?.data.code, "model_request_too_large");
  await api.restart();
  assert.deepEqual(await api.events(run), failed);
  assert.equal(upstream, 0);
});

test("Magpie capacity errors follow HTTP status without copying provider diagnostics or retrying on recovery", async (t) => {
  const config: Record<string, string> = {
    QUERYMIND_MODE: "agent", QUERYMIND_LLM: "magpie", MAGPIE_BASE_URL: "https://magpie.invalid/v1", MAGPIE_API_KEY: randomUUID(),
  };
  for (const [name, value] of Object.entries(config)) {
    const prior = process.env[name];
    t.after(() => {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    });
    process.env[name] = value;
  }
  let upstream = 0, status = 429;
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") return original(input, options);
    assert.equal(url.hostname, "magpie.invalid");
    upstream++;
    return Response.json({ error: { message: "internal fixture diagnostic 429 insufficient_quota", type: "synthetic" } },
      { status });
  });
  const api = await browser(t);
  for (const [http, expected] of [[429, "model_rate_limited"], [400, "model_response_failed"]] as const) {
    status = http;
    const ref = randomUUID();
    const first = upstream;
    const run = await api.submit("核对服务回执", ref);
    const failed = await api.events(run);
    assert.ok(upstream > first);
    assert.equal(failed.at(-1)?.type, "run.failed");
    assert.equal(failed.at(-1)?.data.code, expected);
    assert.doesNotMatch(JSON.stringify(failed), /internal fixture diagnostic|magpie\.invalid/);
    const before = upstream;
    await api.restart();
    assert.deepEqual(await api.events(run), failed);
    assert.doesNotMatch(JSON.stringify(await api.snapshot(ref)), /internal fixture diagnostic|magpie\.invalid/);
    assert.equal(upstream, before);
  }
});

test("a length stop cannot publish an incomplete answer or authorize a branch, including after restart", async (t) => {
  const api = await browser(t);
  const model = t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("未完成的草稿", { stopReason: "length" }));
  const ref = randomUUID(), run = await api.submit("生成回答", ref);
  const events = await api.events(run);
  assert.equal(events.at(-1)?.data.code, "model_output_limit");
  assert.ok(!JSON.stringify(events).includes("未完成的草稿"));
  await api.restart();
  const snapshot = await api.snapshot(ref);
  assert.ok("events" in snapshot);
  assert.equal(snapshot.events.at(-1)?.data.code, "model_output_limit");
  assert.equal((await api.post("续接草稿", randomUUID(), run)).status, 409);
  assert.equal(model.mock.callCount(), 1);
});

test("reconciliation recognizes a length stop when Pi committed before the failure could be recorded", async (t) => {
  const dir = await directory(t);
  const model = t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("截断内容", { stopReason: "length" }));
  const store = new ConversationStore(dir);
  const owner = randomUUID(), ref = randomUUID();
  const run = store.claim(owner, ref, "问题");
  const runner = new PiRunner("", { runId: run.id, file: store.file(run), requestId: run.ref, archive: store.archive(run) });
  const job = runner.run("问题", { onToolStart() {}, onToolResult() {} });
  store.admitted(run, (await runner.admitted())!);
  await assert.rejects(job, { code: "model_output_limit" });
  await runner.close();
  store.close();
  const restored = new ConversationStore(dir);
  t.after(() => restored.close());
  await restored.ready;
  const row = restored.byRef(owner, ref)!;
  assert.equal(row.state, "failed");
  assert.equal(row.code, "model_output_limit");
  assert.ok(!JSON.stringify(await restored.snapshot(row)).includes("截断内容"));
  assert.equal(model.mock.callCount(), 1);
});

test("history selections store ordered Pi references and expose only confirmed delivery positions on this branch", async (t) => {
  const dir = await directory(t);
  const { store, run, owner, position, output } = await staged(dir, t);
  t.after(() => store.close());
  assert.ok(store.publish(run, position, output.answer));
  const parent = store.byId(owner, run.id)!;
  const left = store.archive(store.claim(owner, randomUUID(), "左分支", parent));
  const right = store.archive(store.claim(owner, randomUUID(), "右分支", parent));
  const reads = new AgentRead(left);
  const selection = await reads.save(randomUUID(), await reads.history());
  assert.match(selection.text, /原始问题[\s\S]*生成的回答/);
  const db = new DatabaseSync(join(dir, "directory.sqlite"), { readOnly: true });
  const stored = JSON.parse(String(db.prepare("SELECT source FROM sources WHERE id=?").get(selection.id)?.source));
  db.close();
  assert.equal(stored.text, "");
  assert.deepEqual(stored.data.parentRefs, [run.id + "/user", run.id + "/assistant"]);
  assert.equal((await reads.get(selection.id))?.text, selection.text);
  assert.deepEqual(left.visibleStoredSources!([selection.id, ...stored.data.parentRefs]), new Set([selection.id]));
  assert.deepEqual(right.visibleStoredSources!([selection.id]), new Set());
  assert.equal(await right.readSource(selection.id), undefined);
  const sourceId = run.id + "/assistant";
  const attempt = { sourceId, toolCallId: randomUUID(), model: "test", start: 0, end: 2 };
  await left.recordReadAttempt({ ...attempt, id: randomUUID(), status: "responded" });
  await left.recordReadAttempt({ ...attempt, id: randomUUID(), end: 3, status: "failed" });
  await right.recordReadAttempt({ ...attempt, id: randomUUID(), end: 4, status: "responded" });
  assert.deepEqual((await reads.get(sourceId))?.previousDelivery, { start: 0, end: 2, next: 2 });
  assert.deepEqual((await right.readSource(sourceId))?.previousDelivery, { start: 0, end: 4, next: 4 });
  await reads.close();
});

test("a pending DBX reconciliation does not block a separate tree or invoke its model", async (t) => {
  const dir = await directory(t);
  const { store, archive, run, owner, calls } = await staged(dir, t);
  archive.recordQuery({ requestId: randomUUID(), structured: true, settled: false });
  store.close();
  const checking = Promise.withResolvers<boolean>();
  const inspect = t.mock.method(DbxMcpClient.prototype, "inspectExecution", () => checking.promise);
  const restored = new ConversationStore(dir);
  t.after(() => restored.close());
  assert.equal(inspect.mock.callCount(), 1);
  assert.equal(restored.readOnly(run.tree), true);
  const other = restored.claim(owner, randomUUID(), "独立");
  assert.equal((await restored.settled(other)).id, other.id);
  assert.equal(restored.readOnly(other.tree), false);
  checking.resolve(true);
  await restored.ready;
  assert.equal(restored.byId(owner, run.id)?.state, "published");
  assert.equal(restored.readOnly(run.tree), false);
  assert.equal(calls(), 1);
});

for (const state of ["stop_unconfirmed", "execution_unconfirmed"] as const) {
  test(`interruption preserves ${state} without late publication, new execution, or writable sibling`, async (t) => {
    const dir = await directory(t);
    const { store, run, owner, ref, archive, calls, output, position } = await staged(dir, t);
    archive.recordQuery({ requestId: randomUUID(), structured: false, settled: false });
    if (state === "stop_unconfirmed") assert.ok(store.requestStop(run));
    assert.equal(store.publish(run, position, output.answer), false);
    store.close();
    const restored = new ConversationStore(dir);
    t.after(() => restored.close());
    await restored.ready;
    const row = restored.byRef(owner, ref)!;
    assert.equal(row.state, state);
    assert.equal(restored.readOnly(row.tree), true);
    assert.equal(positionOf(row), undefined);
    assert.equal(calls(), 1);
    const view = await restored.snapshot(row);
    assert.ok("events" in view);
    assert.equal(view.events?.at(-1)?.type, state === "stop_unconfirmed" ? "run.stop_unconfirmed" : "run.failed");
    assert.ok(!JSON.stringify(view).includes(output.answer));
  });
}

test("session search locates published Pi text outside the loaded page without dispatching work", async (t) => {
  const api = await browser(t);
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    return fauxAssistantMessage(last?.role === "user" && last.content === "说明"
      ? '事项编号 00039751 对应「签收」, Note_KEY "原文"。' : "确认。");
  });
  const first = randomUUID(), phrase = randomUUID(), alternate = randomUUID();
  const root = await api.submit("起点", first);
  await api.events(root);
  let next = await api.submit("说明", phrase, root);
  await api.events(next);
  const fork = await api.submit("另一条记录", alternate, root);
  await api.events(fork);
  let last = phrase;
  for (let i = 0; i < 6; i++) {
    last = randomUUID();
    next = await api.submit("追问 " + i, last, next);
    await api.events(next);
  }
  await api.restart();
  const calls = model.mock.callCount();
  const search = async (query: string, owner?: string) => {
    const response = await api.request("sessions/search", { query }, owner);
    assert.equal(response.status, 200);
    return await response.json() as { matches: { ref: string; matchedRef: string; excerpt: string; kind: string }[]; complete: boolean };
  };
  for (const text of ["签收", "签", "00039751", "note_key", '"原文"', "项编", "「", "N"]) {
    const result = await search(text);
    assert.equal(result.complete, true);
    assert.equal(result.matches.length, 1);
    assert.partialDeepStrictEqual(result.matches[0], { ref: last, matchedRef: phrase, kind: "assistant" });
    assert.ok(result.matches[0].excerpt.toLowerCase().includes(text.toLowerCase()));
    assert.doesNotMatch(JSON.stringify(result), /accessToken|submissionId|conversationId|toolCallId|owner/);
  }
  assert.deepEqual((await search("起点")).matches.map(({ ref }) => ref).sort(), [alternate, last].sort());
  assert.equal((await search("另一条")).matches[0].ref, alternate);
  assert.equal((await search("NOT OR *")).matches.length, 0);
  assert.equal((await search("签", "")).matches.length, 0);
  const other = (await api.request("sessions", undefined, "")).headers.get("set-cookie")!.split(";")[0];
  assert.deepEqual(await search("签收", other), { matches: [], complete: true });
  assert.equal((await api.request("sessions/search", { query: "签收" }, undefined, "cross-site")).status, 404);
  assert.equal((await api.request("sessions/search", { query: " " })).status, 400);
  assert.equal(model.mock.callCount(), calls);
});

test("session search keeps an original correction reachable when a later answer quotes it", async (t) => {
  const api = await browser(t);
  const phrase = "合成记录 01473";
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) =>
    fauxAssistantMessage(messages.at(-1)?.role === "user" ? "引用 " + phrase : "完成"));
  const original = randomUUID(), last = randomUUID();
  const root = await api.submit("纠正 " + phrase, original);
  await api.events(root);
  await api.events(await api.submit("刚才说了什么", last, root));
  await api.restart();
  const calls = model.mock.callCount();
  for (const query of ["合成", "01473", phrase]) {
    const response = await api.request("sessions/search", { query });
    const { matches } = await response.json() as { matches: { ref: string; matchedRef: string; kind: string }[] };
    assert.deepEqual(matches.map(({ ref, matchedRef, kind }) => [ref, matchedRef, kind]), [
      [last, last, "assistant"], [last, original, "user"], [last, original, "assistant"],
    ]);
  }
  assert.equal(model.mock.callCount(), calls);
});

test("correcting a long existing note retains its original and the ingress allowance for new text", async (t) => {
  const api = await browser(t);
  const body = "原件段落\n".repeat(6_000);
  assert.ok(Buffer.byteLength(body) > 64 * 1024);
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    if (messages.at(-1)?.role === "user") return fauxAssistantMessage(fauxToolCall("knowledge_write", {
      action: "create", title: "合成笔记", body, sources: ["question"],
    }), { stopReason: "toolUse" });
    return fauxAssistantMessage("建立笔记。");
  });
  const stream = await api.events(await api.submit("建立合成记录", randomUUID()));
  assert.equal(stream.at(-1)?.type, "run.completed");
  const { items } = await (await api.request("knowledge")).json() as { items: { id: string }[] };
  assert.equal(items.length, 1);
  const endpoint = "knowledge/" + items[0].id;
  const change = { action: "correct", baseVersion: 1, body: body + "更正后的末行", reason: "补录末行" };
  const calls = model.mock.callCount();
  assert.equal((await api.request(endpoint, change)).status, 200);
  assert.equal((await api.request(endpoint, { ...change, baseVersion: 2, body: body + body })).status, 413);
  await api.restart();
  assert.equal((await (await api.request(endpoint)).json() as { body: string }).body, change.body);
  assert.equal((await (await api.request(endpoint + "?version=1")).json() as { body: string }).body, body);
  assert.equal(model.mock.callCount(), calls);
});

test("a warm literal search opens only matching Pi trees and reports missing matches", async (t) => {
  const api = await browser(t);
  t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("收到"));
  const wanted = randomUUID(), unrelated = randomUUID();
  await api.events(await api.submit("灯塔 003785", wanted));
  await api.events(await api.submit("海风 000123", unrelated));
  const search = async (query: string) => (await api.request("sessions/search", { query })).json();
  assert.equal((await search("收到")).matches.length, 2);
  await api.restart();
  const db = new DatabaseSync(join(api.dir, "directory.sqlite"), { readOnly: true });
  const tree = db.prepare("SELECT tree FROM runs WHERE ref=?").get(unrelated)!.tree;
  db.close();
  await rm(join(api.dir, tree + ".sqlite"));
  for (const term of ["灯", "灯塔", "003785"]) {
    const page = await search(term);
    assert.equal(page.complete, true);
    assert.deepEqual(page.matches.map((item: {ref: string}) => item.ref), [wanted]);
  }
  assert.deepEqual(await search("海风"), { matches: [], complete: false });
});

test("memory_search and memory_read reach the selected Pi branch, not private tool messages or other branches", async (t) => {
  const api = await browser(t);
  const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
  const bodies: string[] = [];
  let stage = 0, ref = "", branch = "";
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    if (last?.role === "user") {
      if (last.content === "回忆记录") return call("memory_search", { query: "凭单03971", source: "user" });
      if (last.content === "从上次位置读") return call("memory_read", { ref, read: { mode: "range", start: 2 } });
      if (last.content === "独立新问答") return call("memory_read", { ref });
      return fauxAssistantMessage("完成 " + last.content);
    }
    if (last?.role !== "toolResult") return fauxAssistantMessage("缺少工具回执");
    const text = last.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("");
    bodies.push(text);
    const body = text.slice(text.indexOf("\n\n") + 2);
    if (stage++ === 0) {
      const match = JSON.parse(body);
      ref = match.matches[0].ref;
      branch = match.branchRefs[0];
      return call("memory_read", { ref: branch });
    }
    if (stage === 2) return call("memory_read", { ref });
    return fauxAssistantMessage("回读结束");
  });
  const first = await api.submit("记录起点", randomUUID());
  await api.events(first);
  const right = await api.submit("凭单03971，改为七日", randomUUID(), first);
  await api.events(right);
  await api.events(await api.submit("相邻轮次", randomUUID(), right));
  await api.events(await api.submit("无关兄弟分支", randomUUID(), first));
  await api.restart();
  const main = await api.submit("回忆记录", randomUUID());
  const events = await api.events(main);
  assert.equal(events.at(-1)?.type, "run.completed");
  assert.match(bodies[0], /凭单03971/);
  assert.match(bodies[1], /记录起点[\s\S]*改为七日[\s\S]*相邻轮次/);
  assert.doesNotMatch(bodies[1], /无关兄弟分支/);
  assert.ok(bodies[2].endsWith("凭单03971，改为七日"));
  const visible = events.filter((e) => e.type.startsWith("tool."));
  assert.match(JSON.stringify(visible), /"hitCount":1/);
  assert.doesNotMatch(JSON.stringify(visible), /凭单|03971|search-|branchRefs|相邻轮次/);
  await api.restart();
  await api.events(await api.submit("从上次位置读", randomUUID(), main));
  assert.ok(bodies[3].endsWith("03971，改为七日"));
  await api.events(await api.submit("独立新问答", randomUUID()));
  assert.match(bodies[4], /read_unavailable/);
  assert.doesNotMatch(bodies[4], /凭单|改为七日/);
  assert.equal(model.mock.callCount(), 12);
});

test("the history index rebuilds missing and stale entries from published Pi originals; drafts and failed turns stay absent", async (t) => {
  const dir = await directory(t);
  const { store, run, owner, position, output, calls } = await staged(dir, t);
  t.after(() => store.close());
  const draft = store.claim(owner, randomUUID(), "不应命中的草稿");
  store.finish(draft, "failed");
  assert.deepEqual(await store.searchSessions(owner, "原始"), { matches: [], complete: true });
  assert.ok(store.publish(run, position, output.answer));
  const query = async () => {
    const page = await store.searchSessions(owner, "生成的");
    assert.equal(page.complete, true);
    assert.deepEqual(page.matches.map(({ matchedRef }) => matchedRef), [run.ref]);
  };
  await query();
  const db = new DatabaseSync(join(dir, "directory.sqlite"));
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT body FROM history_terms").get()!.body, null);
  db.exec("DELETE FROM history_terms");
  await query();
  assert.equal(db.prepare("SELECT count(*) AS n FROM history_terms").get()!.n, 1);
  db.exec(`UPDATE history_documents SET publication='old';
    INSERT OR REPLACE INTO history_terms(rowid,body) SELECT documentId, 'stale' FROM history_documents`);
  await query();
  assert.equal((await store.searchSessions(owner, "草稿")).matches.length, 0);
  assert.equal((await store.searchSessions(owner, "stale")).matches.length, 0);
  assert.deepEqual(await store.searchSessions(randomUUID(), "生成的"), { matches: [], complete: true });
  await rm(store.file(run));
  assert.deepEqual(await store.searchSessions(owner, "生成的"), { matches: [], complete: false });
  assert.equal(calls(), 1);
});

test("oversized derived history postings leave the original attachments searchable", async (t) => {
  const dir = await directory(t);
  const { store, run, owner, position, output, archive, calls } = await staged(dir, t);
  t.after(() => store.close());
  const sources = ["A😀\0", "末尾◇"].map((text) => ({ id: randomUUID(), toolCallId: randomUUID(),
    kind: "repo_read", text, completeness: "complete" as const }));
  for (const source of sources) await archive.saveReadSource(source);
  assert.ok(store.publish(run, position, output.answer));
  const published = store.byId(owner, run.id)!;
  const db = new DatabaseSync(join(dir, "directory.sqlite"));
  t.after(() => db.close());
  const scope = String(db.prepare("SELECT scope FROM runs WHERE id=?").get(run.id)!.scope);

  // The astral character contributes two UTF-16 units and one separator.
  const exact = new HistoryIndex(db, 16);
  exact.replace(published, "attachments", sources);
  assert.equal(exact.candidates("末尾", scope, owner)(published, "attachments"), "match");
  db.exec("UPDATE history_documents SET publication='old'");
  const small = new HistoryIndex(db, 15);
  assert.ok(Reflect.set(store, "searchIndex", small));

  const active = store.archive(store.claim(owner, randomUUID(), "阅读档案"));
  const reads = new AgentRead(active);
  t.after(() => reads.close());
  const search = async (query: string, expectedText: string) => {
    const result = await reads.save(randomUUID(), await active.searchHistory!({ query, source: "repository" }));
    assert.equal(result.completeness, "complete");
    const { matches } = JSON.parse(result.text);
    assert.equal(matches.length, 1);
    assert.equal((await reads.get(matches[0].ref))?.text, expectedText);
    return matches[0].ref as string;
  };
  const ref = await search("末尾", sources[1].text);
  assert.equal(db.prepare("SELECT publication FROM history_documents").get()!.publication, "old");
  db.exec("DELETE FROM history_terms; DELETE FROM history_documents");
  await search("😀", sources[0].text);
  assert.equal(db.prepare("SELECT count(*) AS n FROM history_documents").get()!.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM history_terms").get()!.n, 0);

  // SQLite rejects this blob at its byte limit without allocating its body.
  assert.ok(Reflect.set(store, "searchIndex", exact));
  db.exec(`CREATE TRIGGER index_byte_limit AFTER INSERT ON history_documents
    BEGIN SELECT zeroblob(2147483647); END`);
  await search("末尾", sources[1].text);
  assert.equal(db.prepare("SELECT count(*) AS n FROM history_documents").get()!.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM history_terms").get()!.n, 0);
  db.exec(`DROP TRIGGER index_byte_limit;
    CREATE TRIGGER index_failure AFTER INSERT ON history_documents
    BEGIN SELECT RAISE(ABORT, 'index regression probe'); END`);
  await assert.rejects(active.searchHistory!({ query: "末尾", source: "repository" }), /index regression probe/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM history_documents").get()!.n, 0);

  const other = store.archive(store.claim(randomUUID(), randomUUID(), "其他身份"));
  assert.equal((await other.searchHistory!({ query: "末尾", source: "repository" })).text, "");
  assert.equal(await other.readSource(ref), undefined);
  assert.equal(calls(), 1);
});

test("cross-session read aliases retain the authorized source and version for Schema, attachments, and projections", async (t) => {
  const dir = await directory(t);
  const { store, run, owner, position, output, archive } = await staged(dir, t);
  t.after(() => store.close());
  const schema = { id: randomUUID(), toolCallId: randomUUID(), kind: "schema_describe", completeness: "unknown" as const,
    text: "demo.entries\nkey_field BIGINT\nlabel_name TEXT", data: {
      metadata: { objects: ["demo.entries"] },
      schema: [{ heading: "demo.entries", columns: [{ name: "key_field", text: "key_field BIGINT" },
        { name: "label_name", text: "label_name TEXT" }], keys: [] }],
    } };
  await archive.saveReadSource(schema);
  for (const kind of ["tool_error", "memory_catalog", "memory_selection", "execute_sql", "render_openui"]) {
    await archive.saveReadSource({ id: randomUUID(), toolCallId: randomUUID(), kind, text: "禁止检索的中间内容", completeness: "complete" });
  }
  const result: MvpResult = {
    resultId: randomUUID(), columns: ["value"], rows: [[783916]], rowCount: 1, complete: true,
    validation: { ok: true, checks: [], errors: [], warnings: [] },
  };
  result.openui = renderOpenUi(result, { resultId: result.resultId,
    layout: [{ items: [{ kind: "metric", label: "合成量", field: "value" }] }] });
  const viewId = randomUUID();
  await archive.saveReadSource({ id: viewId, toolCallId: randomUUID(), kind: "render_openui", text: result.openui,
    completeness: "complete", data: { metadata: { ok: true, resultId: result.resultId } } });
  archive.stageResult(result, [], viewId);
  assert.ok(store.publish(run, position, output.answer));
  const fresh = store.claim(owner, randomUUID(), "独立会话");
  const active = store.archive(fresh);
  const reads = new AgentRead(active);
  const search = async (query: Parameters<NonNullable<typeof active.searchHistory>>[0]) =>
    reads.save(randomUUID(), await active.searchHistory!(query));
  const doc = await search({ query: "原始", source: "user" });
  const hit = JSON.parse(doc.text);
  assert.equal(hit.matches.length, 1);
  assert.equal(hit.session, run.tree);
  const ref = (kind: string) => hit.related.find((x: { kind: string }) => x.kind === kind).ref as string;
  const structure = ref("schema_describe"), data = ref("result"), chart = ref("view");
  assert.deepEqual(hit.related.find((item: { ref: string }) => item.ref === structure).objects, ["demo.entries"]);
  assert.equal((await reads.get(structure))?.text, schema.text);
  assert.equal((await reads.get(chart))?.text, result.openui);
  assert.equal(JSON.parse((await reads.get(data))!.text).rows[0][0], 783916);
  assert.equal(await reads.get(schema.id), undefined);
  assert.equal(await reads.get(run.id + "/user"), undefined);
  const tools = new TurnTools(undefined, active);
  t.after(() => tools.close());
  assert.equal((await tools.readMemory(structure)).existing?.text, schema.text);
  assert.equal((await tools.readMemory(data)).existing?.kind, "result");
  assert.equal((await tools.readMemory(chart)).existing?.text, result.openui);
  const execute = await tools.executeSql({ sql: "SELECT e.key_field FROM demo.entries AS e" });
  assert.partialDeepStrictEqual(execute.value, { code: "schema_describe_required" });
  assert.partialDeepStrictEqual((await tools.validate(data)).value, { code: "execution_mismatch" });
  assert.partialDeepStrictEqual(tools.render({ resultId: result.resultId,
    layout: [{ items: [{ kind: "metric", field: "value", label: "合成量" }] }] }).value, { code: "render_invalid" });
  assert.equal((await reads.history()).text, "");
  assert.equal((await reads.catalog()).text, "");
  assert.doesNotMatch((await reads.get(hit.branchRefs[0]))!.text, /禁止检索的中间内容/);
  assert.equal((await search({ query: "禁止检索" })).text, "");
  assert.equal((await search({ query: "783916", source: "user" })).text, "");
  assert.equal((await search({ query: "原始", session: randomUUID() })).text, "");
  assert.equal((await search({ query: "原始", from: new Date(run.startedAt + 1).toISOString() })).text, "");
  assert.equal((await search({ query: "原始", until: new Date(run.startedAt).toISOString() })).text, "");
  await assert.rejects(search({ query: "原始", from: "not-a-date" }), /ISO/);
  assert.match((await search({ query: "key_field", source: "schema", session: hit.session,
    from: new Date(run.startedAt).toISOString() })).text, /schema_describe/);
  assert.match((await search({ query: "783916", source: "result" })).text, /783916/);
  assert.match((await search({ query: "合成量", source: "view" })).text, /合成量/);
  const projected = await reads.offer("projection", "memory_read", (await reads.get(structure))!, { columns: ["label_name"] }, undefined);
  const projection = JSON.parse(projected.placeholder).ref;
  const projectedText = (await reads.get(projection))!.text;
  assert.match(projectedText, /label_name/);
  assert.doesNotMatch(projectedText, /key_field/);
  for (const other of [owner, randomUUID()]) {
    const unrelated = store.archive(store.claim(other, randomUUID(), "没有检索授权的分支"));
    assert.equal(await unrelated.readSource(structure), undefined);
    assert.equal(await unrelated.readSource(doc.id), undefined);
    assert.equal(await unrelated.readSource(projection), undefined);
    if (other !== owner) assert.equal((await unrelated.searchHistory!({ query: "key_field" })).text, "");
  }
  assert.equal(await active.readSource(structure + "/anything"), undefined);
  assert.deepEqual(active.visibleStoredSources!([doc.id, structure, chart]), new Set());
  const db = new DatabaseSync(join(dir, "directory.sqlite"));
  t.after(() => db.close());
  const stored = String(db.prepare("SELECT source FROM sources WHERE id=?").get(doc.id)!.source);
  assert.equal(JSON.parse(stored).text, "");
  assert.doesNotMatch(stored, /原始问题|783916|合成量|label_name|demo\.entries/);
  assert.equal((await reads.get(doc.id))?.text, doc.text);
  assert.match((await reads.get(hit.branchRefs[0]))!.text, /demo\.entries/);
  const originalQuestion = (await reads.get(hit.matches[0].ref))!;
  const filtered = await reads.offer("find-line", "memory_read", originalQuestion, { mode: "search", query: "原始" }, undefined);
  const lineRef = JSON.parse(filtered.placeholder).ref;
  assert.doesNotMatch(String(db.prepare("SELECT source FROM sources WHERE id=?").get(lineRef)!.source), /原始问题/);
  assert.equal(JSON.parse((await reads.get(lineRef))!.text).text, "原始问题");
  const scope = process.env.QUERYMIND_ACCESS_SCOPE;
  try {
    process.env.QUERYMIND_ACCESS_SCOPE = randomUUID();
    await assert.rejects(reads.get(chart));
    await assert.rejects(reads.get(projection));
    await assert.rejects(search({ query: "key_field" }));
    await assert.rejects(store.searchSessions(owner, "原始"));
  } finally {
    if (scope === undefined) delete process.env.QUERYMIND_ACCESS_SCOPE;
    else process.env.QUERYMIND_ACCESS_SCOPE = scope;
  }
  const continuation = store.archive(store.claim(owner, randomUUID(), "核对现有资料", store.byId(owner, run.id)!));
  const catalog = new AgentRead(continuation);
  t.after(() => catalog.close());
  const savedCatalog = await catalog.save(randomUUID(), await catalog.catalog());
  assert.match(savedCatalog.text, /demo\.entries/);
  const section = await catalog.offer("locate", "memory_read", savedCatalog, { mode: "search", query: "demo.entries" }, undefined);
  const sectionId = JSON.parse(section.placeholder).ref;
  assert.match((await catalog.get(sectionId))!.text, /demo\.entries/);
  await catalog.save(randomUUID(), { kind: "repo_read", text: "新增资料", completeness: "complete" });
  assert.equal((await catalog.get(savedCatalog.id))?.text, savedCatalog.text);
  assert.doesNotMatch(String(db.prepare("SELECT source FROM sources WHERE id=?").get(savedCatalog.id)!.source), /demo\.entries/);
  db.prepare("DELETE FROM sources WHERE id=?").run(schema.id);
  assert.equal(await reads.get(structure), undefined);
  assert.equal(await reads.get(projection), undefined);
  assert.equal(await reads.get(doc.id), undefined);
  assert.equal(await reads.get(hit.branchRefs[0]), undefined);
  assert.equal((await reads.get(chart))?.text, result.openui);
  assert.equal((await reads.get(hit.matches[0].ref))?.text, "原始问题");
  const remaining = await search({ query: "原始", source: "user" });
  assert.doesNotMatch(remaining.text, /demo\.entries|schema_describe/);
  assert.equal((await search({ query: "key_field", source: "schema" })).completeness, "partial");
  assert.equal(await catalog.get(savedCatalog.id), undefined);
  assert.equal(await catalog.get(sectionId), undefined);
  assert.doesNotMatch((await catalog.catalog()).text, /demo\.entries/);
  db.prepare("UPDATE runs SET answerId='different' WHERE id=?").run(run.id);
  assert.equal(await reads.get(doc.id), undefined);
  assert.equal(await reads.get(lineRef), undefined);
  assert.equal(await reads.get(chart), undefined);
  assert.equal(await reads.get(hit.branchRefs[0]), undefined);
  await reads.close();
});
