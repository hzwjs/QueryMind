import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LearningItem } from "../server/learningTypes.ts";
import { Conversation } from "../src/client/Conversation.tsx";
import { KnowledgeWorkspace } from "../src/client/KnowledgeWorkspace.tsx";
import { learningActions, learningKnowledgeNotice, learningStatusLabel, observeLearningDetail } from "../src/client/LearningRecords.tsx";
import { createLearningClient, LearningRequestError } from "../src/client/learningApi.ts";
import { createQueryController, learningCitations } from "../src/client/queryState.ts";

test("learning claims are read from published citations and survive recovery and follow-up", async () => {
  const initialRef = randomUUID();
  const historicalRef = randomUUID();
  const run = { runId: randomUUID(), accessToken: randomUUID() };
  const initial = { id: randomUUID(), topic: "已有安排" };
  const historical = { id: randomUUID(), topic: "已保存的旧安排" };
  const updated = { id: randomUUID(), topic: "追问生成的安排" };
  const stream: Pick<EventSource, "onmessage" | "onerror" | "close"> = {
    onmessage: null, onerror: null, close() {},
  };
  const controller = createQueryController({
    recovery: {
      initial: { ref: initialRef }, newRef: randomUUID, begin() {}, forgetRef() {},
      async fetch() {
        return Response.json({
          run, hasParent: true, question: "已恢复的问题", startedAt: 2, waitMs: 10,
          previous: [{
            ref: historicalRef, hasParent: false, startedAt: 1, waitMs: 1,
            transcript: { question: "旧问题", answer: "旧回答", evidence: [], learning: [historical] },
          }],
          published: { question: "已恢复的问题", answer: "已恢复的回答", evidence: [], learning: [initial] },
        });
      },
    },
    post: async () => Response.json(run, { status: 202 }),
    openEvents: () => stream,
  });
  controller.restore();
  await setImmediate();
  assert.deepEqual(controller.getSnapshot().learning, [initial]);
  assert.deepEqual(controller.getSnapshot().previous[0]?.learning, [historical]);
  controller.submit("继续核对", "followup");
  await setImmediate();
  assert.deepEqual(controller.getSnapshot().previous[1]?.learning, [initial]);
  assert.equal(controller.getSnapshot().learning, undefined);
  function emit(id: number, type: string, data: object) {
    stream.onmessage?.call(stream as EventSource, new MessageEvent("message", { data: JSON.stringify({ id, type, data }) }));
  }
  emit(1, "tool.started", { tool: "learning_plan" });
  assert.equal(controller.getSnapshot().progress, undefined);
  emit(2, "tool.result", { tool: "learning_plan", result: { ok: true } });
  assert.equal(controller.getSnapshot().learning, undefined);
  emit(3, "run.completed", { answer: "答复", learning: [updated, { id: "bad", topic: "不可用" }] });
  assert.deepEqual(controller.getSnapshot().learning, [updated]);
  assert.deepEqual(learningCitations([updated, { ...updated, topic: "重复" }, { id: randomUUID(), topic: "  " }]), [updated]);

  const markup = renderToStaticMarkup(createElement(Conversation, {
    state: controller.getSnapshot(), enterprise: true, onEdit() {}, onStop() {}, onRetry() {},
    onReconnect() {}, onLeave() {}, onQuote() {}, onLearning() {},
  }));
  assert.match(markup, /学习安排 · 已保存的旧安排/);
  assert.match(markup, /学习安排 · 已有安排/);
  assert.match(markup, /学习安排 · 追问生成的安排/);
  assert.match(markup, /本轮没有可查看的企业知识变更/);
  assert.doesNotMatch(markup, /不可用/);
});

test("a plain answer cannot create a learning link", () => {
  const client = createQueryController({ post: fetch, openEvents() { throw new Error("unexpected stream"); } });
  const markup = renderToStaticMarkup(createElement(Conversation, {
    state: { ...client.getSnapshot(), phase: "completed", answer: "稍后会学习" },
    onEdit() {}, onStop() {}, onRetry() {}, onReconnect() {}, onLeave() {}, onQuote() {}, onLearning() {},
  }));
  assert.match(markup, /稍后会学习/);
  assert.doesNotMatch(markup, /aria-label="学习安排"/);
});

test("learning records share the workspace and have a direct detail entry", () => {
  const props = { onClose() {}, onEnterprise() {}, onChanged() {} };
  const directory = renderToStaticMarkup(createElement(KnowledgeWorkspace, props));
  assert.match(directory, /学习记录/);
  assert.match(directory, /aria-label="知识目录"/);
  const detail = renderToStaticMarkup(createElement(KnowledgeWorkspace, { ...props, learningId: randomUUID() }));
  assert.match(detail, /aria-label="学习详情"/);
  assert.match(detail, /返回学习记录/);
  assert.doesNotMatch(detail, /aria-label="知识目录"/);
});

test("active and terminal learning states expose only valid controls and preserve server semantics", () => {
  assert.deepEqual(learningStatusLabel({ status: "stop_unconfirmed" }), ["取消未确认", "warning"]);
  assert.deepEqual(learningStatusLabel({ status: "running", yielding: true }), ["让出前台资源", "warning"]);
  assert.deepEqual(learningStatusLabel({ status: "paused", yielding: true }), ["已暂停", "warning"]);
  assert.deepEqual(learningStatusLabel({ status: "unexpected" as "waiting" }), ["状态未知", "neutral"]);
  assert.deepEqual(learningActions({ status: "waiting" }), ["pause", "cancel"]);
  assert.deepEqual(learningActions({ status: "waiting", requiresOpportunity: true }), ["pause", "resume", "cancel"]);
  assert.deepEqual(learningActions({ status: "pausing" }), ["resume", "cancel"]);
  for (const status of ["canceling", "canceled", "stop_unconfirmed", "failed", "interrupted", "skipped", "rescheduled", "completed"] as const) {
    assert.deepEqual(learningActions({ status }), []);
  }
});

test("learning details keep observing until both the record and its visible follow-ups are terminal", () => {
  const child: LearningItem = {
    id: randomUUID(), topic: "复核后续资料", scope: "enterprise", when: "knowledge_changed",
    status: "waiting", createdAt: 1, updatedAt: 1,
  };
  for (const status of ["waiting", "running", "pausing", "paused", "canceling"] as const) {
    assert.equal(observeLearningDetail({ status, followUps: [] }), true);
    assert.equal(observeLearningDetail({ status: "rescheduled", followUps: [{ ...child, status }] }), true);
  }
  assert.equal(observeLearningDetail({ status: "completed", followUps: [] }), false);
  assert.equal(observeLearningDetail({
    status: "rescheduled", followUps: [{ ...child, status: "completed" }, { ...child, status: "skipped" }],
  }), false);
});

test("the learning result distinguishes conclusion and read-only citations from visible knowledge changes", () => {
  const record = { scope: "enterprise" as const, status: "completed" as const, knowledge: [] };
  const citation = { id: randomUUID(), version: 1, title: "统计口径", scope: "personal" as const };
  assert.equal(learningKnowledgeNotice(record), "本次研究没有可查看的企业知识变更。");
  assert.equal(learningKnowledgeNotice({ ...record, scope: "personal", knowledge: [{ ...citation, action: "read" }] }),
    "本次研究没有可查看的个人知识变更。");
  assert.equal(learningKnowledgeNotice({ ...record, status: "rescheduled" }), "本次研究没有可查看的企业知识变更。");
  assert.equal(learningKnowledgeNotice({ ...record, status: "skipped", answer: "已核对，无需整理" }),
    "本次研究没有可查看的企业知识变更。");
  assert.equal(learningKnowledgeNotice({ ...record, status: "skipped" }), undefined);
  for (const action of ["create", "revise", "withdraw", "rollback"] as const) {
    assert.equal(learningKnowledgeNotice({ ...record, knowledge: [{ ...citation, action }] }), undefined);
  }
  for (const status of ["waiting", "running", "pausing", "paused", "canceling", "canceled", "failed", "interrupted", "stop_unconfirmed"] as const) {
    assert.equal(learningKnowledgeNotice({ ...record, status }), undefined);
  }
});

test("learning reads and explicit controls use same-origin requests and enforce path constraints", async () => {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const record = randomUUID();
  const controller = new AbortController();
  const client = createLearningClient(async (input, init) => {
    calls.push({ path: String(input), init });
    if (String(input).endsWith("/sources/1")) return Response.json({ text: "被保护的原件" }, { status: 404 });
    if (init?.method === "POST") return Response.json({ id: record, status: "pausing" });
    return Response.json({ items: [] });
  });
  await client.list(controller.signal);
  await client.detail(record, controller.signal);
  await assert.rejects(client.source(record, 1), (reason) => reason instanceof LearningRequestError &&
    reason.status === 404 && !reason.message.includes("被保护的原件"));
  assert.equal((await client.control(record, "pause")).status, "pausing");
  assert.throws(() => client.detail("../../unauthorized"), LearningRequestError);
  assert.throws(() => client.source(record, 0), LearningRequestError);
  assert.deepEqual(calls.map(({ path }) => path), [
    "/api/mvp/learning", "/api/mvp/learning/" + record, "/api/mvp/learning/" + record + "/sources/1",
    "/api/mvp/learning/" + record,
  ]);
  assert.ok(calls.every(({ init }) => init?.credentials === "same-origin" && init.cache === "no-store"));
  assert.deepEqual(calls.slice(0, 3).map(({ init }) => init?.method), [undefined, undefined, undefined]);
  assert.equal(calls[3].init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[3].init?.body)), { action: "pause" });
});
