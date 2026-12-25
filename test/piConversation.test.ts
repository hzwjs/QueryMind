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
  const system = getCurrentSystemPrompt(transcript);
  assert.match(system, /组织用户可见回答/);
  assert.match(system, /默认面向非技术人员/);
  assert.match(system, /字段名、表名、状态码/);
  assert.match(system, /从回答中省略/);
  assert.match(system, /不得猜测技术名称的业务含义/);
  assert.match(system, /视图中的列名和单元格同样遵循技术名称规则/);
  assert.match(system, /状态码没有有据的业务名称时/);
  assert.match(system, /正文和视图都禁止出现原始代码/);
  assert.match(system, /SQL、Schema、校验结果、渲染绑定和证据/);
  assert.match(system, /正文承担直接结论、时间范围、统计口径、关键数值和必要说明/);
  assert.match(system, /正文不要完整重复视图中的明细/);
  assert.match(system, /视图标题放在对应明细的上方/);
  assert.match(system, /标题独占一行，表格或图表放在后续独立行/);
  assert.match(system, /heading 不得与 table 或 chart 放在同一 items 数组/);
  assert.match(system, /标题与说明分别独占一行，表格和图表分别独占一行/);
  assert.match(system, /统计口径、时间名称和状态名称在正文与视图中保持一致/);
  assert.match(system, /不为每个问题套用固定布局/);
  assert.doesNotMatch(system, /created_at|申请时间/);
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
