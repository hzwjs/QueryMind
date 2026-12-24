import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { ConversationStore, positionOf, type StoredRun } from "../server/conversationStore.ts";
import type { LearningPlanInput } from "../server/learningContract.ts";
import type { PiLearningEvent, PiLearningTrigger } from "../server/piLearning.ts";
import { PiLearningRunner, PiRunner } from "../server/piRunner.ts";
import { preparePiLearningRun, readPiLearningCall } from "../server/piStorage.ts";

const epoch = Date.parse("2040-01-01T01:00:00Z");
const callbacks = { onToolStart() {}, onToolResult() {} };
type Response = ReturnType<typeof fauxAssistantMessage>;
type Respond = (messages: TranscriptContext["messages"]) => Response | Promise<Response>;

function call(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function toolResult(messages: TranscriptContext["messages"], tool: string) {
  const last = messages.at(-1);
  assert.equal(last?.role, "toolResult");
  assert.equal(last.toolName, tool);
  return last.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
}

function fixedResponses(...responses: Array<Response | Respond>): Respond {
  return (messages) => {
    const next = responses.shift();
    assert.ok(next, "the test did not permit another model request");
    return typeof next === "function" ? next(messages) : next;
  };
}

async function sandbox(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "querymind-learning-catalog-"));
  let clock = epoch;
  const now = () => clock;
  let store = new ConversationStore(dir, now);
  await store.ready;
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    get store() { return store; }, now, advance: (ms: number) => { clock += ms; },
    async restart() {
      store.close();
      store = new ConversationStore(dir, now);
      await store.ready;
      return store;
    },
  };
}

async function stageForeground(t: TestContext, store: ConversationStore, owner: string,
  question: string, respond: Respond, mode?: "enterprise", parent?: StoredRun) {
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => respond(messages));
  const run = store.claim(owner, randomUUID(), question, parent, mode);
  const runner = new PiRunner(undefined, { file: store.file(run), runId: run.id, requestId: run.ref, archive: store.archive(run),
    parent: parent && positionOf(parent) });
  try {
    const result = runner.run(question, callbacks);
    const admission = await runner.admitted();
    assert.ok(admission);
    store.admitted(run, admission);
    assert.equal((await result).status, "ready");
    const position = runner.position();
    assert.ok(position);
    return { run, position, answer: runner.originalAnswer!, modelCalls: model.mock.callCount() };
  } finally {
    await runner.close();
    model.mock.restore();
  }
}

function publishForeground(store: ConversationStore, turn: Awaited<ReturnType<typeof stageForeground>>) {
  assert.equal(store.publish(turn.run, turn.position, turn.answer), true);
  return store.byId(turn.run.owner, turn.run.id)!;
}

async function plan(t: TestContext, store: ConversationStore, owner: string, input: LearningPlanInput, mode?: "enterprise") {
  const turn = await stageForeground(t, store, owner, "允许整理这一项主题", fixedResponses(
    call("learning_plan", input),
    (messages) => {
      assert.equal(JSON.parse(toolResult(messages, "learning_plan")).ok, true);
      return fauxAssistantMessage("学习安排已记录。");
    },
  ), mode);
  const origin = publishForeground(store, turn);
  const [item] = store.learning.citations(origin);
  assert.ok(item);
  return { origin, id: item.id };
}

async function stageBackground(t: TestContext, store: ConversationStore, id: string, now: () => number, respond: Respond) {
  const task = store.learning.get(id);
  const wake = store.learning.next(id);
  assert.ok(task && wake);
  const run = store.learning.reserve(id);
  assert.ok(run);
  const trigger: PiLearningTrigger = task.trigger.kind === "at" ? { kind: "time", at: task.trigger.at! }
    : task.trigger.kind === "idle" ? { kind: "idle" } : { kind: "event", event: task.trigger.kind };
  const event: PiLearningEvent | undefined = wake.kind === "at" ? undefined : wake.kind === "idle"
    ? { kind: "idle", occurredAt: wake.at, ref: String(wake.eventId) }
    : { kind: "event", event: wake.kind, occurredAt: wake.at, ref: String(wake.eventId),
      ...(wake.noteId === undefined ? {} : { noteId: wake.noteId }),
      ...(wake.version === undefined ? {} : { version: wake.version }) };
  await preparePiLearningRun(store.file(run), run.id, trigger, now);
  assert.equal(store.learning.start(id, wake)?.id, run.id);
  assert.equal(store.learning.start(id, wake), undefined);
  const origin = store.learning.getRun(task.owner, task.originRunId)!;
  const sourceCall = await readPiLearningCall(store.file(origin), positionOf(origin)!, task.callId);
  assert.ok(sourceCall);
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => respond(messages));
  const runner = new PiLearningRunner(undefined, { file: store.file(run), runId: run.id, archive: store.archive(run),
    call: sourceCall, trigger, now });
  try {
    const result = runner.run(event, callbacks);
    const admission = await runner.admitted();
    assert.ok(admission);
    store.admitted(run, admission);
    assert.equal((await result).status, "ready");
    const position = runner.position();
    assert.ok(position);
    return { run, position, answer: runner.originalAnswer!, calls: model.mock.callCount() };
  } finally {
    await runner.close();
    model.mock.restore();
  }
}

test("a planned idle event is visible only with the foreground publication, and survives restart as a single receipt", async (t) => {
  const env = await sandbox(t);
  const owner = randomUUID();
  const turn = await stageForeground(t, env.store, owner, "一条可追溯的用户原话 151", fixedResponses(
    call("learning_plan", { topic: "待核对的业务定义", when: "idle", sources: ["question"] }),
    fauxAssistantMessage("待空闲时核对。"),
  ), "enterprise");
  assert.equal(turn.modelCalls, 2);
  assert.deepEqual(env.store.learning.list(owner), []);
  env.store.learning.event("idle");
  const destination = publishForeground(env.store, turn);
  const [citation] = env.store.learning.citations(destination);
  assert.ok(citation);
  assert.equal(env.store.learning.next(citation.id), undefined);
  const origin = await env.store.learning.detail(owner, citation.id);
  assert.deepEqual(origin?.evidence.map(({ kind, consulted }) => [kind, consulted]), [["question", false]]);
  assert.equal(await env.store.learning.source(owner, citation.id, 1), "一条可追溯的用户原话 151");
  env.store.learning.event("idle");
  const wake = env.store.learning.next(citation.id);
  assert.ok(wake?.eventId && wake.kind === "idle");
  const reserved = env.store.learning.reserve(citation.id);
  assert.ok(reserved);
  const reopened = await env.restart();
  assert.deepEqual(reopened.learning.next(citation.id), wake);
  assert.equal(reopened.learning.reserve(citation.id)?.id, reserved.id);
  assert.equal(reopened.byId(owner, reserved.id), undefined);
  assert.equal(reopened.byRef(owner, reserved.ref), undefined);
  assert.deepEqual(reopened.directory(owner).map(({ ref }) => ref), [turn.run.ref]);
  assert.equal(await reopened.learning.detail(randomUUID(), citation.id), undefined);
  assert.equal(await reopened.learning.source(randomUUID(), citation.id, 1), undefined);
  const snapshot = await reopened.snapshot(destination);
  assert.ok("published" in snapshot);
  assert.deepEqual(snapshot.published.learning, [citation]);
});

test("a completed background turn hides its Pi tree, preserves the real selected question and publishes an enterprise note", async (t) => {
  const env = await sandbox(t);
  const owner = randomUUID(), peer = randomUUID();
  const privateTurn = await stageForeground(t, env.store, owner, "私人原话，仅个人可读 0359", fixedResponses(fauxAssistantMessage("个人答复。")));
  publishForeground(env.store, privateTurn);
  const { id, origin } = await plan(t, env.store, owner,
    { topic: "整理实验区间的解释", when: "idle", sources: ["question"] }, "enterprise");
  env.store.learning.event("idle");
  const selected = origin.id + "/user";
  const finished = await stageBackground(t, env.store, id, env.now, fixedResponses(
    (messages) => {
      assert.equal(messages.some(({ role }) => role === "user"), false);
      assert.equal(JSON.stringify(messages).includes("仅个人可读"), false);
      return call("memory_read", { ref: selected, read: { mode: "full" } });
    },
    (messages) => {
      assert.match(toolResult(messages, "memory_read"), /允许整理这一项主题/);
      return call("knowledge_write", { action: "create", title: "实验区间", body: "验证样本解释", sources: ["question"] });
    },
    (messages) => {
      assert.match(toolResult(messages, "knowledge_write"), /create/);
      return fauxAssistantMessage("企业资料整理记录 729。");
    },
  ));
  assert.equal(finished.calls, 3);
  assert.equal(finished.run.parentId, null);
  assert.notEqual(finished.run.tree, origin.tree);
  assert.deepEqual(env.store.knowledge.list(peer, "实验区间"), []);
  assert.equal((await env.store.learning.detail(owner, id))?.answer, undefined);
  assert.ok(env.store.publishLearning(finished.run, finished.position, finished.answer));
  assert.ok(env.store.publishLearning(finished.run, finished.position, finished.answer));
  const detail = await env.store.learning.detail(owner, id);
  assert.equal(detail?.status, "completed");
  assert.equal(detail?.answer, finished.answer);
  assert.deepEqual(detail.evidence.map(({ kind, consulted }) => [kind, consulted]), [["question", true]]);
  assert.equal(await env.store.learning.source(owner, id, 1), "允许整理这一项主题");
  const [note] = env.store.knowledge.list(peer, "实验区间");
  assert.ok(note);
  assert.equal(await env.store.knowledge.source({ owner: peer }, note.id, note.version, 1), "允许整理这一项主题");
  assert.equal(await env.store.learning.detail(peer, id), undefined);
  assert.equal(env.store.byId(owner, finished.run.id), undefined);
  assert.deepEqual((await env.store.searchSessions(owner, "企业资料整理记录 729")).matches, []);
  await assert.rejects(() => env.store.snapshot(finished.run), /不可用/);
  await env.restart();
  assert.equal((await env.store.learning.detail(owner, id))?.answer, finished.answer);
  assert.equal(env.store.learning.pending().length, 0);
});

test("an invalid calendar date and ambiguous local time are rejected without scheduling", async (t) => {
  const env = await sandbox(t);
  const run = env.store.claim(randomUUID(), randomUUID(), "学习时间校验");
  const api = env.store.archive(run).learning!;
  for (const [index, at] of [
    "2040-02-30T18:30:00+08:00", "2041-02-29T18:30:00+08:00", "2040-02-29T24:00:00+08:00",
    "2040-02-29T18:30:00", "2039-12-31T23:00:00Z", "2040-02-29T18:30:00+29:00",
  ].entries()) {
    const result = await api.plan({ topic: "日期检查", when: "at", at }, "bad-" + index);
    assert.equal(result.ok, false, at);
    assert.equal(result.code, "knowledge_invalid");
  }
  assert.equal((await api.plan({ topic: "闰年日期", when: "at", at: "2040-02-29T18:30:00+08:00" }, "valid")).ok, true);
  env.store.finish(run, "stopped");
  assert.equal(env.store.learning.nextAt(), undefined);
});

test("a timer-origin reschedule retains the chosen time but waits for a foreground opportunity or explicit resume", async (t) => {
  const env = await sandbox(t);
  const owner = randomUUID();
  const at = new Date(epoch + 1000).toISOString();
  const { id } = await plan(t, env.store, owner, { topic: "校对运输规则", when: "at", at });
  assert.equal(env.store.learning.nextAt(), epoch + 1000);
  env.advance(2000);
  const nextAt = env.now() + 3000;
  const staged = await stageBackground(t, env.store, id, env.now, fixedResponses(
    call("learning_plan", { topic: "下一次校对", when: "at", at: new Date(nextAt).toISOString() }),
    call("learning_plan", { topic: "取消的校对", when: "at", at: new Date(nextAt + 1000).toISOString() }),
    call("learning_plan", { topic: "先完成的校对", when: "at", at: new Date(nextAt - 1000).toISOString() }),
    fauxAssistantMessage("已选择改期。"),
  ));
  assert.ok(env.store.publishLearning(staged.run, staged.position, staged.answer));
  const first = await env.store.learning.detail(owner, id);
  assert.equal(first?.status, "rescheduled");
  const [child, canceledChild, completingChild] = first.followUps;
  assert.equal(child.requiresOpportunity, true);
  const pausedWaiting = env.store.learning.control(owner, canceledChild.id, "pause");
  assert.equal(pausedWaiting?.status, "paused");
  const pausedWaitingItem = env.store.learning.item(pausedWaiting!);
  const canceled = env.store.learning.control(owner, canceledChild.id, "cancel");
  assert.equal(canceled?.status, "canceled");
  assert.equal(env.store.learning.nextAt(), undefined);
  env.advance(5000);
  env.store.learning.event("connected");
  assert.equal(env.store.learning.next(child.id), undefined);
  await env.restart();
  assert.equal(env.store.learning.next(child.id), undefined);
  env.store.learning.event("idle");
  assert.deepEqual(env.store.learning.next(child.id), { kind: "at", at: nextAt });
  const waiting = await env.store.learning.detail(owner, child.id);
  assert.equal(waiting?.status, "waiting");
  assert.equal(waiting?.requiresOpportunity, undefined);
  const conducted = await stageBackground(t, env.store, completingChild.id, env.now, fixedResponses(fauxAssistantMessage("先完成校对。")));
  assert.ok(env.store.publishLearning(conducted.run, conducted.position, conducted.answer));
  const finished = await stageBackground(t, env.store, child.id, env.now, fixedResponses(fauxAssistantMessage("校对完成。")));
  const running = await env.store.learning.detail(owner, child.id);
  assert.equal(running?.status, "running");
  assert.equal(running?.requiresOpportunity, undefined);
  const previouslyCompleted = await env.store.learning.detail(owner, completingChild.id);
  assert.equal(previouslyCompleted?.status, "completed");
  assert.equal(previouslyCompleted?.requiresOpportunity, undefined);
  assert.equal(env.store.learning.control(owner, child.id, "pause")?.status, "pausing");
  assert.equal(env.store.learning.confirmPause(child.id), true);
  const paused = await env.store.learning.detail(owner, child.id);
  assert.equal(paused?.status, "paused");
  assert.equal(paused?.requiresOpportunity, undefined);
  assert.equal(env.store.learning.control(owner, child.id, "resume")?.status, "running");
  assert.ok(env.store.publishLearning(finished.run, finished.position, finished.answer));
  const complete = await env.store.learning.detail(owner, child.id);
  assert.equal(complete?.status, "completed");
  assert.equal(complete?.requiresOpportunity, undefined);
  assert.equal(pausedWaitingItem.requiresOpportunity, undefined);
  const canceledAfter = await env.store.learning.detail(owner, canceledChild.id);
  assert.equal(canceledAfter?.status, "canceled");
  assert.equal(canceledAfter?.requiresOpportunity, undefined);
});

test("pause and cancel win against a completed Pi answer with staged knowledge", async (t) => {
  const env = await sandbox(t);
  const owner = randomUUID();
  const { id } = await plan(t, env.store, owner, { topic: "待确认记忆", when: "connected" }, "enterprise");
  await env.restart();
  env.store.learning.event("connected");
  const staged = await stageBackground(t, env.store, id, env.now, fixedResponses(
    call("knowledge_write", { action: "create", title: "未获准共享的问题依据", body: "草稿", sources: ["question"] }),
    (messages) => {
      assert.equal(JSON.parse(toolResult(messages, "knowledge_write")).code, "knowledge_invalid");
      return fauxAssistantMessage("后台草稿不会产生已发布答案。");
    },
  ));
  const archive = env.store.archive(staged.run);
  const example = { id: randomUUID(), toolCallId: randomUUID(), kind: "repo_read", text: "隔离资料",
    completeness: "complete" as const, data: { metadata: { path: "example.md" } } };
  await archive.saveReadSource(example);
  assert.equal((await archive.knowledge!.write({ action: "create", title: "正式草稿", body: "尚未发布", sources: [example.id] }, randomUUID())).value.ok, true);
  assert.equal(env.store.learning.control(owner, id, "pause")?.status, "pausing");
  assert.equal(env.store.publishLearning(staged.run, staged.position, staged.answer), false);
  assert.equal(env.store.learning.confirmPause(id), true);
  assert.equal(env.store.learning.control(owner, id, "resume")?.status, "running");
  assert.equal(env.store.learning.control(owner, id, "cancel")?.status, "canceling");
  assert.equal(env.store.publishLearning(staged.run, staged.position, staged.answer), false);
  env.store.finishLearning(staged.run, "canceled");
  assert.equal((await env.store.learning.detail(owner, id))?.status, "canceled");
  assert.equal((await env.store.learning.detail(owner, id))?.answer, undefined);
  assert.deepEqual(env.store.knowledge.list(owner, "正式草稿"), []);
});

test("a watcher uses a published note version, and a restored permission cannot reactivate a pending job", async (t) => {
  const env = await sandbox(t);
  const owner = randomUUID();
  const turn = await stageForeground(t, env.store, owner, "会员字段的合成规则", fixedResponses(
    call("knowledge_write", { action: "create", title: "授权依据", body: "版本一", sources: ["question"] }),
    fauxAssistantMessage("已发布个人知识。"),
  ));
  publishForeground(env.store, turn);
  const [note] = env.store.knowledge.list(owner, "授权依据");
  assert.ok(note);
  const { id } = await plan(t, env.store, owner, { topic: "关注版本修订", when: "knowledge_changed", noteId: note.id });
  assert.equal(env.store.learning.next(id), undefined);
  env.store.changeKnowledge(owner, note.id, { action: "correct", baseVersion: note.version, body: "版本二", reason: "修订依据" });
  const wake = env.store.learning.next(id);
  assert.equal(wake?.kind, "knowledge_changed");
  assert.equal(wake?.noteId, note.id);
  assert.equal(wake?.version, 2);
  env.store.changeKnowledge(owner, note.id, { action: "exclude", baseVersion: 2 });
  assert.equal(env.store.learning.get(id)?.status, "canceled");
  assert.equal(await env.store.learning.detail(owner, id), undefined);
  env.store.changeKnowledge(owner, note.id, { action: "include", baseVersion: 2 });
  assert.equal((await env.store.learning.detail(owner, id))?.status, "canceled");
  assert.equal(env.store.learning.reserve(id), undefined);
  assert.equal(env.store.learning.next(id), undefined);
});

test("authorization change cancels in-flight publication before an immediate include", async (t) => {
  const env = await sandbox(t);
  const owner = randomUUID();
  const turn = await stageForeground(t, env.store, owner, "获准共享的范围", fixedResponses(
    call("knowledge_write", { action: "create", title: "基础概念", body: "初始说明", sources: ["question"] }),
    fauxAssistantMessage("初始知识。"),
  ), "enterprise");
  publishForeground(env.store, turn);
  const [note] = env.store.knowledge.list(owner, "基础概念");
  const { id } = await plan(t, env.store, owner, { topic: "核实基础概念", when: "idle", sources: [note.id] }, "enterprise");
  env.store.learning.event("idle");
  const staged = await stageBackground(t, env.store, id, env.now, fixedResponses(fauxAssistantMessage("核实完成。")));
  env.store.changeKnowledge(owner, note.id, { action: "exclude", baseVersion: 1 });
  env.store.changeKnowledge(owner, note.id, { action: "include", baseVersion: 1 });
  assert.equal(env.store.learning.get(id)?.status, "canceling");
  assert.equal(env.store.publishLearning(staged.run, staged.position, staged.answer), false);
  env.store.finishLearning(staged.run, "canceled");
  assert.equal(env.store.learning.get(id)?.status, "canceled");
});

test("a background knowledge change does not awaken a watcher for that same note", async (t) => {
  const env = await sandbox(t);
  const owner = randomUUID(), colleague = randomUUID();
  const initial = await stageForeground(t, env.store, owner, "定义有据可查。", fixedResponses(
    call("knowledge_write", { action: "create", title: "观察知识版本", body: "初始内容", sources: ["question"] }),
    fauxAssistantMessage("记录已发布。"),
  ), "enterprise");
  publishForeground(env.store, initial);
  const [note] = env.store.knowledge.list(colleague, "观察知识版本");
  const watcher = await plan(t, env.store, colleague, {
    topic: "等待人工补充", when: "knowledge_changed", noteId: note.id,
  }, "enterprise");
  assert.equal(env.store.learning.control(colleague, watcher.id, "pause")?.status, "paused");
  const editor = await plan(t, env.store, owner, {
    topic: "修订现有知识", when: "idle", sources: [note.id],
  }, "enterprise");
  env.store.learning.event("idle");
  const updated = await stageBackground(t, env.store, editor.id, env.now, fixedResponses(
    call("knowledge_write", { action: "revise", id: note.id, baseVersion: 1, body: "后台修订", sources: [note.id] }),
    fauxAssistantMessage("返回研究结果。"),
  ));
  assert.equal(env.store.publishLearning(updated.run, updated.position, updated.answer), true);
  assert.equal(env.store.knowledge.detail(colleague, note.id).version, 2);
  env.store.learning.control(colleague, watcher.id, "resume");
  assert.equal(env.store.learning.next(watcher.id), undefined);
  env.store.changeKnowledge(colleague, note.id, { action: "correct", baseVersion: 2, body: "人工补充", reason: "核对日期" });
  assert.equal(env.store.learning.next(watcher.id)?.version, 3);
  assert.equal(env.store.learning.next(watcher.id)?.kind, "knowledge_changed");
});

test("a plan outside the new authorization scope never resumes when the original scope returns", async (t) => {
  const original = process.env.QUERYMIND_ACCESS_SCOPE;
  t.after(() => {
    if (original === undefined) delete process.env.QUERYMIND_ACCESS_SCOPE;
    else process.env.QUERYMIND_ACCESS_SCOPE = original;
  });
  process.env.QUERYMIND_ACCESS_SCOPE = "local-catalog-test-a";
  const env = await sandbox(t);
  const owner = randomUUID();
  const { id } = await plan(t, env.store, owner, { topic: "授权轮转前的待办", when: "idle" });
  process.env.QUERYMIND_ACCESS_SCOPE = "local-catalog-test-b";
  await env.restart();
  assert.equal(await env.store.learning.detail(owner, id), undefined);
  process.env.QUERYMIND_ACCESS_SCOPE = "local-catalog-test-a";
  await env.restart();
  env.store.learning.event("idle");
  assert.equal((await env.store.learning.detail(owner, id))?.status, "canceled");
  assert.equal(env.store.learning.reserve(id), undefined);
});

test("scope rotation prevents unpublished side effects from a finished Pi turn while preserving ordinary recovery", async (t) => {
  const originalScope = process.env.QUERYMIND_ACCESS_SCOPE;
  t.after(() => {
    if (originalScope === undefined) delete process.env.QUERYMIND_ACCESS_SCOPE;
    else process.env.QUERYMIND_ACCESS_SCOPE = originalScope;
  });
  process.env.QUERYMIND_ACCESS_SCOPE = "catalog-original-scope";
  const env = await sandbox(t);
  const owner = randomUUID();
  const planned = await stageForeground(t, env.store, owner, "原范围的知识引用", fixedResponses(
    call("knowledge_write", { action: "create", title: "不应补发的草稿", body: "待提交", sources: ["question"] }),
    call("learning_plan", { topic: "不应补发的学习安排", when: "idle", sources: ["question"] }),
    fauxAssistantMessage("应当受撤权保护的回执。"),
  ), "enterprise");
  const query = await stageForeground(t, env.store, owner, "执行未确认的范围", fixedResponses(
    call("learning_plan", { topic: "执行未确认的学习安排", when: "at", at: new Date(epoch + 1000).toISOString() }),
    fauxAssistantMessage("查询结果尚未发布。"),
  ));
  env.store.archive(query.run).recordQuery({ requestId: randomUUID(), settled: false, structured: false });
  const ordinary = await stageForeground(t, env.store, owner, "普通对话的真实问题", fixedResponses(fauxAssistantMessage("可恢复的普通答复。")));
  assert.equal(env.store.learning.settleForeground(), false);
  process.env.QUERYMIND_ACCESS_SCOPE = "catalog-rotated-scope";
  await env.restart();
  process.env.QUERYMIND_ACCESS_SCOPE = "catalog-original-scope";
  await env.restart();
  const denied = env.store.byId(owner, planned.run.id)!;
  assert.equal(denied.state, "interrupted");
  assert.equal(denied.code, "knowledge_unavailable");
  assert.equal(env.store.byId(owner, query.run.id)?.state, "execution_unconfirmed");
  assert.deepEqual(env.store.learning.citations(denied), []);
  assert.deepEqual(env.store.knowledge.list(owner, "不应补发的草稿"), []);
  assert.deepEqual(env.store.learning.list(owner), []);
  assert.equal(env.store.learning.settleForeground(), false);
  const snapshot = await env.store.snapshot(env.store.byId(owner, ordinary.run.id)!);
  assert.ok("published" in snapshot);
  assert.equal(snapshot.published.answer, ordinary.answer);
});

test("the single foreground idle opportunity survives recovery and is consumed even when no later plan needs it", async (t) => {
  const env = await sandbox(t);
  const owner = randomUUID();
  const completed = await stageForeground(t, env.store, owner, "普通规划原话", fixedResponses(
    call("learning_plan", { topic: "等待恢复后的空闲", when: "idle" }),
    fauxAssistantMessage("学习安排随答复恢复。"),
  ));
  assert.equal(env.store.learning.settleForeground(), false);
  await env.restart();
  const [{ id }] = env.store.learning.list(owner);
  assert.equal(env.store.byId(owner, completed.run.id)?.state, "published");
  assert.equal(env.store.learning.next(id), undefined);
  assert.equal(env.store.learning.settleForeground(), true);
  assert.equal(env.store.learning.settleForeground(), false);
  const event = env.store.learning.next(id);
  assert.ok(event?.eventId);
  await env.restart();
  assert.equal(env.store.learning.settleForeground(), false);
  assert.deepEqual(env.store.learning.next(id), event);
});

test("a delegated version does not send the older revision rationale or broaden its dependencies", async (t) => {
  const env = await sandbox(t);
  const owner = randomUUID(), peer = randomUUID();
  async function note(title: string, body: string) {
    const staged = await stageForeground(t, env.store, owner, title, fixedResponses(
      call("knowledge_write", { action: "create", title, body, sources: ["question"] }),
      fauxAssistantMessage("知识已发布。"),
    ), "enterprise");
    publishForeground(env.store, staged);
    return env.store.knowledge.list(peer, title)[0].id;
  }
  const primary = await note("独立版本的研究对象", "固定正文");
  const dependency = await note("另有权限的依据", "独立资料");
  const revisionReason = "另有权限的历史说明 175704";
  const adjusted = await stageForeground(t, env.store, owner, "说明来自另一现行版本", fixedResponses(
    call("knowledge_write", { action: "revise", id: primary, baseVersion: 1, body: "带依赖的正文", reason: revisionReason, sources: [dependency] }),
    fauxAssistantMessage("第二版记录。"),
  ), "enterprise");
  publishForeground(env.store, adjusted);
  env.store.changeKnowledge(owner, primary, { action: "rollback", baseVersion: 2, version: 1 });
  const task = await plan(t, env.store, owner, { topic: "复用回退后的版本", when: "idle", sources: [primary] }, "enterprise");
  assert.equal(env.store.learning.settleForeground(), true);
  const staged = await stageBackground(t, env.store, task.id, env.now, fixedResponses(
    call("memory_read", { ref: primary, read: { mode: "full" } }),
    (messages) => {
      const body = toolResult(messages, "memory_read");
      assert.match(body, /固定正文/);
      assert.match(body, /"versions":\[\{"version":3/);
      assert.doesNotMatch(body, /另有权限的历史说明/);
      return call("knowledge_write", { action: "create", title: "版本复用产物", body: "来自固定正文", sources: [primary] });
    },
    fauxAssistantMessage("整理固定版本。"),
  ));
  assert.equal(env.store.publishLearning(staged.run, staged.position, staged.answer), true);
  env.store.changeKnowledge(owner, dependency, { action: "withdraw", baseVersion: 1 });
  assert.equal(env.store.knowledge.list(peer, "版本复用产物").length, 1);
  const original = await env.store.learning.source(owner, task.id, 1);
  assert.ok(original);
  assert.doesNotMatch(original, /另有权限的历史说明/);
});

test("grouped history counts only original text covered by the delivered range and search projection", async (t) => {
  const env = await sandbox(t);
  const owner = randomUUID();
  const fixture = fixtureAgent.respond;
  const first = await stageForeground(t, env.store, owner, '提法甲含有 "反斜线\\关键字🔑"', (messages) => {
    const last = messages.at(-1);
    if (last?.role === "user") return call("schema_describe", { tables: ["facts"] });
    if (last?.role === "toolResult" && last.toolName === "render_openui") return fauxAssistantMessage([]);
    return fixture(normalizeContext({ messages: [...messages] }));
  });
  const earlier = publishForeground(env.store, first);
  const chartOnly = await env.store.snapshot(earlier);
  assert.ok("published" in chartOnly);
  assert.equal(chartOnly.published.answer, "");
  assert.ok(chartOnly.published.openui);
  const firstRef = earlier.id + "/user";
  const emptyRef = earlier.id + "/assistant";
  const cases = [
    { read: { mode: "full" }, flags: [true, true] },
    { read: { mode: "search", query: "反斜线" }, flags: [true, false] },
    { read: { mode: "range", start: 0, end: `[user ${firstRef}]\n`.length }, flags: [false, false] },
    { read: { mode: "info" }, flags: [false, false] },
    { read: { mode: "search", query: "没有这段正文" }, flags: [false, false] },
  ] as const;
  for (const entry of cases) {
    const foreground = await stageForeground(t, env.store, owner, "提法乙单独出现", fixedResponses(
      call("learning_plan", { topic: "按需对照原话", when: "idle", sources: [firstRef, emptyRef, "question"] }),
      fauxAssistantMessage("留待学习。"),
    ), undefined, earlier);
    const published = publishForeground(env.store, foreground);
    const [task] = env.store.learning.citations(published);
    assert.ok(task);
    assert.equal(env.store.learning.settleForeground(), true);
    const staged = await stageBackground(t, env.store, task.id, env.now, fixedResponses(
      call("memory_read", { history: true, read: entry.read }),
      (messages) => {
        const receipt = toolResult(messages, "memory_read");
        assert.equal(receipt.includes("反斜线"), entry.flags[0]);
        assert.equal(receipt.includes("提法乙单独出现"), entry.flags[1]);
        if (entry.read.mode === "full") assert.ok(receipt.includes(`[assistant ${emptyRef}]`));
        return fauxAssistantMessage("完成查阅。");
      },
    ));
    assert.equal(env.store.publishLearning(staged.run, staged.position, staged.answer), true);
    const detail = await env.store.learning.detail(owner, task.id);
    assert.deepEqual(detail?.evidence.map(({ consulted }) => consulted), [entry.flags[0], false, entry.flags[1]], entry.read.mode);
  }
});

test("a background note or plan distinguishes an authorized search receipt from a citable original", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "querymind-learning-repo-"));
  const original = process.env.QUERYMIND_REPO_ROOT;
  process.env.QUERYMIND_REPO_ROOT = repo;
  t.after(async () => {
    if (original === undefined) delete process.env.QUERYMIND_REPO_ROOT;
    else process.env.QUERYMIND_REPO_ROOT = original;
    await rm(repo, { recursive: true, force: true });
  });
  await writeFile(join(repo, "guide.md"), "复核规则 exampleUsage\n业务说明只保留确证原件。\n");
  const env = await sandbox(t);
  const owner = randomUUID(), other = randomUUID();
  const explanation = "用于识别具体来源下标";
  const readRef = (messages: TranscriptContext["messages"], tool: string) => {
    const receipt = toolResult(messages, tool);
    const ref = JSON.parse(receipt.split("\n\n")[0]).ref;
    assert.equal(typeof ref, "string");
    return String(ref);
  };
  let otherSearch = "";
  const unshared = await stageForeground(t, env.store, other, "另一人的资料查询", fixedResponses(
    call("repo_search", { query: "复核规则" }),
    (messages) => {
      otherSearch = readRef(messages, "repo_search");
      return fauxAssistantMessage("仅当前会话查看此搜索。");
    },
  ));
  publishForeground(env.store, unshared);
  const task = await plan(t, env.store, owner, { topic: "确认复核规则的原件", when: "idle" });
  assert.ok(env.store.learning.settleForeground());
  let directory = "", originalRef = "", wrongUnknown = "", wrongPlanUnknown = "";
  const diagnostics: Array<{ code: string; message: string }> = [];
  const missing = randomUUID();
  const staged = await stageBackground(t, env.store, task.id, env.now, fixedResponses(
    call("repo_search", { query: "复核规则" }),
    (messages) => {
      directory = readRef(messages, "repo_search");
      return call("repo_read", { path: "guide.md" });
    },
    (messages) => {
      originalRef = readRef(messages, "repo_read");
      return call("knowledge_write", { action: "create", title: "拟维护的知识", body: explanation,
        sources: [originalRef, originalRef, originalRef, directory] });
    },
    (messages) => {
      diagnostics.push(JSON.parse(toolResult(messages, "knowledge_write")));
      return call("repo_trace", { symbol: "exampleUsage" });
    },
    (messages) => call("learning_plan", {
      topic: "安排二次复核", when: "idle", sources: [readRef(messages, "repo_trace"), originalRef],
    }),
    (messages) => {
      diagnostics.push(JSON.parse(toolResult(messages, "learning_plan")));
      return call("knowledge_write", { action: "create", title: "拟维护的知识", body: explanation, sources: [missing] });
    },
    (messages) => {
      wrongUnknown = toolResult(messages, "knowledge_write");
      assert.equal(JSON.parse(wrongUnknown).code, "knowledge_unavailable");
      return call("knowledge_write", { action: "create", title: "拟维护的知识", body: explanation, sources: [otherSearch] });
    },
    (messages) => {
      assert.equal(toolResult(messages, "knowledge_write"), wrongUnknown);
      assert.ok(!wrongUnknown.includes(otherSearch) && !wrongUnknown.includes(missing));
      return call("learning_plan", { topic: "未找到材料", when: "idle", sources: [missing] });
    },
    (messages) => {
      wrongPlanUnknown = toolResult(messages, "learning_plan");
      assert.equal(JSON.parse(wrongPlanUnknown).code, "knowledge_unavailable");
      return call("learning_plan", { topic: "无权查看材料", when: "idle", sources: [otherSearch] });
    },
    (messages) => {
      assert.equal(toolResult(messages, "learning_plan"), wrongPlanUnknown);
      assert.ok(!wrongPlanUnknown.includes(otherSearch) && !wrongPlanUnknown.includes(missing));
      return call("knowledge_write", { action: "create", title: "维护的知识", body: explanation, sources: [originalRef] });
    },
    (messages) => {
      assert.match(toolResult(messages, "knowledge_write"), /"action":"create"/);
      return call("learning_plan", { topic: "合规安排", when: "idle", sources: [originalRef] });
    },
    (messages) => {
      assert.equal(JSON.parse(toolResult(messages, "learning_plan")).ok, true);
      return fauxAssistantMessage("核对一份原件。");
    },
  ));
  assert.deepEqual(diagnostics.map(({ code }) => code), ["knowledge_invalid", "knowledge_invalid"]);
  assert.match(diagnostics[0].message, /sources\[3\].*repo_search.*repo_read.*ref/);
  assert.doesNotMatch(diagnostics[0].message, /guide\.md|复核规则/);
  assert.match(diagnostics[1].message, /sources\[0\].*repo_trace.*repo_read.*ref/);
  assert.ok(env.store.publishLearning(staged.run, staged.position, staged.answer));
  const [note] = env.store.knowledge.list(owner, "维护的知识");
  assert.ok(note);
  assert.match(await env.store.knowledge.source({ owner }, note.id, 1, 1), /业务说明只保留确证原件/);
  assert.equal(env.store.knowledge.list(owner, "拟维护的知识").length, 0);
  assert.equal((await env.store.learning.detail(owner, task.id))?.followUps[0]?.topic, "合规安排");
});
