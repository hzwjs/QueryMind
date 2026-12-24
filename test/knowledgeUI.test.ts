import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { KnowledgeDetail, KnowledgeSummary } from "../server/knowledgeTypes.ts";
import {
  correctionChange, createCorrectionDraft, KnowledgeWorkspace, matchingKnowledge, rebaseCorrectionDraft, resolveCorrectionField,
} from "../src/client/KnowledgeWorkspace.tsx";
import { createKnowledgeClient, KnowledgeRequestError } from "../src/client/knowledgeApi.ts";
import { knowledgeCitations } from "../src/client/queryState.ts";

test("the knowledge workspace exposes the search, audience filter, and explicit enterprise session action", () => {
  const markup = renderToStaticMarkup(createElement(KnowledgeWorkspace, {
    onClose() {}, onEnterprise() {}, onChanged() {},
  }));
  assert.match(markup, /aria-label="知识工作区"/);
  assert.match(markup, /新建企业知识会话/);
  assert.match(markup, /aria-label="知识目录"/);
  assert.match(markup, /aria-label="搜索知识"/);
  assert.match(markup, /aria-pressed="true">全部/);
  assert.match(markup, /显示已排除/);
});

const sample: KnowledgeSummary = {
  id: "knowledge-example", title: "示例周期定义", path: "示例/口径",
  scope: "personal", status: "active", version: 2, updatedAt: 1, excluded: false, canDelete: true,
};

const detail: KnowledgeDetail = {
  ...sample, currentVersion: 2, body: "原版正文", appliesTo: "原始范围", sources: [], versions: [],
};

test("reloading a correction keeps personal edits and adopts unrelated server changes", () => {
  const draft = createCorrectionDraft(detail);
  draft.values.body = "我的新正文";
  draft.values.path = "";
  draft.values.reason = "我的纠正说明";
  const current: KnowledgeDetail = { ...detail, version: 3, currentVersion: 3, title: "他人新标题", appliesTo: "他人新范围" };
  const rebased = rebaseCorrectionDraft(draft, current);
  assert.deepEqual(rebased.conflicts, []);
  assert.deepEqual(correctionChange(rebased), {
    action: "correct", baseVersion: 3, title: "他人新标题", path: "", appliesTo: "他人新范围", body: "我的新正文", reason: "我的纠正说明",
  });
  assert.equal(draft.baseVersion, 2);
  assert.equal(draft.values.title, detail.title);
});

test("divergent edits require a decision for each field and a second reload checks the new base", () => {
  const draft = createCorrectionDraft(detail);
  Object.assign(draft.values, {
    title: "我的标题", path: "一致的路径", body: "这是我的正文", reason: "选择依据",
  });
  const latest = { ...detail, version: 3, currentVersion: 3,
    title: "他人的标题", path: "一致的路径", body: "这是他人的正文" };
  let merged = rebaseCorrectionDraft(draft, latest);
  assert.deepEqual(merged.conflicts, ["title", "body"]);
  assert.equal(correctionChange(merged), undefined);
  assert.deepEqual(rebaseCorrectionDraft(merged, latest).conflicts, ["title", "body"]);
  merged = resolveCorrectionField(merged, "title", "latest");
  assert.equal(merged.values.title, latest.title);
  assert.deepEqual(merged.conflicts, ["body"]);
  assert.equal(correctionChange(merged), undefined);
  merged = resolveCorrectionField(merged, "body", "mine");
  assert.equal(correctionChange(merged)?.body, "这是我的正文");
  assert.equal(correctionChange(merged)?.path, "一致的路径");
  assert.equal(correctionChange(merged)?.baseVersion, 3);

  const subsequent = { ...latest, version: 4, currentVersion: 4, title: "第四版标题", body: "第四版正文" };
  const mergedAgain = rebaseCorrectionDraft(merged, subsequent);
  assert.deepEqual(mergedAgain.conflicts, ["body"]);
  assert.equal(mergedAgain.values.title, subsequent.title);
  assert.equal(mergedAgain.values.body, "这是我的正文");
  assert.equal(correctionChange(mergedAgain), undefined);
  const resolved = correctionChange(resolveCorrectionField(mergedAgain, "body", "latest"));
  assert.equal(resolved?.baseVersion, 4);
  assert.equal(resolved?.body, subsequent.body);
  assert.equal(resolved?.reason, "选择依据");
});

test("reloading after a pinned revision conflicts makes no save request and the next explicit save carries the reloaded version", async () => {
  const requests: { url: string; method?: string; body?: unknown }[] = [];
  const current = { ...detail, version: 3, currentVersion: 3, title: "新版标题" };
  const api = createKnowledgeClient(async (input, init) => {
    const request = { url: String(input), method: init?.method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined };
    requests.push(request);
    if (request.method === "POST") return Response.json({ code: "knowledge_conflict" }, { status: 409 });
    return Response.json(request.url.endsWith("?version=2") ? detail : current);
  });
  const original = await api.detail(detail.id, detail.version);
  const draft = createCorrectionDraft(original);
  draft.values.body = "保留我的正文";
  draft.values.reason = "保留我的说明";
  await assert.rejects(api.change(detail.id, correctionChange(draft)!), (err) => err instanceof KnowledgeRequestError && err.status === 409);
  const rebased = rebaseCorrectionDraft(draft, await api.detail(detail.id));
  assert.deepEqual(requests.map(({ url, method }) => [url, method]), [
    ["/api/mvp/knowledge/knowledge-example?version=2", undefined],
    ["/api/mvp/knowledge/knowledge-example", "POST"],
    ["/api/mvp/knowledge/knowledge-example", undefined],
  ]);
  assert.equal(original.version, 2);
  assert.equal(original.body, detail.body);
  assert.equal(correctionChange(rebased)?.title, current.title);
  await assert.rejects(api.change(detail.id, correctionChange(rebased)!), { status: 409 });
  assert.deepEqual(requests[3].body, {
    action: "correct", baseVersion: 3, title: current.title, path: detail.path, appliesTo: detail.appliesTo,
    body: "保留我的正文", reason: "保留我的说明",
  });
});

test("scope and exclusion filters use the server's permitted entries", () => {
  const personal = sample;
  const shared = { ...sample, id: "shared-example", scope: "enterprise" as const, canDelete: false };
  const excluded = { ...personal, id: "excluded-example", excluded: true };
  const withdrawn = { ...shared, id: "withdrawn-example", status: "withdrawn" as const };
  const items = [personal, shared, excluded, withdrawn];
  assert.deepEqual(matchingKnowledge(items, "all", false), [personal, shared, withdrawn]);
  assert.deepEqual(matchingKnowledge(items, "enterprise", true), [shared, withdrawn]);
  assert.deepEqual(matchingKnowledge(items, "personal", true), [personal, excluded]);
});

test("knowledge requests retain exact version and source bounds, and user edits send an explicit optimistic version", async () => {
  const calls: { path: string; init: RequestInit }[] = [];
  const api = createKnowledgeClient(async (input, init) => {
    calls.push({ path: String(input), init: init! });
    if (calls.length === 4) return Response.json({ error: "conflict" }, { status: 409 });
    return Response.json({ ok: true });
  });
  const request = new AbortController();
  await api.list(" 周期 定义 ", request.signal);
  await api.detail(sample.id, 2, request.signal);
  await api.source(sample.id, 2, 1, request.signal);
  const update = { action: "correct" as const, baseVersion: 2, title: "示例周期定义",
    reason: "补充统计范围", body: "采用完整期间。" };
  await assert.rejects(api.change(sample.id, update), (err) => err instanceof KnowledgeRequestError && err.status === 409);
  assert.deepEqual(calls.map(({ path }) => path), [
    "/api/mvp/knowledge?q=%E5%91%A8%E6%9C%9F+%E5%AE%9A%E4%B9%89", "/api/mvp/knowledge/knowledge-example?version=2",
    "/api/mvp/knowledge/knowledge-example/versions/2/sources/1", "/api/mvp/knowledge/knowledge-example",
  ]);
  assert.ok(calls.every(({ init }) => init.credentials === "same-origin" && init.cache === "no-store"));
  assert.equal(calls[3].init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[3].init.body)), update);
  assert.throws(() => api.detail(".."), KnowledgeRequestError);
});

test("aborted version responses are discarded and access denial exposes no original", async () => {
  const request = new AbortController();
  let release!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => { release = resolve; });
  const delayed = createKnowledgeClient(async () => response);
  const pending = delayed.source(sample.id, 2, 0, request.signal);
  request.abort();
  release(Response.json({ text: "不可见的来源正文" }));
  await assert.rejects(pending, { name: "AbortError" });
  const denied = createKnowledgeClient(async () => Response.json({ text: "不可见的来源正文" }, { status: 404 }));
  await assert.rejects(denied.detail(sample.id, 2), (error) => error instanceof KnowledgeRequestError &&
    error.status === 404 && !error.message.includes("来源正文"));
});

test("the excluded summary retains a usable base version while its raw endpoints return 404", async () => {
  const excluded = { ...sample, excluded: true, version: 6 };
  const requests: RequestInit[] = [];
  const api = createKnowledgeClient(async (path, init) => {
    requests.push(init!);
    if (path === "/api/mvp/knowledge") return Response.json({ items: [excluded] });
    if (init?.method === "POST") return Response.json({ ok: true });
    return Response.json({ code: "knowledge_unavailable" }, { status: 404 });
  });
  const [summary] = (await api.list("")).items;
  assert.equal(summary.excluded, true);
  assert.equal(Object.hasOwn(summary, "body"), false);
  await assert.rejects(api.detail(summary.id, summary.version), KnowledgeRequestError);
  await assert.rejects(api.source(summary.id, summary.version, 1), KnowledgeRequestError);
  assert.deepEqual(await api.change(summary.id, { action: "include", baseVersion: summary.version }), { ok: true });
  assert.deepEqual(JSON.parse(String(requests[3].body)), { action: "include", baseVersion: 6 });
});

test("citation rendering uses structured public refs and prioritizes a revision of the same version", () => {
  const citation = { id: "example", title: "示例知识", version: 3, scope: "enterprise", action: "read" };
  const revision = { ...citation, action: "revise" };
  const earlier = { ...citation, version: 2 };
  assert.deepEqual(knowledgeCitations([citation, revision, citation, earlier,
    { ...citation, version: 0 }, { ...citation, scope: "restricted" }, { ...citation, action: "delete" },
  ]), [revision, earlier]);
  assert.equal(knowledgeCitations([{ id: "example" }]), undefined);
});
