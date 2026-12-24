import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { AgentRead } from "../server/agentRead.ts";
import { createApp } from "../server/app.ts";
import { ConversationStore, positionOf, type StoredRun } from "../server/conversationStore.ts";
import type { KnowledgeDetail } from "../server/knowledgeTypes.ts";
import { PiRunner } from "../server/piRunner.ts";
import type { TurnArchive } from "../server/turnArchive.ts";
import type { MvpResult } from "../server/types.ts";

type Messages = TranscriptContext["messages"];

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "querymind-knowledge-recovery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function call(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function write(title: string, body: string, sources = ["question"]) {
  return call("knowledge_write", { action: "create", title, body, sources });
}

function question(messages: Messages) {
  return [...messages].reverse().find(({ role }) => role === "user")?.content;
}

function receipt(messages: Messages, name: string) {
  const last = messages.at(-1);
  assert.equal(last?.role, "toolResult");
  assert.equal(last.toolName, name);
  const text = last.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("");
  const split = text.indexOf("\n\n");
  return { meta: JSON.parse(split < 0 ? text : text.slice(0, split)), body: split < 0 ? "" : text.slice(split + 2) };
}

async function stage(
  store: ConversationStore, owner: string, text: string,
  options: { enterprise?: boolean; parent?: StoredRun; repository?: string; prepareArchive?: (archive: TurnArchive) => void } = {},
) {
  const run = store.claim(owner, randomUUID(), text, options.parent, options.enterprise ? "enterprise" : undefined);
  const archive = store.archive(run);
  options.prepareArchive?.(archive);
  const runner = new PiRunner(options.repository, {
    runId: run.id, requestId: run.ref, file: store.file(run), archive,
    parent: options.parent && positionOf(options.parent),
  });
  try {
    const pending = runner.run(text, { onToolStart() {}, onToolResult() {} });
    const admission = await runner.admitted();
    assert.ok(admission);
    store.admitted(run, admission);
    const output = await pending;
    assert.equal(output.status, "ready");
    const position = runner.position();
    assert.ok(position);
    return { run, archive, position, answer: runner.originalAnswer! };
  } finally {
    await runner.close();
  }
}

function publish(store: ConversationStore, turn: Awaited<ReturnType<typeof stage>>) {
  assert.equal(store.publish(turn.run, turn.position, turn.answer), true);
  return store.byId(turn.run.owner, turn.run.id)!;
}

test("restart recovers the completed Pi answer and staged enterprise knowledge together and only once", async (t) => {
  const dir = await directory(t);
  let store = new ConversationStore(dir);
  t.after(() => store.close());
  await store.ready;
  const owner = randomUUID(), reader = randomUUID();
  const original = "企业可共享原件 648103";
  const title = "待随答复发布的记录";
  let id = "";
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    if (messages.at(-1)?.role === "user") return write(title, "合成知识正文");
    const { meta } = receipt(messages, "knowledge_write");
    assert.equal(meta.version, 1);
    id = meta.id;
    return fauxAssistantMessage("已完成知识说明。");
  });
  const completed = await stage(store, owner, original, { enterprise: true });
  assert.equal(model.mock.callCount(), 2);
  assert.deepEqual(store.knowledge.list(owner, title), []);
  assert.deepEqual(store.knowledge.list(reader, title), []);
  const before = await store.snapshot(store.byId(owner, completed.run.id)!);
  assert.ok(!("published" in before));
  assert.doesNotMatch(JSON.stringify(before), /已完成知识说明/);

  // The Pi writer completed the answer, but the conversation publication
  // transaction has not been called when the directory lock is released.
  for (let iteration = 0; iteration < 3; iteration++) {
    store.close();
    store = new ConversationStore(dir);
    await store.ready;
    const row = store.byRef(owner, completed.run.ref)!;
    assert.equal(row.state, "published");
    const recovered = await store.snapshot(row);
    assert.ok("published" in recovered);
    assert.equal(recovered.published.answer, completed.answer);
    assert.deepEqual(recovered.published.knowledge, [{ id, title, version: 1, scope: "enterprise", action: "create" }]);
    const readable = store.knowledge.list(reader, title);
    assert.deepEqual(readable.map(({ id, version }) => [id, version]), [[id, 1]]);
    const note = store.knowledge.detail(reader, id);
    assert.deepEqual(note.versions.map(({ version }) => version), [1]);
    assert.equal(note.body, "合成知识正文");
    assert.equal(await store.knowledge.source({ owner: reader }, id, 1, 1), original);
    assert.equal(model.mock.callCount(), 2);
  }
});

test("a recovery conflict discards all changes in the completed turn and leaves its sibling usable", async (t) => {
  const dir = await directory(t);
  let store = new ConversationStore(dir);
  t.after(() => store.close());
  await store.ready;
  const owner = randomUUID(), reader = randomUUID();
  const initial = "建立合成规则";
  const staged = "创建附注并修改合成规则";
  const sibling = "独立的企业分支";
  const followup = "从独立分支继续";
  let id = "", draftId = "";
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    if (question(messages) === initial) {
      return last?.role === "user" ? write("合成规则", "第一版") : fauxAssistantMessage("初稿说明。");
    }
    if (question(messages) === staged) {
      if (last?.role === "user") return write("同一轮的附注", "附加内容");
      const { meta } = receipt(messages, "knowledge_write");
      if (meta.action === "create") {
        draftId = meta.id;
        return call("knowledge_write", { action: "revise", id, baseVersion: 1, body: "Agent 草稿", sources: ["question"] });
      }
      assert.equal(meta.version, 2);
      return fauxAssistantMessage("等待目录发布的答复");
    }
    if (question(messages) === sibling) return fauxAssistantMessage("分支答复。");
    assert.equal(question(messages), followup);
    assert.doesNotMatch(JSON.stringify(messages), /等待目录发布的答复|Agent 草稿/);
    return fauxAssistantMessage("分支续接完成。");
  });
  const base = publish(store, await stage(store, owner, initial, { enterprise: true }));
  id = store.knowledge.list(reader, "合成规则")[0].id;
  const pending = await stage(store, owner, staged, { parent: base });
  assert.ok(draftId);
  const independent = publish(store, await stage(store, owner, sibling, { parent: base }));
  store.changeKnowledge(reader, id, { action: "correct", baseVersion: 1, body: "其他浏览器提交的版本", reason: "合成更正" });
  assert.deepEqual(store.knowledge.list(owner, "同一轮的附注"), []);
  const requests = model.mock.callCount();
  for (let iteration = 0; iteration < 2; iteration++) {
    store.close();
    store = new ConversationStore(dir);
    await store.ready;
    const failed = store.byRef(owner, pending.run.ref)!;
    assert.equal(failed.state, "failed");
    assert.equal(failed.code, "knowledge_conflict");
    const snapshot = await store.snapshot(failed);
    assert.ok(!("published" in snapshot));
    assert.doesNotMatch(JSON.stringify(snapshot), /等待目录发布的答复|Agent 草稿|附加内容/);
    assert.deepEqual(store.knowledge.list(reader, "同一轮的附注"), []);
    assert.throws(() => store.knowledge.detail(reader, draftId), { code: "knowledge_unavailable" });
    const accepted = store.knowledge.detail(reader, id);
    assert.equal(accepted.body, "其他浏览器提交的版本");
    assert.deepEqual(accepted.versions.map(({ version, action }) => [version, action]), [[2, "revise"], [1, "create"]]);
    assert.equal(model.mock.callCount(), requests);
  }
  const branch = store.byRef(owner, independent.ref)!;
  const continued = publish(store, await stage(store, owner, followup, { parent: branch }));
  const after = await store.snapshot(continued);
  assert.ok("published" in after);
  assert.equal(after.published.answer, "分支续接完成。");
  assert.equal(after.previous.at(-1)?.transcript.answer, "分支答复。");
  assert.equal(model.mock.callCount(), requests + 1);
});

test("a conflict raised after asynchronous source resolution inherits the latest revision dependencies", async (t) => {
  const dir = await directory(t), repository = await directory(t);
  const store = new ConversationStore(dir);
  t.after(() => store.close());
  await store.ready;
  const owner = randomUUID(), editor = randomUUID();
  const sourceQuestion = "建立来源说明";
  const sourceBody = "来源中的合成标记 43910675";
  const targetQuestion = "建立目标规则";
  const slowRevision = "根据仓库原件修订目标规则";
  const concurrentRevision = "根据来源修改目标规则";
  const childQuestion = "续接差异处理";
  const derivedTitle = "差异里获得的记录";
  await writeFile(join(repository, "guide.md"), "供慢修订参考的合成资料");
  const blockedRead = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let x = "", y = "", formalRef = "";
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    const user = last?.role === "user";
    switch (question(messages)) {
      case sourceQuestion: return user ? write("来源说明", sourceBody) : fauxAssistantMessage("来源写入。");
      case targetQuestion: return user ? write("目标规则", "目标第一版") : fauxAssistantMessage("目标写入。");
      case concurrentRevision:
        if (user) return call("knowledge_read", { id: x });
        if (last?.role === "toolResult" && last.toolName === "knowledge_read") {
          const { body } = receipt(messages, "knowledge_read");
          assert.ok(body.endsWith(sourceBody));
          return call("knowledge_write", { action: "revise", id: y, baseVersion: 1, body: sourceBody, sources: [x] });
        }
        assert.equal(receipt(messages, "knowledge_write").meta.version, 2);
        return fauxAssistantMessage("新版完成。");
      case slowRevision:
        if (user) return call("repo_read", { path: "guide.md" });
        if (last?.role === "toolResult" && last.toolName === "repo_read") {
          formalRef = receipt(messages, "repo_read").meta.ref;
          return call("knowledge_write", { action: "revise", id: y, baseVersion: 1, body: "竞争草稿", sources: [formalRef] });
        }
        if (last?.role === "toolResult") {
          const result = receipt(messages, "knowledge_write");
          if (result.body) {
            const conflict = JSON.parse(result.body) as {
              code: string; currentVersion: number; differences: Array<{ field: string; current: string }>;
            };
            assert.equal(conflict.code, "knowledge_conflict");
            assert.equal(conflict.currentVersion, 2);
            const changed = conflict.differences.find(({ field }) => field === "body")!.current;
            assert.equal(changed, sourceBody);
            return write(derivedTitle, changed);
          }
          assert.equal(result.meta.ok, true);
        }
        return fauxAssistantMessage("冲突差异中记录了 " + sourceBody);
      case childQuestion: return fauxAssistantMessage("续接完成。");
      default: assert.fail("Unexpected fixture question");
    }
  });
  publish(store, await stage(store, owner, sourceQuestion, { enterprise: true }));
  x = store.knowledge.list(owner, "来源说明")[0].id;
  publish(store, await stage(store, owner, targetQuestion, { enterprise: true }));
  y = store.knowledge.list(owner, "目标规则")[0].id;
  const active = stage(store, owner, slowRevision, {
    enterprise: true,
    repository,
    prepareArchive(archive) {
      const read = archive.readSource;
      archive.readSource = async (ref) => {
        if (formalRef && ref === formalRef) {
          blockedRead.resolve();
          await release.promise;
        }
        return read(ref);
      };
    },
  });
  try {
    await Promise.race([blockedRead.promise, active.then(() => assert.fail("Expected the source read to block"))]);
    assert.equal(store.knowledge.detail(owner, y).version, 1);
    publish(store, await stage(store, editor, concurrentRevision, { enterprise: true }));
    assert.equal(store.knowledge.detail(owner, y).version, 2);
  } finally {
    release.resolve();
  }
  const conflicting = publish(store, await active);
  const result = await store.snapshot(conflicting);
  assert.ok("published" in result);
  assert.ok(result.published.answer.includes(sourceBody));
  const derived = store.knowledge.list(owner, derivedTitle)[0];
  assert.equal(store.knowledge.detail(owner, derived.id).body, sourceBody);
  const child = publish(store, await stage(store, owner, childQuestion, { parent: conflicting }));
  const calls = model.mock.callCount();

  store.changeKnowledge(owner, x, { action: "delete", baseVersion: 1 });
  assert.deepEqual({
    oldReplay: store.canReplay(conflicting),
    oldContext: store.canOpen(conflicting),
    childReplay: store.canReplay(child),
    derivedNotes: store.knowledge.list(owner, derivedTitle).length,
  }, { oldReplay: false, oldContext: false, childReplay: false, derivedNotes: 0 });
  assert.throws(() => store.claim(owner, randomUUID(), "从旧冲突继续", conflicting), /无法续接/);
  assert.throws(() => store.knowledge.detail(owner, derived.id), { code: "knowledge_unavailable" });
  assert.equal(model.mock.callCount(), calls);
});

async function withBrowserApi<T>(dir: string, port: number, work: (port: number) => Promise<T>) {
  const app = createApp(Date.now, join(dir, "no-client"), dir);
  const server = app.listen(port, "127.0.0.1");
  await once(server, "listening");
  try {
    await app.locals.conversations.ready;
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return await work(address.port);
  } finally {
    const closing = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closing;
    app.locals.conversations.close();
  }
}

function get(port: number, path: string, cookie?: string) {
  return fetch("http://127.0.0.1:" + port + "/api/mvp/" + path, {
    headers: { ...(cookie ? { cookie } : {}), "sec-fetch-site": "same-origin", connection: "close" },
    signal: AbortSignal.timeout(6_000),
  });
}

test("personal notes trace four history aliases while a second browser cannot open their originals", async (t) => {
  const dir = await directory(t);
  const identity = async (port: number) => {
    const response = await get(port, "sessions");
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    const owner = cookie.split("=")[1].split(".")[0];
    return { cookie, owner };
  };
  const { port, first, second } = await withBrowserApi(dir, 0, async (port) =>
    ({ port, first: await identity(port), second: await identity(port) }));
  const store = new ConversationStore(dir);
  t.after(() => store.close());
  await store.ready;
  const original = "个人历史原话 50317842";
  const title = "个人资料对账";
  const authorReply = "记录答复原文。";
  const schemaText = "demo.records\nrecord_id BIGINT\nsection TEXT";
  const repoText = "记录应归入各自的区段。\n原件中保留结尾。";
  const result: MvpResult = { resultId: randomUUID(), columns: ["value"], rows: [[31755]], rowCount: 1,
    complete: true, validation: { ok: true, checks: [], errors: [], warnings: [] } };
  let refs: string[] = [];
  const model = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    if (question(messages) === original) return fauxAssistantMessage(authorReply);
    if (last?.role === "user") return call("memory_search", { query: "50317842", source: "user" });
    if (last?.role === "toolResult" && last.toolName === "memory_search") {
      const hit = JSON.parse(receipt(messages, "memory_search").body) as {
        matches: Array<{ kind: string; ref: string }>; related: Array<{ kind: string; ref: string }>;
      };
      const selected = [
        hit.matches.find(({ kind }) => kind === "user"),
        hit.related.find(({ kind }) => kind === "schema_describe"),
        hit.related.find(({ kind }) => kind === "repo_read"),
        hit.related.find(({ kind }) => kind === "result"),
      ];
      refs = selected.map((source) => {
        assert.ok(source);
        assert.match(source.ref, /^search-[^/]+\/\d+\/(?:user|\d+)$/);
        return source.ref;
      });
      return write(title, "依据来自同一轮的四个原件", refs);
    }
    assert.equal(receipt(messages, "knowledge_write").meta.ok, true);
    return fauxAssistantMessage("个人笔记已形成。");
  });
  const history = await stage(store, first.owner, original);
  await history.archive.saveReadSource({ id: randomUUID(), toolCallId: randomUUID(), kind: "schema_describe",
    text: schemaText, completeness: "complete", data: { metadata: { objects: ["demo.records"] } } });
  await history.archive.saveReadSource({ id: randomUUID(), toolCallId: randomUUID(), kind: "repo_read", text: repoText,
    completeness: "complete", data: { metadata: { path: "guide/records.md" } } });
  history.archive.stageResult(result, []);
  const source = publish(store, history);
  const own = await stage(store, first.owner, "归档上次四项资料");
  publish(store, own);
  const foreign = store.archive(store.claim(second.owner, randomUUID(), "另一个浏览器的档案"));
  assert.equal(refs.length, 4);
  for (const ref of refs) assert.equal(await foreign.readSource(ref), undefined);
  const item = store.knowledge.list(first.owner, title)[0];
  const requests = model.mock.callCount();
  store.close();

  await withBrowserApi(dir, port, async (port) => {
    const personal = await get(port, "knowledge/" + item.id, first.cookie);
    assert.equal(personal.status, 200);
    const note = await personal.json() as KnowledgeDetail;
    assert.equal(note.scope, "personal");
    assert.deepEqual(note.sources.map(({ kind }) => kind), ["message", "schema", "repository", "result"]);
    assert.equal(note.sources[2].label, "guide/records.md");
    assert.doesNotMatch(JSON.stringify(note.sources), new RegExp(source.id));
    const originals = [];
    for (const { index } of note.sources) {
      const path = "knowledge/" + item.id + "/versions/1/sources/" + index;
      assert.equal((await get(port, path, second.cookie)).status, 404);
      const visible = await get(port, path, first.cookie);
      assert.equal(visible.status, 200);
      originals.push((await visible.json() as { text: string }).text);
    }
    assert.deepEqual(originals.slice(0, 3), [original, schemaText, repoText]);
    assert.deepEqual(JSON.parse(originals[3]), { rowCount: 1, complete: true, columns: ["value"], rows: [[31755]] });
    assert.equal((await get(port, "knowledge/" + item.id, second.cookie)).status, 404);
    assert.equal((await get(port, "knowledge/" + item.id, first.cookie + "invalid")).status, 404);
    assert.equal((await get(port, "recovery/" + own.run.ref, second.cookie)).status, 404);
    assert.equal(model.mock.callCount(), requests);
  });
});

test("AgentRead reopens a versioned receipt and refuses access after authorization changes", async (t) => {
  const dir = await directory(t);
  const store = new ConversationStore(dir);
  t.after(() => store.close());
  await store.ready;
  const author = randomUUID(), owner = randomUUID();
  const original = "历史首版正文\n首行\n原身末尾";
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) =>
    messages.at(-1)?.role === "user" ? write("指定版本的笔记", original) : fauxAssistantMessage("完成。"));
  publish(store, await stage(store, author, "形成首版", { enterprise: true }));
  const note = store.knowledge.list(owner, "指定版本的笔记")[0];
  const archive = store.archive(store.claim(owner, randomUUID(), "保持版本化读取回执"));
  const reads = new AgentRead(archive);
  t.after(() => reads.close());
  const initial = await archive.knowledge!.read({ id: note.id, version: 1 });
  assert.ok(initial.source);
  const saved = await reads.save(randomUUID(), initial.source);
  const selected = await reads.offer(randomUUID(), "memory_read", saved, { mode: "search", query: "原身末尾" }, undefined);
  const element = JSON.parse(selected.placeholder).ref;
  const first = await reads.get(saved.id);
  assert.ok(first);
  assert.ok(first.text.endsWith(original));
  const before = (await reads.get(element))!.text;
  assert.match(before, /原身末尾/);
  store.changeKnowledge(author, note.id, { action: "correct", baseVersion: 1, body: "当期修订正文", reason: "合成更正" });
  assert.equal(store.knowledge.detail(owner, note.id).version, 2);
  assert.equal(store.knowledge.detail(owner, note.id).body, "当期修订正文");
  assert.equal((await reads.get(saved.id))?.text, first.text);
  assert.equal((await reads.get(element))?.text, before);
  const foreign = store.archive(store.claim(randomUUID(), randomUUID(), "无法重放他人回执"));
  assert.equal(await foreign.readSource(saved.id), undefined);
  assert.equal(await foreign.readSource(element), undefined);

  const scope = process.env.QUERYMIND_ACCESS_SCOPE;
  try {
    process.env.QUERYMIND_ACCESS_SCOPE = randomUUID();
    await assert.rejects(reads.get(saved.id), { code: "knowledge_unavailable" });
    await assert.rejects(reads.get(element), { code: "knowledge_unavailable" });
  } finally {
    if (scope === undefined) delete process.env.QUERYMIND_ACCESS_SCOPE;
    else process.env.QUERYMIND_ACCESS_SCOPE = scope;
  }
  store.changeKnowledge(owner, note.id, { action: "exclude", baseVersion: 2 });
  await assert.rejects(reads.get(saved.id), { code: "knowledge_unavailable" });
  await assert.rejects(reads.get(element), { code: "knowledge_unavailable" });
  assert.equal(store.knowledge.detail(author, note.id).body, "当期修订正文");
});

test("repository citations distinguish file selections and repeated labels while preserving complete originals", async (t) => {
  const dir = await directory(t), repository = await directory(t);
  const store = new ConversationStore(dir);
  t.after(() => store.close());
  await store.ready;
  const owner = randomUUID();
  const lines = ["合成开头", "第一处原文", "后部的另一节", "保留结尾"];
  const text = lines.join("\n");
  const otherText = "另一份合成资料";
  await writeFile(join(repository, "guide.md"), text);
  await writeFile(join(repository, "reference.md"), otherText);
  const selections = [
    { path: "guide.md", startLine: 2, endLine: 2, excerpt: lines[1] },
    { path: "guide.md", startLine: 3, endLine: 4, excerpt: lines.slice(2).join("\n") },
    { path: "guide.md", startLine: 2, endLine: 2, excerpt: lines[1] },
    { path: "reference.md", startLine: 1, endLine: 1, excerpt: otherText },
  ];
  const refs: string[] = [];
  const originalQuestion = "形成保留仓库依据的说明";
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    if (last?.role === "toolResult" && last.toolName === "knowledge_write") {
      assert.equal(receipt(messages, "knowledge_write").meta.ok, true);
      return fauxAssistantMessage("完成。");
    }
    if (last?.role === "toolResult" && last.toolName === "repo_read") {
      const expected = selections[refs.length];
      const read = receipt(messages, "repo_read");
      assert.equal(read.body, expected.excerpt);
      assert.equal(read.meta.metadata.path, expected.path);
      assert.equal(read.meta.metadata.citation, `repository/${expected.path}#L${expected.startLine}-L${expected.endLine}`);
      refs.push(read.meta.ref);
    }
    const next = selections[refs.length];
    if (!next) return write("有原件定位的知识", "从所选资料整理", [...refs, "question"]);
    return call("repo_read", { path: next.path, startLine: next.startLine, endLine: next.endLine });
  });
  publish(store, await stage(store, owner, originalQuestion, { repository, enterprise: true }));
  const item = store.knowledge.list(owner, "有原件定位的知识")[0];
  const note = store.knowledge.detail(owner, item.id);
  assert.equal(note.sources.length, 5);
  const [first, next, repeated, other, question] = note.sources;
  assert.equal(new Set(note.sources.map(({ label }) => label)).size, 5);
  for (const [index, expected] of selections.entries()) {
    const source = note.sources[index];
    assert.equal(source.kind, "repository");
    assert.ok(source.label.includes(expected.path));
    assert.ok(source.label.includes(`#L${expected.startLine}-L${expected.endLine}`));
    assert.equal(await store.knowledge.source({ owner }, item.id, 1, source.index),
      expected.path === "guide.md" ? text : otherText);
  }
  assert.match(first.label, / · 来源 \d+$/);
  assert.match(repeated.label, / · 来源 \d+$/);
  assert.doesNotMatch(next.label, / · 来源 \d+$/);
  assert.doesNotMatch(other.label, / · 来源 \d+$/);
  assert.equal(question.kind, "question");
  assert.doesNotMatch(question.label, / · 来源 \d+$/);
  assert.equal(await store.knowledge.source({ owner }, item.id, 1, question.index), originalQuestion);
});
