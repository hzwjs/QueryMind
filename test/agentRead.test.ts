import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage, type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import { AgentRead, AgentReadError, estimatedTokens, guardProviderRequestBytes, sourceInfo, type ReadOptions } from "../server/agentRead.ts";
import { DbxMcpClient } from "../server/dbxMcpClient.ts";
import { createQueryMindExtension, TurnTools } from "../server/piTools.ts";
import type { ReadAttempt, ReadSource, TurnArchive } from "../server/turnArchive.ts";

type WireMessage = { role: string; content: string; tool_call_id?: string };
type WireRequest = {
  messages: WireMessage[];
  tools?: { function: { name: string; description: string } }[];
  max_completion_tokens?: number;
  max_tokens?: number;
};
type Call = { name: string; args: object };
type ReadHeader = {
  ref: string;
  origin?: string;
  version: string;
  code?: string;
  completeness: string;
  bytes: number;
  lines: number;
  selected: { start: number; end: number };
  delivered: { start: number; end: number };
  metadata?: { resultId?: string; executionId?: string; defaultDatabase?: string; databaseCount?: number; nextOffset?: number };
  gap?: { reason: string; start: number; end: number } | "info";
  next?: number;
  previousDelivery?: { start: number; end: number; next?: number };
  window?: { window: number; inputLimit?: number; otherInputEstimate: number; responseReserve: number; basis: string;
    availableEstimate?: number; maxRequestBytes?: number };
};

const complete = "读取完成。";
const call = (name: string, args: object): Call => ({ name, args });

function modelReceipt(content: string): { header: ReadHeader; text: string } {
  const separator = content.indexOf("\n\n");
  const header = JSON.parse(separator < 0 ? content : content.slice(0, separator)) as ReadHeader;
  return { header, text: separator < 0 ? "" : content.slice(separator + 2) };
}

function latestReceipts(request: WireRequest) {
  const receipts = [];
  for (let index = request.messages.length - 1; request.messages[index]?.role === "tool"; index--) {
    receipts.unshift(modelReceipt(request.messages[index].content));
  }
  return receipts;
}

class Archive implements TurnArchive {
  readonly sources = new Map<string, ReadSource>();
  readonly attempts: ReadAttempt[] = [];
  readonly denied = new Set<string>();
  async saveReadSource(source: ReadSource) { this.sources.set(source.id, source); }
  async readSource(id: string) { return this.denied.has(id) ? undefined : this.sources.get(id); }
  visibleStoredSources(ids: readonly string[]) {
    return new Set(ids.filter((id) => this.sources.has(id) && !this.denied.has(id)));
  }
  async listHistory() { return [...this.sources.values()].filter(({ id }) => !this.denied.has(id)); }
  async recordReadAttempt(attempt: ReadAttempt) { this.attempts.push(attempt); }
  stageResult() {}
  recordQuery() {}
}

async function temporaryRepository(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "querymind-reading-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function reply(answer: string | Call[], index: number) {
  const toolCalls = Array.isArray(answer) ? answer.map(({ name, args }, toolIndex) => ({
    index: toolIndex, id: `call_${index}_${toolIndex}`, type: "function",
    function: { name, arguments: JSON.stringify(args) },
  })) : undefined;
  const delta = Array.isArray(answer) ? { tool_calls: toolCalls } : { content: answer };
  const json = {
    id: `response_${index}`, object: "chat.completion.chunk", created: 1, model: "offline",
    choices: [{ index: 0, delta, finish_reason: toolCalls ? "tool_calls" : "stop" }],
  };
  return new Response(`data: ${JSON.stringify(json)}\n\ndata: [DONE]\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function runWire(
  t: TestContext, repo: string, contextWindow: number, archive: Archive,
  respond: (request: WireRequest, index: number, setWindow: (window: number) => void) => string | Call[] | Response,
  question = "合成资料",
  expectedStatus: "done" | "unanswered" = "done",
) {
  const requests: WireRequest[] = [];
  const errors: unknown[] = [];
  const model: Model<"openai-completions"> = {
    id: "offline", name: "Offline protocol fixture", api: "openai-completions", provider: "offline",
    baseUrl: "http://localhost:1/v1", input: ["text"], reasoning: false, contextWindow, maxTokens: 512,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const actualApi = openAICompletionsApi();
  const localFetch: typeof fetch = async (_input, init) => {
    const serialized = String(init?.body);
    const request = JSON.parse(serialized) as WireRequest;
    requests.push(request);
    try {
      const limit = model.inputLimits?.maxRequestBytes;
      if (limit !== undefined) assert.ok(Buffer.byteLength(serialized) <= limit, "serialized transport body exceeds maxRequestBytes");
      const response = respond(request, requests.length - 1, (window) => { model.contextWindow = window; });
      return response instanceof Response ? response : reply(response, requests.length);
    } catch (error) {
      errors.push(error);
      return reply("fixture stopped", requests.length);
    }
  };
  const models = createModels();
  models.setProvider(guardProviderRequestBytes(createProvider<"openai-completions">({
    id: model.provider, name: "Offline protocol fixture", models: [model], baseUrl: model.baseUrl,
    auth: { apiKey: { name: "Local transport fixture", resolve: async () => ({ auth: { apiKey: randomUUID() } }) } },
    api: {
      stream: (selected, context, options) => actualApi.stream(selected, context, { ...options, fetch: localFetch }),
      streamSimple: (selected, context, options) => actualApi.streamSimple(selected, context, { ...options, fetch: localFetch }),
    },
  })));
  const active = new Map<ConversationId, TurnTools>();
  const registry = createRegistry();
  registry.install(createQueryMindExtension(active));
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, settings: {
      stream: { maxRetries: 0 },
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 10 },
    },
  }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const conversation = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: model.provider, modelId: model.id } } });
  const tools = new TurnTools(repo, archive);
  t.after(() => tools.close());
  active.set(conversation.id, tools);
  const submission = await conversation.submit({ type: "input", content: question, whenBusy: "reject" }, BACKGROUND_CONTEXT);
  const settled = await submission.wait(BACKGROUND_CONTEXT);
  if (errors.length) throw errors[0];
  assert.equal(settled.status, expectedStatus);
  const { items } = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
  return { requests, items, settled, reads: tools.reads };
}

test("Pi delivers full original bodies beyond each legacy limit after protocol conversion", async (t) => {
  const repo = await temporaryRepository(t);
  const bodies = [
    "开端" + "中文长行🙂".repeat(9_000) + "末端字节",
    "开端\n" + "测试行\n".repeat(2_300) + "末端行数",
    "开端\n" + "含空格的合成资料 ".repeat(4).concat("\n").repeat(2_500) + "末端合并",
  ];
  assert.ok(Buffer.byteLength(bodies[0]) > 50 * 1024 && bodies[0].split("\n").length < 2_000);
  assert.ok(Buffer.byteLength(bodies[1]) < 50 * 1024 && bodies[1].split("\n").length > 2_000);
  assert.ok(Buffer.byteLength(bodies[2]) > 50 * 1024 && bodies[2].split("\n").length > 2_000);
  await Promise.all(bodies.map((body, index) => writeFile(join(repo, `example-${index}.md`), body)));
  const archive = new Archive();
  const { items, requests } = await runWire(t, repo, 1_000_000, archive, (request, index) => {
    if (index === 0) return bodies.map((_, i) => call("repo_read", { path: `example-${i}.md`, read: { mode: "full" } }));
    const receipts = latestReceipts(request);
    assert.deepEqual(receipts.map(({ text }) => text), bodies);
    for (const { header, text } of receipts) {
      assert.equal(header.bytes, Buffer.byteLength(text));
      assert.deepEqual(header.delivered, { start: 0, end: text.length });
      assert.equal(header.gap, undefined);
      assert.equal(archive.sources.get(header.ref)?.text, text);
      assert.match(header.window?.basis ?? "", /Pi 转换后的请求 JSON/);
      assert.equal(header.window?.responseReserve, request.max_completion_tokens ?? request.max_tokens);
    }
    return complete;
  });
  assert.equal(requests.length, 2);
  const durableToolBody = items.flatMap(({ model }) => model ?? []).filter(({ role }) => role === "toolResult");
  assert.equal(durableToolBody.length, 3);
  assert.doesNotMatch(JSON.stringify(durableToolBody.map(({ content }) => content)), /末端字节|末端行数|末端合并/);
  assert.equal(archive.attempts.filter(({ status }) => status === "responded").length, 3);
});

test("small-window concurrent requests share room and explicit continuations recover the original", async (t) => {
  const repo = await temporaryRepository(t);
  const text = "中文🙂αxyz".repeat(1_500) + "原件末尾";
  await writeFile(join(repo, "long.md"), text);
  await writeFile(join(repo, "other.md"), "另一个候选".repeat(5_000) + "候选末尾");
  const archive = new Archive();
  let joined = "";
  let reference = "";
  let expectedPosition = 0;
  let turns = 0;
  const { requests } = await runWire(t, repo, 16_000, archive, (request, index) => {
    if (index === 0) return [call("repo_read", { path: "long.md" }), call("repo_read", { path: "other.md" })];
    const [first, concurrent] = latestReceipts(request);
    const { header, text: chunk } = first;
    if (concurrent) {
      assert.ok(concurrent.header.gap);
      assert.ok(concurrent.text.length < archive.sources.get(concurrent.header.ref)!.text.length);
      assert.ok(header.gap);
    }
    reference ||= header.ref;
    assert.equal(header.ref, reference);
    assert.equal(header.delivered.start, expectedPosition);
    assert.ok(chunk.length > 0, JSON.stringify(header));
    assert.doesNotMatch(chunk, /[\ud800-\udbff]$/);
    joined += chunk;
    expectedPosition = header.delivered.end;
    turns++;
    assert.ok(turns < 16);
    if (header.next === undefined) {
      assert.equal(joined, text);
      return complete;
    }
    assert.equal(header.next, expectedPosition);
    assert.deepEqual(header.gap, { reason: "context_or_request_limit", start: expectedPosition, end: text.length });
    return [call("memory_read", { ref: reference, read: { mode: "range", start: expectedPosition } })];
  });
  assert.ok(requests.length > 2);
  assert.ok(archive.attempts.some(({ end, status }) => status === "responded" && end === text.length));
});

test("range, search, history, and revoked references follow the explicit tool selection", async (t) => {
  const repo = await temporaryRepository(t);
  const body = "开始标记\n" + "一段注释\n".repeat(250) + "所选片段\n原文末尾";
  await writeFile(join(repo, "source.md"), body);
  const archive = new Archive();
  await archive.saveReadSource({ id: "authorized-message", toolCallId: "", kind: "user", text: "历史原话。", completeness: "complete" });
  await archive.saveReadSource({ id: "private-message", toolCallId: "", kind: "assistant", text: "隔离原话。", completeness: "complete" });
  archive.denied.add("private-message");
  let sourceRef = "";
  await runWire(t, repo, 120_000, archive, (request, index) => {
    if (index === 0) return [call("repo_read", { path: "source.md", read: { mode: "range", start: body.indexOf("所选片段"), end: body.indexOf("原文末尾") } })];
    const [{ header, text }] = latestReceipts(request);
    if (index === 1) {
      assert.equal(text, "所选片段\n");
      assert.doesNotMatch(JSON.stringify(request.messages), /开始标记|原文末尾/);
      sourceRef = header.ref;
      return [call("memory_read", { ref: sourceRef, read: { mode: "search", query: "原文末尾" } })];
    }
    if (index === 2) {
      assert.equal(header.origin, sourceRef);
      assert.deepEqual(JSON.parse(text), { start: body.indexOf("原文末尾"), end: body.length, text: "原文末尾" });
      archive.denied.add(sourceRef);
      return [call("memory_read", { ref: header.ref }), call("memory_read", { ref: "private-message" }), call("memory_read", { history: true })];
    }
    assert.deepEqual(latestReceipts(request).slice(0, 2).map(({ header }) => header.code), ["read_unavailable", "read_unavailable"]);
    const earlier = request.messages.filter(({ role }) => role === "tool").slice(0, 2);
    assert.deepEqual(earlier.map(({ content }) => modelReceipt(content).header.code), ["read_unavailable", "read_unavailable"]);
    const history = latestReceipts(request).at(-1)!.text;
    assert.match(history, /历史原话。/);
    assert.doesNotMatch(JSON.stringify(request.messages.filter(({ role }) => role === "tool")), /隔离原话|所选片段|原文末尾/);
    return complete;
  });
});

test("an explicit end beyond the source delivers its true UTF-16 range and never expands a saved range", async (t) => {
  const repo = await temporaryRepository(t);
  const archive = new Archive();
  const text = "A🙂正文末尾";
  await writeFile(join(repo, "range.md"), text);
  await runWire(t, repo, 120_000, archive, (request, index) => {
    if (index === 0) return [call("repo_read", { path: "range.md", read: { start: 1, end: 12_000 } })];
    const [{ header, text: delivered }] = latestReceipts(request);
    assert.equal(delivered, text.slice(1));
    assert.deepEqual(header.selected, { start: 1, end: text.length });
    assert.deepEqual(header.delivered, { start: 1, end: text.length });
    assert.equal(header.next, undefined);
    assert.equal(header.gap, undefined);
    return complete;
  });
  assert.ok(archive.attempts.some(({ end, status }) => end === text.length && status === "responded"));

  const reads = new AgentRead();
  const source = await reads.save("test", { text, kind: "test", completeness: "complete" });
  const invalid: ReadOptions[] = [
    { start: text.length + 1, end: 12_000 }, { start: 3, end: 1 }, { start: 2, end: 12_000 }, { end: 2 },
    { start: Number.MAX_SAFE_INTEGER + 1 }, { end: Number.MAX_SAFE_INTEGER + 1 }, { end: 1.5 }, { end: -1 },
  ];
  for (const selection of invalid) await assert.rejects(reads.offer("invalid", "memory_read", source, selection, undefined), AgentReadError);
  await assert.rejects(reads.offer("invalid-default", "memory_read", source, undefined, undefined, undefined,
    { start: 0, end: text.length + 1 }), AgentReadError);
  const { placeholder } = await reads.offer("resume", "memory_read", source, {}, undefined, undefined, { start: 1, end: 3 });
  assert.deepEqual(JSON.parse(placeholder).selected, { start: 1, end: 3 });
});

test("later requests keep the selected body byte for byte without expanding unread passages", async (t) => {
  const repo = await temporaryRepository(t);
  const first = "ONLY_THIS_RANGE\nUNREAD_SUFFIX";
  await writeFile(join(repo, "one.md"), first);
  await writeFile(join(repo, "two.md"), "SECOND_PASSAGE");
  const archive = new Archive();
  let receipt = "";
  await runWire(t, repo, 120_000, archive, (request, index) => {
    if (index === 0) return [call("repo_read", { path: "one.md", read: { end: first.indexOf("\n") } })];
    const toolMessages = request.messages.filter(({ role }) => role === "tool");
    if (index === 1) {
      receipt = toolMessages[0].content;
      assert.equal(modelReceipt(receipt).text, "ONLY_THIS_RANGE");
      return [call("repo_read", { path: "two.md" })];
    }
    assert.equal(toolMessages[0].content, receipt);
    assert.equal(modelReceipt(toolMessages[1].content).text, "SECOND_PASSAGE");
    assert.doesNotMatch(JSON.stringify(request.messages), /UNREAD_SUFFIX/);
    return complete;
  });
  assert.equal(archive.attempts.filter(({ status }) => status === "responded").length, 2);
});

test("new selections take precedence over retained body text when the model window shrinks", async (t) => {
  const repo = await temporaryRepository(t);
  const first = "FIRST_BODY".repeat(6_000);
  const next = "SECOND_BODY".repeat(250);
  await writeFile(join(repo, "one.md"), first);
  await writeFile(join(repo, "two.md"), next);
  const archive = new Archive();
  let ref = "";
  await runWire(t, repo, 22_000, archive, (request, index, setWindow) => {
    if (index === 0) return [call("repo_read", { path: "one.md" })];
    const receipts = request.messages.filter(({ role }) => role === "tool").map(({ content }) => modelReceipt(content));
    if (index === 1) {
      const received = receipts[0].text;
      assert.ok(received.length > 0 && received.length < first.length);
      assert.equal(received, first.slice(0, received.length));
      ref = receipts[0].header.ref;
      setWindow(12_000);
      return [call("repo_read", { path: "two.md" })];
    }
    assert.equal(receipts[0].header.ref, ref);
    assert.equal(receipts[0].text, "");
    assert.equal(receipts[0].header.next, 0);
    assert.deepEqual(receipts[0].header.gap, { reason: "context_or_request_limit", start: 0, end: first.length });
    assert.equal(receipts[1].text, next);
    return complete;
  });
  assert.equal(archive.attempts.filter(({ status }) => status === "responded").length, 2);
});

test("retained catalog and line selections lose their table labels when the source is withdrawn", async (t) => {
  const repo = await temporaryRepository(t);
  const archive = new class extends Archive {
    async listSourceInfo() { return (await this.listHistory()).filter((s) => s.kind === "schema_describe").map(sourceInfo); }
  }();
  const id = randomUUID();
  await archive.saveReadSource({ id, kind: "schema_describe", toolCallId: randomUUID(), text: "demo.items",
    completeness: "complete", data: { metadata: { objects: ["demo.items"] } } });
  const { requests } = await runWire(t, repo, 32_000, archive, (request, index) => {
    if (index === 0) return [call("memory_read", {})];
    if (index === 1) {
      const [{ header, text }] = latestReceipts(request);
      assert.match(text, /demo\.items/);
      return [call("memory_read", { ref: header.ref, read: { mode: "search", query: "items" } })];
    }
    if (index === 2) {
      assert.match(latestReceipts(request)[0].text, /demo\.items/);
      archive.denied.add(id);
      return [call("memory_read", {})];
    }
    const tools = request.messages.filter(({ role }) => role === "tool");
    assert.equal(tools.length, 3);
    assert.doesNotMatch(JSON.stringify(tools), /demo\.items/);
    for (const item of tools.slice(0, 2)) assert.match(item.content, /read_unavailable/);
    return complete;
  });
  assert.equal(requests.length, 4);
});

test("retention checks prior source access without fetching each large original again", async (t) => {
  const repo = await temporaryRepository(t);
  const first = "SKIP_LARGE_UNREAD_ORIGINAL".repeat(2_000);
  const visible = "SELECTED_SLICE";
  await writeFile(join(repo, "one.md"), visible + first);
  await writeFile(join(repo, "two.md"), "NEW_REQUEST");
  const archive = new Archive();
  const load = t.mock.method(archive, "readSource");
  const access = t.mock.method(archive, "visibleStoredSources");
  const reads = 12;
  let ref = "";
  await runWire(t, repo, 150_000, archive, (request, index) => {
    if (index === 0) return [call("repo_read", { path: "one.md", read: { mode: "info" } })];
    const [{ header, text }] = latestReceipts(request);
    if (index === 1) ref = header.ref;
    if (index <= reads) return [call("memory_read", { ref, read: { end: visible.length } })];
    if (index === reads + 1) {
      assert.equal(text, visible);
      load.mock.resetCalls();
      access.mock.resetCalls();
      return [call("repo_read", { path: "two.md" })];
    }
    assert.equal(text, "NEW_REQUEST");
    assert.equal(load.mock.callCount(), 1);
    assert.equal(access.mock.callCount(), 2);
    assert.deepEqual(access.mock.calls[0].arguments, [[ref]]);
    const retainedBodies = request.messages.filter(({ role }) => role === "tool")
      .map(({ content }) => modelReceipt(content).text).filter((body) => body === visible);
    assert.equal(retainedBodies.length, reads);
    return complete;
  });
});

test("compatible provider preparation reads each latest source once", async (t) => {
  const model: Model<"openai-completions"> = {
    id: "offline", name: "Offline", api: "openai-completions", provider: "offline", baseUrl: "http://localhost:1/v1",
    input: ["text"], reasoning: false, contextWindow: 40_000, maxTokens: 512,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const archive = new Archive();
  const readSource = t.mock.method(archive, "readSource");
  const reads = new AgentRead(archive);
  const source = await reads.save("read", { kind: "repo_read", text: "一次读取", completeness: "complete" });
  const { token, placeholder } = await reads.offer("read", "repo_read", source, undefined, model);
  const task = 1 as unknown as TaskId;
  await reads.beforeRequest(task, [
    { role: "user", content: "读取资料", timestamp: 0 },
    { role: "toolResult", content: [{ type: "text", text: placeholder }], isError: false, timestamp: 1,
      toolName: "repo_read", toolCallId: "read", details: { queryMindRead: token } },
  ], () => model);
  assert.equal(readSource.mock.callCount(), 0);
  const payload = { max_completion_tokens: model.maxTokens, messages: [
    { role: "user", content: "读取资料" }, { role: "tool", content: placeholder, tool_call_id: "read" },
  ] };
  const prepared = await reads.beforeProviderRequest(task, model, payload);
  assert.ok(prepared);
  assert.equal(readSource.mock.callCount(), 1);
  t.diagnostic(`latest source reads ${readSource.mock.callCount()}`);
});

test("JSON string measurements are reused during context assembly", async (t) => {
  const model: Model<"openai-completions"> = {
    id: "offline", name: "Offline", api: "openai-completions", provider: "offline", baseUrl: "http://localhost:1/v1",
    input: ["text"], reasoning: false, contextWindow: 40_000, maxTokens: 512,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const archive = new Archive();
  const reads = new AgentRead(archive);
  const source = await reads.save("read", { kind: "repo_read", text: "缓存基准".repeat(200), completeness: "complete" });
  const { token, placeholder } = await reads.offer("read", "repo_read", source, undefined, model);
  const stringify = JSON.stringify;
  let stringCalls = 0;
  t.mock.method(JSON, "stringify", (value: unknown, ...args: unknown[]) => {
    if (typeof value === "string" && value.includes("缓存基准")) stringCalls++;
    return Reflect.apply(stringify, JSON, [value, ...args]);
  });
  const task = 1 as unknown as TaskId;
  await reads.beforeRequest(task, [
    { role: "user", content: "读取资料", timestamp: 0 },
    { role: "toolResult", content: [{ type: "text", text: placeholder }], isError: false, timestamp: 1,
      toolName: "repo_read", toolCallId: "read", details: { queryMindRead: token } },
  ], () => model);
  await reads.beforeProviderRequest(task, model, { max_completion_tokens: model.maxTokens, messages: [
    { role: "user", content: "读取资料" }, { role: "tool", content: placeholder, tool_call_id: "read" },
  ] });
  t.diagnostic(`repeated source stringifications ${stringCalls}`);
  assert.ok(stringCalls <= 4, `repeated source stringifications ${stringCalls}`);
});

test("Chinese token estimation counts code points instead of UTF-16 units", () => {
  assert.equal(estimatedTokens("a".repeat(300)), 100);
  assert.equal(estimatedTokens("中".repeat(1_000)), 1_000);
  assert.equal(estimatedTokens("🙂".repeat(100)), 200);
});

test("execution metadata can be requested without column text and read back without re-executing", async (t) => {
  const archive = new Archive();
  const label = "字段" + "长".repeat(18_000);
  const execute = t.mock.method(DbxMcpClient.prototype, "executeSql", async () => ({
    columns: [label], rows: [[1]], rowCount: 1, complete: true, defaultDatabase: "db_a",
  }));
  let ref = "";
  await runWire(t, "", 120_000, archive, (request, index) => {
    if (index === 0) return [call("execute_sql", { sql: "SELECT 1", read: { mode: "info" } })];
    const [{ header, text }] = latestReceipts(request);
    if (index === 1) {
      assert.equal(text, "");
      assert.equal(header.gap, "info");
      assert.ok(header.metadata?.executionId);
      assert.equal(header.metadata?.defaultDatabase, "db_a");
      assert.equal(header.ref, header.metadata.executionId);
      ref = header.ref;
      return [call("memory_read", { ref, read: { mode: "full" } })];
    }
    assert.equal(header.ref, ref);
    assert.deepEqual(JSON.parse(text).columns, [label]);
    assert.equal(JSON.parse(text).defaultDatabase, "db_a");
    return complete;
  });
  assert.equal(execute.mock.callCount(), 1);
});

test("database catalogs use authorized adaptive reading and cannot authorize a query", async (t) => {
  const archive = new Archive();
  const databases = ["named_scope", "原序 业务库", "name with spaces"];
  const fetchDirectory = t.mock.method(DbxMcpClient.prototype, "schemaDatabases", async () => ({ databases, completeness: "unknown" }));
  let ref = "";
  await runWire(t, "", 120_000, archive, (request, index) => {
    if (index === 0) {
      assert.equal(fetchDirectory.mock.callCount(), 0);
      return [call("schema_databases", { read: { mode: "info" } })];
    }
    const [{ header, text }] = latestReceipts(request);
    if (index === 1) {
      assert.equal(text, "");
      assert.equal(header.gap, "info");
      assert.equal(header.metadata?.databaseCount, databases.length);
      assert.equal(header.completeness, "unknown");
      assert.doesNotMatch(JSON.stringify(request.messages), /named_scope|name with spaces/);
      ref = header.ref;
      return [call("memory_read", { ref, read: { mode: "full" } })];
    }
    if (index === 2) {
      assert.equal(header.ref, ref);
      assert.deepEqual(JSON.parse(text), { databases });
      return [call("execute_sql", { sql: "SELECT id FROM named_scope.samples" })];
    }
    if (index === 3) {
      assert.equal(header.code, "schema_describe_required");
      archive.denied.add(ref);
      return [call("memory_read", { ref })];
    }
    assert.equal(header.code, "read_unavailable");
    assert.doesNotMatch(JSON.stringify(request.messages), /原序 业务库|name with spaces/);
    return complete;
  });
  assert.equal(fetchDirectory.mock.callCount(), 1);
  assert.equal(archive.sources.get(ref)?.kind, "schema_databases");
});

test("database catalog and table search keep failures distinct from an empty authorized directory", async (t) => {
  const archive = new Archive();
  let attempts = 0;
  const fetchDirectory = t.mock.method(DbxMcpClient.prototype, "schemaDatabases", async () =>
    attempts++ === 0 ? { databases: [], completeness: "complete" } : { unavailable: "failed" });
  t.mock.method(DbxMcpClient.prototype, "schemaSearch", async () => { throw new Error("raw private fixture diagnostics"); });
  await runWire(t, "", 120_000, archive, (request, index) => {
    if (index === 0) return [call("schema_databases", { connection_name: "injected_fixture" })];
    const [{ header, text }] = latestReceipts(request);
    if (index === 1) {
      assert.equal(header.code, "invalid_arguments");
      assert.equal(fetchDirectory.mock.callCount(), 0);
      return [call("schema_databases", {})];
    }
    if (index === 2) {
      assert.deepEqual(JSON.parse(text), { databases: [] });
      assert.equal(header.metadata?.databaseCount, 0);
      return [call("schema_databases", {})];
    }
    if (index === 3) {
      assert.equal(header.code, "schema_databases_unavailable");
      assert.match(text, /未能读取数据库目录/);
      return [call("schema_search", { query: "fixture", catalogOnly: true })];
    }
    assert.equal(header.code, "schema_search_unavailable");
    assert.match(text, /本次.*范围.*无法判断.*匹配/);
    assert.doesNotMatch(JSON.stringify(request.messages), /raw private fixture diagnostics/);
    return complete;
  });
  assert.equal(fetchDirectory.mock.callCount(), 2);
});

test("a bad metadata range retains the completed execution and a readback reference", async (t) => {
  const archive = new Archive();
  const execute = t.mock.method(DbxMcpClient.prototype, "executeSql", async () => ({
    columns: ["n"], rows: [[1]], rowCount: 1, complete: true,
  }));
  let executionId = "";
  await runWire(t, "", 70_000, archive, (request, index) => {
    if (index === 0) return [call("execute_sql", { sql: "SELECT 1 AS n", read: { mode: "range", start: 999 } })];
    const [{ header, text }] = latestReceipts(request);
    if (index === 1) {
      const failure = header as ReadHeader & { executionId: string; executed: boolean };
      assert.equal(failure.code, "read_invalid");
      assert.equal(failure.executed, true);
      assert.ok(failure.executionId && failure.ref);
      executionId = failure.executionId;
      return [call("memory_read", { ref: failure.ref })];
    }
    assert.equal(JSON.parse(text).executionId, executionId);
    return complete;
  });
  assert.equal(execute.mock.callCount(), 1);
});

test("a rendered result is readable by its resultId through the actual last row even if the requested end is larger", async (t) => {
  const archive = new Archive();
  const rows = Array.from({ length: 77 }, (_, i) => [i + 1, "项目" + (i + 1)]);
  const execute = t.mock.method(DbxMcpClient.prototype, "executeSql", async () => ({
    columns: ["n", "label"], rows, rowCount: rows.length, complete: true,
  }));
  let resultId = "", executionId = "", resultRef = "";
  const { reads } = await runWire(t, "", 120_000, archive, (request, index) => {
    if (index === 0) return [call("execute_sql", { sql: "SELECT n, label FROM samples" })];
    const [{ header, text }] = latestReceipts(request);
    if (index === 1) {
      executionId = header.metadata!.executionId!;
      return [call("validate_result", { executionId })];
    }
    if (index === 2) {
      resultId = header.metadata!.resultId!;
      resultRef = header.ref;
      return [call("render_openui", { resultId, layout: [{ items: [{ kind: "table", columns: [{ field: "n" }] }] }] })];
    }
    if (index === 3) {
      assert.equal(header.metadata?.resultId, resultId);
      const render = request.tools?.find(tool => tool.function.name === "render_openui");
      assert.match(render?.function.description ?? "", /视图显示在本轮正文下方/);
      assert.deepEqual(request.messages.filter(message => message.role === "user").map(message => message.content), ["合成资料"]);
      return [call("memory_read", { ref: resultId, read: { mode: "range", rowStart: 70, rowEnd: 78, columns: ["label"] } })];
    }
    if (index === 4) {
      assert.equal(header.code, undefined);
      assert.equal(header.origin, resultId);
      assert.equal(resultRef, resultId);
      assert.partialDeepStrictEqual(header.metadata, {
        rowCount: 77, rowStart: 70, requestedRowEnd: 78, rowEnd: 77, endOfResult: true,
      });
      assert.deepEqual(JSON.parse(text), { columns: ["label"], rowStart: 70, rowEnd: 77, rows: rows.slice(69).map((r) => [r[1]]) });
      return [call("memory_read", { ref: resultId, read: { rowStart: 78 } })];
    }
    assert.equal(header.code, "read_invalid");
    assert.match(JSON.stringify(header), /77/);
    return complete;
  });
  assert.equal(execute.mock.callCount(), 1);
  assert.equal((await reads.get(resultId))?.id, resultId);
  assert.match([...archive.sources.values()].find(({ kind }) => kind === "render_openui")?.text ?? "", /Table/);
  assert.notEqual(resultId, executionId);
});

test("a second query keeps prior rows, a projection and execution metadata readable on the wire", async (t) => {
  const archive = new Archive();
  const firstRows = [[1, "FIRST_RESULT"], [2, "SECOND_ROW"]];
  const secondRows = [[3, "REPLACEMENT_RESULT"]];
  const execute = t.mock.method(DbxMcpClient.prototype, "executeSql", async ({ sql }: { sql: string }) => {
    const rows = sql === "SELECT 1" ? firstRows : secondRows;
    return { columns: ["n", "label"], rows, rowCount: rows.length, complete: true };
  });
  let executionId = "", resultId = "", projectedRef = "", originalReceipt = "";
  await runWire(t, "", 120_000, archive, (request, index) => {
    if (index === 0) return [call("execute_sql", { sql: "SELECT 1" })];
    const receipts = latestReceipts(request);
    const { header, text } = receipts[0];
    if (index === 1) {
      executionId = header.metadata!.executionId!;
      return [call("validate_result", { executionId, read: { rowStart: 1, rowEnd: 1, columns: ["label"] } })];
    }
    if (index === 2) {
      assert.deepEqual(JSON.parse(text).rows, [["FIRST_RESULT"]]);
      projectedRef = header.ref;
      resultId = header.origin!;
      originalReceipt = request.messages.at(-1)!.content;
      return [call("execute_sql", { sql: "SELECT 2" })];
    }
    if (index === 3) {
      assert.equal(request.messages.filter(({ role }) => role === "tool")[1].content, originalReceipt);
      assert.notEqual(header.metadata?.executionId, executionId);
      return [call("memory_read", { ref: resultId }), call("memory_read", { ref: projectedRef }),
        call("memory_read", { ref: executionId }), call("memory_read", {})];
    }
    const sources = new Map(receipts.map((receipt) => [receipt.header.ref, receipt]));
    assert.deepEqual(JSON.parse(sources.get(resultId)!.text).rows, firstRows);
    assert.deepEqual(JSON.parse(sources.get(projectedRef)!.text).rows, [["FIRST_RESULT"]]);
    assert.equal(JSON.parse(sources.get(executionId)!.text).executionId, executionId);
    const catalog = receipts.find((receipt) => ![resultId, projectedRef, executionId].includes(receipt.header.ref))!;
    const catalogRefs = catalog.text.split("\n").map((item) => JSON.parse(item).ref as string);
    assert.ok(catalogRefs.includes(resultId));
    assert.ok(catalogRefs.includes(executionId));
    return complete;
  });
  assert.equal(execute.mock.callCount(), 2);
});

test("validation can retry a failed archive write and rechecks execution and result access", async (t) => {
  const archive = new Archive();
  const execute = t.mock.method(DbxMcpClient.prototype, "executeSql", async () => ({
    columns: ["n"], rows: [[7]], rowCount: 1, complete: true,
  }));
  const save = archive.saveReadSource.bind(archive);
  let shouldFail = true;
  t.mock.method(archive, "saveReadSource", async (source: ReadSource) => {
    if (shouldFail && source.kind === "validate_result") {
      shouldFail = false;
      throw new Error("fixture write failure");
    }
    await save(source);
  });
  let executionId = "", resultId = "";
  await runWire(t, "", 120_000, archive, (request, index) => {
    if (index === 0) return [call("execute_sql", { sql: "SELECT 7" })];
    const [{ header, text }] = latestReceipts(request);
    if (index === 1) executionId = header.metadata!.executionId!;
    if (index === 2) assert.equal(header.code, "lookup_failed");
    if (index === 3) {
      assert.deepEqual(JSON.parse(text).rows, [[7]]);
      resultId = header.metadata!.resultId!;
      archive.denied.add(resultId);
    }
    if (index === 4) {
      assert.equal(header.code, "read_unavailable");
      archive.denied.delete(resultId);
      archive.denied.add(executionId);
    }
    if (index === 5) {
      assert.equal(header.code, "execution_mismatch");
      return [call("memory_read", { ref: resultId })];
    }
    if (index === 6) {
      assert.equal(header.code, "read_unavailable");
      return complete;
    }
    return [call("validate_result", { executionId })];
  });
  assert.equal(execute.mock.callCount(), 1);
  assert.equal([...archive.sources.values()].filter(({ kind }) => kind === "validate_result").length, 1);
});

test("a failed execution receipt write discards its unregistered rows", async (t) => {
  const archive = new Archive();
  const execute = t.mock.method(DbxMcpClient.prototype, "executeSql", async () => ({
    columns: ["n"], rows: [[7]], rowCount: 1, complete: true,
  }));
  let orphan: ReadSource | undefined;
  const save = archive.saveReadSource.bind(archive);
  t.mock.method(archive, "saveReadSource", async (source: ReadSource) => {
    if (source.kind === "execute_sql") {
      orphan = source;
      throw new Error("fixture execution receipt write failure");
    }
    await save(source);
  });
  await runWire(t, "", 120_000, archive, (request, index) => {
    if (index === 0) return [call("execute_sql", { sql: "SELECT 7" })];
    const [{ header, text }] = latestReceipts(request);
    if (index === 1) {
      assert.equal(header.code, "lookup_failed");
      assert.ok(orphan);
      // Restoring metadata alone cannot authorize rows from a failed registration.
      archive.sources.set(orphan.id, orphan);
      return [call("validate_result", { executionId: orphan.id })];
    }
    assert.equal(header.code, "execution_mismatch");
    assert.equal(text, "");
    return complete;
  });
  assert.equal(execute.mock.callCount(), 1);
});

test("Schema column and result row selection preserve complete evidence for SQL and OpenUI", async (t) => {
  const repo = await temporaryRepository(t);
  const archive = new Archive();
  const long = "合成注释".repeat(15_000) + "列注释末尾";
  const describe = t.mock.method(DbxMcpClient.prototype, "schemaDescribe", async () => ({
    source: "dbx" as const, completeness: "complete" as const, tables: [
      { name: "samples", columns: [{ name: "position", comment: "另一列" }, { name: "label", comment: long }] },
    ],
  }));
  const rows = Array.from({ length: 65 }, (_, index) => [index + 1, `标签 ${index + 1}`]);
  const execute = t.mock.method(DbxMcpClient.prototype, "executeSql", async () => ({
    columns: ["position", "label"], rows, rowCount: rows.length, complete: true,
  }));
  let resultId = "";
  let fullResultRef = "";
  await runWire(t, repo, 1_000_000, archive, (request, index) => {
    if (index === 0) return [call("schema_describe", { tables: ["samples"], read: { columns: ["label"] } })];
    const [{ header, text }] = latestReceipts(request);
    switch (index) {
      case 1:
        assert.match(text, /列注释末尾/);
        assert.doesNotMatch(text, /另一列/);
        return [call("execute_sql", { sql: "SELECT position, label FROM samples" })];
      case 2:
        return [call("validate_result", { executionId: header.metadata!.executionId, read: { rowStart: 64, columns: ["label"] } })];
      case 3:
        assert.deepEqual(JSON.parse(text), { columns: ["label"], rowStart: 64, rowEnd: 65, rows: [["标签 64"], ["标签 65"]] });
        fullResultRef = header.origin!;
        resultId = header.metadata!.resultId!;
        return [call("memory_read", { ref: fullResultRef })];
      case 4:
        assert.deepEqual(JSON.parse(text).rows, rows);
        return [call("render_openui", { resultId, layout: [{ items: [{ kind: "table", columns: [{ field: "label" }] }] }], read: { mode: "full" } })];
      default:
        assert.match(text, /Table/);
        assert.match(text, /标签 65/);
        return complete;
    }
  });
  assert.equal(describe.mock.callCount(), 1);
  assert.equal(execute.mock.callCount(), 1);
});

test("Pi retries a rejected provider attempt with the same selected version and range", async (t) => {
  const repo = await temporaryRepository(t);
  await writeFile(join(repo, "source.md"), "重试文本".repeat(20_000) + "文档尾部");
  const archive = new Archive();
  let firstAttempt: ReturnType<typeof modelReceipt>;
  await runWire(t, repo, 20_000, archive, (request, index) => {
    if (index === 0) return [call("repo_read", { path: "source.md" })];
    if (index === 1) {
      [firstAttempt] = latestReceipts(request);
      assert.ok(firstAttempt.header.gap);
      return Response.json({ error: { message: "Temporary fixture service unavailable" } }, { status: 503 });
    }
    const [retry] = latestReceipts(request);
    assert.equal(retry.header.ref, firstAttempt.header.ref);
    assert.deepEqual(retry.header.delivered, firstAttempt.header.delivered);
    assert.equal(retry.text, firstAttempt.text);
    return complete;
  });
  const failed = archive.attempts.find(({ status }) => status === "failed")!;
  const responded = archive.attempts.find(({ status }) => status === "responded")!;
  assert.ok(failed && responded);
  assert.notEqual(failed.id, responded.id);
  assert.deepEqual([failed.sourceId, failed.start, failed.end], [responded.sourceId, responded.start, responded.end]);
  assert.equal(archive.sources.size, 1);
});

test("the provider hook checks that access remains valid after binding a tool receipt", async (t) => {
  const repo = await temporaryRepository(t);
  await writeFile(join(repo, "source.md"), "权限变更后的原件正文");
  const archive = new Archive();
  let checks = 0;
  t.mock.method(archive, "visibleStoredSources", () => { checks++; return new Set<string>(); });
  await runWire(t, repo, 60_000, archive, (request, index) => {
    if (index === 0) return [call("repo_read", { path: "source.md" })];
    assert.equal(latestReceipts(request)[0].header.code, "read_unavailable");
    assert.doesNotMatch(JSON.stringify(request.messages), /权限变更后的原件正文/);
    return complete;
  });
  assert.equal(checks, 1);
  assert.deepEqual(archive.attempts, []);
});

test("an oversized OpenUI error retains the layout path, code, and available column list", async (t) => {
  const repo = await temporaryRepository(t);
  const archive = new Archive();
  const columns = Array.from({ length: 2_350 }, (_, index) => `synthetic_column_${index}_label`);
  t.mock.method(DbxMcpClient.prototype, "executeSql", async () => ({
    columns, rows: [columns.map(() => 1)], rowCount: 1, complete: true,
  }));
  await runWire(t, repo, 120_000, archive, (request, index) => {
    if (index === 0) return [call("execute_sql", { sql: "SELECT 1" })];
    const [{ header, text }] = latestReceipts(request);
    if (index === 1) return [call("validate_result", { executionId: header.metadata!.executionId, read: { mode: "info" } })];
    if (index === 2) return [call("render_openui", {
      resultId: header.metadata!.resultId, layout: [{ items: [{ kind: "table", columns: [{ field: "missing" }] }] }],
    })];
    assert.equal(header.code, "render_invalid");
    assert.ok(header.bytes > 50 * 1024);
    assert.match(text, /layout\[0\]\.items\[0\]/);
    assert.match(text, /synthetic_column_2349_label/);
    assert.equal((JSON.parse(text) as { code: string }).code, "render_invalid");
    return complete;
  });
});

test("a filled provider window reports a gap, and a changed window reopens the selected range", async (t) => {
  const repo = await temporaryRepository(t);
  const original = "未读取的文本".repeat(4_000);
  await writeFile(join(repo, "source.md"), original);
  const archive = new Archive();
  await runWire(t, repo, 2_000, archive, (request, index, setWindow) => {
    if (index === 0) return [call("repo_read", { path: "source.md" })];
    const [{ header, text }] = latestReceipts(request);
    if (index === 1) {
      assert.equal(text, "", JSON.stringify(header));
      assert.equal(header.next, 0);
      assert.deepEqual(header.delivered, { start: 0, end: 0 });
      assert.deepEqual(header.gap, { reason: "context_or_request_limit", start: 0, end: original.length });
      assert.ok(header.window!.otherInputEstimate + header.window!.responseReserve >= header.window!.window);
      assert.deepEqual(archive.attempts, []);
      setWindow(16_000);
      return [call("memory_read", { ref: header.ref, read: { start: original.length - 6 } })];
    }
    assert.equal(header.window?.window, 16_000);
    assert.equal(text, original.slice(-6));
    assert.deepEqual(header.delivered, { start: original.length - 6, end: original.length });
    return complete;
  }, "合成前置资料".repeat(150));
  assert.deepEqual(archive.attempts.map(({ start, end, status }) => [start, end, status]), [
    [original.length - 6, original.length, "prepared"], [original.length - 6, original.length, "responded"],
  ]);
});

test("a compacted message prefix is budgeted again against the retained read receipt", async () => {
  const model: Model<"openai-completions"> = {
    id: "offline", name: "Offline", api: "openai-completions", provider: "offline", baseUrl: "http://localhost:1/v1",
    input: ["text"], reasoning: false, contextWindow: 800, maxTokens: 256,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const archive = new Archive();
  const reads = new AgentRead(archive);
  const original = "保留的选段".repeat(40);
  const source = await reads.save("read", { kind: "repo_read", text: original, completeness: "complete" });
  const { token, placeholder } = await reads.offer("read", "repo_read", source, undefined, model);
  const task = 1 as unknown as TaskId;
  async function requestWithPrefix(prefix: string) {
    await reads.beforeRequest(task, [
      { role: "user", content: prefix, timestamp: 0 },
      { role: "toolResult", content: [{ type: "text", text: placeholder }], isError: false, timestamp: 1,
        toolName: "repo_read", toolCallId: "read", details: { queryMindRead: token } },
    ], () => model);
    const converted = {
      max_completion_tokens: model.maxTokens, messages: [
        { role: "user", content: prefix }, { role: "tool", content: placeholder, tool_call_id: "read" },
      ],
    };
    const output = await reads.beforeProviderRequest(task, model, converted) as WireRequest | undefined;
    assert.ok(output);
    return latestReceipts(output)[0];
  }
  const before = await requestWithPrefix("压缩前合成历史".repeat(100));
  assert.equal(before.header.next, 0);
  assert.equal(before.text, "");
  const after = await requestWithPrefix("合成历史摘要");
  assert.equal(after.text, original);
  assert.equal(after.header.ref, before.header.ref);
  assert.ok(after.header.window!.otherInputEstimate < before.header.window!.otherInputEstimate);
  await reads.finish(task, "responded");
  assert.deepEqual(archive.attempts.map(({ status }) => status), ["prepared", "responded"]);
});

test("a receipt removed from Pi's context can be read by reference without retaining its earlier body", async () => {
  const model: Model<"openai-completions"> = {
    id: "offline", name: "Offline", api: "openai-completions", provider: "offline", baseUrl: "http://localhost:1/v1",
    input: ["text"], reasoning: false, contextWindow: 40_000, maxTokens: 512,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const archive = new Archive();
  const reads = new AgentRead(archive);
  const text = "ORIGINAL_AFTER_COMPACTION";
  const source = await reads.save("original", { kind: "repo_read", text, completeness: "complete" });
  const first = await reads.offer("original", "repo_read", source, undefined, model);
  const again = await reads.offer("again", "memory_read", source, undefined, model);
  const user = { role: "user", content: "合成前文", timestamp: 0 } as const;
  const assistant = { ...fauxAssistantMessage("准备读取"), model: model.id, provider: model.provider };
  const makeResult = (callId: string, toolName: string, receipt: typeof first) => ({
    role: "toolResult" as const, content: [{ type: "text" as const, text: receipt.placeholder }], isError: false, timestamp: 1,
    toolName, toolCallId: callId, details: { queryMindRead: receipt.token },
  });
  const old = makeResult("original", "repo_read", first);
  const current = makeResult("again", "memory_read", again);
  const wire = (toolCallId: string, receipt: typeof first) => ({ role: "tool", content: receipt.placeholder, tool_call_id: toolCallId });
  const initial = 1 as unknown as TaskId;
  const compacted = 2 as unknown as TaskId;
  const followUp = 3 as unknown as TaskId;
  await reads.beforeRequest(initial, [user, assistant, old], () => model);
  const prepared = await reads.beforeProviderRequest(initial, model, { messages: [wire("original", first)] }) as WireRequest;
  assert.equal(modelReceipt(prepared.messages[0].content).text, text);
  await reads.finish(initial, "responded");
  assert.equal(await reads.beforeRequest(compacted, [user, assistant], () => model), undefined);
  await reads.beforeRequest(followUp, [user, assistant, old, assistant, current], () => model);
  const refreshed = await reads.beforeProviderRequest(followUp, model, { messages: [wire("original", first), wire("again", again)] }) as WireRequest;
  assert.equal(modelReceipt(refreshed.messages[0].content).text, "");
  assert.equal(modelReceipt(refreshed.messages[1].content).text, text);
  await reads.finish(followUp, "responded");
  assert.equal(archive.attempts.filter(({ status }) => status === "responded").length, 2);
});

function capWireRequest(t: TestContext, limitFor: (payload: WireRequest) => number | undefined) {
  const beforeProviderRequest = AgentRead.prototype.beforeProviderRequest;
  return t.mock.method(AgentRead.prototype, "beforeProviderRequest", function (
    this: AgentRead, taskId: TaskId, model: Model<"openai-completions">, payload: WireRequest,
  ) {
    const maxRequestBytes = limitFor(payload);
    if (maxRequestBytes !== undefined) model.inputLimits = { maxRequestBytes };
    return beforeProviderRequest.call(this, taskId, model, payload);
  });
}

function capToolReceiptSpace(t: TestContext, extraBytes: number) {
  return capWireRequest(t, (payload) => {
    if (payload.messages?.at(-1)?.role !== "tool") return undefined;
    const base = { ...payload, messages: payload.messages.map((entry) => entry.role === "tool" ? { ...entry, content: "" } : entry) };
    return Buffer.byteLength(JSON.stringify(base)) + extraBytes;
  });
}

test("known token and byte limits skip serializing impossible full bodies and preserve the prefix", async (t) => {
  for (const config of [
    { name: "context window", window: 20_000, largestProbe: 70_000 },
    { name: "request bytes", window: 1_000_000, requestSpace: 1_900, largestProbe: 3_000 },
  ]) await t.test(config.name, async (step) => {
    const root = await temporaryRepository(step);
    const original = '合成\t "例"🙂\n'.repeat(16_000);
    await writeFile(join(root, "large.md"), original);
    const archive = new Archive();
    if (config.requestSpace) capToolReceiptSpace(step, config.requestSpace);
    const stringify = JSON.stringify;
    let largest = 0;
    step.mock.method(JSON, "stringify", (value: unknown, ...args: unknown[]) => {
      if (typeof value === "string" && value.startsWith('{"ref":') && value.includes("\n\n")) {
        largest = Math.max(largest, value.length);
      }
      return Reflect.apply(stringify, JSON, [value, ...args]);
    });
    await runWire(step, root, config.window, archive, (request, index) => {
      if (index === 0) return [call("repo_read", { path: "large.md" })];
      const [{ header, text }] = latestReceipts(request);
      assert.ok(text.length > 0 && text.length < original.length);
      assert.equal(text, original.slice(0, text.length));
      assert.deepEqual(header.selected, { start: 0, end: original.length });
      assert.deepEqual(header.delivered, { start: 0, end: text.length });
      assert.equal(header.next, text.length);
      return complete;
    });
    assert.ok(largest > 0 && largest <= config.largestProbe, `${config.name}: ${largest} UTF-16 units`);
  });
});

test("compact receipts share the hard wire byte budget and keep retry ranges stable", async (t) => {
  const repo = await temporaryRepository(t);
  const original = ('"\\\n中文🙂\t').repeat(800);
  await writeFile(join(repo, "source.md"), original);
  await writeFile(join(repo, "another.md"), original);
  const archive = new Archive();
  const provider = capToolReceiptSpace(t, 620);
  let firstSelection: ReturnType<typeof latestReceipts> | undefined;
  const { requests, reads } = await runWire(t, repo, 70_000, archive, (request, index) => {
    if (index === 0) return [call("repo_read", { path: "source.md" }), call("repo_read", { path: "another.md" })];
    const receipts = latestReceipts(request);
    assert.equal(receipts.length, 2);
    assert.ok(receipts.some(({ text }) => text.length > 0));
    for (const { header, text } of receipts) {
      assert.equal(archive.sources.get(header.ref)?.text, original);
      assert.equal(header.delivered.start, 0);
      assert.equal(header.delivered.end, text.length);
      assert.equal(header.next, text.length);
      assert.equal(text, original.slice(0, header.next));
      assert.deepEqual(header.gap, { reason: "request_byte_limit", start: header.next, end: original.length });
      assert.equal(typeof header.window?.availableEstimate, "number");
      assert.ok(header.window?.maxRequestBytes);
      assert.equal(header.metadata, undefined);
    }
    if (index === 1) {
      firstSelection = receipts;
      return Response.json({ error: { message: "Temporary fixture service unavailable" } }, { status: 503 });
    }
    assert.deepEqual(receipts.map(({ header, text }) => [header.ref, header.delivered, text]),
      firstSelection?.map(({ header, text }) => [header.ref, header.delivered, text]));
    return complete;
  }, '问题也含 "引号"、\\ 和中文🙂');
  assert.equal(requests.length, 3);
  assert.equal(provider.mock.callCount(), 3);
  assert.equal(reads.requestTooLarge, false);
  const failed = archive.attempts.filter(({ status }) => status === "failed");
  const responded = archive.attempts.filter(({ status }) => status === "responded");
  assert.ok(failed.length > 0);
  assert.deepEqual(responded.map(({ sourceId, start, end }) => [sourceId, start, end]),
    failed.map(({ sourceId, start, end }) => [sourceId, start, end]));
});

test("a hard byte limit below the smallest truthful receipt fails before transport or retry", async (t) => {
  const repo = await temporaryRepository(t);
  const original = "获准原件和续读位置".repeat(4_000);
  await writeFile(join(repo, "source.md"), original);
  const archive = new Archive();
  const provider = capToolReceiptSpace(t, 80);
  const { requests, reads, items, settled } = await runWire(t, repo, 70_000, archive, (_request, index) => {
    assert.equal(index, 0);
    return [call("repo_read", { path: "source.md", read: { mode: "range", start: 80, end: 120 } })];
  }, "合成资料", "unanswered");
  assert.equal(requests.length, 1);
  assert.equal(provider.mock.callCount(), 2);
  assert.equal(settled.reason, "model_error");
  assert.equal(reads.requestTooLarge, true);
  const [source] = [...archive.sources.values()];
  assert.equal(source.text, original);
  const toolReceipt = items.flatMap(({ model }) => model ?? []).find(({ role }) => role === "toolResult");
  assert.ok(toolReceipt?.role === "toolResult" && toolReceipt.content[0]?.type === "text");
  const { header, text } = modelReceipt(toolReceipt.content[0].text);
  assert.equal(text, "");
  assert.equal(header.ref, source.id);
  assert.deepEqual(header.selected, { start: 80, end: 120 });
  assert.deepEqual(archive.attempts, []);
});

test("the wire byte limit also blocks a plain model request before any tool read", async (t) => {
  const provider = capWireRequest(t, (payload) => Buffer.byteLength(JSON.stringify(payload)) - 1);
  const archive = new Archive();
  const { requests, reads, settled } = await runWire(t, "", 70_000, archive, () => assert.fail("transport called"),
    "超过硬限制的纯文本输入", "unanswered");
  assert.deepEqual(requests, []);
  assert.equal(settled.reason, "model_error");
  assert.equal(reads.requestTooLarge, true);
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(archive.sources.size, 0);
  assert.deepEqual(archive.attempts, []);
});
