import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renderOpenUi } from "../server/openui.ts";
import { Conversation } from "../src/client/Conversation.tsx";
import type { QueryState } from "../src/client/useQuery.ts";

const noop = () => {};
const actions = { onEdit: noop, onStop: noop, onQuote: noop, onRetry: noop, onReconnect: noop, onLeave: noop };
const result = (label: string) => `root = Stack([row])
row = Row([metric])
metric = Metric("${label}", "6", "")`;

const previous = {
  id: 1,
  question: "查看数据\n保留长问题的原文\n第三行\n第四行",
  answer: "首轮的结论",
  openui: result("首轮指标"),
  sources: [{ path: "docs/example.md", ranges: ["L2-L5"] }],
};

const state: QueryState = {
  id: 2, phase: "completed", question: "按类别看呢？", answer: "追问的结论", openui: result("追问指标"),
  error: null, sources: [], previous: [previous],
  startedAt: null, waitStartedAt: null, waitMs: 0,
};

test("shows a versioned knowledge citation for both the current and historical answer", () => {
  const knowledge = [{ id: "knowledge-example", title: "示例定义", scope: "enterprise" as const,
    action: "revise" as const, version: 3 }];
  const markup = renderToStaticMarkup(createElement(Conversation, {
    ...actions, onKnowledge() {},
    state: { ...state, knowledge, previous: [{ ...previous, knowledge: [{ ...knowledge[0], version: 2, action: "read" }] }] },
  }));
  assert.match(markup, /知识引用.*引用 示例定义 · 第 2 版/s);
  assert.match(markup, /知识引用.*修订 示例定义 · 第 3 版/s);
  assert.match(markup, /aria-haspopup="dialog">引用 示例定义/);
  assert.doesNotMatch(markup, /knowledge-example/);
});

const noEnterpriseChange = "本轮没有可查看的企业知识变更。文字回复不会共享。";
const sharedKnowledge = { id: "knowledge-example", title: "示例定义", scope: "enterprise" as const, version: 3 };

test("marks completed enterprise turns with no visible change, including recovered text and references", () => {
  const markup = renderToStaticMarkup(createElement(Conversation, {
    ...actions, enterprise: true, onKnowledge() {},
    state: { ...state, answer: "我已经记住了。", openui: null,
      previous: [
        { ...previous, knowledge: undefined },
        { ...previous, id: 3, knowledge: [{ ...sharedKnowledge, action: "read" }] },
      ], knowledge: [] },
  }));
  const [earlier, referenced, current] = [...markup.matchAll(/<article[^>]+>[\s\S]*?<\/article>/g)].map(([article]) => article);
  assert.ok(earlier.includes(noEnterpriseChange));
  assert.ok(referenced.includes(noEnterpriseChange));
  assert.match(referenced, /引用 示例定义 · 第 3 版/);
  assert.ok(current.includes(noEnterpriseChange));
  assert.ok(current.includes("我已经记住了。"));
});

test("uses published enterprise changes as the only replacement for the no-change notice", () => {
  const render = (knowledge: QueryState["knowledge"], changes: Partial<QueryState> = {}, enterprise = true) =>
    renderToStaticMarkup(createElement(Conversation, {
      ...actions, enterprise, onKnowledge() {}, state: { ...state, previous: [], knowledge, ...changes },
    }));
  for (const [action, label] of [["create", "创建"], ["revise", "修订"], ["rollback", "回退"], ["withdraw", "撤回"]] as const) {
    const knowledge = [{ ...sharedKnowledge, action }];
    const markup = render(knowledge, { previous: [{ ...previous, knowledge }] });
    assert.ok(!markup.includes(noEnterpriseChange));
    assert.equal(markup.split(`${label} 示例定义 · 第 3 版`).length - 1, 2);
  }
  assert.ok(render([{ ...sharedKnowledge, scope: "personal", action: "revise" }]).includes(noEnterpriseChange));
  assert.ok(!render([], { phase: "running" }).includes(noEnterpriseChange));
  assert.ok(!render([], { phase: "failed" }).includes(noEnterpriseChange));
  assert.ok(!render([], {}, false).includes(noEnterpriseChange));
});

test("announces an unavailable search target only after history pagination finishes", () => {
  const ref = "3f23331a-3771-42a1-b5f9-44ce5fdba772";
  const render = (changes: Partial<QueryState>) => renderToStaticMarkup(createElement(Conversation, {
    ...actions, state: { ...state, ...changes }, historyLocation: { ref, kind: "assistant" },
  }));
  assert.doesNotMatch(render({ historyPending: true }), /未能定位搜索命中的问答/);
  assert.match(render({ historyUnavailable: true }), /role="status">未能定位搜索命中的问答/);
  const restored = render({ previous: [{ ...previous, ref }] });
  assert.match(restored, /data-turn-ref="3f23331a-3771-42a1-b5f9-44ce5fdba772"/);
  assert.doesNotMatch(restored, /未能定位搜索命中的问答/);
});

const tabularAnswer = [
  "**本轮结论**", "",
  "| 分组 | 注释 |", "| --- | --- |", "| A | 文字补充 |", "",
  "- 统计说明",
].join("\n");
const tableView = renderOpenUi({
  resultId: "current", columns: ["group", "count"], rows: [["A", 6]], rowCount: 1, complete: true,
  validation: { ok: true, checks: [], errors: [], warnings: [] },
}, {
  resultId: "current", layout: [
    { items: [{ kind: "heading", text: "分组统计" }] },
    { items: [{ kind: "table", title: "明细", columns: [{ field: "group" }, { field: "count" }] }] },
  ],
});

test("keeps prose and the bound table visible with the original Markdown table available on demand", () => {
  const markup = renderToStaticMarkup(createElement(Conversation, {
    ...actions, state: { ...state, previous: [], answer: tabularAnswer, openui: tableView },
  }));
  assert.equal(markup.match(/本轮结论/g)?.length, 1);
  assert.match(markup, /<strong>本轮结论<\/strong>.*<details class="answer-table">.*<td>文字补充<\/td>.*<\/details>.*<li>统计说明<\/li>/s);
  assert.match(markup, /<h2[^>]*>分组统计<\/h2>.*<caption>明细<\/caption>.*<td>A<\/td><td>6<\/td>/);
  assert.equal(markup.replace(/<details[\s\S]*?<\/details>/g, "").match(/<table\b/g)?.length, 1);
});

test("uses the layout of each turn, keeping Markdown tables open without a rendered data table", () => {
  for (const openui of [null, result("DataTable(仅是标签)")]) {
    const markup = renderToStaticMarkup(createElement(Conversation, {
      ...actions, state: { ...state, openui, answer: tabularAnswer,
        previous: [{ ...previous, answer: tabularAnswer, openui: tableView }] },
    }));
    const [earlier, current] = [...markup.matchAll(/<article[^>]+>[\s\S]*?<\/article>/g)].map(([article]) => article);
    assert.match(earlier, /<details class="answer-table">/);
    assert.match(current, /<td>文字补充<\/td>/);
    assert.doesNotMatch(current, /answer-table|<caption>明细/);
  }
});

test("renders questions and each turn's own result in one scrollable transcript", () => {
  const markup = renderToStaticMarkup(createElement(Conversation, { ...actions,
    state: { ...state, progress: ["本轮的中间输出", "repo_read"], startedAt: 1, waitMs: 34_000 },
  }));
  assert.match(markup, /role="region" aria-label="会话内容" tabindex="0"/i);
  assert.doesNotMatch(markup, /之前的问答|previous-turns|展开全文|class="collapsed"/);
  const [earlier, current] = [...markup.matchAll(/<article[^>]+>[\s\S]*?<\/article>/g)].map(([article]) => article);
  assert.ok(earlier && current);
  assert.match(earlier, /查看数据\n保留长问题的原文\n第三行\n第四行/);
  assert.match(earlier, /首轮的结论.*首轮指标.*docs\/example\.md.*L2-L5/);
  assert.match(earlier, /aria-label="引用问题"/);
  assert.doesNotMatch(earlier, /追问指标|重查原问题/);
  assert.match(current, /按类别看呢？.*追问的结论.*追问指标/);
  assert.match(current, /aria-label="重查原问题"/);
  assert.match(current, /aria-label="问答用时 0 分 34 秒"/);
  assert.doesNotMatch(current, /首轮指标|引用问题|查询过程|repo_read|本轮的中间输出/);
});

test("keeps a restored answer visible when its historical chart is unavailable", () => {
  const markup = renderToStaticMarkup(createElement(Conversation, {
    ...actions, state: { ...state, historyUnavailable: true, previous: [{ ...previous, openui: null }] },
  }));
  assert.match(markup, /部分较早的问答无法恢复。.*<article/);
  assert.match(markup, /首轮的结论.*本轮图表和明细无法恢复。/);
  assert.doesNotMatch(markup, /首轮指标/);
  assert.match(markup, /追问指标/);
});

test("plain answers can be copied without a missing-chart notice or expand control", () => {
  const markup = renderToStaticMarkup(createElement(Conversation, {
    ...actions, state: { ...state, openui: null, answer: "要查看哪个范围？", previous: [
      { ...previous, openui: undefined, answer: "上轮是文字回答。" },
    ] },
  }));
  assert.match(markup, /上轮是文字回答。.*要查看哪个范围？/);
  assert.match(markup, /aria-label="复制回答"/);
  assert.doesNotMatch(markup, /本轮图表和明细无法恢复|展开结果|停止等待/);
});

test("renders distinct stop and reconnect controls for the active turn", () => {
  const render = (changes: Partial<QueryState>) => renderToStaticMarkup(createElement(Conversation, {
    ...actions, state: { ...state, previous: [], openui: null, ...changes },
  }));
  assert.match(render({ phase: "running", canStop: false }), /class="text-action stop" disabled=""/);
  const running = render({ phase: "running", canStop: true });
  assert.match(running, /class="text-action stop">.*停止<\/button>/);
  assert.doesNotMatch(running, /重新连接/);
  const stopping = render({ phase: "stopping", progress: ["repo_read"] });
  assert.match(stopping, /正在停止/);
  assert.doesNotMatch(stopping, /class="text-action stop"|重新连接|work-status|repo_read/);
  const disconnected = render({ phase: "disconnected", error: { message: "连接中断" } });
  assert.match(disconnected, /重新连接/);
  assert.doesNotMatch(disconnected, /class="text-action stop"|停止未确认|已停止/);
});

test("offers branching at published positions and a new editor for a read-only tree", () => {
  const positioned = { ...state, ref: "latest", previous: [{ ...previous, ref: "earlier" }] };
  const render = (readOnly: boolean) => renderToStaticMarkup(createElement(Conversation, {
    ...actions, state: { ...positioned, readOnly }, onFork: noop, onReadOnly: noop,
  }));
  const writable = render(false);
  assert.equal(writable.match(/aria-label="从这里继续"/g)?.length, 2);
  assert.match(writable, /aria-label="引用问题"/);
  assert.match(writable, /aria-label="重查原问题"/);
  const readOnly = render(true);
  assert.match(readOnly, /原查询可能正在执行/);
  assert.match(readOnly, /在新会话中编辑/);
  assert.doesNotMatch(readOnly, /aria-label="从这里继续"|aria-label="重查原问题"/);
  assert.match(readOnly, /首轮指标/);
  assert.match(readOnly, /追问指标/);
});
