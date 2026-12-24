import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { DbxMcpClient } from "../server/dbxMcpClient.ts";
import { PiRunner } from "../server/piRunner.ts";
import {
  admitPiInput, assertPiTreeWritable, inspectPiRun, interruptPiGeneration, PiRunAlreadyAdmitted, PiTreeUnavailable, readPiTurns,
  type PiPosition,
} from "../server/piStorage.ts";
import { TurnTools } from "../server/piTools.ts";

const callbacks = {
  onToolStart(tool: string) { assert.fail(`Unexpected tool ${tool}`); },
  onToolResult() {},
};

async function storageFile(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "querymind-pi-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "tree.sqlite");
}

async function root(file: string): Promise<PiPosition> {
  const runner = new PiRunner("", { file, runId: "root" });
  try {
    assert.equal((await runner.run("  第一条原话\n", callbacks)).status, "ready");
    const position = runner.position();
    assert.ok(position);
    return position;
  } finally {
    await runner.close();
  }
}

test("SQLite reopens a native answer and forks siblings from its exact position", async (t) => {
  const file = await storageFile(t);
  const inputs: string[][] = [];
  const leftStarted = Promise.withResolvers<void>();
  const finishLeft = Promise.withResolvers<void>();
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const users = messages.flatMap((message) => message.role === "user" ? [String(message.content)] : []);
    inputs.push(users);
    if (users.at(-1) === "左分支") {
      leftStarted.resolve();
      await finishLeft.promise;
    }
    return fauxAssistantMessage(` ${users.at(-1)}的答复\n`);
  });
  const parent = await root(file);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const parentTurn = { question: "  第一条原话\n", answer: "   第一条原话\n的答复\n" };
  assert.deepEqual(await readPiTurns(file, [parent, { ...parent, answerId: parent.submissionId }]), [parentTurn, undefined]);
  assert.equal(inputs.length, 1);
  const left = new PiRunner("", { file, runId: "left", requestId: "left-request", parent });
  const right = new PiRunner("", { file, runId: "right", parent });
  const failedSibling = new PiRunner("", { file, runId: "wrong-parent", parent: { ...parent, answerId: parent.submissionId } });
  const duplicate = new PiRunner("", { file, runId: "left", requestId: "left-request", parent });
  const leftRun = left.run("左分支", callbacks);
  try {
    const admission = await left.admitted();
    assert.ok(admission);
    await leftStarted.promise;
    assert.equal(await interruptPiGeneration(file, "left", admission), false);
    assert.equal((await stat(`${file}-wal`)).mode & 0o777, 0o600);
    assert.equal((await stat(`${file}-shm`)).mode & 0o777, 0o600);
    const inspected = await inspectPiRun(file, "left");
    assert.equal(inspected?.state, "pending");
    assert.equal(inspected.treeBusy, true);
    assert.equal(inspected.treeWritable, true);
    assert.equal(inspected.question, "左分支");
    assert.deepEqual(inspected.admission, admission);
    assert.deepEqual(await readPiTurns(file, [parent]), [parentTurn]);
    await assert.rejects(duplicate.run("不同正文", callbacks), PiRunAlreadyAdmitted);
    await assert.rejects(failedSibling.run("不应进入模型", callbacks), PiTreeUnavailable);
    assert.equal((await right.run("右分支", callbacks)).answer, "右分支的答复");
    await right.close();
    finishLeft.resolve();
    assert.equal((await leftRun).answer, "左分支的答复");
    const leftPosition = left.position()!;
    const rightPosition = right.position()!;
    await left.close();
    assert.notEqual(leftPosition.conversationId, rightPosition.conversationId);
    assert.deepEqual(inputs, [["  第一条原话\n"], ["  第一条原话\n", "左分支"], ["  第一条原话\n", "右分支"]]);
    assert.deepEqual(await readPiTurns(file, [parent, leftPosition, rightPosition]), [parentTurn,
      { question: "左分支", answer: " 左分支的答复\n" }, { question: "右分支", answer: " 右分支的答复\n" }]);
    assert.equal((await inspectPiRun(file, "left"))?.state, "done");
    assert.equal(inputs.length, 3);
  } finally {
    finishLeft.resolve();
    await leftRun.catch(() => undefined);
    await Promise.all([left.close(), right.close(), duplicate.close(), failedSibling.close()]);
  }
});

test("a stopped persistent run cannot publish a late answer as a continuation", async (t) => {
  const file = await storageFile(t);
  const started = Promise.withResolvers<void>();
  t.mock.method(DbxMcpClient.prototype, "cancel", async () => true);
  t.mock.method(fixtureAgent, "respond", async (_request: TranscriptContext, signal: AbortSignal) => {
    started.resolve();
    await once(signal, "abort");
    return fauxAssistantMessage("迟到的答复");
  });
  const runner = new PiRunner("", { file, runId: "stop" });
  const pending = runner.run("停止前的原话", callbacks);
  try {
    const admission = await runner.admitted();
    assert.ok(admission);
    await started.promise;
    assert.equal(await runner.cancel(), true);
    assert.equal((await pending).status, "failed");
    assert.equal(runner.position(), undefined);
    await runner.close();
    const inspected = await inspectPiRun(file, "stop");
    assert.equal(inspected?.state, "unanswered");
    assert.equal(inspected.reason, "aborted");
    assert.equal(inspected.question, "停止前的原话");
    assert.deepEqual(inspected.admission, admission);
    assert.equal(inspected.treeBusy, false);
  } finally {
    await runner.cancel();
    await runner.close();
  }
});

test("a fork committed before input admission reopens under the current model", async (t) => {
  const file = await storageFile(t);
  const model = t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("已回答。"));
  const parent = await root(file);
  const options = { file, runId: "fork", requestId: "same-request", parent };
  let interrupt = false;
  assert.equal(await admitPiInput(options, "追问", new TurnTools(""), async (storage) => {
    const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, BACKGROUND_CONTEXT);
    harness.observeCommits({
      advance({ changes }) { if (changes.some((change) => change.type === "conversation")) interrupt = true; },
      end() {},
    });
    return { harness, agent: { model: { provider: "retired", modelId: "retired" }, thinkingLevel: "high" }, active: new Map() };
  }, () => interrupt), undefined);
  const empty = await inspectPiRun(file, options.runId);
  assert.equal(empty?.state, "empty");
  assert.equal(empty.treeBusy, false);
  assert.equal(model.mock.callCount(), 1);

  await chmod(file, 0o644);
  const mismatch = new PiRunner("", { ...options, requestId: "different-request" });
  try {
    await assert.rejects(mismatch.run("追问", callbacks), PiTreeUnavailable);
  } finally {
    await mismatch.close();
  }
  const runner = new PiRunner("", options);
  try {
    const pending = runner.run("追问", callbacks);
    assert.equal((await runner.admitted())?.conversationId, empty.conversationId);
    assert.equal((await pending).answer, "已回答。");
    assert.equal(runner.position()?.conversationId, empty.conversationId);
    assert.equal(model.mock.callCount(), 2);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    await runner.close();
  }
});

test("a continuation with a missing tree fails without creating a replacement file", async (t) => {
  const file = await storageFile(t);
  const runner = new PiRunner("", { file, runId: "fork", parent: { conversationId: "1", submissionId: "3", answerId: "5" } });
  try {
    await assert.rejects(runner.run("追问", callbacks), PiTreeUnavailable);
    await assert.rejects(stat(file), { code: "ENOENT" });
  } finally {
    await runner.close();
  }
});

const crashingRun = `
  import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
  import { fixtureAgent } from "./scripts/fixture-agent.ts";
  import { DbxMcpClient } from "./server/dbxMcpClient.ts";
  import { PiRunner } from "./server/piRunner.ts";
  const [file, encodedParent, mode] = process.argv.slice(1);
  const parent = JSON.parse(encodedParent);
  const hold = (message) => {
    if (message) process.stdout.write(message + "\\n");
    setInterval(() => {}, 60_000);
    return new Promise(() => {});
  };
  let requests = 0;
  fixtureAgent.respond = async () => {
    if (mode === "two-models") return hold(++requests === 2 ? "both fixture requests in flight" : undefined);
    if (mode === "model") return hold("fixture model in flight");
    return fauxAssistantMessage(fauxToolCall("execute_sql", { sql: "SELECT 1" }), { stopReason: "toolUse" });
  };
  DbxMcpClient.prototype.executeSql = () => hold("fixture query in flight");
  const callbacks = { onToolStart() {}, onToolResult() {} };
  const runner = new PiRunner("", { file, runId: "in-flight", parent });
  const pending = runner.run("中断的追问", callbacks);
  if (mode === "two-models") {
    const sibling = new PiRunner("", { file, runId: "second-flight", parent });
    await Promise.all([pending, sibling.run("另一条在途追问", callbacks)]);
  } else {
    await pending;
  }
`;

async function killAfter(t: TestContext, signal: RegExp, code: string, ...args: string[]) {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", code, ...args],
    { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (data: string) => { errors += data; });
  await Promise.race([
    once(child.stdout, "data").then(([data]) => assert.match(String(data), signal)),
    exited.then(() => assert.fail(`Fixture exited before the requested boundary. ${errors}`)),
  ]);
  child.kill("SIGKILL");
  const [, result] = await exited;
  assert.equal(result, "SIGKILL");
}

test("a killed process leaves an in-flight tool tree readable and blocks maintenance and sibling admission", { timeout: 10_000 }, async (t) => {
  const file = await storageFile(t);
  const model = t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("已回答。"));
  const parent = await root(file);
  await killAfter(t, /fixture query in flight/, crashingRun, file, JSON.stringify(parent), "query");
  const inspected = await inspectPiRun(file, "in-flight");
  assert.equal(inspected?.state, "pending");
  assert.equal(inspected.question, "中断的追问");
  assert.equal(inspected.treeBusy, true);
  assert.equal(inspected.treeWritable, false);
  assert.equal(await interruptPiGeneration(file, "in-flight", inspected.admission), false);
  assert.deepEqual(await readPiTurns(file, [parent]), [{ question: "  第一条原话\n", answer: "已回答。" }]);
  await assert.rejects(assertPiTreeWritable(file), PiTreeUnavailable);
  const blocked = new PiRunner("", { file, runId: "blocked", parent });
  try {
    await assert.rejects(blocked.run("不能唤起在途工具", callbacks), PiTreeUnavailable);
    assert.equal(await inspectPiRun(file, "blocked"), undefined);
    assert.equal(model.mock.callCount(), 1);
    await root(`${file}.other`);
    assert.equal(model.mock.callCount(), 2);
  } finally {
    await blocked.close();
  }
});

const crashingMaintenance = `
  import assert from "node:assert/strict";
  import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
  import { createModels } from "@earendil-works/pi-ai/models";
  import { createRegistry, Harness } from "@earendil-works/pi-durable";
  import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
  const storage = await openNodeSqliteStorage(process.argv[1]);
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
  const { scheduling, tasks } = await harness.inspect(context);
  assert.equal(scheduling, "paused");
  assert.equal(tasks.length, 1);
  assert.equal(await harness.abortTask(tasks[0].record.id, context), "marked");
  assert.equal((await harness.inspect(context)).tasks[0].record.abortRequested, true);
  process.stdout.write("fixture abort persisted\\n");
  setInterval(() => {}, 60_000);
`;

test("maintenance leaves a tree with two interrupted model requests untouched", { timeout: 10_000 }, async (t) => {
  const file = await storageFile(t);
  const model = t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("已回答。"));
  const parent = await root(file);
  await killAfter(t, /both fixture requests in flight/, crashingRun, file, JSON.stringify(parent), "two-models");
  for (const runId of ["in-flight", "second-flight"]) {
    const inspected = await inspectPiRun(file, runId);
    assert.equal(inspected?.state, "pending");
    assert.equal(await interruptPiGeneration(file, runId, inspected.admission), false);
    assert.deepEqual(await inspectPiRun(file, runId), inspected);
  }
  assert.equal(model.mock.callCount(), 1);
});

for (const abortMarked of [false, true]) {
  test(`recover a killed model request without replaying it (${abortMarked ? "abort already marked" : "before abort"})`, { timeout: 10_000 }, async (t) => {
    const file = await storageFile(t);
    const inputs: string[][] = [];
    t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
      inputs.push(messages.flatMap((m) => m.role === "user" ? [String(m.content)] : []));
      return fauxAssistantMessage("已回答。");
    });
    const parent = await root(file);
    const published = [{ question: "  第一条原话\n", answer: "已回答。" }];
    await killAfter(t, /fixture model in flight/, crashingRun, file, JSON.stringify(parent), "model");
    const inspected = await inspectPiRun(file, "in-flight");
    assert.equal(inspected?.state, "pending");
    assert.equal(inspected.treeWritable, false);
    assert.deepEqual(await readPiTurns(file, [parent]), published);
    assert.equal(await interruptPiGeneration(file, "missing-run", inspected.admission), false);
    assert.equal(await interruptPiGeneration(file, "in-flight", {
      ...inspected.admission, submissionId: parent.submissionId,
    }), false);
    assert.deepEqual(await inspectPiRun(file, "in-flight"), inspected);
    if (abortMarked) await killAfter(t, /fixture abort persisted/, crashingMaintenance, file);
    assert.equal(await interruptPiGeneration(file, "in-flight", inspected.admission), true);
    assert.equal(await interruptPiGeneration(file, "in-flight", inspected.admission), true);
    assert.deepEqual(await inspectPiRun(file, "in-flight"), {
      ...inspected, state: "unanswered", treeWritable: true, treeBusy: false, reason: "aborted",
    });
    assert.deepEqual(await readPiTurns(file, [parent]), published);
    await assertPiTreeWritable(file);
    assert.equal(inputs.length, 1);
    const runner = new PiRunner("", { file, runId: "continue", parent });
    try {
      assert.equal((await runner.run("新追问", callbacks)).answer, "已回答。");
      assert.deepEqual(inputs, [["  第一条原话\n"], ["  第一条原话\n", "新追问"]]);
    } finally {
      await runner.close();
    }
  });
}
