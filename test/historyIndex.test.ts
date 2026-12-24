import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { ConversationStore, type StoredRun } from "../server/conversationStore.ts";
import { HistoryIndex, literalMatches } from "../server/memorySearch.ts";
import { PiRunner } from "../server/piRunner.ts";
import type { ReadSource } from "../server/turnArchive.ts";

test("the index budget treats single characters and surrogate pairs as exact searchable originals", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE runs(id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, state TEXT NOT NULL);
      INSERT INTO runs VALUES('demo','scope','owner','published')`);
    const run: StoredRun = { id: "demo", owner: "owner", tree: "demo", ref: "demo", title: "", state: "published",
      startedAt: 1, parentId: null, waitMs: 0, code: null, pendingQuestion: null, conversationId: "1", submissionId: "1", answerId: "3" };
    const source = { id: "doc", kind: "repo_read", text: "A😀中", toolCallId: "scope", completeness: "complete" } as const;
    const index = new HistoryIndex(db, 8);
    index.replace(run, "attachments", [source]);
    for (const query of ["😀", "中", "A😀", "😀中"]) {
      assert.equal(index.candidates(query, "scope", "owner")(run, "attachments"), "match");
    }
    assert.equal(index.candidates("无", "scope", "owner")(run, "attachments"), "skip");
    assert.equal(index.candidates("中", "scope", "other")(run, "attachments"), "missing");
    // An oversized term bypasses FTS instead of yielding a false miss.
    const query = "😀".repeat(5);
    assert.equal(index.candidates(query, "scope", "owner")(run, "attachments"), "match");
    assert.equal(literalMatches([{ ...source, text: "甲" + query }], { query })[0]?.start, 1);
    db.exec("DELETE FROM history_terms; DELETE FROM history_documents;");
    const lower = new HistoryIndex(db, 7);
    lower.replace(run, "attachments", [source]);
    assert.equal(lower.candidates("中", "scope", "owner")(run, "attachments"), "missing");
  } finally {
    db.close();
  }
});

test("the long-term scanner keeps /iu literal folding and original UTF-16 offsets", () => {
  const query = "A".repeat(590_000) + "[KſΣ😀]";
  const prefix = "😀首部" + "a".repeat(40_000);
  const match = "a".repeat(590_000) + "[kSς😀]";
  const text = prefix + match + "尾部";
  const source = { id: "long", toolCallId: "q", kind: "repo_read", text, completeness: "complete" } as const;
  const filtered = { ...source, id: "filtered", kind: "assistant" };
  const nearMiss = { ...source, id: "near-miss", text: text.replace("[", "{") };
  assert.deepEqual(literalMatches([source, filtered, nearMiss], { query, source: "repository" }), [
    { id: "long", kind: "repo_read", start: prefix.length, end: prefix.length + match.length },
  ]);
  assert.deepEqual(literalMatches([source], { query: "" }), [{ id: "long", kind: "repo_read", start: 0, end: 0 }]);
  assert.equal(literalMatches([source], { query: "首" })[0]?.start, 2);
});

test("warm history postings cannot hide text where SQLite and JavaScript disagree on Unicode case folding", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE runs(id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, state TEXT NOT NULL);
      INSERT INTO runs VALUES('demo','scope','owner','published')`);
    const run: StoredRun = { id: "demo", owner: "owner", tree: "demo", ref: "demo", title: "", state: "published",
      startedAt: 1, parentId: null, waitMs: 0, code: null, pendingQuestion: null, conversationId: "1", submissionId: "1", answerId: "3" };
    const index = new HistoryIndex(db);
    const source = (text: string): ReadSource => ({ id: "doc", kind: "repo_read", text, toolCallId: "scope", completeness: "complete" });
    const classify = (query: string) => index.candidates(query, "scope", "owner")(run, "attachments");
    const prelude = "序😀\0";
    for (const length of [2, 8192]) {
      const prefix = "x".repeat(length);
      for (const [stored, queried] of [["ა", "Ა"], ["Ა", "ა"]]) {
        db.exec("DELETE FROM history_terms; DELETE FROM history_documents;");
        const document = source(prelude + prefix + stored);
        const query = prefix + queried;
        const expected = [{ id: document.id, kind: document.kind, start: prelude.length, end: document.text.length }];
        assert.notEqual(classify(query), "skip");
        assert.deepEqual(literalMatches([document], { query }), expected);
        index.replace(run, "attachments", [document]);
        assert.equal(classify(query), "match", "warm posting must preserve the cold match");
        assert.deepEqual(literalMatches([document], { query }), expected);
      }
    }

    const mixed = source("中文-42aKſ.😀\0末尾");
    index.replace(run, "attachments", [mixed]);
    for (const query of ["中文", "-42", "Aks", "k", "s", "😀", ".", "末尾", "中文-42AKS.😀"]) {
      assert.equal(classify(query), "match");
      assert.equal(literalMatches([mixed], { query }).length, 1);
    }
    for (const query of ["K", "ſ"]) {
      const ascii = source("KS");
      index.replace(run, "attachments", [ascii]);
      assert.equal(classify(query), "match");
      assert.equal(literalMatches([ascii], { query }).length, 1);
    }
    index.replace(run, "attachments", [mixed]);
    assert.equal(classify("未出现"), "skip");
    assert.equal(classify("x".repeat(8193)), "match", "long ASCII terms use the original scan");
    assert.deepEqual(literalMatches([mixed], { query: "😀 末尾" }), [], "a posting must not treat NUL as original whitespace");
  } finally {
    db.close();
  }
});

async function startTurn(store: ConversationStore, owner: string, question: string, attachments: ReadSource[] = []) {
  const saved = store.claim(owner, randomUUID(), question);
  const archive = store.archive(saved);
  const runner = new PiRunner(undefined, { file: store.file(saved), requestId: saved.ref, runId: saved.id, archive });
  try {
    const running = runner.run(question, { onToolStart() {}, onToolResult() {} });
    const admission = await runner.admitted();
    assert.ok(admission);
    store.admitted(saved, admission);
    assert.equal((await running).status, "ready");
    for (const attachment of attachments) await archive.saveReadSource(attachment);
    const position = runner.position();
    assert.ok(position);
    assert.equal(store.publish(saved, position, runner.originalAnswer!), true);
  } finally {
    await runner.close();
  }
  return store.byId(owner, saved.id)!;
}

test("an oversized original stays re-searchable and the Pi model can read its exact tail", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "querymind-history-index-"));
  const store = new ConversationStore(dir);
  await store.ready;
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const owner = randomUUID();
  const suffix = "原件末尾专用标记🔑";
  const big: ReadSource = { id: randomUUID(), toolCallId: randomUUID(), kind: "repo_read",
    text: "_".repeat(700_000) + suffix, completeness: "complete" };
  const small: ReadSource = { ...big, id: randomUUID(), toolCallId: randomUUID(), text: "正常索引的资料" };
  const reports: { ref: string; sent: string }[] = [];
  const mock = t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    if (last?.role === "user") {
      if (last.content === "检索原件末尾") {
        return fauxAssistantMessage(fauxToolCall("memory_search", { query: "末尾专用标记" }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("有一份可读资料。");
    }
    assert.equal(last?.role, "toolResult");
    const text = last.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
    const boundary = text.indexOf("\n\n");
    assert.ok(boundary >= 0);
    const sent = text.slice(boundary + 2);
    if (last.toolName === "memory_search") {
      const result = JSON.parse(sent);
      assert.equal(result.matches.length, 1);
      const { ref, excerpt } = result.matches[0];
      assert.ok(excerpt.includes(suffix));
      assert.ok(!excerpt.includes("_".repeat(50)));
      return fauxAssistantMessage(fauxToolCall("memory_read", { ref, read: { mode: "range",
        start: big.text.length - suffix.length, end: big.text.length } }), { stopReason: "toolUse" });
    }
    assert.equal(last.toolName, "memory_read");
    assert.equal(sent, suffix);
    reports.push({ ref: JSON.parse(text.slice(0, boundary)).ref, sent });
    return fauxAssistantMessage("已读取原件末尾。");
  });
  const bigRun = await startTurn(store, owner, "保存可供检索的原件", [big]);
  const smallRun = await startTurn(store, owner, "保存正常资料", [small]);
  await startTurn(store, owner, "检索原件末尾");
  await startTurn(store, owner, "检索原件末尾");
  assert.equal(mock.mock.callCount(), 8);
  assert.equal(reports.length, 2);
  assert.notEqual(reports[0].ref, reports[1].ref);
  const db = new DatabaseSync(join(dir, "directory.sqlite"), { readOnly: true });
  try {
    const posting = db.prepare("SELECT lane FROM history_documents WHERE runId=? ORDER BY lane");
    assert.deepEqual(posting.all(bigRun.id).map(({ lane }) => lane), ["messages"]);
    assert.deepEqual(posting.all(smallRun.id).map(({ lane }) => lane), ["attachments", "messages"]);
  } finally {
    db.close();
  }
  const other = store.archive(store.claim(randomUUID(), randomUUID(), "另一身份检索"));
  assert.equal((await other.searchHistory!({ query: suffix })).text, "");
  assert.equal(await other.readSource(reports[0].ref), undefined);
});

test("ordered attachment originals preserve Unicode and NUL and report missing archives", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "querymind-ordered-assets-"));
  const store = new ConversationStore(dir);
  await store.ready;
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.method(fixtureAgent, "respond", async () => fauxAssistantMessage("资料已保存。"));
  const owner = randomUUID();
  const texts = ["第一\0😀共有资料\ud800", "第二\0🧭共有资料\udc00", "已缺失的共有资料"];
  const originals = ["z-first", "a-second", "m-missing"].map((id, i): ReadSource => ({
    id, kind: "repo_read", text: texts[i], toolCallId: randomUUID(), completeness: "complete",
  }));
  const published = await startTurn(store, owner, "保存三件资料", originals);
  const db = new DatabaseSync(join(dir, "directory.sqlite"));
  try {
    assert.equal(db.prepare("DELETE FROM sources WHERE runId=? AND id=?").run(published.id, "m-missing").changes, 1);
  } finally {
    db.close();
  }
  const archive = store.archive(store.claim(owner, randomUUID(), "重新定位已授权资料"));
  const result = await archive.searchHistory!({ query: "共有资料", source: "repository" });
  assert.equal(result.completeness, "partial");
  const { matches } = JSON.parse(result.text);
  assert.equal(matches.length, 2);
  assert.match(matches[0].excerpt, /^第一/);
  assert.match(matches[1].excerpt, /^第二/);
  await archive.saveReadSource({ ...result, toolCallId: randomUUID() });
  assert.equal((await archive.readSource(matches[0].ref))?.text, texts[0]);
  assert.equal((await archive.readSource(matches[1].ref))?.text, texts[1]);
});
