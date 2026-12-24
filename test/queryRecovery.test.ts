import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { setImmediate } from "node:timers/promises";
import { DeleteSessionDialog, SessionNav, SessionSearch } from "../src/client/SessionNav.tsx";
import { createSessionList, sessionTitle, visibleSessions } from "../src/client/useQuery.ts";
import { randomUUID } from "node:crypto";
import { blankDraft, createTabRecovery } from "../src/client/queryRecovery.ts";
import { isRecoveryRef } from "../server/runRecovery.ts";

function mockBrowser(t: TestContext, crypto: Partial<Crypto> = {}) {
  let saved: string | null = null;
  let navigation = "reload";
  let limit = Infinity;
  let storageAvailable = true;
  let removes = 0;
  const globals = {
    crypto,
    performance: { getEntriesByType: () => [{ type: navigation }] },
    sessionStorage: {
      getItem() { return saved; },
      setItem(_key: string, value: string) {
        if (!storageAvailable || value.length > limit) throw new DOMException("Storage unavailable");
        saved = value;
      },
      removeItem() {
        if (!storageAvailable) throw new DOMException("Storage unavailable");
        removes++;
        saved = null;
      },
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return {
    stored: () => saved as string | null,
    removed: () => removes,
    navigate(type: string) { navigation = type; },
    seed(value: object) { saved = JSON.stringify(value); },
    max(length: number) { limit = length; },
    blockStorage() { storageAvailable = false; },
  };
}

function draft(text: string) {
  return { text, fresh: false };
}

test("HTTP browsers use getRandomValues to create a server-accepted reference", (t) => {
  mockBrowser(t, {
    getRandomValues<T extends ArrayBufferView>(value: T) {
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength).fill(255);
      return value;
    },
  });
  const tab = createTabRecovery().active;
  const ref = tab.newRef();
  assert.equal(ref, "ffffffff-ffff-4fff-bfff-ffffffffffff");
  assert.ok(isRecoveryRef(ref));
  tab.begin(ref, false);
  assert.equal(createTabRecovery().active.initial.ref, ref);
});

test("a normal draft edit overwrites once and reports unavailable recovery without a random source or storage", (t) => {
  const browser = mockBrowser(t);
  const tab = createTabRecovery().active;
  assert.equal(tab.newRef(), undefined);
  assert.equal(tab.saveDraft(draft("草稿")), "unavailable");
  assert.equal(browser.removed(), 0);
  assert.equal(createTabRecovery().active.initial.draft.text, "草稿");
  browser.blockStorage();
  assert.equal(tab.saveDraft(draft("无法存储")), "unavailable");
});

test("quota failures preserve only the current reference where possible and discard stale branches elsewhere", (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const priorRef = randomUUID();
  browser.seed({ ref: priorRef, draft: draft("先前的草稿") });
  const tab = createTabRecovery().active;
  browser.max(60);
  const newRef = tab.newRef();
  tab.begin(newRef, true);
  assert.equal(tab.saveDraft(draft("现在的草稿")), "draft-unavailable");
  assert.deepEqual(JSON.parse(browser.stored()!), { ref: newRef });
  assert.equal(createTabRecovery().active.initial.draft.text, "");
  browser.max(0);
  tab.begin(tab.newRef(), true);
  assert.equal(tab.saveDraft(draft("当前草稿")), "unavailable");
  assert.equal(browser.stored(), null);
  browser.seed({ ref: priorRef, draft: draft("应被清除") });
  tab.begin(undefined, false);
  assert.equal(browser.stored(), null);
});

test("an over-limit draft produces a notice and preserves the active reference", (t) => {
  mockBrowser(t, { randomUUID });
  const tab = createTabRecovery().active;
  const ref = tab.newRef();
  tab.begin(ref, false);
  const oversized = draft("文".repeat(65_537));
  assert.equal(tab.saveDraft(oversized), "draft-too-long");
  assert.equal(tab.current.draft.text.length, 65_537);
  assert.partialDeepStrictEqual(createTabRecovery().active.initial, { draft: blankDraft, ref });
  assert.equal(tab.saveDraft({ text: "新草稿", fresh: true, original: oversized }), "draft-too-long");
  assert.equal(createTabRecovery().active.initial.draft.text, "新草稿");
  assert.equal(createTabRecovery().active.initial.draft.original, undefined);
  assert.equal(tab.saveDraft(draft("文".repeat(65_536))), undefined);
});

test("refresh retains the in-place edit and its prior followup draft", (t) => {
  mockBrowser(t, { randomUUID });
  const tab = createTabRecovery().active;
  const ref = tab.newRef();
  tab.begin(ref, false);
  const draftEdit = {
    text: "检查同一范围", fresh: true, revision: true as const,
    original: { text: "下一步想查的内容", fresh: false },
  };
  assert.equal(tab.saveDraft(draftEdit), undefined);
  const restored = createTabRecovery().active.initial;
  assert.equal(restored.ref, ref);
  assert.deepEqual(restored.draft, draftEdit);
  tab.forgetRef();
  assert.deepEqual(createTabRecovery().active.initial.draft, draftEdit);
});

test("a blank workspace is reused, drafts and the selected conversation survive reload but not a new tab", (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const list = createSessionList();
  const first = list.getSnapshot().active;
  list.create();
  assert.equal(list.getSnapshot().active, first);
  first.storage.saveDraft(draft("留在第一条会话的草稿"));
  list.create();
  const second = list.getSnapshot().active;
  assert.notEqual(second, first);
  assert.equal(second.storage.current.draft.text, "");
  const blank = createSessionList().getSnapshot();
  assert.equal(blank.sessions.length, 2);
  assert.equal(blank.active.storage.current.draft.text, "");
  list.select(first);
  list.create("从过期会话带入的新问题");
  assert.equal(list.getSnapshot().active, second);
  assert.equal(second.storage.current.draft.text, "从过期会话带入的新问题");
  list.select(first);
  const restored = createSessionList().getSnapshot();
  assert.equal(restored.active.storage.current.draft.text, "留在第一条会话的草稿");
  assert.equal(restored.sessions[1].storage.current.draft.text, "从过期会话带入的新问题");
  browser.navigate("navigate");
  const newTab = createSessionList().getSnapshot();
  assert.equal(newTab.sessions.length, 1);
  assert.equal(newTab.active.storage.current.draft.text, "");
  newTab.active.storage.saveDraft(draft(""));
  browser.navigate("reload");
  assert.equal(createSessionList().getSnapshot().sessions.length, 1);
  assert.equal(browser.stored(), null);
});

test("switching during a query keeps results, drafts, parent references and the search list scoped by conversation", async (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const posts: Array<{ parent?: { runId: string }; question: string }> = [];
  const runs = Array.from({length: 3}, () => ({ runId: randomUUID(), accessToken: randomUUID() }));
  const streams: Array<{ onmessage: EventSource["onmessage"]; onerror: EventSource["onerror"]; close(): void; closed: boolean }> = [];
  const list = createSessionList({
    async post(_, init) {
      posts.push(JSON.parse(String(init?.body)));
      return Response.json(runs[posts.length - 1], { status: 202 });
    },
    async fetch() { throw new Error("Switching must not restore a live conversation"); },
    openEvents() {
      const stream = { onmessage: null, onerror: null, closed: false, close() { this.closed = true; } };
      streams.push(stream);
      return stream;
    },
  });
  const emit = (index: number, id: number, type: string, data: object) => {
    streams[index].onmessage!.call(streams[index] as unknown as EventSource, new MessageEvent("message", {
      data: JSON.stringify({ id, type, data }),
    }));
  };
  const first = list.getSnapshot().active;
  first.controller.submit("第一组的总量", "new");
  await setImmediate();
  first.position.top = 120;
  list.create();
  const second = list.getSnapshot().active;
  second.controller.submit("第二组的分布", "new");
  await setImmediate();
  assert.ok(posts.every(({ parent }) => !parent));
  assert.equal(streams[0].closed, false);
  second.storage.saveDraft(draft("追问草稿"));
  emit(0, 1, "view.ready", { openui: "首轮展示" });
  emit(0, 2, "run.completed", { answer: "首轮结论" });
  assert.equal(list.getSnapshot().active, second);
  assert.equal(second.controller.getSnapshot().phase, "running");
  assert.equal(second.controller.getSnapshot().openui, null);
  list.select(first);
  assert.equal(first.position.top, 120);
  first.controller.submit("按周拆分", "followup");
  await setImmediate();
  assert.deepEqual(posts[2].parent, runs[0]);
  assert.equal(first.controller.getSnapshot().previous[0].openui, "首轮展示");
  assert.equal(first.controller.getSnapshot().openui, null);
  assert.equal(sessionTitle(first), "第一组的总量");
  list.openSearchMatch({
    ref: first.storage.current.ref!, matchedRef: first.controller.getSnapshot().previous[0].ref!,
    title: "第一组的总量", startedAt: 0, readOnly: false, kind: "user", excerpt: "第一组",
  });
  assert.equal(list.getSnapshot().active, first);
  assert.equal(streams[2].closed, false);
  assert.equal(first.controller.getSnapshot().phase, "running");
  list.select(second);
  assert.equal(second.storage.current.draft.text, "追问草稿");
  assert.equal(second.position.top, undefined);
  assert.equal(posts.length, 3);
  const { active, sessions } = list.getSnapshot();
  assert.equal(sessions.length, 2);
  const props = { active, sessions, select: list.select };
  const nav = renderToStaticMarkup(createElement(SessionNav, {
    ...props, create: list.create, search() {}, setPinned: list.setPinned, deleteSession: list.deleteSession,
  }));
  const search = renderToStaticMarkup(createElement(SessionSearch, {
    ...props, searchSessions: list.searchSessions, openSearchMatch: list.openSearchMatch, onExample() {}, onClose() {},
  }));
  for (const markup of [nav, search]) {
    assert.match(markup, /第一组的总量/);
    assert.match(markup, /第二组的分布/);
    assert.doesNotMatch(markup, /按周拆分|首轮展示|首轮结论/);
  }
  assert.equal(nav.match(/aria-current="true"/g)?.length, 1);
  assert.match(nav, /回答中/);
  assert.doesNotMatch(browser.stored()!, /第一组|第二组|分组|按周拆分|首轮|accessToken|runId|openui/);
  for (const run of runs) assert.ok(!browser.stored()!.includes(run.accessToken));
  list.suspend();
  assert.ok(streams.every((stream) => stream.closed));
});

test("reload merges the directory and reads attachments only for selected conversations", async (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const a = randomUUID(), b = randomUUID(), expired = randomUUID(), unvisited = randomUUID(), anchor = randomUUID();
  browser.seed({ ref: b, draft: draft("乙组草稿"), position: { top: 120, ref: anchor, offset: 16 }, others: [
    { ref: a, draft: draft("甲组草稿") }, { ref: expired }, { ref: a }, { ref: "bad input" },
  ] });
  const requests: string[] = [];
  const list = createSessionList({
    async post() { throw new Error("Unexpected submission"); },
    openEvents() { throw new Error("Unexpected subscription"); },
    async fetch(input) {
      const ref = String(input).split("/").at(-1)!;
      requests.push(ref);
      if (ref === "sessions") return Response.json({ sessions: [
        { ref: b, title: "乙组问题", startedAt: 20, readOnly: false },
        { ref: a, title: "甲组问题", startedAt: 10, readOnly: false },
        { ref: unvisited, title: "未打开的会话", startedAt: 30, readOnly: true },
        { ref: unvisited, title: "未打开的会话", startedAt: 30, readOnly: true },
      ] });
      if (ref === expired) return new Response(null, { status: 404 });
      const question = ref === a ? "甲组问题" : "乙组问题";
      return Response.json({
        run: { runId: randomUUID(), accessToken: randomUUID() }, question, startedAt: 10, waitMs: 5,
        previous: [], hasParent: false,
        published: { question, answer: question + "的结论", openui: question + "的图表", evidence: [] },
      });
    },
  });
  list.restore();
  await setImmediate();
  assert.deepEqual(requests, ["sessions", b]);
  const { sessions, active } = list.getSnapshot();
  assert.equal(sessions.length, 4);
  assert.equal(sessionTitle(active), "乙组问题");
  assert.deepEqual(active.position, { top: 120, ref: anchor, offset: 16 });
  assert.equal(active.storage.current.draft.text, "乙组草稿");
  assert.equal(sessionTitle(sessions[3]), "未打开的会话");
  list.select(sessions[1]);
  await setImmediate();
  assert.equal(list.getSnapshot().active.controller.getSnapshot().openui, "甲组问题的图表");
  assert.deepEqual(requests, ["sessions", b, a]);
  active.position.top = 144;
  list.select(active);
  list.select(sessions[2]);
  await setImmediate();
  assert.equal(sessions[2].controller.getSnapshot().phase, "failed");
  assert.deepEqual(requests, ["sessions", b, a, expired]);
  assert.ok(!browser.stored()!.includes(expired));
  assert.doesNotMatch(browser.stored()!, /甲组问题|乙组问题|未打开的会话|结论|图表|accessToken/);
  list.select(sessions[1]);
  assert.equal(createTabRecovery().active.current.ref, a);
  assert.equal(createTabRecovery().sessions.find(({ current }) => current.ref === b)?.current.position?.top, 144);
});

test("search posts only the term and rejects canceled or unauthorized results", async (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const waiting = Promise.withResolvers<Response>();
  const requests: RequestInit[] = [];
  const list = createSessionList({
    async post() { throw new Error("Unexpected submission"); },
    openEvents() { throw new Error("Unexpected subscription"); },
    async fetch(path, init) {
      assert.equal(path, "/api/mvp/sessions/search");
      requests.push(init!);
      if (requests.length === 1) return waiting.promise;
      if (requests.length === 2) return Response.json({ matches: [], complete: false });
      return Response.json({ matches: [{ title: "残留资料" }], complete: true }, { status: 403 });
    },
  });
  const old = new AbortController();
  const first = list.searchSessions("林地792", old.signal);
  old.abort();
  const latest = new AbortController();
  assert.deepEqual(await list.searchSessions("山", latest.signal), { matches: [], complete: false });
  waiting.resolve(Response.json({
    matches: [{ ref: randomUUID(), matchedRef: randomUUID(), title: "旧匹配", startedAt: 25,
      readOnly: false, kind: "assistant", excerpt: "旧片段" }], complete: true,
  }));
  await assert.rejects(first, { name: "AbortError" });
  await assert.rejects(list.searchSessions("撤回的内容", latest.signal), /Session search failed/);
  assert.deepEqual(requests.map(({ method, credentials, cache, body }) =>
    [method, credentials, cache, JSON.parse(String(body))]), [
    ["POST", "same-origin", "no-store", { query: "林地792" }],
    ["POST", "same-origin", "no-store", { query: "山" }],
    ["POST", "same-origin", "no-store", { query: "撤回的内容" }],
  ]);
  assert.equal(browser.stored(), null);
});

test("opening a search hit restores its leaf and paged ancestor, checks renewed access and keeps drafts", async (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const ancestorRef = randomUUID(), pageRef = randomUUID(), leafRef = randomUUID();
  const ancestor = { question: "查找林地编号", answer: "早期原文林地792", openui: "早期图表", evidence: [] };
  const near = { question: "最近条件", answer: "最近回答", evidence: [] };
  const page = <T,>(ref: string, transcript: T, hasParent = false) => ({ ref, transcript, hasParent, startedAt: 1, waitMs: 2 });
  const requests: string[] = [];
  let allowed = true;
  const list = createSessionList({
    async post() { throw new Error("Search must never submit a query"); },
    openEvents() { throw new Error("Published turns need no subscription"); },
    async fetch(path) {
      requests.push(String(path));
      if (!allowed) return new Response(null, { status: 403 });
      if (String(path).endsWith(`/${pageRef}?history=older`)) return Response.json({
        previous: [page(ancestorRef, ancestor)],
      });
      assert.equal(path, `/api/mvp/recovery/${leafRef}`);
      return Response.json({
        run: { runId: randomUUID(), accessToken: randomUUID() },
        previous: [page(pageRef, near, true)], olderRef: pageRef, hasParent: true,
        question: "当前分支原问题", startedAt: 2, waitMs: 3,
        published: { ...near, answer: "当前分支原答案" },
      });
    },
  });
  const draftSession = list.getSnapshot().active;
  draftSession.storage.saveDraft(draft("其他会话的草稿"));
  const match = { ref: leafRef, matchedRef: ancestorRef, title: "分支标题", startedAt: 2,
    readOnly: false, kind: "assistant" as const, excerpt: "早期原文林地792" };
  list.openSearchMatch(match);
  await setImmediate();
  const opened = list.getSnapshot().active;
  assert.notEqual(opened, draftSession);
  assert.equal(opened.storage.current.ref, leafRef);
  assert.equal(opened.storage.current.fork, undefined);
  assert.equal(opened.controller.getSnapshot().answer, "当前分支原答案");
  assert.partialDeepStrictEqual(opened.controller.getSnapshot().previous[0], {
    ref: ancestorRef, answer: "早期原文林地792", openui: "早期图表",
  });
  assert.equal(draftSession.storage.current.draft.text, "其他会话的草稿");
  opened.storage.saveDraft(draft("本次追问草稿"));
  allowed = false;
  list.openSearchMatch(match);
  assert.equal(opened.controller.getSnapshot().answer, "");
  assert.deepEqual(opened.controller.getSnapshot().previous, []);
  await setImmediate();
  assert.equal(list.getSnapshot().active, opened);
  assert.equal(list.getSnapshot().sessions.length, 2);
  assert.equal(opened.controller.getSnapshot().phase, "failed");
  assert.equal(opened.storage.current.draft.text, "本次追问草稿");
  assert.deepEqual(requests, [
    `/api/mvp/recovery/${leafRef}`, `/api/mvp/recovery/${pageRef}?history=older`, `/api/mvp/recovery/${leafRef}`,
  ]);
  assert.doesNotMatch(browser.stored()!, /早期原文|图表|分支标题|当前分支原/);
});

test("forking opens a separate draft at the selected answer and posts only when the user sends", async (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const early = randomUUID(), later = randomUUID();
  browser.seed({ ref: later, draft: draft("原会话草稿") });
  const earlyHandle = { runId: randomUUID(), accessToken: randomUUID() };
  const laterHandle = { runId: randomUUID(), accessToken: randomUUID() };
  const requests: string[] = [];
  const posts: Array<{ parent: object; question: string; recoveryRef: string }> = [];
  const earlyTurn = { question: "第一版问题", answer: "第一版回答", openui: "第一版结果", evidence: [] };
  const list = createSessionList({
    async fetch(input) {
      const ref = String(input).split("/").at(-1)!;
      requests.push(ref);
      if (ref === "sessions") return Response.json({ sessions: [] });
      const isEarly = ref === early;
      const turn = isEarly ? earlyTurn : { ...earlyTurn, question: "第二版问题", openui: "第二版结果" };
      return Response.json({ run: isEarly ? earlyHandle : laterHandle, hasParent: !isEarly,
        question: turn.question, startedAt: isEarly ? 1 : 2, waitMs: 3, published: turn,
        previous: isEarly ? [] : [{ ref: early, startedAt: 1, waitMs: 3, hasParent: false, transcript: earlyTurn }],
      });
    },
    async post(_input, init) {
      posts.push(JSON.parse(String(init?.body)));
      return Response.json({ runId: randomUUID(), accessToken: randomUUID() }, { status: 202 });
    },
    openEvents: () => ({ onmessage: null, onerror: null, close() {} }),
  });
  list.restore();
  await setImmediate();
  const original = list.getSnapshot().active;
  const turnRef = original.controller.getSnapshot().previous[0].ref;
  assert.equal(turnRef, early);
  list.fork(turnRef!);
  await setImmediate();
  const branch = list.getSnapshot().active;
  assert.notEqual(branch, original);
  assert.equal(branch.controller.getSnapshot().openui, "第一版结果");
  assert.equal(original.controller.getSnapshot().openui, "第二版结果");
  assert.equal(branch.storage.current.draft.text, "");
  branch.storage.saveDraft(draft("分支草稿"));
  list.select(original);
  assert.equal(original.storage.current.draft.text, "原会话草稿");
  list.fork(early);
  assert.equal(list.getSnapshot().active, branch);
  assert.equal(branch.storage.current.draft.text, "分支草稿");
  assert.equal(posts.length, 0);
  assert.deepEqual(requests, ["sessions", later, early]);
  assert.equal(createTabRecovery().active.current.fork, true);
  assert.doesNotMatch(browser.stored()!, /第一版|第二版|accessToken/);
  await list.setPinned(branch, true);
  branch.controller.submit("分支草稿", "followup");
  await setImmediate();
  assert.deepEqual(posts, [{
    question: "分支草稿", parent: earlyHandle, recoveryRef: branch.storage.current.ref, fork: true, pinned: true,
  }]);
  assert.equal(branch.storage.current.fork, undefined);
  assert.equal(original.storage.current.ref, later);
  assert.equal(original.storage.current.draft.text, "原会话草稿");
});

test("draft pinning survives a reload and is sent with the first turn", async (t) => {
  mockBrowser(t, { randomUUID });
  const posts: Array<Record<string, unknown>> = [];
  const transport = {
    fetch: async () => { throw new Error("Draft changes must not request server mutations"); },
    async post(_input: RequestInfo | URL, init?: RequestInit) {
      posts.push(JSON.parse(String(init?.body)));
      return Response.json({ runId: randomUUID(), accessToken: randomUUID() }, { status: 202 });
    },
    openEvents: () => ({ onmessage: null, onerror: null, close() {} }),
  };
  const list = createSessionList(transport);
  const personal = list.getSnapshot().active;
  personal.storage.saveDraft(draft("待发送的个人问题"));
  list.createEnterprise();
  const enterprise = list.getSnapshot().active;
  await list.setPinned(enterprise, true);
  const restored = createSessionList(transport);
  const { active, sessions } = restored.getSnapshot();
  assert.equal(active.storage.current.pinned, true);
  assert.equal(active.storage.current.mode, "enterprise");
  assert.equal(sessions[1].storage.current.draft.text, "待发送的个人问题");
  assert.equal(active.controller.submit("整理词汇定义", "new"), true);
  await setImmediate();
  assert.deepEqual(posts, [{
    question: "整理词汇定义", recoveryRef: active.storage.current.ref, mode: "enterprise", pinned: true,
  }]);
  restored.suspend();
});

test("deleting a pinned fork draft keeps the saved conversation at its source", async (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const ref = randomUUID();
  browser.seed({ ref, draft: draft("原会话中的追问草稿") });
  const run = { runId: randomUUID(), accessToken: randomUUID() };
  const list = createSessionList({
    async fetch(path, init) {
      assert.equal(path, `/api/mvp/recovery/${ref}`);
      assert.equal(init?.method, undefined);
      const question = "查看样例分类";
      return Response.json({
        run, question, startedAt: 1, waitMs: 2, hasParent: false, previous: [],
        published: { question, answer: "样例回答", evidence: [] },
      });
    },
    async post() { throw new Error("Draft changes must not submit a turn"); },
    openEvents() { throw new Error("Published turns need no event subscription"); },
  });
  const original = list.getSnapshot().active;
  list.fork(ref);
  const fork = list.getSnapshot().active;
  await setImmediate();
  await list.setPinned(fork, true);
  assert.equal(createTabRecovery().active.current.pinned, true);
  assert.equal(createTabRecovery().active.current.fork, true);
  await list.deleteSession(fork);
  assert.ok(!list.getSnapshot().sessions.includes(fork));
  assert.ok(list.getSnapshot().sessions.includes(original));
  assert.equal(original.storage.current.ref, ref);
  assert.equal(original.storage.current.draft.text, "原会话中的追问草稿");
  assert.ok(!createTabRecovery().sessions.some(({ current }) => current.fork || current.pinned));
  list.suspend();
});

test("rejected draft submissions remain local for pin and delete", async (t) => {
  mockBrowser(t, { randomUUID });
  const list = createSessionList({
    async fetch() { throw new Error("No saved entry to change"); },
    async post() { return new Response(null, { status: 413 }); },
    openEvents() { throw new Error("No admission"); },
  });
  list.createEnterprise();
  const { active } = list.getSnapshot();
  active.controller.submit("超出请求上限的示例", "new");
  await setImmediate();
  assert.equal(active.controller.getSnapshot().phase, "failed");
  assert.equal(active.storage.current.ref, undefined);
  await list.setPinned(active, true);
  assert.equal(active.storage.current.pinned, true);
  await list.deleteSession(active);
  assert.ok(!list.getSnapshot().sessions.includes(active));
});

test("removing a branch detaches an orphaned draft but leaves a shared starting point intact", async (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const base = randomUUID(), leaf = randomUUID(), shared = randomUUID();
  browser.seed({ ref: base, fork: true, pinned: true, draft: draft("待发送的追问"), others: [
    { ref: leaf, draft: draft("随会话删除的文字") }, { ref: shared, fork: true, draft: draft("保留上下文") },
  ] });
  const list = createSessionList({
    async fetch(path, options) {
      assert.equal(path, "/api/mvp/sessions/" + leaf);
      assert.equal(options?.method, "DELETE");
      return Response.json({ removedRefs: [leaf, base] });
    },
    async post() { throw new Error("Removing a conversation cannot submit a draft"); },
    openEvents() { throw new Error("No stream expected"); },
  });
  const [, selected, linked] = list.getSnapshot().sessions;
  const dialog = renderToStaticMarkup(createElement(DeleteSessionDialog, { session: selected, onClose() {}, async onDelete() {} }));
  assert.match(dialog, /删除会话？/);
  assert.match(dialog, /取消/);
  assert.match(dialog, /确认删除/);
  await list.deleteSession(selected);
  const { sessions, active } = list.getSnapshot();
  assert.deepEqual(sessions, [active, linked]);
  assert.equal(active.controller.getSnapshot().phase, "idle");
  assert.equal(active.storage.current.ref, undefined);
  assert.equal(active.storage.current.fork, undefined);
  assert.equal(active.storage.current.pinned, true);
  assert.equal(createTabRecovery().active.current.draft.text, "待发送的追问");
  assert.equal(linked.storage.current.ref, shared);
  assert.equal(linked.storage.current.fork, true);
  assert.doesNotMatch(browser.stored()!, /随会话删除的文字/);
});

test("a deleted recovery reference clears the old entry while keeping this tab's unsent text", async (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const ref = randomUUID();
  browser.seed({ ref, draft: draft("本页未发送") });
  const list = createSessionList({
    async fetch(path) {
      if (path === "/api/mvp/sessions") return Response.json({ sessions: [] });
      return Response.json({ code: "session_deleted" }, { status: 404 });
    },
    async post() { throw new Error("Unexpected turn"); },
    openEvents() { throw new Error("Unexpected subscription"); },
  });
  list.restore();
  await setImmediate();
  const { active, sessions } = list.getSnapshot();
  assert.equal(sessions.length, 1);
  assert.equal(active.controller.getSnapshot().phase, "idle");
  assert.equal(active.storage.current.draft.text, "本页未发送");
  assert.ok(!browser.stored()?.includes(ref));
});

test("saved pins sort by time within each group and deletion clears recovery after confirmation from the server", async (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const older = randomUUID(), newer = randomUUID(), latest = randomUUID();
  let directory: Array<{ ref: string; title: string; startedAt: number; readOnly: boolean; pinned?: true }> = [
    { ref: latest, title: "最近的问答", startedAt: 30, readOnly: false },
    { ref: older, title: "最早的问答", startedAt: 10, readOnly: false, pinned: true },
    { ref: newer, title: "中间的问答", startedAt: 20, readOnly: false, pinned: true },
  ];
  const olderEntry = directory[1];
  browser.seed({ draft: draft("另一会话的草稿") });
  const mutations: Array<{ method: string; body?: string }> = [];
  let directoryResponse: Promise<Response> | undefined;
  let deleteConflict = true;
  const list = createSessionList({
    async fetch(path, init) {
      if (path === "/api/mvp/sessions") {
        const pending = directoryResponse;
        directoryResponse = undefined;
        return pending ?? Response.json({ sessions: directory });
      }
      if (path === `/api/mvp/recovery/${older}`) {
        const question = olderEntry.title;
        return Response.json({
          run: { runId: randomUUID(), accessToken: randomUUID() }, question, startedAt: 10, waitMs: 2,
          hasParent: false, previous: [], pinned: olderEntry.pinned,
          published: { question, answer: "原回答", evidence: [] },
        });
      }
      assert.equal(path, `/api/mvp/sessions/${older}`);
      assert.ok(init?.method);
      mutations.push({ method: init.method, body: init.body?.toString() });
      if (init.method === "PATCH") {
        assert.deepEqual(JSON.parse(String(init.body)), { pinned: false });
        olderEntry.pinned = undefined;
        return Response.json({ ok: true });
      }
      assert.equal(init.method, "DELETE");
      if (deleteConflict) return Response.json({ code: "session_busy" }, { status: 409 });
      directory = directory.filter(({ ref }) => ref !== older);
      return Response.json({ removedRefs: [older] });
    },
    async post() { throw new Error("Managing saved sessions must not submit a turn"); },
    openEvents() { throw new Error("Published turns need no event subscription"); },
  });
  const rail = () => {
    const { active, sessions } = list.getSnapshot();
    return visibleSessions(sessions, active);
  };
  const savedRefs = () => rail().flatMap(({ storage }) => storage.current.ref ? [storage.current.ref] : []);
  await list.refreshDirectory();
  assert.deepEqual(savedRefs(), [newer, older, latest]);
  const active = list.getSnapshot().active;
  const nav = renderToStaticMarkup(createElement(SessionNav, {
    active, sessions: rail(), select: list.select, create: list.create, search() {},
    setPinned: list.setPinned, deleteSession: list.deleteSession,
  }));
  for (const title of ["置顶会话", "取消置顶", "删除会话"]) assert.ok(nav.includes(`title="${title}"`));
  const selected = rail().find(({ storage }) => storage.current.ref === older)!;
  await list.setPinned(selected, false);
  assert.deepEqual(savedRefs(), [newer, latest, older]);

  list.select(selected);
  await setImmediate();
  selected.storage.saveDraft(draft("待删除会话的追问"));
  await assert.rejects(list.deleteSession(selected));
  assert.equal(list.getSnapshot().active, selected);
  assert.equal(selected.controller.getSnapshot().answer, "原回答");
  assert.equal(createTabRecovery().active.current.draft.text, "待删除会话的追问");

  const staleDirectory = Response.json({ sessions: directory });
  const stale = Promise.withResolvers<Response>();
  directoryResponse = stale.promise;
  const refreshing = list.refreshDirectory();
  deleteConflict = false;
  const deleting = list.deleteSession(selected);
  await setImmediate();
  stale.resolve(staleDirectory);
  await Promise.all([refreshing, deleting]);
  assert.deepEqual(mutations, [
    { method: "PATCH", body: JSON.stringify({ pinned: false }) },
    { method: "DELETE", body: undefined },
    { method: "DELETE", body: undefined },
  ]);
  assert.deepEqual(savedRefs(), [newer, latest]);
  assert.equal(list.getSnapshot().active.controller.getSnapshot().phase, "idle");
  assert.equal(list.getSnapshot().active.storage.current.draft.text, "");
  assert.ok(!browser.stored()?.includes(older));
  assert.ok(createTabRecovery().sessions.some(({ current }) => current.draft.text === "另一会话的草稿"));
  list.suspend();
});

test("an enterprise session starts as a separate empty root and retains its mode through follow-up and reload", async (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const posts: Array<Record<string, unknown>> = [];
  const handles = Array.from({ length: 3 }, () => ({ runId: randomUUID(), accessToken: randomUUID() }));
  const streams: Array<{ onmessage: EventSource["onmessage"]; onerror: EventSource["onerror"]; close(): void }> = [];
  const list = createSessionList({
    async post(_, init) {
      posts.push(JSON.parse(String(init?.body)));
      return Response.json(handles[posts.length - 1], { status: 202 });
    },
    async fetch() { throw new Error("No revalidation is required before a live follow-up"); },
    openEvents() {
      const stream = { onmessage: null, onerror: null, close() {} };
      streams.push(stream);
      return stream;
    },
  });
  const privateTab = list.getSnapshot().active;
  privateTab.storage.saveDraft(draft("未发送的个人草稿"));
  list.createEnterprise();
  const enterprise = list.getSnapshot().active;
  assert.notEqual(enterprise, privateTab);
  assert.equal(enterprise.storage.current.draft.text, "");
  assert.equal(enterprise.storage.current.mode, "enterprise");
  assert.equal(createTabRecovery().active.current.mode, "enterprise");
  assert.equal(posts.length, 0);
  assert.equal(enterprise.controller.submit("整理企业示例定义", "new"), true);
  await setImmediate();
  streams[0].onmessage!.call(streams[0] as unknown as EventSource, new MessageEvent("message", {
    data: JSON.stringify({ id: 1, type: "run.completed", data: { answer: "定义已整理。" } }),
  }));
  assert.equal(enterprise.controller.submit("补充定义适用范围", "followup"), true);
  await setImmediate();
  assert.deepEqual(posts[0], { question: "整理企业示例定义", recoveryRef: posts[0].recoveryRef, mode: "enterprise" });
  assert.deepEqual(posts[1], { question: "补充定义适用范围", recoveryRef: posts[1].recoveryRef, parent: handles[0], mode: "enterprise" });
  assert.equal(createTabRecovery().active.current.mode, "enterprise");
  list.create();
  const ordinary = list.getSnapshot().active;
  assert.equal(ordinary.storage.current.mode, undefined);
  assert.notEqual(ordinary, enterprise);
  assert.equal(privateTab.storage.current.draft.text, "未发送的个人草稿");
  ordinary.controller.submit("单独的个人问题", "new");
  await setImmediate();
  assert.equal(Object.hasOwn(posts[2], "mode"), false);
  assert.doesNotMatch(browser.stored()!, /定义已整理|补充定义适用范围|accessToken/);
});

test("access recheck after a knowledge change clears withdrawn history and keeps the outstanding draft", async (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const ref = randomUUID();
  browser.seed({ ref, mode: "enterprise", draft: draft("待编辑的企业草稿") });
  let currentlyAllowed = true;
  const list = createSessionList({
    async post() { throw new Error("Refreshing a knowledge dependency must not submit a prompt"); },
    openEvents() { throw new Error("Published answers need no event connection"); },
    async fetch(path) {
      if (String(path).endsWith("/sessions")) return Response.json({ sessions: [] });
      if (!currentlyAllowed) return new Response(null, { status: 404 });
      return Response.json({
        run: { runId: randomUUID(), accessToken: randomUUID() }, hasParent: false, previous: [], startedAt: 1, waitMs: 0,
        question: "获准查看时的提问", mode: "enterprise",
        published: { question: "获准查看时的提问", answer: "先前的答复", evidence: [], knowledge: [],
          openui: "先前显示的结果" },
      });
    },
  });
  list.restore();
  await setImmediate();
  const current = list.getSnapshot().active;
  assert.equal(current.controller.getSnapshot().answer, "先前的答复");
  assert.equal(current.storage.current.mode, "enterprise");
  currentlyAllowed = false;
  list.recheckKnowledgeAccess();
  assert.equal(current.controller.getSnapshot().answer, "");
  assert.equal(current.controller.getSnapshot().openui, null);
  await setImmediate();
  assert.equal(current.controller.getSnapshot().phase, "failed");
  assert.deepEqual(current.controller.getSnapshot().previous, []);
  assert.equal(current.storage.current.ref, undefined);
  assert.equal(current.storage.current.mode, "enterprise");
  assert.equal(current.storage.current.draft.text, "待编辑的企业草稿");
});

test("quota fallback keeps the selected and background references and never persists an oversized draft", (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const tab = createTabRecovery();
  const first = tab.active, second = tab.add();
  const a = randomUUID(), b = randomUUID();
  first.begin(a, false);
  second.begin(b, false);
  tab.select(second);
  browser.max(150);
  assert.equal(first.saveDraft(draft("大".repeat(65_537))), "draft-unavailable");
  assert.equal(first.current.draft.text.length, 65_537);
  const restored = createTabRecovery();
  assert.equal(restored.active.current.ref, b);
  assert.equal(restored.sessions[1].current.ref, a);
  assert.equal(restored.sessions[1].current.draft.text, "");
});

test("upgrades a saved unsent reply to the ordinary composer draft", (t) => {
  const browser = mockBrowser(t, { randomUUID });
  const ref = randomUUID();
  browser.seed({ ref, draft: draft("要补查的记录"), reply: draft("选择上个月"), replyEditor: true });
  const tab = createTabRecovery().active;
  assert.partialDeepStrictEqual(tab.current.draft, { ...draft("选择上个月"), original: draft("要补查的记录") });
  assert.equal(tab.current.ref, ref);
  tab.saveDraft(tab.current.draft);
  assert.doesNotMatch(browser.stored()!, /reply/);
});
