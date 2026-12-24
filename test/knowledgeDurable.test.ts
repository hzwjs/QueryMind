import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { createApp } from "../server/app.ts";
import type { KnowledgeChange, KnowledgeDetail, KnowledgeSummary } from "../server/knowledgeTypes.ts";
import type { RecoverySnapshot, RunReference } from "../server/runRecovery.ts";
import type { MvpEvent } from "../server/types.ts";

type Turn = { ref: string; run: RunReference };
type Messages = TranscriptContext["messages"];
type Browser = "first" | "second";
type Options = { browser?: Browser; mode?: "enterprise"; parent?: Turn };

function call(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function userMessage(messages: Messages) {
  const user = [...messages].reverse().find(({ role }) => role === "user");
  assert.equal(user?.role, "user");
  assert.equal(typeof user.content, "string");
  return String(user.content);
}

function receipt(messages: Messages, tool: string) {
  const last = messages.at(-1);
  assert.equal(last?.role, "toolResult");
  assert.equal(last.toolName, tool);
  const output = last.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("");
  const split = output.indexOf("\n\n");
  return {
    meta: JSON.parse(split < 0 ? output : output.slice(0, split)),
    body: split < 0 ? "" : output.slice(split + 2),
  };
}

function lastBody(body: string) {
  const split = body.indexOf("\n\n");
  assert.ok(split >= 0, "knowledge_read includes a definition and body");
  return body.slice(split + 2);
}

function createNote(title: string, body: string, sources = ["question"]) {
  return call("knowledge_write", { action: "create", title, body, path: "业务约定", appliesTo: "合成环境", sources });
}

async function browserHarness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "querymind-knowledge-"));
  let port = 0;
  let close = async () => {};
  let clock = 10_000;
  async function restart() {
    await close();
    const app = createApp(() => ++clock, join(dir, "no-client"), dir);
    const server = app.listen(port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    port = address.port;
    close = async () => {
      const closing = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closing;
      app.locals.conversations.close();
    };
    await app.locals.conversations.ready;
  }
  t.after(async () => {
    await close();
    await rm(dir, { recursive: true, force: true });
  });
  await restart();
  const cookies = new Map<Browser, string>();
  function request(path: string, browser: Browser = "first", data?: unknown, site = "same-origin") {
    return fetch("http://127.0.0.1:" + port + "/api/mvp/" + path, {
      method: data === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", connection: "close", cookie: cookies.get(browser) ?? "", "sec-fetch-site": site },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(6_000),
    });
  }
  for (const browser of ["first", "second"] as const) {
    const session = await request("sessions", browser);
    assert.equal(session.status, 200);
    cookies.set(browser, session.headers.get("set-cookie")!.split(";")[0]);
    assert.deepEqual(await session.json(), { sessions: [] });
  }
  const post = (question: string, ref: string, { browser, mode, parent }: Options = {}) =>
    request("turns", browser, { question, recoveryRef: ref, mode, parent: parent?.run });
  const submit = async (question: string, options?: Options): Promise<Turn> => {
    const ref = randomUUID();
    const response = await post(question, ref, options);
    assert.equal(response.status, 202);
    return { ref, run: await response.json() as RunReference };
  };
  const replay = ({ run }: Turn, browser?: Browser) =>
    request("runs/" + run.runId + "/events?accessToken=" + encodeURIComponent(run.accessToken), browser);
  const events = async (turn: Turn, browser?: Browser): Promise<MvpEvent[]> => {
    const response = await replay(turn, browser);
    assert.equal(response.status, 200);
    return [...(await response.text()).matchAll(/^id: \d+\ndata: (.+)$/gm)].map(([, data]) => JSON.parse(data));
  };
  const run = async (question: string, options?: Options) => {
    const turn = await submit(question, options);
    const stream = await events(turn, options?.browser);
    const errors = stream.flatMap(({ type, data }) => {
      const result = data.result as { code?: string } | undefined;
      return type === "tool.result" && result?.code ? [{ tool: data.tool, code: result.code }] : [];
    });
    assert.equal(stream.at(-1)?.type, "run.completed", JSON.stringify({ terminal: stream.at(-1)?.data, errors }));
    return { turn, stream };
  };
  const list = async (browser?: Browser, query = "") => {
    const response = await request("knowledge?q=" + encodeURIComponent(query), browser);
    assert.equal(response.status, 200);
    return (await response.json() as { items: KnowledgeSummary[] }).items;
  };
  const detail = async (id: string, browser?: Browser, version?: number) => {
    const response = await request("knowledge/" + id + (version === undefined ? "" : "?version=" + version), browser);
    assert.equal(response.status, 200);
    return await response.json() as KnowledgeDetail;
  };
  const source = async (item: KnowledgeDetail, index: number, browser?: Browser) => {
    const response = await request("knowledge/" + item.id + "/versions/" + item.version + "/sources/" + index, browser);
    assert.equal(response.status, 200);
    return (await response.json() as { text: string }).text;
  };
  const change = (id: string, data: KnowledgeChange, browser?: Browser) => request("knowledge/" + id, browser, data);
  const snapshot = async ({ ref }: Turn, browser?: Browser) => {
    const response = await request("recovery/" + ref, browser);
    assert.equal(response.status, 200);
    return await response.json() as RecoverySnapshot;
  };
  const stop = (turn: Turn, browser?: Browser) =>
    request("runs/" + turn.run.runId + "/stop", browser, { accessToken: turn.run.accessToken });
  const assertTurnDenied = async (turn: Turn, browser?: Browser) => {
    assert.equal((await request("recovery/" + turn.ref, browser)).status, 404);
    assert.equal((await replay(turn, browser)).status, 404);
    assert.equal((await post("续接失权回答", randomUUID(), { parent: turn, browser })).status, 403);
  };
  return { request, restart, post, submit, events, run, list, detail, source, change, snapshot, stop, assertTurnDenied };
}

test("enterprise knowledge crosses browser identities while same-title private sources stay private", async (t) => {
  const api = await browserHarness(t);
  const privateQuestion = "个人备注 93578160 只查单个示例";
  const enterpriseQuestion = "企业依据 18273645 统计归档区内的全部示例";
  const title = "示例计量规则";
  const privateBody = "个人偏好：单个示例，编号约定 365920.7";
  const enterpriseBody = "共用定义：归档区内的全部示例";
  const foreignUse = "沿用共用的示例计量规则";
  let privateId = "", enterpriseId = "";
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    switch (userMessage(messages)) {
      case privateQuestion:
        if (last?.role === "user") return createNote(title, privateBody);
        assert.equal(receipt(messages, "knowledge_write").meta.ok, true);
        return fauxAssistantMessage("个人笔记已准备。");
      case enterpriseQuestion: {
        const tools = new Set(getCurrentTools(messages).map(({ name }) => name));
        assert.ok(!tools.has("execute_sql") && !tools.has("memory_search"));
        assert.ok(!tools.has("validate_result") && !tools.has("render_openui"));
        assert.ok(tools.has("schema_describe") && tools.has("knowledge_write"));
        assert.doesNotMatch(JSON.stringify(messages), /93578160|365920/);
        assert.ok(tools.has("knowledge_read"));
        if (last?.role === "user") return call("knowledge_read", { id: privateId });
        if (last?.role === "toolResult" && last.toolName === "knowledge_read") {
          const read = receipt(messages, "knowledge_read");
          assert.equal(read.meta.ok, false);
          assert.doesNotMatch(read.body, /365920/);
          return createNote(title, enterpriseBody);
        }
        assert.equal(receipt(messages, "knowledge_write").meta.ok, true);
        return fauxAssistantMessage("企业笔记已准备。");
      }
      case foreignUse: {
        assert.doesNotMatch(JSON.stringify(messages), /93578160|365920/);
        if (last?.role === "user") return call("memory_search", { query: "18273645" });
        if (last?.role === "toolResult" && last.toolName === "memory_search") {
          const blocked = receipt(messages, "memory_search");
          assert.equal(blocked.body, "");
          assert.equal(blocked.meta.metadata.hitCount, 0);
          return call("knowledge_search", { query: title });
        }
        if (last?.role === "toolResult" && last.toolName === "knowledge_search") {
          const items = receipt(messages, "knowledge_search").body.split("\n").map((line) => JSON.parse(line));
          assert.deepEqual(items.map(({ id, scope }) => [id, scope]), [[enterpriseId, "enterprise"]]);
          return call("knowledge_read", { id: enterpriseId });
        }
        assert.equal(lastBody(receipt(messages, "knowledge_read").body), enterpriseBody);
        return fauxAssistantMessage(enterpriseBody);
      }
      default:
        return fauxAssistantMessage("确认。");
    }
  });
  const personal = await api.run(privateQuestion);
  const personalItem = (await api.list())[0];
  assert.ok(personalItem);
  privateId = personalItem.id;
  assert.equal(personalItem.scope, "personal");
  const enterprise = await api.run(enterpriseQuestion, { mode: "enterprise" });
  const enterpriseItem = (await api.list("second"))[0];
  assert.ok(enterpriseItem);
  enterpriseId = enterpriseItem.id;
  assert.equal(enterpriseItem.scope, "enterprise");
  assert.notEqual(enterpriseId, privateId);
  assert.deepEqual((await api.list("first", title)).map(({ scope }) => scope).sort(), ["enterprise", "personal"]);
  assert.deepEqual((await api.list("second", title)).map(({ id }) => id), [enterpriseId]);
  assert.equal((await api.request("knowledge/" + privateId, "second")).status, 404);
  assert.equal((await api.request("knowledge/" + privateId + "/versions/1/sources/1", "second")).status, 404);
  const detail = await api.detail(enterpriseId, "second");
  assert.equal(detail.body, enterpriseBody);
  assert.equal(detail.appliesTo, "合成环境");
  assert.equal(detail.sources[0].kind, "question");
  assert.equal(await api.source(detail, detail.sources[0].index, "second"), enterpriseQuestion);
  assert.equal(detail.canDelete, false);
  assert.equal((await api.change(enterpriseId, { action: "delete", baseVersion: 1 }, "second")).status, 404);
  assert.equal((await api.post("混用上下文", randomUUID(), { mode: "enterprise", parent: personal.turn })).status, 409);
  assert.equal((await api.request("recovery/" + enterprise.turn.ref, "second")).status, 404);
  const lookup = await api.request("sessions/search", "second", { query: "18273645" });
  assert.equal(lookup.status, 200);
  assert.deepEqual((await lookup.json() as { matches: unknown[] }).matches, []);
  assert.equal((await api.request("knowledge", "second", undefined, "cross-site")).status, 404);

  const seen = await api.run(foreignUse, { browser: "second" });
  const expected = { id: enterpriseId, version: 1, title, scope: "enterprise", action: "read" };
  assert.equal(seen.stream.at(-1)?.data.answer, enterpriseBody);
  assert.deepEqual(seen.stream.at(-1)?.data.knowledge, [expected]);
  assert.ok(seen.stream.every(({ type }) => type !== "view.ready"));

  const count = model.mock.callCount();
  await api.restart();
  const shared = await api.snapshot(seen.turn, "second");
  assert.ok("published" in shared);
  assert.deepEqual(shared.published.knowledge, [expected]);
  const original = await api.snapshot(enterprise.turn);
  assert.ok("published" in original);
  assert.equal(original.mode, "enterprise");
  const directory = await (await api.request("sessions")).json() as { sessions: { ref: string; mode?: string }[] };
  assert.equal(directory.sessions.find(({ ref }) => ref === enterprise.turn.ref)?.mode, "enterprise");
  assert.equal(await api.source(await api.detail(enterpriseId, "second"), 1, "second"), enterpriseQuestion);
  assert.equal(model.mock.callCount(), count);
});

test("public correction, Agent revision and version conflict preserve traceable history", async (t) => {
  const api = await browserHarness(t);
  const initial = "企业依据：按归档日期计入";
  const oldBody = "按归档日期";
  const corrected = "从二月起按登记日期";
  const newBody = "二月起使用登记日期";
  const revised = "补充历史区间按归档日期";
  const revisedBody = "一月用归档日，二月起用登记日";
  let id = "";
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const question = userMessage(messages);
    const user = messages.at(-1)?.role === "user";
    if (question === initial) {
      if (user) return createNote("归档口径", oldBody);
      assert.equal(receipt(messages, "knowledge_write").meta.ok, true);
    } else if (question === revised) {
      if (user) return call("knowledge_write", {
        action: "revise", id, baseVersion: 2, body: revisedBody, appliesTo: "一月至二月", sources: ["question"],
      });
      const { meta } = receipt(messages, "knowledge_write");
      assert.deepEqual({ id: meta.id, version: meta.version }, { id, version: 3 });
    } else if (question === "尝试覆盖旧版本") {
      if (user) return call("knowledge_write", { action: "revise", id, baseVersion: 1, body: "旧请求的修订", sources: ["question"] });
      const { body } = receipt(messages, "knowledge_write");
      const conflict = JSON.parse(body);
      assert.equal(conflict.code, "knowledge_conflict");
      assert.equal(conflict.currentVersion, 3);
      assert.match(body, /一月用归档日/);
      return fauxAssistantMessage("版本冲突，未保存。");
    } else if (question === "恢复首版") {
      if (user) return call("knowledge_write", { action: "rollback", id, baseVersion: 3, version: 1 });
      assert.equal(receipt(messages, "knowledge_write").meta.version, 4);
    } else if (question === "读取已排除的约定") {
      if (user) return call("knowledge_read", { id, version: 1 });
      const { meta, body } = receipt(messages, "knowledge_read");
      assert.equal(meta.ok, false);
      assert.doesNotMatch(body, /归档日期/);
      return fauxAssistantMessage("该笔记不可用。");
    } else if (question === "撤回共用约定") {
      if (user) return call("knowledge_write", { action: "withdraw", id, baseVersion: 4 });
      assert.equal(receipt(messages, "knowledge_write").meta.version, 5);
    } else if (question === "从撤回恢复第三版") {
      if (user) return call("knowledge_write", { action: "rollback", id, baseVersion: 5, version: 3 });
      const { meta } = receipt(messages, "knowledge_write");
      assert.equal(meta.ok, true);
      assert.equal(meta.version, 6);
    } else {
      assert.fail("Unexpected fixture question: " + question);
    }
    return fauxAssistantMessage("完成。");
  });

  await api.run(initial, { mode: "enterprise" });
  id = (await api.list())[0].id;
  const correction = await api.change(id, { action: "correct", baseVersion: 1, body: newBody, reason: corrected }, "second");
  assert.equal(correction.status, 200);
  const correctedVersion = await api.detail(id, "second");
  assert.equal(correctedVersion.version, 2);
  assert.equal(correctedVersion.body, newBody);
  assert.equal(await api.source(correctedVersion, correctedVersion.sources.at(-1)!.index, "second"), corrected);
  assert.equal((await api.detail(id, "second", 1)).body, oldBody);

  const revision = await api.run(revised, { browser: "second", mode: "enterprise" });
  assert.equal((revision.stream.at(-1)?.data.knowledge as Array<{ action: string; version: number }>)
    .some(({ action, version }) => action === "revise" && version === 3), true);
  assert.equal((await api.change(id, { action: "correct", baseVersion: 1, body: "旧表单", reason: "过期" })).status, 409);
  await api.run("尝试覆盖旧版本", { mode: "enterprise" });
  const third = await api.detail(id, "first");
  assert.equal(third.version, 3);
  assert.equal(third.body, revisedBody);
  assert.equal(third.appliesTo, "一月至二月");
  assert.equal(await api.source(third, third.sources[0].index), revised);
  assert.deepEqual(third.versions.map(({ version, action }) => [version, action]), [[3, "revise"], [2, "revise"], [1, "create"]]);

  await api.run("恢复首版", { mode: "enterprise" });
  const rolledBack = await api.detail(id);
  assert.equal(rolledBack.version, 4);
  assert.equal(rolledBack.body, oldBody);
  assert.equal(rolledBack.versions[0].restoredFrom, 1);
  assert.equal(await api.source(rolledBack, rolledBack.sources[0].index), initial);
  assert.equal((await api.change(id, { action: "exclude", baseVersion: 4 }, "second")).status, 200);
  assert.equal((await api.list("second"))[0].excluded, true);
  assert.equal((await api.list("first"))[0].excluded, false);
  await api.run("读取已排除的约定", { browser: "second" });
  assert.equal((await api.change(id, { action: "include", baseVersion: 4 }, "second")).status, 200);
  assert.equal((await api.list("second"))[0].excluded, false);
  assert.equal((await api.detail(id, "second")).body, oldBody);

  await api.run("撤回共用约定", { mode: "enterprise" });
  assert.deepEqual(await api.list("second"), []);
  assert.equal((await api.list())[0].status, "withdrawn");
  assert.equal((await api.request("knowledge/" + id + "?version=1", "second")).status, 404);
  assert.equal((await api.request("knowledge/" + id + "/versions/1/sources/1", "second")).status, 404);
  await api.run("从撤回恢复第三版", { mode: "enterprise" });
  assert.equal((await api.detail(id, "second")).body, revisedBody);
  const restoredByEditor = await api.change(id, { action: "rollback", baseVersion: 6, version: 1 });
  assert.equal(restoredByEditor.status, 200);
  assert.equal((await api.detail(id, "second")).body, oldBody);
  assert.equal((await api.change(id, { action: "delete", baseVersion: 7 })).status, 200);
  await api.restart();
  assert.deepEqual(await api.list(), []);
  assert.deepEqual(await api.list("second"), []);
  assert.equal((await api.request("knowledge/" + id + "?version=3")).status, 404);
  assert.equal((await api.request("knowledge/" + id + "/versions/3/sources/1")).status, 404);
  assert.equal((await api.change(id, { action: "rollback", baseVersion: 7, version: 3 })).status, 404);
});

test("knowledge drafts stay invisible until publication and accepted stop discards them", async (t) => {
  const api = await browserHarness(t);
  const entered = Promise.withResolvers<void>();
  let draft = "";
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext, signal?: AbortSignal) => {
    if (messages.at(-1)?.role === "user") return createNote("等候答复的笔记", "不发布的正文");
    const { meta } = receipt(messages, "knowledge_write");
    assert.equal(meta.ok, true);
    assert.match(meta.publication, /随本轮回答成功发布/);
    draft = meta.id;
    entered.resolve();
    if (signal && !signal.aborted) await once(signal, "abort");
    return fauxAssistantMessage("停止后的迟到内容");
  });
  const pending = await api.submit("准备新知识后停止", { mode: "enterprise" });
  const events = api.events(pending);
  await Promise.race([entered.promise, events.then(() => assert.fail("The staged write was not reached"))]);
  assert.deepEqual(await api.list(), []);
  assert.deepEqual(await api.list("second"), []);
  assert.equal((await api.request("knowledge/" + draft)).status, 404);
  assert.equal((await api.stop(pending, "second")).status, 403);
  assert.equal((await api.stop(pending)).status, 202);
  const stream = await events;
  assert.equal(stream.at(-1)?.type, "run.stopped");
  assert.doesNotMatch(JSON.stringify(stream), /停止后的迟到内容|不发布的正文/);

  await api.restart();
  assert.deepEqual(await api.list(), []);
  assert.deepEqual(await api.list("second"), []);
  assert.equal((await api.request("knowledge/" + draft)).status, 404);
  assert.equal((await api.events(pending)).at(-1)?.type, "run.stopped");
});

test("revising a shared note can retain its own sources by note ID, body receipt or individual source receipt", async (t) => {
  const api = await browserHarness(t);
  const firstOrigin = "公开原件第 1 条，登记日期以当地时间为准。";
  const addedOrigin = "公开原件第 2 条，补充时段按发生地理解。";
  const keepVersion = "沿用第二版原件，修订解释。";
  const keepOne = "本次只保留第一条原件。";
  let id = "";
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const question = userMessage(messages);
    const last = messages.at(-1);
    const user = last?.role === "user";
    if (question === firstOrigin) {
      if (user) return createNote("时段口径", "合成规则 v1");
      assert.equal(receipt(messages, "knowledge_write").meta.version, 1);
    } else if (question === addedOrigin) {
      if (user) return call("knowledge_write", {
        action: "revise", id, baseVersion: 1, body: "合成规则 v2", sources: [id, "question"],
      });
      assert.equal(receipt(messages, "knowledge_write").meta.version, 2);
    } else if (question === keepVersion || question === keepOne) {
      const keepingOne = question === keepOne;
      if (user) return call("knowledge_read", { id, version: 2, ...(keepingOne ? { source: 1 } : {}) });
      if (last?.role === "toolResult" && last.toolName === "knowledge_read") {
        const { meta, body } = receipt(messages, "knowledge_read");
        assert.equal(keepingOne ? body : lastBody(body), keepingOne ? firstOrigin : "合成规则 v2");
        assert.equal(typeof meta.ref, "string");
        return call("knowledge_write", { action: "revise", id, baseVersion: keepingOne ? 3 : 2,
          body: keepingOne ? "合成规则 v4" : "合成规则 v3", sources: [meta.ref] });
      }
      assert.equal(receipt(messages, "knowledge_write").meta.version, keepingOne ? 4 : 3);
    } else {
      assert.fail("Unexpected fixture question: " + question);
    }
    return fauxAssistantMessage("完成。");
  });
  await api.run(firstOrigin, { mode: "enterprise" });
  id = (await api.list("second", "时段口径"))[0].id;
  const sources = async (version: number) => {
    const detail = await api.detail(id, "second", version);
    assert.ok(detail.sources.every(({ kind, note }) => kind === "question" && note === undefined));
    return Promise.all(detail.sources.map(({ index }) => api.source(detail, index, "second")));
  };
  await api.run(addedOrigin, { browser: "second", mode: "enterprise" });
  assert.deepEqual(await sources(2), [firstOrigin, addedOrigin]);
  await api.run(keepVersion, { browser: "second", mode: "enterprise" });
  assert.deepEqual(await sources(3), [firstOrigin, addedOrigin]);
  await api.run(keepOne, { browser: "second", mode: "enterprise" });
  assert.deepEqual(await sources(4), [firstOrigin]);
  await api.restart();
  assert.deepEqual(await sources(4), [firstOrigin]);
  assert.deepEqual(await sources(2), [firstOrigin, addedOrigin]);
});

test("a cross-note source reference pins the cited original and a body reference pins the cited text", async (t) => {
  const api = await browserHarness(t);
  const original = "公开资料写明合成日期范围 0736315";
  const title = "原始日期定义";
  const body = "合成范围为三月至六月";
  let id = "", originalRef = "";
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    if (userMessage(messages) === original) {
      return last?.role === "user" ? createNote(title, body) : fauxAssistantMessage("来源完成。");
    }
    if (last?.role === "user") return call("knowledge_read", { id, version: 1, source: 1 });
    if (last?.role === "toolResult" && last.toolName === "knowledge_read") {
      const read = receipt(messages, "knowledge_read");
      if (!originalRef) {
        assert.equal(read.body, original);
        originalRef = read.meta.ref;
        return call("knowledge_read", { id, version: 1 });
      }
      assert.equal(lastBody(read.body), body);
      return createNote("二手解读", "正文和来源供对照", [originalRef, read.meta.ref]);
    }
    assert.equal(receipt(messages, "knowledge_write").meta.ok, true);
    return fauxAssistantMessage("对照完成。");
  });
  await api.run(original, { mode: "enterprise" });
  const target = (await api.list("second", title))[0];
  id = target.id;
  const detail = await api.detail(id, "second", 1);
  await api.run("并列引用原件和笔记正文", { browser: "second", mode: "enterprise" });
  const derived = (await api.list("second", "二手解读"))[0];
  const update = await api.change(id, { action: "correct", baseVersion: 1, body: "新的日期范围", reason: "样例更正" });
  assert.equal(update.status, 200);
  await api.restart();
  const cited = await api.detail(derived.id, "second");
  assert.deepEqual(cited.sources, [
    { kind: "knowledge", index: 1, label: title + " · " + detail.sources[0].label, note: { id, version: 1, source: 1 } },
    { kind: "knowledge", index: 2, label: title, note: { id, version: 1 } },
  ]);
  assert.equal(await api.source(cited, 1, "second"), original);
  assert.equal(await api.source(cited, 2, "second"), body);
  assert.equal((await api.detail(id, "second")).body, "新的日期范围");
});

test("a publication race cannot replace newer enterprise content or report the staged revision as saved", async (t) => {
  const api = await browserHarness(t);
  const staged = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  let id = "";
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    if (userMessage(messages) === "建立共同规则") {
      return messages.at(-1)?.role === "user" ? createNote("共同规则", "初版") : fauxAssistantMessage("建立。");
    }
    if (messages.at(-1)?.role === "user") return call("knowledge_write", {
      action: "revise", id, baseVersion: 1, body: "Agent 待发布", sources: ["question"],
    });
    assert.equal(receipt(messages, "knowledge_write").meta.version, 2);
    staged.resolve();
    await answer.promise;
    return fauxAssistantMessage("已保存竞争版本");
  });
  await api.run("建立共同规则", { mode: "enterprise" });
  id = (await api.list())[0].id;
  const pending = await api.submit("更改共同规则", { mode: "enterprise" });
  const events = api.events(pending);
  try {
    await Promise.race([staged.promise, events.then(() => assert.fail("The staged revision was not reached"))]);
    assert.equal((await api.detail(id, "second")).version, 1);
    assert.equal((await api.change(id, { action: "correct", baseVersion: 1, body: "浏览器已提交", reason: "公开修订" }, "second")).status, 200);
  } finally {
    answer.resolve();
  }
  const stream = await events;
  assert.equal(stream.at(-1)?.type, "run.failed");
  assert.equal(stream.at(-1)?.data.code, "knowledge_conflict");
  assert.doesNotMatch(JSON.stringify(stream), /已保存竞争版本|Agent 待发布/);
  assert.equal((await api.detail(id)).version, 2);
  assert.equal((await api.detail(id)).body, "浏览器已提交");
  await api.restart();
  assert.equal((await api.detail(id)).body, "浏览器已提交");
});

test("withdrawing access from a cited source invalidates dependent notes and old Pi branches", async (t) => {
  const api = await browserHarness(t);
  const originalText = "给企业知识用的来源说明 40281576";
  const originalBody = "记录范围代号 6382194";
  const dependentText = "维护基于原口径的汇总备注";
  const dependentBody = "汇总备注采用既有记录范围 6382194";
  const recallText = "回顾汇总备注及其来源";
  let original = "", dependent = "";
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const question = userMessage(messages);
    if (messages.at(-1)?.role === "user") {
      if (question === originalText) return createNote("依据笔记", originalBody);
      if (question === dependentText) return createNote("汇总备注", dependentBody, [original]);
      if (question === recallText) return call("knowledge_read", { id: dependent });
      return fauxAssistantMessage("应拒绝续接");
    }
    if (question === recallText) {
      assert.equal(lastBody(receipt(messages, "knowledge_read").body), dependentBody);
      return fauxAssistantMessage(dependentBody);
    }
    assert.equal(receipt(messages, "knowledge_write").meta.ok, true);
    return fauxAssistantMessage("完成写入");
  });

  await api.run(originalText, { mode: "enterprise" });
  original = (await api.list("second", "依据笔记"))[0].id;
  await api.run(dependentText, { browser: "second", mode: "enterprise" });
  dependent = (await api.list("second", "汇总备注"))[0].id;
  const derived = await api.detail(dependent, "second");
  assert.deepEqual(derived.sources[0].note, { id: original, version: 1 });
  assert.equal(await api.source(derived, derived.sources[0].index, "second"), originalBody);
  const recall = await api.run(recallText, { browser: "second" });
  assert.equal(recall.stream.at(-1)?.data.answer, dependentBody);
  assert.equal((await api.change(original, { action: "exclude", baseVersion: 1 }, "second")).status, 200);
  assert.deepEqual(await api.list("second", "汇总备注"), []);
  assert.equal((await api.request("recovery/" + recall.turn.ref, "second")).status, 404);
  assert.equal((await api.request("knowledge/" + dependent + "/versions/1/sources/1", "second")).status, 404);
  assert.equal((await api.detail(dependent, "first")).body, dependentBody);
  assert.equal((await api.change(original, { action: "include", baseVersion: 1 }, "second")).status, 200);
  assert.equal((await api.detail(dependent, "second")).body, dependentBody);

  assert.equal((await api.change(original, { action: "delete", baseVersion: 1 })).status, 200);
  for (const restart of [false, true]) {
    if (restart) await api.restart();
    assert.deepEqual(await api.list("second", "汇总备注"), []);
    assert.equal((await api.request("knowledge/" + dependent, "second")).status, 404);
    assert.equal((await api.request("knowledge/" + dependent + "/versions/1/sources/1", "second")).status, 404);
    assert.equal((await api.request("recovery/" + recall.turn.ref, "second")).status, 404);
    assert.equal((await api.request("runs/" + recall.turn.run.runId + "/events?accessToken=" +
      encodeURIComponent(recall.turn.run.accessToken), "second")).status, 404);
    assert.ok([403, 409].includes((await api.post("从失权回答继续", randomUUID(), {
      parent: recall.turn, browser: "second",
    })).status));
    const lookup = await api.request("sessions/search", "second", { query: "6382194" });
    assert.equal(lookup.status, 200);
    assert.deepEqual((await lookup.json() as { matches: unknown[] }).matches, []);
  }
});

test("a rollback reason inherits the Agent's sources and becomes inaccessible when they are deleted", async (t) => {
  const api = await browserHarness(t);
  const sourceQuestion = "登记合成依据";
  const sourceBody = "合成范围 27256103";
  const targetQuestion = "登记另一项规则";
  const targetBody = "独立说明";
  const rollbackQuestion = "根据依据补写回退原因";
  let sourceId = "", targetId = "";
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const question = userMessage(messages);
    const last = messages.at(-1);
    if (question === sourceQuestion) {
      return last?.role === "user" ? createNote("合成依据", sourceBody) : fauxAssistantMessage("完成。");
    }
    if (question === targetQuestion) {
      return last?.role === "user" ? createNote("另一项规则", targetBody) : fauxAssistantMessage("完成。");
    }
    assert.equal(question, rollbackQuestion);
    if (last?.role === "user") return call("knowledge_read", { id: sourceId });
    if (last?.role === "toolResult" && last.toolName === "knowledge_read") {
      const prior = lastBody(receipt(messages, "knowledge_read").body);
      assert.equal(prior, sourceBody);
      return call("knowledge_write", {
        action: "rollback", id: targetId, baseVersion: 1, version: 1, reason: "参考 " + prior,
      });
    }
    assert.equal(receipt(messages, "knowledge_write").meta.version, 2);
    return fauxAssistantMessage("已记录回退原因 " + sourceBody);
  });
  await api.run(sourceQuestion, { mode: "enterprise" });
  sourceId = (await api.list("second", "合成依据"))[0].id;
  await api.run(targetQuestion, { mode: "enterprise" });
  targetId = (await api.list("second", "另一项规则"))[0].id;
  const rollback = await api.run(rollbackQuestion, { browser: "second", mode: "enterprise" });
  const changed = await api.detail(targetId, "second");
  assert.equal(changed.body, targetBody);
  assert.equal(changed.versions[0].reason, "参考 " + sourceBody);
  const calls = model.mock.callCount();
  assert.equal((await api.change(sourceId, { action: "delete", baseVersion: 1 })).status, 200);
  for (const restart of [false, true]) {
    if (restart) await api.restart();
    assert.deepEqual(await api.list("second", "另一项规则"), []);
    assert.equal((await api.request("knowledge/" + targetId, "second")).status, 404);
    assert.equal((await api.request("knowledge/" + targetId + "?version=2", "second")).status, 404);
    await api.assertTurnDenied(rollback.turn, "second");
  }
  assert.equal(model.mock.callCount(), calls);
});

test("reading version history binds prior reasons even after an editor rolls back to independent content", async (t) => {
  const api = await browserHarness(t);
  const sourceQuestion = "登记合成列规则";
  const sourceBody = "合成列的展示范围 126457803";
  const targetQuestion = "输入独立定义";
  const targetBody = "首版独立定义";
  const reviseQuestion = "按源规则修改独立定义";
  const beforeDelete = "查看当前版及历史修订理由";
  const afterDelete = "从新会话读取独立定义";
  let sourceId = "", targetId = "";
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const question = userMessage(messages);
    const last = messages.at(-1);
    const user = last?.role === "user";
    if (question === sourceQuestion) {
      return user ? createNote("合成列规则", sourceBody) : fauxAssistantMessage("完成。");
    }
    if (question === targetQuestion) {
      return user ? createNote("独立定义", targetBody) : fauxAssistantMessage("完成。");
    }
    if (question === reviseQuestion) {
      if (user) return call("knowledge_read", { id: sourceId });
      if (last?.role === "toolResult" && last.toolName === "knowledge_read") {
        const prior = lastBody(receipt(messages, "knowledge_read").body);
        assert.equal(prior, sourceBody);
        return call("knowledge_write", { action: "revise", id: targetId, baseVersion: 1, body: "第二版", reason: prior, sources: [sourceId] });
      }
      assert.equal(receipt(messages, "knowledge_write").meta.version, 2);
      return fauxAssistantMessage("完成。");
    }
    assert.ok(question === beforeDelete || question === afterDelete);
    if (user) return call("knowledge_read", { id: targetId, version: 3 });
    const read = receipt(messages, "knowledge_read");
    const { versions } = JSON.parse(read.body.slice(0, read.body.indexOf("\n\n"))) as KnowledgeDetail;
    assert.equal(lastBody(read.body), targetBody);
    if (question === beforeDelete) {
      assert.equal(versions.find(({ version }) => version === 2)?.reason, sourceBody);
      return fauxAssistantMessage("旧修订理由：" + sourceBody);
    }
    assert.deepEqual(versions.map(({ version }) => version), [3, 1]);
    return fauxAssistantMessage(targetBody);
  });
  await api.run(sourceQuestion, { mode: "enterprise" });
  sourceId = (await api.list("first", "合成列规则"))[0].id;
  await api.run(targetQuestion, { mode: "enterprise" });
  targetId = (await api.list("first", "独立定义"))[0].id;
  await api.run(reviseQuestion, { browser: "second", mode: "enterprise" });
  assert.equal((await api.change(targetId, { action: "rollback", baseVersion: 2, version: 1 })).status, 200);
  const historical = await api.run(beforeDelete, { browser: "second" });
  assert.match(String(historical.stream.at(-1)?.data.answer), /126457803/);
  const calls = model.mock.callCount();
  assert.equal((await api.change(sourceId, { action: "delete", baseVersion: 1 })).status, 200);
  await api.assertTurnDenied(historical.turn, "second");
  await api.restart();
  await api.assertTurnDenied(historical.turn, "second");
  assert.equal(model.mock.callCount(), calls);
  const current = await api.detail(targetId, "second");
  assert.equal(current.body, targetBody);
  assert.deepEqual(current.versions.map(({ version }) => version), [3, 1]);
  assert.equal((await api.request("knowledge/" + targetId + "?version=2", "second")).status, 404);
  const fresh = await api.run(afterDelete, { browser: "second" });
  assert.equal(fresh.stream.at(-1)?.data.answer, targetBody);
});

test("withdrawing enterprise knowledge closes prior consumer branches and hides derived notes", async (t) => {
  const api = await browserHarness(t);
  const sourceQuestion = "企业发布原始范围";
  const sourceBody = "供演示的有效范围 8873014";
  const readQuestion = "读取共用范围";
  const followQuestion = "复述上一轮范围";
  const derivedQuestion = "以共用范围建立附注";
  const freshQuestion = "读取恢复后的共用范围";
  let sourceId = "";
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const question = userMessage(messages);
    const user = messages.at(-1)?.role === "user";
    if (question === sourceQuestion) {
      return user ? createNote("共用范围", sourceBody) : fauxAssistantMessage("完成。");
    }
    if (question === derivedQuestion) {
      return user ? createNote("依赖共用范围的附注", "源范围的应用说明", [sourceId]) : fauxAssistantMessage("完成。");
    }
    if (question === followQuestion) return fauxAssistantMessage(sourceBody);
    assert.ok(question === readQuestion || question === freshQuestion);
    if (user) return call("knowledge_read", { id: sourceId });
    const read = receipt(messages, "knowledge_read");
    assert.equal(read.meta.metadata.version, question === freshQuestion ? 3 : 1);
    assert.equal(lastBody(read.body), sourceBody);
    return fauxAssistantMessage(sourceBody);
  });
  await api.run(sourceQuestion, { mode: "enterprise" });
  sourceId = (await api.list("second", "共用范围"))[0].id;
  const read = await api.run(readQuestion, { browser: "second" });
  const follow = await api.run(followQuestion, { parent: read.turn, browser: "second" });
  await api.run(derivedQuestion, { browser: "second", mode: "enterprise" });
  const derived = (await api.list("second", "依赖共用范围的附注"))[0].id;
  assert.equal((await api.detail(derived, "second")).sources[0].note?.id, sourceId);
  const calls = model.mock.callCount();
  assert.equal((await api.change(sourceId, { action: "withdraw", baseVersion: 1 })).status, 200);
  for (const restart of [false, true]) {
    if (restart) await api.restart();
    await api.assertTurnDenied(read.turn, "second");
    await api.assertTurnDenied(follow.turn, "second");
    assert.deepEqual(await api.list("second", "依赖共用范围的附注"), []);
    assert.equal((await api.request("knowledge/" + derived, "second")).status, 404);
    assert.equal((await api.request("knowledge/" + derived + "/versions/1/sources/1", "second")).status, 404);
  }
  assert.equal(model.mock.callCount(), calls);
  assert.equal((await api.change(sourceId, { action: "rollback", baseVersion: 2, version: 1 })).status, 200);
  const fresh = await api.run(freshQuestion, { browser: "second" });
  assert.equal(fresh.stream.at(-1)?.data.answer, sourceBody);
});

for (const action of ["exclude", "delete", "withdraw"] as const) {
  test(`${action} during an in-flight reply aborts Pi and discards dependent drafts`, async (t) => {
    const api = await browserHarness(t);
    const started = Promise.withResolvers<void>();
    const initial = "企业知识来源 552184";
    const drafting = "按企业约定创建个人备忘";
    const withdrawing = "撤回源笔记";
    const sourceText = "企业约定中相关内容 4175628";
    let id = "", draft = "";
    let aborted = false;
    const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext, signal?: AbortSignal) => {
      const last = messages.at(-1);
      const question = userMessage(messages);
      if (question === initial) {
        return last?.role === "user" ? createNote("源笔记", sourceText) : fauxAssistantMessage("源笔记完成");
      }
      if (question === withdrawing) {
        if (last?.role === "user") return call("knowledge_write", { action: "withdraw", id, baseVersion: 1 });
        assert.equal(receipt(messages, "knowledge_write").meta.version, 2);
        return fauxAssistantMessage("源笔记已撤回");
      }
      if (last?.role === "user") return call("knowledge_read", { id });
      if (last?.role === "toolResult" && last.toolName === "knowledge_read") {
        assert.equal(lastBody(receipt(messages, "knowledge_read").body), sourceText);
        return createNote("依赖来源的草稿", "下面暂存" + sourceText, [id]);
      }
      const pending = receipt(messages, "knowledge_write");
      assert.equal(pending.meta.ok, true);
      draft = pending.meta.id;
      started.resolve();
      if (signal && !signal.aborted) await once(signal, "abort");
      aborted = signal?.aborted === true;
      return fauxAssistantMessage("迟到回答：" + sourceText);
    });
    await api.run(initial, { mode: "enterprise" });
    id = (await api.list("second", "源笔记"))[0].id;
    const pending = await api.submit(drafting, { browser: "second" });
    const events = api.events(pending, "second");
    await Promise.race([started.promise, events.then(() => assert.fail("The dependent draft was not reached"))]);
    assert.equal((await api.request("knowledge/" + draft, "second")).status, 404);
    if (action === "withdraw") {
      const admin = await api.run(withdrawing, { mode: "enterprise" });
      assert.equal(admin.stream.at(-1)?.data.answer, "源笔记已撤回");
    } else {
      assert.equal((await api.change(id, { action, baseVersion: 1 }, action === "exclude" ? "second" : "first")).status, 200);
    }
    const stream = await events;
    assert.equal(aborted, true);
    assert.equal(stream.at(-1)?.type, "run.stopped");
    assert.doesNotMatch(JSON.stringify(stream), /迟到回答|4175628|依赖来源的草稿/);
    const calls = model.mock.callCount();
    const blocked = () => api.post(drafting, pending.ref, { browser: "second" });
    const replay = () => api.request("runs/" + pending.run.runId + "/events?accessToken=" +
      encodeURIComponent(pending.run.accessToken), "second");
    assert.equal((await blocked()).status, 404);
    assert.equal((await replay()).status, 404);
    await api.restart();
    assert.equal((await blocked()).status, 404);
    assert.equal((await replay()).status, 404);
    assert.equal((await api.request("recovery/" + pending.ref, "second")).status, 404);
    assert.equal((await api.request("knowledge/" + draft, "second")).status, 404);
    assert.deepEqual(await api.list("second", "依赖来源的草稿"), []);
    assert.equal(model.mock.callCount(), calls);
  });
}
