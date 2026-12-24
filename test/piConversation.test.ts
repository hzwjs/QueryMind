import assert from "node:assert/strict";
import test from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { DbxMcpClient } from "../server/dbxMcpClient.ts";
import { PiRunner, ModelResponseFailure, type PiBranch } from "../server/piRunner.ts";

const callbacks = {
  onToolStart(tool: string) { assert.fail(`Unexpected tool ${tool}`); },
  onToolResult() {},
};

test("ordinary questions and answers stay in native Pi history through six follow-ups", async (t) => {
  const contexts: TranscriptContext[] = [];
  t.mock.method(fixtureAgent, "respond", async (context: TranscriptContext) => {
    contexts.push(context);
    return fauxAssistantMessage(contexts.length === 1 ? "要查哪个范围？" : `第 ${contexts.length} 个答复。`);
  });
  let parent: PiBranch | undefined;
  t.after(() => parent?.release());
  for (let i = 0; i < 7; i++) {
    const runner = new PiRunner();
    t.after(() => runner.close());
    const input = i === 0 ? "统计记录数" : `范围补充 ${i}`;
    const output = await runner.run(input, callbacks, parent);
    const { answer } = output;
    assert.deepEqual(output, { answer, status: "ready", evidence: [] });
    if (i === 0) assert.equal(answer, "要查哪个范围？");
    parent?.release();
    parent = runner.branch();
    await runner.close();
  }
  const transcript = contexts.at(-1)!.messages;
  const description = getCurrentTools(transcript).find(({ name }) => name === "memory_read")?.description;
  assert.match(description ?? "", /内存/);
  assert.match(description ?? "", /重启服务后无法恢复/);
  assert.match(description ?? "", /无档案时[^。]*本轮资料/);
  assert.ok(!getCurrentTools(transcript).some(({ name }) => name === "memory_search"));
  assert.equal(getCurrentSystemPrompt(transcript), "");
  assert.deepEqual(transcript.flatMap((message) => message.role === "user" ? [message.content] : []),
    ["统计记录数", ...Array.from({ length: 6 }, (_, i) => `范围补充 ${i + 1}`)]);
  assert.deepEqual(transcript.flatMap((message) => message.role === "assistant"
    ? message.content.flatMap((part) => part.type === "text" ? [part.text] : []) : []),
  ["要查哪个范围？", ...Array.from({ length: 5 }, (_, i) => `第 ${i + 2} 个答复。`)]);
});

test("concurrent follow-ups share the parent transcript and isolate sibling input", async (t) => {
  const users: string[][] = [];
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const inputs = messages.flatMap((message) => message.role === "user" ? [String(message.content)] : []);
    users.push(inputs);
    return fauxAssistantMessage(inputs.at(-1)!);
  });
  const first = new PiRunner(), left = new PiRunner(), right = new PiRunner();
  t.after(async () => { await Promise.all([first.close(), left.close(), right.close()]); });
  await first.run("上轮", callbacks);
  const branch = first.branch();
  t.after(() => branch.release());
  await first.close();
  const results = await Promise.all([left.run("左分支", callbacks, branch), right.run("右分支", callbacks, branch)]);
  assert.deepEqual(results.map(({ answer }) => answer), ["左分支", "右分支"]);
  assert.deepEqual(users.slice(1).sort(), [["上轮", "右分支"], ["上轮", "左分支"]].sort());
});

test("expired continuation handles cannot be reused", async (t) => {
  t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("已答复。"));
  const first = new PiRunner(), second = new PiRunner();
  t.after(async () => { await Promise.all([first.close(), second.close()]); });
  await first.run("你好", callbacks);
  const branch = first.branch();
  branch.release();
  branch.release();
  await assert.rejects(second.run("追问", callbacks, branch), /已过期/);
});

test("stopping before Pi admission does not send an input to the model", async (t) => {
  const respond = t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("不应执行。"));
  const runner = new PiRunner();
  t.after(() => runner.close());
  const pending = runner.run("统计记录数", callbacks);
  assert.equal(await runner.cancel(), true);
  assert.deepEqual(await pending, { answer: "", status: "failed", evidence: [] });
  assert.equal(respond.mock.callCount(), 0);
});

for (const confirmed of [true, false]) {
  test(`stop aborts Pi and reflects DBX confirmation ${confirmed}`, async (t) => {
    const cancelDbx = t.mock.method(DbxMcpClient.prototype, "cancel", async () => confirmed);
    let started!: () => void;
    const modelStarted = new Promise<void>((resolve) => { started = resolve; });
    let modelAborted = false;
    t.mock.method(fixtureAgent, "respond", async (_context: TranscriptContext, signal?: AbortSignal) => {
      assert.ok(signal);
      started();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
        modelAborted = true;
        resolve();
      }, { once: true }));
      return fauxAssistantMessage("迟到的答复");
    });
    const runner = new PiRunner();
    t.after(() => runner.close());
    const pending = runner.run("统计记录数", callbacks);
    await modelStarted;
    assert.equal(await runner.cancel(), confirmed);
    assert.equal(await runner.cancel(), confirmed);
    assert.equal(cancelDbx.mock.callCount(), 1);
    assert.equal(modelAborted, true);
    assert.deepEqual(await pending, { answer: "", status: "failed", evidence: [] });
    assert.throws(() => runner.branch(), /没有可续接/);
  });
}

test("a model failure yields no continuation", async (t) => {
  t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Fixture provider error" }));
  const runner = new PiRunner();
  t.after(() => runner.close());
  await assert.rejects(runner.run("统计记录数", callbacks), ModelResponseFailure);
  assert.throws(() => runner.branch(), /没有可续接/);
});
