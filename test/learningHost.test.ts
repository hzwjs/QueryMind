import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createProvider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools, normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { guardProviderRequestBytes } from "../server/agentRead.ts";
import { createApp } from "../server/app.ts";
import type { LearningPlanInput } from "../server/learningContract.ts";
import type { LearningDetail, LearningItem } from "../server/learningTypes.ts";
import type { LearningHost } from "../server/learningHost.ts";
import { PiRunner } from "../server/piRunner.ts";
import { inspectPiLearningRun } from "../server/piStorage.ts";
import type { RecoverySnapshot, RunReference } from "../server/runRecovery.ts";
import type { MvpEvent } from "../server/types.ts";

function useTool(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function authorizePlan(plan: LearningPlanInput) {
  return useTool("learning_plan", plan);
}

function userLine(messages: readonly Message[]) {
  const entry = messages.find(({ role }) => role === "user");
  return entry?.role === "user" ? entry.content : undefined;
}

function toolOutput(messages: readonly Message[], name: string) {
  const last = messages.at(-1);
  assert.equal(last?.role, "toolResult");
  assert.equal(last.toolName, name);
  return last.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
}

function ownFixture(t: TestContext, respond: typeof fixtureAgent.respond) {
  t.mock.method(fixtureAgent, "respond", respond);
}

async function soon<T>(get: () => Promise<T> | T, check: (value: Awaited<T>) => boolean, message: string): Promise<Awaited<T>> {
  const until = Date.now() + 6_000;
  for (;;) {
    const value = await get();
    if (check(value)) return value;
    if (Date.now() >= until) assert.fail(message + " " + JSON.stringify(value));
    await delay(12);
  }
}

async function setup(t: TestContext) {
  const state = await mkdtemp(join(tmpdir(), "querymind-learning-host-"));
  let port = 0;
  let clock = Date.now();
  let app: ReturnType<typeof createApp>;
  let close = async () => {};
  async function restart() {
    await close();
    app = createApp(() => clock, join(state, "no-static-site"), state);
    const listener = app.listen(port, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    assert.ok(address && typeof address === "object");
    port = address.port;
    close = async () => {
      app.locals.learning.close();
      const closing = once(listener, "close");
      listener.close();
      listener.closeAllConnections();
      await closing;
      app.locals.conversations.close();
    };
    await app.locals.conversations.ready;
  }
  t.after(async () => {
    await close();
    await rm(state, { recursive: true, force: true });
  });
  await restart();

  async function member() {
    let cookie = "";
    const request = (path: string, input?: unknown, site = "same-origin") => fetch(`http://127.0.0.1:${port}/api/mvp/${path}`, {
      headers: { cookie, "sec-fetch-site": site, "content-type": "application/json", connection: "close" },
      method: input === undefined ? "GET" : "POST",
      body: input === undefined ? undefined : JSON.stringify(input),
      signal: AbortSignal.timeout(7_000),
    });
    const session = await request("sessions");
    assert.equal(session.status, 200);
    cookie = session.headers.get("set-cookie")!.split(";")[0];
    const submit = async (question: string, mode?: "enterprise") => {
      const ref = randomUUID();
      const response = await request("turns", { question, mode, recoveryRef: ref });
      assert.equal(response.status, 202);
      const run: RunReference = await response.json();
      return { ref, run };
    };
    const events = async ({ run }: Awaited<ReturnType<typeof submit>>) => {
      const response = await request(`runs/${run.runId}/events?accessToken=${encodeURIComponent(run.accessToken)}`);
      assert.equal(response.status, 200);
      return [...(await response.text()).matchAll(/^id: \d+\ndata: (.+)$/gm)].map(([, data]) => JSON.parse(data) as MvpEvent);
    };
    const completed = async (question: string, mode?: "enterprise") => {
      const turn = await submit(question, mode);
      const stream = await events(turn);
      assert.equal(stream.at(-1)?.type, "run.completed", JSON.stringify(stream.at(-1)));
      return { turn, data: stream.at(-1)!.data };
    };
    const list = async () => {
      const response = await request("learning");
      assert.equal(response.status, 200);
      return (await response.json() as { items: LearningItem[] }).items;
    };
    const detail = async (id: string) => {
      const response = await request("learning/" + id);
      assert.equal(response.status, 200);
      return await response.json() as LearningDetail;
    };
    const control = async (id: string, action: "pause" | "resume" | "cancel") => {
      const response = await request("learning/" + id, { action });
      assert.equal(response.status, 200);
      return await response.json() as LearningItem;
    };
    return { request, submit, events, completed, list, detail, control };
  }
  return {
    member, restart, now: () => clock, advance: (to: number) => { clock = to; app.locals.learning.kick(); },
    changeClock: (to: number) => { clock = to; },
    learning: () => app.locals.learning as LearningHost,
    store: () => app.locals.conversations as import("../server/conversationStore.ts").ConversationStore,
  };
}

function savedPlan(data: Record<string, unknown>) {
  const plans = data.learning as Array<{ id: string; topic: string }>;
  assert.equal(plans.length, 1);
  return plans[0].id;
}

function learnedName(messages: TranscriptContext["messages"]) {
  return messages.at(-1)?.role === "toolResult" ? (messages.at(-1) as Extract<Message, { role: "toolResult" }>).toolName : undefined;
}

test("a published Agent plan wakes a separate Pi conversation and exposes only authorized knowledge and its original source", async (t) => {
  const host = await setup(t);
  const owner = await host.member();
  const colleague = await host.member();
  const planTopic = "核对结算时点";
  const question = "记录以签收次日为准，可用于团队待查的结算定义。";
  const learned = "提交账单使用签收次日";
  let approvedSource = "";
  let researchCalls = 0;
  ownFixture(t, async ({ messages }) => {
    const user = userLine(messages);
    if (user === question) {
      if (learnedName(messages)) return fauxAssistantMessage("已保存一项待研究的问题。");
      const tools = getCurrentTools(messages);
      const fields = (name: string) => {
        const schema = tools.find((tool) => tool.name === name)?.parameters as {
          properties?: Record<string, { description?: string }>;
        } | undefined;
        return schema?.properties;
      };
      for (const name of ["knowledge_write", "learning_plan"]) {
        const sources = fields(name)?.sources?.description ?? "";
        assert.match(sources, /repo_read 的 ref/);
        assert.match(sources, /repo_search 和 repo_trace[^。]*不能作为原件/);
        assert.match(sources, /schema_describe 的 ref/);
        assert.match(sources, /question/);
      }
      const body = fields("knowledge_write")?.body?.description ?? "";
      assert.match(body, /跨会话复用/);
      assert.match(body, /含义与量纲/);
      assert.match(body, /回答和所引原件不会并入正文/);
      return authorizePlan({ topic: planTopic, when: "idle", sources: ["question"] });
    }
    if (user === "读取团队定义") {
      if (!learnedName(messages)) return useTool("knowledge_search", { query: learned });
      assert.match(toolOutput(messages, "knowledge_search"), new RegExp(learned));
      return fauxAssistantMessage(learned);
    }
    assert.equal(user, undefined);
    assert.ok(!getCurrentTools(messages).some(({ name }) => ["execute_sql", "memory_search"].includes(name)));
    researchCalls++;
    switch (learnedName(messages)) {
      case "learning_plan": {
        const continuation = messages.filter(({ role }) => role !== "system");
        assert.equal(continuation.length, 2);
        assert.equal(continuation[0].role, "assistant");
        assert.deepEqual(continuation[0].content.map(({ type }) => type), ["toolCall"]);
        assert.deepEqual((continuation[0].content[0] as { arguments: object }).arguments,
          { topic: planTopic, when: "idle", sources: ["question"] });
        assert.equal(JSON.parse(toolOutput(messages, "learning_plan")).wake.kind, "idle");
        return useTool("memory_read", {});
      }
      case "memory_read": {
        const text = toolOutput(messages, "memory_read");
        if (!approvedSource) {
          const source = text.match(/"(?:ref|id)":"([^"]+\/user)"/)?.[1];
          assert.ok(source);
          approvedSource = source;
          return useTool("memory_read", { ref: source });
        }
        assert.ok(text.includes(question));
        return useTool("knowledge_write", { action: "create", title: learned, body: learned, sources: [approvedSource] });
      }
      case "knowledge_write":
        assert.match(toolOutput(messages, "knowledge_write"), /"ok":true/);
        return fauxAssistantMessage("已整理结算定义。");
      default: throw new Error("未知的研究回执。");
    }
  });

  const { turn, data } = await owner.completed(question, "enterprise");
  const id = savedPlan(data);
  await soon(() => owner.detail(id), (item) => item.status === "completed", "没有发表后台研究");
  const detail = await owner.detail(id);
  assert.equal(detail.answer, "已整理结算定义。");
  assert.equal(detail.scope, "enterprise");
  assert.equal(detail.knowledge.length, 1);
  assert.equal(detail.knowledge[0].title, learned);
  assert.equal(researchCalls, 4);
  assert.equal((await colleague.request("learning/" + id)).status, 404);
  assert.equal((await colleague.request("learning/" + id, { action: "cancel" })).status, 404);
  assert.equal((await owner.request("learning/" + id, { action: "cancel" }, "cross-site")).status, 404);
  assert.equal((await colleague.request("learning/" + id + "/sources/1")).status, 404);
  assert.ok(detail.evidence.some(({ kind }) => kind === "question"));
  const evidence = detail.evidence.find(({ kind }) => kind === "question")!;
  const source = await owner.request("learning/" + id + "/sources/" + evidence.index);
  assert.equal(source.status, 200);
  assert.deepEqual(await source.json(), { text: question });
  const internal = host.store().learning.get(id)!.run!;
  const sessions = await (await owner.request("sessions")).json() as { sessions: { ref: string }[] };
  assert.deepEqual(sessions.sessions.map(({ ref }) => ref), [turn.ref]);
  assert.equal((await owner.request("recovery/" + internal.ref)).status, 404);
  await host.restart();
  const recovered = await (await owner.request("recovery/" + turn.ref)).json() as RecoverySnapshot;
  assert.ok("published" in recovered);
  assert.equal(recovered.published.learning?.[0].id, id);
  assert.equal((await owner.detail(id)).status, "completed");
  assert.equal((await colleague.completed("读取团队定义")).data.answer, learned);
  assert.equal(researchCalls, 4);
});

test("an active study yields to a foreground question, pauses, resumes, and confirms cancellation without publishing", async (t) => {
  const host = await setup(t);
  const owner = await host.member();
  const enterStudy = Promise.withResolvers<void>(), finishModel = Promise.withResolvers<void>();
  const enterForeground = Promise.withResolvers<void>(), finishForeground = Promise.withResolvers<void>();
  const enterSecondStudy = Promise.withResolvers<void>();
  let followUpModelRequests = 0;
  ownFixture(t, async ({ messages }, signal) => {
    const user = userLine(messages);
    if (user === "保留一个研究问题") {
      return learnedName(messages) ? fauxAssistantMessage("等待空闲。") : authorizePlan({
        topic: "核实批次时间", when: "idle", sources: ["question"],
      });
    }
    if (user === "个人问题") {
      enterForeground.resolve();
      await finishForeground.promise;
      return fauxAssistantMessage("本轮完成。");
    }
    if (learnedName(messages) === "learning_plan") {
      enterStudy.resolve();
      await finishModel.promise;
      return useTool("memory_read", {});
    }
    assert.equal(user, undefined);
    followUpModelRequests++;
    enterSecondStudy.resolve();
    await new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return fauxAssistantMessage("迟到结论。");
  });
  const { data } = await owner.completed("保留一个研究问题");
  const id = savedPlan(data);
  await enterStudy.promise;
  const foreground = await owner.submit("个人问题");
  await enterForeground.promise;
  finishModel.resolve();
  await soon(() => owner.detail(id), (item) => item.yielding === true, "后台没有让行");
  assert.equal(followUpModelRequests, 0);
  assert.equal((await owner.control(id, "pause")).status, "pausing");
  await soon(() => owner.detail(id), (item) => item.status === "paused", "后台未确认暂停");
  finishForeground.resolve();
  assert.equal((await owner.events(foreground)).at(-1)?.type, "run.completed");
  assert.equal((await owner.detail(id)).status, "paused");
  assert.equal(followUpModelRequests, 0);
  assert.equal((await owner.control(id, "resume")).status, "running");
  await enterSecondStudy.promise;
  assert.equal((await owner.control(id, "cancel")).status, "canceling");
  await soon(() => owner.detail(id), (item) => item.status === "canceled", "未得到后台终止回执");
  assert.equal((await owner.detail(id)).answer, undefined);
  assert.equal((await owner.detail(id)).knowledge.length, 0);
  assert.equal(followUpModelRequests, 1);
});

test("timed research preserves an Agent reschedule and waits for a new opportunity before the next model call", async (t) => {
  const host = await setup(t);
  const owner = await host.member();
  const first = host.now() + 90_000;
  const next = first + 90_000;
  let researchWakes = 0;
  ownFixture(t, async ({ messages }) => {
    const user = userLine(messages);
    if (user === "请从这次定义中选择适合研究的时刻" && !learnedName(messages)) {
      return authorizePlan({ topic: "确定统计周期", when: "at", at: new Date(first).toISOString(), sources: ["question"] });
    }
    if (user) return fauxAssistantMessage("前台回答完成。");
    if (learnedName(messages) === "learning_plan") {
      const result = JSON.parse(toolOutput(messages, "learning_plan"));
      if (result.wake) {
        assert.equal(result.wake.kind, "time");
        researchWakes++;
        if (researchWakes === 1) return authorizePlan({
          topic: "复核统计周期的执行变化", when: "at", at: new Date(next).toISOString(), reason: "等待第二期资料",
        });
      } else {
        assert.equal(result.ok, true);
      }
      return fauxAssistantMessage("本轮研究完成。");
    }
    throw new Error("未知的研究回执。");
  });
  const id = savedPlan((await owner.completed("请从这次定义中选择适合研究的时刻")).data);
  await soon(() => host.store().learning.get(id)?.run, Boolean, "没有保留独立的 Pi 等待位置");
  const parked = host.store().learning.get(id)!.run!;
  await soon(() => inspectPiLearningRun(host.store().file(parked), parked.id), (info) => info?.state === "waiting",
    "Pi 没有进入原生等待");
  await host.restart();
  assert.equal(researchWakes, 0);
  host.advance(first);
  const item = await soon(() => owner.detail(id), (detail) => detail.status === "rescheduled", "Agent 的下一次安排没有发布");
  assert.equal(item.followUps.length, 1);
  const followUp = item.followUps[0];
  assert.equal(followUp.requiresOpportunity, true);
  assert.equal(followUp.at, next);
  host.advance(next);
  await owner.list();
  assert.equal((await owner.detail(followUp.id)).status, "waiting");
  assert.equal(researchWakes, 1);
  await owner.completed("前台产生一次新的使用机会");
  await soon(() => owner.detail(followUp.id), (detail) => detail.status === "completed", "没有从上一个后台 Pi 调用恢复");
  assert.equal(researchWakes, 2);
});

test("the host wakes a plan that becomes due while its scan is handling Pi's waiting tasks", async (t) => {
  const host = await setup(t);
  const owner = await host.member();
  const at = host.now() + 90;
  const learning = host.store().learning;
  let moved = false;
  let delivered = 0;
  const next = learning.next.bind(learning);
  t.mock.method(learning, "next", (id: string) => {
    const first = next(id);
    if (!moved && !first && learning.get(id)?.trigger.at === at) {
      // The deadline crosses after the first eligibility check, with no new
      // browser request, knowledge version, or other event to kick the host.
      moved = true;
      host.changeClock(at);
    }
    return first;
  });
  ownFixture(t, async ({ messages }) => {
    if (userLine(messages)) return learnedName(messages) ? fauxAssistantMessage("已登记。") :
      authorizePlan({ topic: "核对月初归档", when: "at", at: new Date(at).toISOString() });
    delivered++;
    assert.equal(JSON.parse(toolOutput(messages, "learning_plan")).wake.at, at);
    return fauxAssistantMessage("已核对归档。");
  });
  const id = savedPlan((await owner.completed("需要查验归档。")).data);
  await soon(() => owner.detail(id), (detail) => detail.status === "completed", "跨过计时检查的任务没有唤醒");
  assert.equal(moved, true);
  assert.equal(delivered, 1);
});

test("cancel before the research runner binds aborts the parked Pi task and sends no model request", async (t) => {
  const host = await setup(t);
  const owner = await host.member();
  const learning = host.store().learning;
  const original = learning.getRun.bind(learning);
  let canceledAtOrigin = false;
  let requests = 0;
  t.mock.method(learning, "getRun", (user: string, runId: string) => {
    const task = learning.pending().find((entry) => entry.originRunId === runId && entry.status === "running");
    if (task && !canceledAtOrigin) {
      canceledAtOrigin = true;
      assert.equal(host.learning().control(user, task.id, "cancel")?.status, "canceling");
    }
    return original(user, runId);
  });
  ownFixture(t, async ({ messages }) => {
    if (userLine(messages)) return learnedName(messages) ? fauxAssistantMessage("已安排。") :
      authorizePlan({ topic: "作废项的核对", when: "idle" });
    requests++;
    return fauxAssistantMessage("查阅完成。");
  });
  const id = savedPlan((await owner.completed("核对一个闲时问题。")).data);
  await soon(() => owner.detail(id), (detail) => detail.status === "canceled", "未得到原生取消确认");
  assert.equal(canceledAtOrigin, true);
  assert.equal(requests, 0);
  const run = learning.get(id)!.run!;
  assert.equal((await inspectPiLearningRun(host.store().file(run), run.id))?.state, "aborted");
});

test("a completed but unpublished research draft stays paused through restart and resumes from the same Pi answer", async (t) => {
  const host = await setup(t);
  const owner = await host.member();
  const enterFinalModel = Promise.withResolvers<void>(), releaseFinal = Promise.withResolvers<void>();
  let researchCalls = 0;
  ownFixture(t, async ({ messages }) => {
    if (userLine(messages)) return learnedName(messages) ? fauxAssistantMessage("已安排。") :
      authorizePlan({ topic: "核对库存定义", when: "idle", sources: ["question"] });
    researchCalls++;
    if (learnedName(messages) === "learning_plan") return useTool("knowledge_write", {
      action: "create", title: "库存定义", body: "使用已接收件数", sources: ["question"],
    });
    assert.match(toolOutput(messages, "knowledge_write"), /"ok":true/);
    enterFinalModel.resolve();
    await releaseFinal.promise;
    return fauxAssistantMessage("按原话核对了库存定义。");
  });
  const id = savedPlan((await owner.completed("库存以已接收的件数为准。", "enterprise")).data);
  await enterFinalModel.promise;
  assert.equal((await owner.control(id, "pause")).status, "pausing");
  releaseFinal.resolve();
  await soon(() => owner.detail(id), (detail) => detail.status === "paused", "未到达安全暂停边界");
  const run = host.store().learning.get(id)!.run!;
  const before = await inspectPiLearningRun(host.store().file(run), run.id);
  assert.equal(before?.state, "done");
  assert.equal((await owner.detail(id)).knowledge.length, 0);
  await host.restart();
  assert.equal((await owner.detail(id)).status, "paused");
  assert.deepEqual((await (await owner.request("knowledge")).json() as { items: unknown[] }).items, []);
  assert.equal(researchCalls, 2);
  assert.equal((await owner.control(id, "resume")).status, "running");
  const detail = await soon(() => owner.detail(id), (item) => item.status === "completed", "恢复后未发表原研究结果");
  assert.equal(detail.answer, "按原话核对了库存定义。");
  assert.equal(detail.knowledge.length, 1);
  assert.equal(researchCalls, 2);
});

for (const publishedBeforeClose of [false, true]) {
  test(`startup settles a missing foreground idle edge after ${publishedBeforeClose ? "catalog publication" : "Pi completion"}`, async (t) => {
    const host = await setup(t);
    const foregroundOwner = randomUUID();
    const question = "记录归档依据和待核实的问题。";
    let foregroundCalls = 0;
    let wakes = 0;
    ownFixture(t, async ({ messages }) => {
      const user = userLine(messages);
      if (user === question) {
        foregroundCalls++;
        return learnedName(messages) ? fauxAssistantMessage("已记录。") :
          authorizePlan({ topic: "核实归档时点", when: "idle", sources: ["question"] });
      }
      if (user) return fauxAssistantMessage("前台问答完成。");
      const receipt = JSON.parse(toolOutput(messages, "learning_plan"));
      if (receipt.wake) {
        assert.equal(receipt.wake.kind, "idle");
        if (++wakes === 1) return authorizePlan({ topic: "下次空闲复核变更", when: "idle" });
      } else {
        assert.equal(receipt.ok, true);
      }
      return fauxAssistantMessage("本轮研究结束。");
    });

    const initial = host.store();
    const run = initial.claim(foregroundOwner, randomUUID(), question, undefined, "enterprise");
    // Leave the foreground resource unreturned at shutdown, as in an exit
    // after Pi completed or after the directory saved the answer.
    host.learning().enterForeground();
    const runner = new PiRunner(undefined, {
      file: initial.file(run), runId: run.id, requestId: run.ref, archive: initial.archive(run),
    });
    try {
      const result = runner.run(question, { onToolStart() {}, onToolResult() {} });
      const admission = await runner.admitted();
      assert.ok(admission);
      initial.admitted(run, admission);
      assert.equal((await result).status, "ready");
      const position = runner.position();
      assert.ok(position);
      if (publishedBeforeClose) assert.equal(initial.publish(run, position, runner.originalAnswer!), true);
    } finally {
      await runner.close();
    }
    assert.equal(initial.byId(foregroundOwner, run.id)?.state, publishedBeforeClose ? "published" : "running");
    assert.equal(initial.learning.list(foregroundOwner).length, Number(publishedBeforeClose));
    assert.equal(wakes, 0);

    await host.restart();
    assert.equal(host.store().byId(foregroundOwner, run.id)?.state, "published");
    const first = await soon(() => host.store().learning.list(foregroundOwner), (items) => items.some(
      ({ topic, status }) => topic === "核实归档时点" && status === "rescheduled"), "重启没有补投真实空闲机会");
    const followUp = first.find(({ topic }) => topic === "下次空闲复核变更");
    assert.ok(followUp);
    assert.equal(followUp.status, "waiting");
    assert.equal(wakes, 1);
    assert.equal(foregroundCalls, 2);
    for (let restarts = 0; restarts < 2; restarts++) {
      await host.restart();
      assert.equal(host.store().learning.get(followUp.id)?.status, "waiting");
      assert.equal(host.store().learning.next(followUp.id), undefined);
      assert.equal(wakes, 1);
    }
    const anotherMember = await host.member();
    await anotherMember.completed("处理本次前台问题。");
    await soon(() => host.store().learning.get(followUp.id), (item) => item?.status === "completed",
      "缺少下一次真实前台空闲的触发");
    assert.equal(wakes, 2);
    assert.equal(foregroundCalls, 2);
  });
}

test("a newly published idle plan stays parked until the last foreground turn settles", async (t) => {
  const host = await setup(t);
  const owner = await host.member();
  const second = await host.member();
  const hold = Promise.withResolvers<void>(), sawHeldTurn = Promise.withResolvers<void>();
  let wakes = 0;
  ownFixture(t, async ({ messages }) => {
    const user = userLine(messages);
    if (user === "等待本轮的工作条件") {
      sawHeldTurn.resolve();
      await hold.promise;
      return fauxAssistantMessage("前台工作结束。");
    }
    if (user === "保存空闲研究") {
      return learnedName(messages) ? fauxAssistantMessage("已记录研究。") :
        authorizePlan({ topic: "核实报告的保留周期", when: "idle" });
    }
    wakes++;
    assert.equal(JSON.parse(toolOutput(messages, "learning_plan")).wake.kind, "idle");
    return fauxAssistantMessage("研究已处理。");
  });
  const heldTurn = await second.submit("等待本轮的工作条件");
  await sawHeldTurn.promise;
  try {
    const id = savedPlan((await owner.completed("保存空闲研究")).data);
    const detail = await owner.detail(id);
    assert.equal(detail.status, "waiting");
    assert.equal(host.store().learning.next(id), undefined);
    assert.equal(wakes, 0);
    hold.resolve();
    assert.equal((await second.events(heldTurn)).at(-1)?.type, "run.completed");
    await soon(() => owner.detail(id), ({ status }) => status === "completed", "末个前台问答结束后没有唤醒");
    assert.equal(wakes, 1);
  } finally {
    hold.resolve();
  }
});

test("the OpenAI-compatible transport gates a provider retry even when it reuses the prepared body", async () => {
  const model: Model<"openai-completions"> = {
    id: "example-model", name: "Local transport fixture", api: "openai-completions", provider: "transport-fixture",
    baseUrl: "http://localhost:1/v1", input: ["text"], reasoning: false, contextWindow: 4096, maxTokens: 128,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  let foreground = false;
  let payloads = 0;
  const attempts: string[] = [];
  const blockedRetry = Promise.withResolvers<void>(), allowRetry = Promise.withResolvers<void>();
  const stream = guardProviderRequestBytes(createProvider({
    id: model.provider, models: [model], api: openAICompletionsApi(),
    auth: { apiKey: { name: "Local transport fixture", resolve: async () => ({ auth: {} }) } },
  }), async () => {
    if (!foreground) return;
    blockedRetry.resolve();
    await allowRetry.promise;
  }, { learning: true });
  const result = stream.streamSimple(model, normalizeContext({
    messages: [{ role: "user", content: "协议测试", timestamp: 1 }],
  }), {
    apiKey: randomUUID(),
    maxRetries: 1,
    signal: AbortSignal.timeout(5_000),
    onPayload: () => { payloads++; },
    fetch: async (_input, init) => {
      attempts.push(String(init?.body));
      if (attempts.length === 1) {
        foreground = true;
        return Response.json({ error: { message: "测试响应" } }, {
          status: 503, headers: { "retry-after-ms": "1" },
        });
      }
      const message = {
        id: "completion_fixture", object: "chat.completion.chunk", created: 1, model: model.id,
        choices: [{ index: 0, delta: { content: "测试完成" }, finish_reason: "stop" }],
      };
      return new Response(`data: ${JSON.stringify(message)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  }).result();
  await Promise.race([blockedRetry.promise, result.then(() => assert.fail("重试跳过了后台等待"))]);
  assert.equal(attempts.length, 1);
  foreground = false;
  allowRetry.resolve();
  assert.equal((await result).stopReason, "stop");
  assert.equal(payloads, 1);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
});
