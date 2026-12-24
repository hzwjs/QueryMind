/// <reference lib="es2024.promise" />
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../server/app.ts";
import { PiRunner } from "../server/piRunner.ts";
import { publishedRecovery, type RecoveryHistoryPage, type RecoverySnapshot, type RunRecovery, type RunReference } from "../server/runRecovery.ts";
import type { MvpEvent, MvpResult, TurnOutput } from "../server/types.ts";

function textAnswer(answer: string): TurnOutput {
  return { answer, status: "ready", evidence: [] };
}

function ready(answer: string): TurnOutput & { result: MvpResult } {
  return {
    answer, status: "ready",
    evidence: [
      { source: "repository", kind: "repository_read", ref: "repository/types.ts#L1-L3", summary: "口径", excerpt: "private_tool_excerpt" },
    ],
    result: {
      resultId: randomUUID(), rowCount: 1, complete: true, rows: [[7]], columns: ["n"],
      validation: { ok: true, checks: [], errors: [], warnings: [] },
      openui: 'root = Stack([r0])\nr0 = Row([b0])\nb0 = Metric("记录数", "7", "")',
    },
  };
}

test("the workspace establishes direct-entry ownership without changing another origin's session", { timeout: 8000 }, async (t) => {
  const clientDist = await mkdtemp(join(tmpdir(), "querymind-refresh-"));
  t.after(() => rm(clientDist, { recursive: true, force: true }));
  await writeFile(join(clientDist, "index.html"), "<main>数据问答</main>");
  async function startApp() {
    const server = createApp(Date.now, clientDist).listen(0, "127.0.0.1");
    t.after(() => { server.close(); server.closeAllConnections(); });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return { origin: `http://127.0.0.1:${address.port}`, port: address.port };
  }
  const [first, second] = await Promise.all([startApp(), startApp()]);
  const direct = await fetch(first.origin, { headers: { "sec-fetch-site": "none" } });
  assert.equal(direct.status, 200);
  const owner = direct.headers.get("set-cookie")!.split(";")[0];
  assert.match(owner, new RegExp(`^querymind_recovery_http_${first.port}=`));
  for (const path of ["/", "/index.html", "/workspace"]) {
    const inbound = await fetch(first.origin + path, { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(inbound.status, 200);
    assert.equal(inbound.headers.get("set-cookie"), null);
  }
  const secondDoc = await fetch(second.origin, { headers: { "sec-fetch-site": "none", cookie: owner } });
  const other = secondDoc.headers.get("set-cookie")!.split(";")[0];
  assert.match(other, new RegExp(`^querymind_recovery_http_${second.port}=`));
  const cookies = `${owner}; ${other}`;
  const currentDoc = await fetch(first.origin, { headers: { "sec-fetch-site": "same-origin", cookie: cookies } });
  assert.equal(currentDoc.headers.get("set-cookie"), null);

  t.mock.method(PiRunner.prototype, "branch", () => ({ release() {} }));
  let entered!: () => void;
  const runStarted = new Promise<void>((resolve) => { entered = resolve; });
  t.mock.method(PiRunner.prototype, "run", async () => {
    entered();
    return textAnswer("采用哪个范围？");
  });
  const ref = randomUUID();
  const submitted = fetch(first.origin + "/api/mvp/turns", {
    method: "POST",
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", cookie: cookies },
    body: JSON.stringify({ question: "统计记录", recoveryRef: ref }),
  });
  await runStarted;
  const restored = await fetch(`${first.origin}/api/mvp/recovery/${ref}`, {
    headers: { "sec-fetch-site": "same-origin", cookie: cookies },
  });
  assert.equal(restored.status, 200);
  const result = await restored.json() as RecoverySnapshot;
  assert.equal(result.question, "统计记录");
  const receipt = await submitted;
  assert.equal(receipt.status, 202);
  assert.equal(receipt.headers.get("set-cookie"), null);
  assert.equal((await fetch(`${second.origin}/api/mvp/recovery/${ref}`, {
    headers: { "sec-fetch-site": "same-origin", cookie: cookies },
  })).status, 404);
});

test("refresh recovery binds a tab ref to the browser session and preserves the published branch beyond SSE retention", { timeout: 8000 }, async (t) => {
  let clock = 10_000;
  const first = Promise.withResolvers<ReturnType<typeof textAnswer>>();
  const startCalls = t.mock.method(PiRunner.prototype, "run", async function (
    _question: string, callbacks: Parameters<PiRunner["run"]>[1], parent?: Parameters<PiRunner["run"]>[2],
  ) {
    if (parent) return ready("共 7 条记录。");
    callbacks.onToolStart("repo_read", { path: "types.ts", unused: "private_tool_input" });
    callbacks.onToolResult("repo_read", { citation: { path: "types.ts", excerpt: "private_tool_excerpt" } });
    clock += 250;
    return first.promise;
  });
  const release = t.mock.fn();
  t.mock.method(PiRunner.prototype, "branch", () => ({ release }));
  const server = createApp(() => clock).listen(0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown, cookie?: string) => fetch(origin + path, {
    method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
  const recover = (ref: string, cookie?: string, site = "same-origin") => fetch(`${origin}/api/mvp/recovery/${ref}`, {
    headers: { "sec-fetch-site": site, ...(cookie ? { cookie } : {}) },
  });
  const snapshot = async (ref: string, cookie: string) => {
    const response = await recover(ref, cookie);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
    return await response.json() as RecoverySnapshot;
  };
  const eventsResponse = ({ runId, accessToken }: RunReference, after = 0, cookie?: string) =>
    fetch(`${origin}/api/mvp/runs/${runId}/events?${new URLSearchParams({ accessToken, after: String(after) })}`, {
      headers: { "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}) },
    });
  const finishedEvents = async (run: RunReference, after = 0, cookie?: string): Promise<MvpEvent[]> => {
    const response = await eventsResponse(run, after, cookie);
    assert.equal(response.status, 200);
    return [...(await response.text()).matchAll(/^id: \d+\ndata: (.+)$/gm)].map(([, data]) => JSON.parse(data));
  };

  const ref = randomUUID();
  const firstPost = await post("/api/mvp/turns", { question: "统计记录数", recoveryRef: ref });
  assert.equal(firstPost.status, 202);
  const setCookie = firstPost.headers.get("set-cookie")!;
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.doesNotMatch(setCookie, /expires=|max-age=/i);
  const owner = setCookie.split(";")[0];
  const parent = await firstPost.json() as RunReference;
  const active = await snapshot(ref, owner);
  assert.ok("events" in active);
  assert.equal(active.events.at(-1)?.type, "tool.result");
  assert.equal(active.activeWaitMs, 250);
  assert.equal(active.question, "统计记录数");
  assert.doesNotMatch(JSON.stringify(active), /private_tool_(?:input|excerpt)/);
  assert.equal(active.run.runId, parent.runId);
  const forged = owner.slice(0, -1) + (owner.endsWith("A") ? "B" : "A");
  const wrongScope = await Promise.all([
    recover(ref), recover(ref, forged), recover(randomUUID(), owner), recover(ref, owner, "same-site"),
  ]);
  assert.ok(wrongScope.every((response) => response.status === 404));
  const sameRef = await post("/api/mvp/turns", { question: "不得重复执行", recoveryRef: ref }, owner);
  assert.equal(sameRef.status, 409);
  assert.equal(startCalls.mock.callCount(), 1);
  first.resolve(textAnswer("第一段还是第二段？"));
  const events = await finishedEvents(parent, 0, owner);
  assert.equal(events.at(-1)?.type, "run.completed");
  assert.equal(events.some((event) => event.type === "view.ready"), false);
  assert.doesNotMatch(JSON.stringify(events), /private_tool_(?:input|excerpt)/);
  const published = await snapshot(ref, owner);
  assert.ok("published" in published);
  assert.equal(published.published.openui, undefined);
  assert.equal(published.published.answer, "第一段还是第二段？");
  assert.equal(published.waitMs, 250);
  clock += 6 * 60_000;
  assert.equal((await eventsResponse(parent)).status, 404);
  assert.deepEqual(await snapshot(ref, owner), published);
  const tokenStillRequired = await post("/api/mvp/turns", {
    question: "关联追问", parent: { ...parent, accessToken: randomUUID() }, recoveryRef: randomUUID(),
  }, owner);
  assert.equal(tokenStillRequired.status, 403);
  const nextRef = randomUUID();
  const next = await post("/api/mvp/turns", {
    question: "第一段", parent: published.run, recoveryRef: nextRef,
  }, owner);
  assert.equal(next.status, 202);
  const child = await next.json() as RunReference;
  assert.equal((await finishedEvents(child, 0, owner)).at(-1)?.type, "run.completed");
  const restoredChild = await snapshot(nextRef, owner);
  assert.deepEqual(restoredChild.parent, parent);
  assert.deepEqual(restoredChild.previous.map(({ transcript }) => transcript.question), ["统计记录数"]);
  assert.equal(restoredChild.previous[0].transcript.openui, published.published.openui);
  assert.equal(restoredChild.previous[0].waitMs, published.waitMs);
  assert.equal(startCalls.mock.callCount(), 2);
  assert.ok("published" in restoredChild);
  assert.equal(restoredChild.published.openui, ready("").result.openui);
  assert.deepEqual(restoredChild.published.evidence, [{ source: "repository", ref: "repository/types.ts#L1-L3" }]);
  assert.doesNotMatch(JSON.stringify(restoredChild), /private_tool_excerpt/);
  const otherBrowser = await post("/api/mvp/turns", { question: "其他会话", recoveryRef: randomUUID() });
  assert.equal(otherBrowser.status, 202);
  const outsider = otherBrowser.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await recover(nextRef, outsider)).status, 404);
  assert.equal((await fetch(`${origin}/api/mvp/runs/${child.runId}/events`, { headers: { cookie: owner } })).status, 403);

  for (const cookie of [undefined, outsider]) {
    const denied = await post("/api/mvp/turns", { question: "追问", parent: published.run }, cookie);
    assert.equal(denied.status, 403);
  }
  const unindexed = await post("/api/mvp/turns", { question: "不保存刷新定位号", parent: child }, owner);
  assert.equal(unindexed.status, 202);
  const unindexedChild = await unindexed.json() as RunReference;
  assert.equal((await finishedEvents(unindexedChild, 0, owner)).at(-1)?.type, "run.completed");
  for (const cookie of [undefined, outsider]) {
    assert.equal((await post("/api/mvp/turns", { question: "追问", parent: unindexedChild }, cookie)).status, 403);
  }
  assert.equal((await post("/api/mvp/turns", { question: "追问", parent: unindexedChild }, owner)).status, 202);

  // This descendant stays recoverable when the original parent has expired.
  clock += 55 * 60_000;
  assert.equal((await recover(ref, owner)).status, 404);
  assert.equal(release.mock.callCount(), 1);
  const withoutParent = await snapshot(nextRef, owner);
  assert.ok(withoutParent.hasParent);
  assert.equal(withoutParent.parent, undefined);
  assert.equal(withoutParent.previous.length, 0);
  clock += 6 * 60_000;
  assert.equal((await recover(nextRef, owner)).status, 404);
});

test("history pages preserve per-turn results within the owning session and never rerun queries", { timeout: 8000 }, async (t) => {
  let clock = 10_000;
  const oversized = `root = Stack([Text(${JSON.stringify("文".repeat(180_000))})])`;
  const startCalls = t.mock.method(PiRunner.prototype, "run", async (question: string) => {
    clock += 250;
    const response = ready(`结论 ${question}`);
    response.result.openui = question === "第 1 轮" ? oversized : `root = Stack([Text(${JSON.stringify(question)})])`;
    return response;
  });
  t.mock.method(PiRunner.prototype, "branch", () => ({ release() {} }));
  const server = createApp(() => clock).listen(0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const recover = (ref: string, cookie: string | undefined, older = false) =>
    fetch(`${origin}/api/mvp/recovery/${ref}${older ? "?history=older" : ""}`, {
      headers: { "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}) },
    });
  async function submit(question: string, cookie?: string, parent?: RunReference) {
    const ref = randomUUID();
    const response = await fetch(origin + "/api/mvp/turns", {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ question, parent, recoveryRef: ref }),
    });
    assert.equal(response.status, 202);
    const run = await response.json() as RunReference;
    const owner = cookie ?? response.headers.get("set-cookie")!.split(";")[0];
    const events = await fetch(`${origin}/api/mvp/runs/${run.runId}/events?${new URLSearchParams({ accessToken: run.accessToken })}`, {
      headers: { "sec-fetch-site": "same-origin", cookie: owner },
    });
    assert.match(await events.text(), /"type":"run.completed"/);
    return { ref, run, owner };
  }
  const branch = [await submit("第 1 轮")];
  const owner = branch[0].owner;
  for (let index = 2; index <= 10; index++) {
    branch.push(await submit(`第 ${index} 轮`, owner, branch.at(-1)!.run));
  }
  const latest = branch.at(-1)!;
  const firstResponse = await recover(latest.ref, owner);
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json() as RecoverySnapshot;
  assert.ok("published" in first);
  assert.equal(first.published.openui, 'root = Stack([Text("第 10 轮")])');
  const view = ({ transcript, waitMs }: RecoveryHistoryPage["previous"][number]) => [transcript.question, transcript.openui, waitMs];
  assert.deepEqual(first.previous.map(view), [6, 7, 8, 9].map((n) => [`第 ${n} 轮`, `root = Stack([Text("第 ${n} 轮")])`, 250]));
  assert.equal(first.olderRef, branch[5].ref);
  const outsider = await submit("另一会话");
  for (const cookie of [undefined, outsider.owner]) {
    assert.equal((await recover(first.olderRef, cookie, true)).status, 404);
  }
  const outsideHistory = await (await recover(outsider.ref, outsider.owner, true)).json() as RecoveryHistoryPage;
  assert.deepEqual(outsideHistory, { previous: [] });
  const secondResponse = await recover(first.olderRef, owner, true);
  assert.equal(secondResponse.status, 200);
  assert.equal(secondResponse.headers.get("cache-control"), "no-store");
  const second = await secondResponse.json() as RecoveryHistoryPage;
  assert.deepEqual(second.previous.map(view), [2, 3, 4, 5].map((n) => [`第 ${n} 轮`, `root = Stack([Text("第 ${n} 轮")])`, 250]));
  assert.equal(second.olderRef, branch[1].ref);
  const third = await (await recover(second.olderRef, owner, true)).json() as RecoveryHistoryPage;
  assert.equal(third.previous.length, 1);
  assert.equal(third.previous[0].transcript.openui, oversized);
  assert.equal(third.olderRef, undefined);
  assert.doesNotMatch(JSON.stringify([second, third]), /accessToken/);
  assert.equal(startCalls.mock.callCount(), 11);

  clock += 6 * 60_000;
  const afterReplay = await (await recover(second.olderRef, owner, true)).json() as RecoveryHistoryPage;
  assert.deepEqual(afterReplay.previous.map(view), [["第 1 轮", null, 250]]);
  clock = 10_250 + 60 * 60_000;
  const afterExpiry = await (await recover(second.olderRef, owner, true)).json() as RecoveryHistoryPage;
  assert.deepEqual(afterExpiry, { previous: [] });
  assert.equal(startCalls.mock.callCount(), 11);
});

test("an oversized validated view keeps the answer but never restores a partial view", () => {
  const recovery: RunRecovery = {
    owner: randomUUID(), ref: randomUUID(), startedAt: 0, waitMs: 200,
    question: "列出记录",
  };
  const snapshot = publishedRecovery(recovery, "记录如下。", [], "文".repeat(200_000));
  assert.equal(snapshot.openui, null);
  assert.equal(snapshot.answer, "记录如下。");
});
