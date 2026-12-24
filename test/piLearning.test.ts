import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { piLearningExtension, readLearningLink, wakeLearningWait, type PiLearningTrigger } from "../server/piLearning.ts";
import { PiLearningRunner, PiRunner } from "../server/piRunner.ts";
import {
  cancelPiLearningWait, inspectPiLearningRun, preparePiLearningRun, readPiLearningAnswer, readPiLearningCall,
} from "../server/piStorage.ts";
import type { TurnArchive } from "../server/turnArchive.ts";

const callbacks = { onToolStart() {}, onToolResult() {} };
const clockStart = Date.parse("2030-01-01T00:00:00Z");

function archive(mode: "foreground" | "background"): TurnArchive {
  return {
    learning: { mode, plan: async () => ({ ok: true }) },
    async saveReadSource() {},
    async readSource() { return undefined; },
    async listHistory() { return []; },
    async recordReadAttempt() {},
    stageResult() {},
    recordQuery() {},
  };
}

async function origin(t: TestContext, trigger: PiLearningTrigger) {
  const dir = await mkdtemp(join(tmpdir(), "querymind-learning-pi-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "original.sqlite");
  const runId = "original";
  const input = { topic: "Compare the operating calendar", when: "idle" };
  const callId = "actual-plan";
  let calls = 0;
  const model = t.mock.method(fixtureAgent, "respond", async () => ++calls === 1
    ? fauxAssistantMessage([
      fauxThinking("private thinking"),
      fauxToolCall("learning_plan", input, { id: callId }),
      fauxToolCall("memory_read", { ref: "unrelated-source" }, { id: "another-call" }),
      { type: "text", text: "private text" },
    ], { stopReason: "toolUse" })
    : fauxAssistantMessage("A plan was recorded."));
  const runner = new PiRunner(undefined, { file, runId, archive: archive("foreground") });
  let position;
  try {
    const output = await runner.run("Original browser user text", callbacks);
    assert.equal(output.status, "ready");
    position = runner.position();
  } finally {
    await runner.close();
  }
  assert.ok(position);
  assert.equal(await readPiLearningCall(file, position, "another-call"), undefined);
  assert.equal(await readPiLearningAnswer(file, position), undefined);
  assert.equal(await readPiLearningCall(file, { ...position, answerId: "3" }, callId), undefined);
  const call = await readPiLearningCall(file, position, callId);
  assert.ok(call);
  assert.deepEqual(call.message.content, [{ id: callId, name: "learning_plan", arguments: input, type: "toolCall" }]);
  assert.equal(calls, 2);
  model.mock.restore();
  const options = { file: join(dir, "background.sqlite"), runId: "background", trigger, call, archive: archive("background") };
  return { ...options, dir, sourceFile: file, sourcePosition: position };
}

test("native idle wait survives close and opens a model run with only the original call and its wake receipt", {
  timeout: 12_000,
}, async (t) => {
  const options = await origin(t, { kind: "idle" });
  const { file, runId, trigger } = options;
  const followupId = "model-chose-next";
  const next = { topic: "Check the newer calendar", when: "idle" };
  const requests: TranscriptContext["messages"][] = [];
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    requests.push(messages);
    if (requests.length === 1) {
      return fauxAssistantMessage(fauxToolCall("learning_plan", next, { id: followupId }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("I left a follow-up for another idle period.");
  });
  const status = await preparePiLearningRun(file, runId, trigger);
  assert.equal(status?.state, "waiting");
  assert.deepEqual(await inspectPiLearningRun(file, runId), status);
  assert.deepEqual(await preparePiLearningRun(file, runId, trigger), status);
  assert.equal(requests.length, 0);
  const event = { kind: "idle" as const, occurredAt: clockStart, ref: "foreground-idle-1" };
  const runner = new PiLearningRunner(undefined, options);
  const operation = runner.run(event, callbacks);
  const admission = await runner.admitted();
  assert.ok(admission);
  let position;
  try {
    assert.equal((await operation).status, "ready");
    position = runner.position();
  } finally {
    await runner.close();
  }
  assert.ok(position);
  assert.deepEqual(requests[0]?.map((message) => message.role), ["system", "assistant", "toolResult"]);
  const assistant = requests[0]?.[1];
  assert.equal(assistant?.role, "assistant");
  assert.deepEqual(assistant.content, options.call.message.content);
  const receipt = requests[0]?.[2];
  assert.equal(receipt?.role, "toolResult");
  assert.equal(receipt.toolCallId, assistant.content[0]!.type === "toolCall" && assistant.content[0].id);
  assert.deepEqual(receipt.content, [{ type: "text", text: JSON.stringify({ status: "awake", wake: event }) }]);
  assert.equal(requests.flat().some((entry) => entry.role === "user"), false);
  assert.deepEqual(await inspectPiLearningRun(file, runId), {
    trigger, admission, state: "done", position, answer: "I left a follow-up for another idle period.",
  });
  assert.equal(await readPiLearningAnswer(file, position), "I left a follow-up for another idle period.");
  assert.equal(await readPiLearningCall(file, position, "actual-plan"), undefined);
  const revised = await readPiLearningCall(file, position, followupId);
  assert.deepEqual(revised?.message.content[0].arguments, next);
  const repeated = new PiLearningRunner(undefined, options);
  await assert.rejects(repeated.run(event, callbacks), /已受理/);
  await repeated.close();
  assert.equal(requests.length, 2);
});

test("an unrelated event leaves the native wait parked and cancel confirms Pi aborted it", {
  timeout: 12_000,
}, async (t) => {
  const options = await origin(t, { kind: "event", event: "knowledge_changed" });
  const { file, runId, trigger } = options;
  const provider = t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("unexpected request"));
  assert.equal((await preparePiLearningRun(file, runId, trigger))?.state, "waiting");
  const wrong = new PiLearningRunner(undefined, options);
  assert.equal((await wrong.run({ kind: "event", event: "connected", occurredAt: clockStart, ref: "another-event" }, callbacks)).status, "failed");
  await wrong.close();
  assert.equal((await inspectPiLearningRun(file, runId))?.state, "waiting");
  assert.equal(await cancelPiLearningWait(file, runId), true);
  assert.equal((await inspectPiLearningRun(file, runId))?.state, "aborted");
  assert.equal(await cancelPiLearningWait(file, runId), true);
  const late = new PiLearningRunner(undefined, options);
  assert.equal((await late.run({
    kind: "event", event: "knowledge_changed", occurredAt: clockStart, ref: "late-event",
  }, callbacks)).status, "failed");
  await late.close();
  assert.equal(provider.mock.callCount(), 0);
});

test("a native deadline does not run early and uses Pi's clock after SQLite reopen", {
  timeout: 12_000,
}, async (t) => {
  let time = clockStart;
  const at = time + 120_000;
  const prepared = await origin(t, { kind: "time", at });
  const options = { ...prepared, now: () => time };
  const { file, runId, trigger, now } = options;
  let receipt: unknown;
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const message = messages.at(-1);
    assert.equal(message?.role, "toolResult");
    assert.equal(message.content[0]?.type, "text");
    receipt = JSON.parse(message.content[0].text);
    return fauxAssistantMessage("No change was needed.");
  });
  assert.equal((await preparePiLearningRun(file, runId, trigger, now))?.state, "waiting");
  time = at - 1;
  const early = new PiLearningRunner(undefined, options);
  assert.equal((await early.run(undefined, callbacks)).status, "failed");
  await early.close();
  assert.equal((await inspectPiLearningRun(file, runId))?.state, "waiting");
  assert.equal(model.mock.callCount(), 0);
  time = at + 3;
  const due = new PiLearningRunner(undefined, options);
  try {
    assert.equal((await due.run(undefined, callbacks)).status, "ready");
    assert.deepEqual(receipt, { status: "awake", wake: { kind: "time", at, occurredAt: at + 3 } });
    assert.equal(model.mock.callCount(), 1);
  } finally {
    await due.close();
  }
});

test("restart keeps the original wake receipt, rejects another event and can cancel before admission", {
  timeout: 12_000,
}, async (t) => {
  const options = await origin(t, { kind: "event", event: "knowledge_changed" });
  const { file, runId, trigger } = options;
  const model = t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("unexpected request"));
  assert.equal((await preparePiLearningRun(file, runId, trigger))?.state, "waiting");
  await assert.rejects(preparePiLearningRun(file, runId, { kind: "idle" }), /条件已变化/);
  const registry = createRegistry();
  registry.install(piLearningExtension);
  const harness = await Harness.open(await openNodeSqliteStorage(file), { registry, models: createModels() }, context);
  const original = {
    kind: "event" as const, event: "knowledge_changed", occurredAt: clockStart, ref: "note-event-1", noteId: "note", version: 3,
  };
  try {
    const link = await readLearningLink(harness, runId);
    assert.ok(link);
    assert.deepEqual(await wakeLearningWait(harness, link, original, Date.now), original);
  } finally {
    await harness.close(context);
  }
  assert.deepEqual(await inspectPiLearningRun(file, runId), { trigger, state: "ready", wake: original });
  const wrong = new PiLearningRunner(undefined, options);
  assert.equal((await wrong.run({ ...original, ref: "other-note-event" }, callbacks)).status, "failed");
  await wrong.close();
  assert.deepEqual(await inspectPiLearningRun(file, runId), { trigger, state: "ready", wake: original });
  assert.equal(await cancelPiLearningWait(file, runId), true);
  assert.deepEqual(await inspectPiLearningRun(file, runId), { trigger, state: "aborted" });
  const late = new PiLearningRunner(undefined, options);
  assert.equal((await late.run(undefined, callbacks)).status, "failed");
  await late.close();
  assert.equal(model.mock.callCount(), 0);
});

test("in-flight cancellation confirms native abort and forbids answer publication", { timeout: 12_000 }, async (t) => {
  const options = await origin(t, { kind: "idle" });
  const { file, runId, trigger } = options;
  const entered = Promise.withResolvers<void>();
  const response = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
  const model = t.mock.method(fixtureAgent, "respond", async (_transcript: TranscriptContext, signal?: AbortSignal) => {
    signal?.addEventListener("abort", () => response.resolve(fauxAssistantMessage("No late publication.")), { once: true });
    entered.resolve();
    return response.promise;
  });
  assert.equal((await preparePiLearningRun(file, runId, trigger))?.state, "waiting");
  const runner = new PiLearningRunner(undefined, options);
  const running = runner.run({ kind: "idle", occurredAt: clockStart, ref: "foreground-idle" }, callbacks);
  try {
    assert.ok(await runner.admitted());
    await entered.promise;
    assert.equal((await inspectPiLearningRun(file, runId))?.state, "pending");
    const stopping = runner.cancel();
    response.resolve(fauxAssistantMessage("No late publication."));
    assert.equal(await stopping, true);
    assert.equal((await running).status, "failed");
    assert.equal(runner.position(), undefined);
  } finally {
    response.resolve(fauxAssistantMessage("No late publication."));
    await runner.close();
  }
  const state = await inspectPiLearningRun(file, runId);
  assert.equal(state?.state, "unanswered");
  assert.equal(state.reason, "aborted");
  assert.equal(model.mock.callCount(), 1);
});

test("inspection after closing an admitted request does not replay or re-admit it", { timeout: 12_000 }, async (t) => {
  const options = await origin(t, { kind: "idle" });
  const { file, runId, trigger } = options;
  const entered = Promise.withResolvers<void>();
  const left = Promise.withResolvers<void>();
  const model = t.mock.method(fixtureAgent, "respond", async (_transcript: TranscriptContext, signal?: AbortSignal) => {
    signal?.addEventListener("abort", () => left.resolve(), { once: true });
    entered.resolve();
    await left.promise;
    return fauxAssistantMessage("No implicit recovery response.");
  });
  assert.equal((await preparePiLearningRun(file, runId, trigger))?.state, "waiting");
  const runner = new PiLearningRunner(undefined, options);
  const event = { kind: "idle" as const, occurredAt: clockStart, ref: "foreground-idle" };
  const running = runner.run(event, callbacks).catch(() => undefined);
  const admission = await runner.admitted();
  assert.ok(admission);
  await entered.promise;
  const close = runner.close();
  await close;
  await running;
  assert.deepEqual(await inspectPiLearningRun(file, runId), { trigger, state: "pending", admission });
  assert.deepEqual(await preparePiLearningRun(file, runId, trigger), { trigger, state: "pending", admission });
  assert.equal(await cancelPiLearningWait(file, runId), false);
  const repeated = new PiLearningRunner(undefined, options);
  await assert.rejects(repeated.run(event, callbacks), /已受理/);
  await repeated.close();
  assert.equal(model.mock.callCount(), 1);
});
