import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { Harness, MemoryStorage, createRegistry, type ConversationId } from "@earendil-works/pi-durable";
import { guardProviderRequestBytes } from "../server/agentRead.ts";
import type { KnowledgeReceipt, KnowledgeTools, NoteWrite } from "../server/knowledgeContract.ts";
import { createQueryMindExtension, TurnTools } from "../server/piTools.ts";
import type { ReadAttempt, ReadSource, TurnArchive } from "../server/turnArchive.ts";

type Mode = Parameters<typeof createQueryMindExtension>[1];
type Call = [name: string, args: Record<string, unknown>];
type ProtocolObject = { properties?: Record<string, ProtocolObject>; additionalProperties?: boolean };
type Request = {
  tools?: Array<{ function: { name: string; description?: string; parameters?: ProtocolObject } }>;
  messages: Array<{ role: string; content: string; tool_call_id?: string }>;
};

const note = "b3cb1c57-ec75-4d40-a5a6-62ec82635d4a";
const question = "合成知识问答";
const answer = "完成。";
const names = ["knowledge_search", "knowledge_read", "knowledge_write"];

function receipt(kind: string, text: string, value: KnowledgeReceipt["value"] = { ok: true }): KnowledgeReceipt {
  return {
    value,
    source: { id: randomUUID(), kind, text, completeness: "complete", data: { metadata: value } },
  };
}

class Archive implements TurnArchive {
  readonly sources = new Map<string, ReadSource>();
  readonly attempts: ReadAttempt[] = [];
  access = true;
  constructor(readonly knowledge?: KnowledgeTools) {}
  checkAccess() { if (!this.access) throw new Error("内部访问状态"); }
  async saveReadSource(source: ReadSource) { this.checkAccess(); this.sources.set(source.id, source); }
  async readSource(id: string) { return this.access ? this.sources.get(id) : undefined; }
  async listHistory() { return this.access ? [...this.sources.values()] : []; }
  async recordReadAttempt(attempt: ReadAttempt) { this.attempts.push(attempt); }
  stageResult() {}
  recordQuery() {}
}

function content(request: Request) {
  const last = request.messages.at(-1)!;
  assert.equal(last.role, "tool");
  const delimiter = last.content.indexOf("\n\n");
  return {
    meta: JSON.parse(delimiter < 0 ? last.content : last.content.slice(0, delimiter)),
    body: delimiter < 0 ? "" : last.content.slice(delimiter + 2),
    callId: last.tool_call_id,
  };
}

async function pi(
  t: TestContext, archive: Archive | undefined, mode: Mode,
  respond: (request: Request, index: number) => Call | string,
  extensionOptions: Parameters<typeof createQueryMindExtension>[2] = {},
) {
  const requests: Request[] = [];
  const errors: unknown[] = [];
  const model: Model<"openai-completions"> = {
    id: "fixture", name: "Fixture", provider: "fixture", api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1", input: ["text"], reasoning: false, contextWindow: 1_048_576,
    maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const protocol = openAICompletionsApi();
  const local: typeof fetch = async (_resource, init) => {
    const request = JSON.parse(String(init?.body)) as Request;
    const index = requests.push(request) - 1;
    let response: Call | string;
    try { response = respond(request, index); }
    catch (error) { errors.push(error); response = answer; }
    const tool = Array.isArray(response)
      ? [{ index: 0, id: "call_" + index, type: "function", function: { name: response[0], arguments: JSON.stringify(response[1]) } }]
      : undefined;
    const chunk = { id: "fixture_" + index, object: "chat.completion.chunk", created: 1, model: model.id, choices: [{
      index: 0, delta: tool ? { tool_calls: tool } : { content: response }, finish_reason: tool ? "tool_calls" : "stop",
    }] };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  };
  const models = createModels();
  models.setProvider(guardProviderRequestBytes(createProvider<"openai-completions">({
    id: model.provider, models: [model], baseUrl: model.baseUrl,
    auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: { apiKey: randomUUID() } }) } },
    api: {
      stream: (selected, transcript, options) => protocol.stream(selected, transcript, { ...options, fetch: local }),
      streamSimple: (selected, transcript, options) => protocol.streamSimple(selected, transcript, { ...options, fetch: local }),
    },
  })));
  const registry = createRegistry();
  const active = new Map<ConversationId, TurnTools>();
  registry.install(createQueryMindExtension(active, mode, extensionOptions));
  const harness = await Harness.open(new MemoryStorage(), { models, registry, settings: {
    stream: { maxRetries: 0 },
  } }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const conversation = await harness.root(BACKGROUND_CONTEXT, { agent: { model: {
    provider: model.provider, modelId: model.id,
  } } });
  const tools = new TurnTools(undefined, archive);
  active.set(conversation.id, tools);
  t.after(() => tools.close());
  return {
    tools, requests,
    async run(expected: "done" | "unanswered" = "done") {
      const submission = await conversation.submit({ type: "input", content: question, whenBusy: "reject" }, BACKGROUND_CONTEXT);
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      if (errors.length) throw errors[0];
      assert.equal(settled.status, expected, JSON.stringify(settled));
      return (await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT)).items.flatMap(({ model }) => model ?? []);
    },
  };
}

test("observer Agent receives conversation reading and knowledge_write only", async (t) => {
  const runtime = await pi(t, undefined, "durable", (request) => {
    assert.ok(request.tools);
    assert.deepEqual(request.tools.map(({ function: { name } }) => name).sort(), ["knowledge_write", "memory_read"]);
    return answer;
  }, { learning: "background", role: "observer" });
  await runtime.run();
  assert.equal(runtime.requests.length, 1);
});

test("Agent tool descriptions stay within the compact request budget", async (t) => {
  let bytes = 0;
  const runtime = await pi(t, undefined, "durable", (request) => {
    bytes = (request.tools ?? []).reduce((total, tool) => total + Buffer.byteLength(tool.function.description ?? ""), 0);
    return answer;
  });
  await runtime.run();
  t.diagnostic(`tool description bytes ${bytes}`);
  assert.ok(bytes <= 14_000, `tool descriptions use ${bytes} bytes`);
});

for (const storage of ["memory", "durable", "enterprise"] as const) {
  test(`Pi registers the permitted tool set for ${storage} conversations`, async (t) => {
    const runtime = await pi(t, undefined, storage, (request) => {
      assert.ok(request.tools);
      const tools = request.tools.map(({ function: { name } }) => name);
      const common = ["repo_search", "repo_read", "repo_trace", "schema_databases", "schema_search", "schema_describe", "memory_read"];
      const database = ["execute_sql", "validate_result", "render_openui"];
      const allowed = [...common, ...(storage === "enterprise" ? [] : database), ...(storage === "durable" ? ["memory_search"] : []),
        ...(storage === "memory" ? [] : names)];
      assert.deepEqual(tools.sort(), allowed.sort());
      const systemMessages = request.messages.filter(({ role }) => role === "system");
      assert.equal(systemMessages.length, 1);
      assert.match(systemMessages[0]!.content, /组织用户可见回答/);
      assert.match(systemMessages[0]!.content, /默认面向非技术人员/);
      assert.match(systemMessages[0]!.content, /不得猜测技术名称的业务含义/);
      assert.match(systemMessages[0]!.content, /视图中的列名和单元格同样遵循技术名称规则/);
      assert.match(systemMessages[0]!.content, /状态码没有有据的业务名称时/);
      assert.match(systemMessages[0]!.content, /正文和视图都禁止出现原始代码/);
      assert.match(systemMessages[0]!.content, /正文不要完整重复视图中的明细/);
      assert.match(systemMessages[0]!.content, /标题、说明和表格分行组织/);
      assert.match(systemMessages[0]!.content, /标题独占一行，表格或图表放在后续独立行/);
      assert.match(systemMessages[0]!.content, /heading 不得与 table 或 chart 放在同一 items 数组/);
      assert.match(systemMessages[0]!.content, /标题与说明分别独占一行，表格和图表分别独占一行/);
      assert.doesNotMatch(systemMessages[0]!.content, /created_at|申请时间/);
      assert.deepEqual(request.messages.filter(({ role, content }) => role === "user" && content === question),
        [{ role: "user", content: question }]);
      const rangeFields = ["mode", "start", "end", "query"];
      for (const { function: { name, parameters } } of request.tools) {
        const read = parameters?.properties?.read;
        assert.ok(read, name);
        assert.equal(read.additionalProperties, false, name);
        const expected = name === "validate_result" || name === "memory_read" ? [...rangeFields, "rowStart", "rowEnd", "columns"]
          : name === "schema_search" || name === "schema_describe" ? [...rangeFields, "columns"] : [...rangeFields];
        assert.deepEqual(Object.keys(read.properties ?? {}).sort(), expected.sort(), name);
      }
      const descriptions = new Map(request.tools.map(({ function: { name, description } }) => [name, description]));
      if (storage !== "enterprise") {
        assert.match(descriptions.get("render_openui") ?? "", /布局按行组织/);
        assert.match(descriptions.get("render_openui") ?? "", /表格保留完整结果/);
      }
      const catalog = descriptions.get("schema_databases");
      const schema = descriptions.get("schema_search");
      assert.ok(catalog && schema);
      assert.match(catalog, /DBX/);
      assert.match(catalog, /数据库目录/);
      assert.match(schema, /DBX/);
      assert.match(schema, /物理结构/);
      for (const description of [catalog, schema]) assert.match(description, /不包含工作区笔记/);
      assert.match(schema, /catalogOnly[^。]*表目录/);
      assert.match(schema, /跨获准数据库[^。]*分批/);
      assert.match(schema, /limit[^。]*offset[^。]*分页/);
      if (storage !== "memory") {
        const search = descriptions.get("knowledge_search");
        const read = descriptions.get("knowledge_read");
        assert.ok(search && read);
        for (const description of [search, read]) {
          assert.match(description, /工作区本地/);
          assert.match(description, /团队约定[^。]*适用期/);
          assert.match(description, /不访问业务数据库/);
        }
        for (const field of ["id", "版本", "标题", "归属", "目录", "适用范围"]) assert.ok(search.includes(field), field);
        assert.doesNotMatch(search, /摘要/);
        assert.match(read, /正文、适用范围和来源目录/);
      }
      const write = descriptions.get("knowledge_write");
      if (storage === "enterprise") {
        assert.ok(write);
        assert.match(write, /^在企业知识会话中，用户把资料交给你整理，委托你维护团队跨会话使用的知识/);
        assert.match(write, /是否发布、如何组织和选用哪些依据由你判断/);
        assert.match(write, /会话归发起人，文字回复不会产生共享笔记/);
        assert.match(write, /企业条目和选定原件可由同一授权范围的成员跨会话复用/);
        assert.match(write, /sources 含 question 时共享本轮用户原话全文/);
        assert.match(write, /来源限本企业知识会话原话、获准的仓库原件、正式 Schema 或企业笔记/);
        assert.match(write, /写入随本轮回答成功发布/);
      } else if (storage === "durable") {
        assert.ok(write);
        assert.match(write, /维护个人笔记/);
        assert.doesNotMatch(write, /维护团队跨会话使用的知识|同一授权范围|共享本轮用户原话全文/);
      }
      return answer;
    });
    await runtime.run();
    assert.equal(runtime.requests.length, 1);
  });
}

test("Pi sends selected knowledge, source originals and full long bodies through protocol conversion", async (t) => {
  const original = "历史原件\n保留原始标点🙂\n定位末行";
  const body = "适用范围\n" + "合成笔记的一行🙂\n".repeat(2_600) + "全量正文末尾";
  const hits = JSON.stringify({ id: note, version: 2, title: "合成笔记", scope: "enterprise" });
  assert.ok(Buffer.byteLength(body) > 50 * 1024);
  assert.ok(body.split("\n").length > 2_000);
  const archive = new Archive({
    mode: "personal",
    async search(query) {
      assert.deepEqual(query, { query: "", scope: "enterprise", path: "工作指引" });
      return receipt("knowledge_search", hits, { ok: true, hitCount: 1 });
    },
    async read(input) {
      assert.deepEqual(input, { id: note, version: 2, ...(input.source ? { source: 1 } : {}) });
      return receipt(input.source ? "knowledge_source" : "knowledge_read", input.source ? original : body);
    },
    async write() { assert.fail("A read must not write"); },
  });
  const runtime = await pi(t, archive, "durable", (request, index) => {
    if (index === 0) return ["knowledge_search", { query: "", scope: "enterprise", path: "工作指引" }];
    const sent = content(request);
    if (index === 1) {
      assert.equal(sent.body, hits);
      return ["knowledge_read", { id: note, version: 2, read: { mode: "full" } }];
    }
    if (index === 2) {
      assert.equal(sent.body, body);
      assert.deepEqual(sent.meta.delivered, { start: 0, end: body.length });
      return ["knowledge_read", { id: note, version: 2, source: 1, read: { mode: "info" } }];
    }
    if (index === 3) {
      assert.equal(sent.body, "");
      assert.equal(sent.meta.bytes, Buffer.byteLength(original));
      return ["memory_read", { ref: sent.meta.ref, read: { mode: "range", start: 5 } }];
    }
    assert.equal(sent.body, original.slice(5));
    return answer;
  });
  const entries = await runtime.run();
  assert.equal(runtime.requests.length, 5);
  assert.equal(archive.attempts.filter(({ status }) => status === "responded").length, 3);
  assert.doesNotMatch(JSON.stringify(entries.filter(({ role }) => role === "toolResult")), /全量正文末尾|定位末行/);
});

test("empty history and knowledge searches accept an end hint beyond the last character", async (t) => {
  const archive = new class extends Archive {
    async searchHistory() {
      return { id: randomUUID(), kind: "memory_search", text: "", completeness: "complete" as const,
        data: { metadata: { hitCount: 0, complete: true } } };
    }
  }({
    mode: "personal",
    async search() { return receipt("knowledge_search", "", { ok: true, hitCount: 0 }); },
    async read() { assert.fail("Unexpected read"); },
    async write() { assert.fail("Unexpected write"); },
  });
  const runtime = await pi(t, archive, "durable", (request, index) => {
    if (index === 0) return ["knowledge_search", { query: "合成无匹配", read: { start: 0, end: 12_000 } }];
    const { meta, body } = content(request);
    assert.equal(meta.kind, index === 1 ? "knowledge_search" : "memory_search");
    assert.equal(meta.metadata.hitCount, 0);
    assert.deepEqual(meta.selected, { start: 0, end: 0 });
    assert.deepEqual(meta.delivered, { start: 0, end: 0 });
    assert.equal(meta.gap, undefined);
    assert.equal(meta.next, undefined);
    assert.equal(body, "");
    return index === 1 ? ["memory_search", { query: "合成无匹配", read: { start: 0, end: 7_000 } }] : answer;
  });
  await runtime.run();
  assert.equal(runtime.requests.length, 3);
});

test("unsupported row and column conditions never become full text requests", async (t) => {
  const sensitive = "仅供正确选段的合成原件标识";
  const archive = new Archive({
    mode: "personal",
    async search() { assert.fail("A malformed call must not reach the store"); },
    async read() { assert.fail("A malformed call must not reach the store"); },
    async write() { assert.fail("A malformed call must not reach the store"); },
  });
  await archive.saveReadSource({ id: note, toolCallId: "", kind: "repo_read", text: sensitive, completeness: "complete" });
  const calls: Call[] = [
    ["knowledge_search", { query: "", read: { rowEnd: 2 } }],
    ["knowledge_read", { id: note, read: { columns: ["合成列"] } }],
    ["knowledge_write", { action: "create", title: "合成条目", body: "合成正文", sources: ["question"], read: { rowStart: 1 } }],
    ["memory_read", { ref: note, read: { columns: ["合成列"] } }],
  ];
  const runtime = await pi(t, archive, "durable", (request, index) => {
    if (index > 0) {
      const { meta, body } = content(request);
      assert.equal(meta.code, index === calls.length ? "read_invalid" : "invalid_arguments");
      assert.match(body || JSON.stringify(meta), /rowStart|rowEnd|columns/);
      assert.doesNotMatch(JSON.stringify(request), new RegExp(sensitive));
    }
    return calls[index] ?? answer;
  });
  await runtime.run();
  assert.equal(runtime.requests.length, calls.length + 1);
});

test("Pi validates write action fields and hands off a staged write with its actual call ID", async (t) => {
  const writes: Array<{ input: NoteWrite; callId: string }> = [];
  const archive = new Archive({
    mode: "personal",
    async search() { assert.fail("Unexpected search"); },
    async read() { assert.fail("Unexpected read"); },
    async write(input, callId) {
      writes.push({ input, callId });
      return input.action === "create"
        ? receipt("knowledge_write", JSON.stringify({ id: note, version: 1, pending: true }))
        : receipt("knowledge_conflict", JSON.stringify({ id: note, version: 2, difference: "当前版更新" }),
          { ok: false, code: "knowledge_conflict" });
    },
  });
  const create = { action: "create" as const, title: "合成笔记", body: "供合成测试使用", sources: ["question"] };
  const runtime = await pi(t, archive, "durable", (request, index) => {
    if (index === 0) return ["knowledge_write", { ...create, scope: "enterprise" }];
    const sent = content(request);
    if (index === 1) {
      assert.equal(sent.meta.code, "knowledge_unavailable");
      return ["knowledge_write", { action: "create", title: "缺少依据", body: "合成正文" }];
    }
    if (index === 2) {
      assert.equal(sent.meta.code, "knowledge_invalid");
      return ["knowledge_write", create];
    }
    if (index === 3) {
      assert.deepEqual(JSON.parse(sent.body), { id: note, version: 1, pending: true });
      assert.deepEqual(writes[0], { input: create, callId: sent.callId });
      return ["knowledge_write", { action: "revise", id: note, baseVersion: 1, body: "合成修订", sources: ["question"] }];
    }
    assert.equal(JSON.parse(sent.body).version, 2);
    assert.match(sent.body, /当前版更新/);
    assert.equal(writes[1].callId, sent.callId);
    return answer;
  });
  await runtime.run();
  assert.equal(writes.length, 2);
});

test("a denied turn stops before the first model request or knowledge operation", async (t) => {
  let invoked = 0;
  const archive = new Archive({
    mode: "enterprise",
    async search() { invoked++; return { value: { ok: false } }; },
    async read() { invoked++; return { value: { ok: false } }; },
    async write() { invoked++; return { value: { ok: false } }; },
  });
  archive.access = false;
  const runtime = await pi(t, archive, "enterprise", () => assert.fail("The transport must not be called"));
  const entries = await runtime.run("unanswered");
  assert.deepEqual(runtime.requests, []);
  assert.equal(invoked, 0);
  assert.ok(!entries.some(({ role }) => role === "toolResult"));
  assert.equal(archive.sources.size, 0);
});

test("revocation during a read stops before archiving the receipt or sending a second model request", async (t) => {
  let reads = 0;
  const archive = new Archive({
    mode: "enterprise",
    async search() { assert.fail("Unexpected search"); },
    async read() {
      reads++;
      archive.access = false;
      return receipt("knowledge_read", "失权原件");
    },
    async write() { assert.fail("Unexpected write"); },
  });
  const runtime = await pi(t, archive, "enterprise", (_request, index) => {
    assert.equal(index, 0, "No provider request is permitted after revocation");
    return ["knowledge_read", { id: note }];
  });
  const entries = await runtime.run("unanswered");
  assert.equal(reads, 1);
  assert.equal(runtime.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(runtime.requests), /失权原件|内部访问状态/);
  const toolResults = entries.filter(({ role }) => role === "toolResult");
  assert.equal(toolResults.length, 1);
  assert.match(JSON.stringify(toolResults), /lookup_failed/);
  assert.doesNotMatch(JSON.stringify(toolResults), /失权原件|内部访问状态/);
  assert.equal(archive.sources.size, 0);
  assert.equal(archive.attempts.length, 0);
});

test("a canceled knowledge operation cannot hand its late receipt to the model", async (t) => {
  const started = Promise.withResolvers<void>();
  const returned = Promise.withResolvers<KnowledgeReceipt>();
  const archive = new Archive({
    mode: "enterprise",
    async search() { assert.fail("Unexpected search"); },
    async read() { assert.fail("Unexpected read"); },
    async write() { started.resolve(); return returned.promise; },
  });
  const runtime = await pi(t, archive, "enterprise", (request, index) => {
    if (index === 0) return ["knowledge_write", { action: "create", title: "合成笔记", body: "合成正文", sources: ["question"] }];
    assert.equal(content(request).meta.code, "canceled");
    assert.doesNotMatch(JSON.stringify(request), /迟到的回执/);
    return answer;
  });
  const run = runtime.run();
  await Promise.race([started.promise, run.then(() => assert.fail("Tool did not start"))]);
  await runtime.tools.cancel();
  returned.resolve(receipt("knowledge_write", "迟到的回执"));
  await run;
  assert.equal(archive.sources.size, 0);
  assert.equal(archive.attempts.length, 0);
});
