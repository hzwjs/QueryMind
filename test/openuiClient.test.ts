import assert from "node:assert/strict";
import test from "node:test";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createParser } from "@openuidev/react-lang";
import { AnswerText } from "../src/client/AnswerText.tsx";
import { Conversation } from "../src/client/Conversation.tsx";
import { Composer, type ComposerMode } from "../src/client/Composer.tsx";
import { OpenUiResult, openUiLibrary } from "../src/client/openui.tsx";
import type { QueryState } from "../src/client/useQuery.ts";

function render(response: string): string {
  const parser = createParser(openUiLibrary.toJSONSchema(), openUiLibrary.root);
  const parsed = parser.parse(response);
  assert.deepEqual(parsed.meta.errors, []);
  assert.deepEqual(parsed.meta.unresolved, []);
  return renderToStaticMarkup(createElement(OpenUiResult, { response }));
}

function component(name: string, ...args: string[]): string {
  return name + "(" + args.map((arg) => JSON.stringify(arg)).join(", ") + ")";
}

test("renders the selected components in layout order with exact data labels", () => {
  const series = [JSON.stringify(["A", "B"]), JSON.stringify([99.999, 0.001]), JSON.stringify(["99.999%", "0.001%"])];
  const table = [JSON.stringify(["类别", "数值"]), JSON.stringify([["A", "99.999%"], ["B", "0.001%"]])];
  const markup = render([
    "root = Stack([r1, r0])",
    "r0 = Row([b0, b1])",
    "r1 = Row([b2])",
    "b0 = " + component("Heading", "分布"),
    "b1 = " + component("Chart", "pie", "占比", ...series),
    "b2 = " + component("DataTable", "明细", ...table),
  ].join("\n"));

  assert.match(markup, /<caption>明细<\/caption>.*<h2[^>]*>分布<\/h2>.*<figcaption>占比<\/figcaption>/);
  assert.match(markup, /<td>0\.001%<\/td>/);
  assert.match(markup, /<b>0\.001%<\/b>/);
  assert.match(markup, /aria-label="复制表格"/);
  assert.match(markup, /aria-label="导出 CSV"/);
  assert.doesNotMatch(markup, /metric-card/);
});

test("renders a directed chart and a scoped metric without inserting extra components", () => {
  const markup = render([
    "root = Stack([r0])",
    "r0 = Row([b0, b1])",
    "b0 = " + component("Chart", "line", "", JSON.stringify(["A", "B"]), JSON.stringify([-0.5, 1]), JSON.stringify(["−0.5", "1.0"])),
    "b1 = " + component("Metric", "变化", "−0.5", "A 区间"),
  ].join("\n"));

  assert.match(markup, /<polyline[^>]*points="8,152 472,8"/);
  assert.match(markup, /<strong>−0\.5<\/strong><span class="metric-scope">A 区间<\/span>/);
  assert.doesNotMatch(markup, /<table|<figcaption/);
});

test("renders an empty table and quotes in display text as data", () => {
  const markup = render([
    "root = Stack([r0, r1])",
    "r0 = Row([b0])",
    "r1 = Row([b1])",
    "b0 = " + component("Note", '<待核对> "A"'),
    "b1 = " + component("DataTable", "", JSON.stringify(["类别"]), "[]"),
  ].join("\n"));

  assert.match(markup, /&lt;待核对&gt; &quot;A&quot;/);
  assert.match(markup, /<th scope="col">类别<\/th><\/tr><\/thead><tbody><\/tbody>/);
  assert.doesNotMatch(markup, /<caption|metric-card/);
});

test("keeps repeated category labels and formatted values distinct with one tab stop per legend", () => {
  const series = [JSON.stringify(["A", "A"]), JSON.stringify([1, 2]), JSON.stringify(["1.000", "2.00"])];
  const markup = render([
    "root = Stack([r0])",
    "r0 = Row([b0, b1])",
    "b0 = " + component("Chart", "pie", "组成", ...series),
    "b1 = " + component("Chart", "line", "趋势", ...series),
  ].join("\n"));
  assert.equal(markup.match(/role="toolbar"/g)?.length, 2);
  assert.equal(markup.match(/tabindex="0"/gi)?.length, 2);
  assert.equal(markup.match(/tabindex="-1"/gi)?.length, 2);
  assert.equal(markup.match(/<span>A<\/span><b>1\.000<\/b>/g)?.length, 2);
  assert.equal(markup.match(/<span>A<\/span><b>2\.00<\/b>/g)?.length, 2);
});

function renderAnswer(text: string, collapseTables = false): string {
  return renderToStaticMarkup(createElement(AnswerText, { text, collapseTables }));
}

const markdownTable = "| 分组 | 数量 |\n| :--- | ---: |\n| A | 6 |";

test("renders Chinese prose, inline formatting, lists and GFM tables", () => {
  const answer = renderAnswer([
    "## 统计结果",
    "**结论**与 *说明*，列名 `item_code`。\n下一行",
    "- 查看分组\n- 核对结果",
    markdownTable,
  ].join("\n\n"));
  assert.match(answer, /<h2>统计结果<\/h2>/);
  assert.match(answer, /<p><strong>结论<\/strong>与 <em>说明<\/em>，列名 <code>item_code<\/code>。\n下一行<\/p>/);
  assert.match(answer, /<ul>\s*<li>查看分组<\/li>\s*<li>核对结果<\/li>\s*<\/ul>/);
  assert.match(answer, /<thead><tr><th scope="col" style="text-align:left">分组<\/th><th scope="col" style="text-align:right">数量<\/th><\/tr><\/thead>/);
  assert.match(answer, /<tbody><tr><td style="text-align:left">A<\/td><td style="text-align:right">6<\/td><\/tr><\/tbody>/);
  assert.match(answer, /aria-label="复制表格"/);
  assert.match(answer, /aria-label="导出 CSV"/);
  assert.doesNotMatch(answer, /<details|\| :--- \|/);
});

test("uses a closed disclosure for a Markdown table when requested and preserves its cells", () => {
  const answer = renderAnswer("正文结论。\n\n" + markdownTable + "\n\n正文补充。", true);
  assert.match(answer, /<p>正文结论。<\/p>\s*<details class="answer-table"><summary aria-label="查看正文表格">/);
  assert.match(answer, /<div class="table-wrap" tabindex="0" role="region" aria-label="正文表格"><table>/);
  assert.match(answer, /<td style="text-align:right">6<\/td>.*<\/details>\s*<p>正文补充。<\/p>/);
});

test("keeps syntax inside fenced code opaque and supports Markdown backtick escaping", () => {
  const answer = renderAnswer([
    "~~~text", "`字面` <标记> & B", markdownTable, "~~~", "",
    "``带 ` 反引号`` 与 \\`字面\\`。", "",
    "```", "**围栏没有收尾**",
  ].join("\n"));
  assert.match(answer, /<pre><code class="language-text">`字面` &lt;标记&gt; &amp; B\n\| 分组 \| 数量 \|/);
  assert.match(answer, /<p><code>带 ` 反引号<\/code> 与 `字面`。<\/p>/);
  assert.match(answer, /<pre><code>\*\*围栏没有收尾\*\*\n<\/code><\/pre>/);
  assert.doesNotMatch(answer, /<table|<strong>/);
});

test("leaves raw HTML and rejected links as text and does not load Markdown images", () => {
  const answer = renderAnswer([
    "看 <mark>原文</mark> 和 `<标记> & B`。",
    "[查看帮助](/help) [不可用](javascript:void(0)) ![示意图](https://example.com/figure.png)",
  ].join("\n\n"));
  assert.match(answer, /&lt;mark&gt;原文&lt;\/mark&gt; 和 <code>&lt;标记&gt; &amp; B<\/code>/);
  assert.match(answer, /<p><a href="\/help">查看帮助<\/a> 不可用 示意图<\/p>/);
  assert.doesNotMatch(answer, /<mark\b|javascript:|<img\b|figure\.png/);
});

test("formats the agent reply while leaving the question as typed", () => {
  const answer = "返回 `item_code`。";
  const question = "查询 `明细`。";
  const noop = () => {};
  const conversation = renderToStaticMarkup(createElement(Conversation, {
    state: {
      phase:"completed", question, answer, openui:"root = Stack([])",
      error:null, sources:[], previous:[], id:1,
      startedAt:null, waitStartedAt:null, waitMs:0,
    },
    onEdit:noop, onStop:noop, onQuote:noop, onRetry:noop, onReconnect:noop, onLeave:noop,
  }));
  assert.match(conversation, /查询 `明细`。<\/p>/);
  assert.match(conversation, /<div class="response"><p>返回 <code>item_code<\/code>。<\/p><\/div>/);
});

test("keeps the prior question and answer visible while the new query owns the displayed progress", () => {
  const noop = () => {};
  const conversation = renderToStaticMarkup(createElement(Conversation, {
    state: {
      id:2, phase:"running", question:"当前追问", answer:"", openui:null, error:null,
      progress:["我会核对 <范围> 和 **时间**。\n  A & B", "schema_search", "核对字段。", "schema_search"],
      sources:[], startedAt:null, waitStartedAt:null, waitMs:0,
      previous: [{
        id:1, question:"前轮提问", answer:"前轮结论", sources:[{ path:"docs/example.md", ranges:["L2-L5", "L10-L15"] }],
      }],
    },
    onEdit:noop, onStop:noop, onQuote:noop, onRetry:noop, onReconnect:noop, onLeave:noop,
  }));
  assert.doesNotMatch(conversation, /之前的问答|previous-turns|<summary>前轮提问/);
  assert.match(conversation, /前轮提问.*前轮结论/);
  assert.match(conversation, /<summary>查阅资料<\/summary>.*docs\/example\.md.*L2-L5、L10-L15/);
  assert.match(conversation, /aria-label="本次问答".*当前追问.*role="status".*我会核对 &lt;范围&gt; 和 \*\*时间\*\*。\n  A &amp; B/);
  assert.ok(conversation.includes("  A &amp; B</div><div>schema_search</div><div>核对字段。</div><div>schema_search</div>"));
  assert.equal(conversation.match(/class="work-status"/g)?.length, 1);
  assert.doesNotMatch(conversation, /pi-tool|pi-text|查询过程|<范围>|<strong>时间|正在等待回答|已查阅/);
  assert.doesNotMatch(conversation, /<figure|<table|展开结果|\bwork-status[^>]*tabindex/i);
});

test("keeps the timer without generating progress text and hides live output outside the running phase", (t) => {
  const waitStartedAt = 20_000;
  t.mock.method(Date, "now", () => waitStartedAt + 15_000);
  const state: QueryState = {
    id: 1, phase: "running", question: "查询示例记录", answer: "", openui: null, error: null,
    sources: [], previous: [],
    startedAt: 1_000, waitStartedAt, waitMs: 12_000,
  };
  const noop = () => {};
  const markup = (changes: Partial<QueryState> = {}) => renderToStaticMarkup(createElement(Conversation, {
    state: { ...state, ...changes },
    onEdit: noop, onStop: noop, onQuote: noop, onRetry: noop, onReconnect: noop, onLeave: noop,
  }));
  assert.match(markup(), /回答中.*0:27/);
  assert.doesNotMatch(markup(), /work-status|正在等待回答|wait-hint|可以切换标签页/);
  assert.match(markup({ progress: ["execute_sql"] }), /class="work-status".*<div>execute_sql<\/div>/);
  assert.match(markup({ progress: ["核对日期。"] }), /class="work-status".*<div>核对日期。<\/div>/);
  const progress = ["核对日期。", "execute_sql"];
  for (const phase of ["stopping", "stopped", "stop_unconfirmed", "disconnected", "completed", "failed"] as const) {
    assert.doesNotMatch(markup({ phase, progress, waitStartedAt: null, waitMs: 27_000 }), /work-status|execute_sql|核对日期/);
  }
});

test("marks a populated followup draft as unsendable until the result is ready", () => {
  const noop = () => {};
  function markup(mode: ComposerMode, draft: string) {
    return renderToStaticMarkup(createElement(Composer, {
      input: createRef<HTMLTextAreaElement>(), draft, mode, home: false,
      draftHint: "结果出来后可发送", setDraft: noop, onSubmit: noop,
    }));
  }
  const draft = "比较另一个范围";
  const deferred = markup("draft", draft);
  assert.match(deferred, /<label[^>]+>追问草稿<\/label>.*id="draft-hint">结果出来后可发送/);
  assert.match(deferred, /<textarea[^>]+id="query-input"[^>]+enterKeyHint="enter"[^>]+aria-describedby="draft-hint"[^>]*>比较另一个范围<\/textarea>/i);
  assert.match(deferred, /<button class="send" disabled="" aria-label="发送追问"/);
  assert.doesNotMatch(deferred, /Enter 发送/);
  const ready = markup("followup", draft);
  assert.doesNotMatch(ready, /继续追问|composer-context|enter-hint/);
  assert.match(ready, /<textarea[^>]+id="query-input"[^>]+aria-label="追问"[^>]*>比较另一个范围<\/textarea>/);
  assert.match(ready, /<button[^>]+aria-label="插入时间"[^>]+aria-expanded="false"/);
  assert.match(ready, /<button class="send" aria-label="发送追问"/);
  assert.match(markup("revision", draft), /<label[^>]+>编辑本次查询<\/label>.*aria-label="发送修改后的问题"/);
});

test("labels the enterprise submit action without narrowing the turn to creating a note", () => {
  const request = "请复核这条口径，也请回答一个问题。";
  const markup = (mode: ComposerMode, enterprise: boolean) =>
    renderToStaticMarkup(createElement(Composer, {
      input: createRef<HTMLTextAreaElement>(), draft: request, mode, home: false,
      enterprise, draftHint: "可保留草稿", setDraft() {}, onSubmit() {},
    }));
  for (const mode of ["new", "followup", "revision"] as const) {
    const enterprise = markup(mode, true);
    assert.match(enterprise, /<button[^>]+aria-label="交给分析师整理"[^>]*>交给分析师整理<\/button>/);
    assert.match(enterprise, /title="交给分析师整理 \(Enter\) · Shift \+ Enter 换行"/);
    assert.match(enterprise, /aria-describedby="enterprise-session-notice"/);
    assert.ok(enterprise.includes(request));
  }
  const draft = markup("draft", true);
  assert.match(draft, /<button[^>]+disabled=""[^>]+aria-label="交给分析师整理"/);
  assert.doesNotMatch(draft, /\(Enter\)|enter-hint/);
  const ordinary = markup("new", false);
  assert.match(ordinary, /<button class="send" aria-label="发送问题"/);
  assert.match(ordinary, /title="发送 \(Enter\) · Shift \+ Enter 换行"/);
  assert.doesNotMatch(ordinary, /交给分析师整理/);
});

test("orders the failure actions by the controller's requested primary action", () => {
  const noop = () => {};
  for (const primaryAction of ["retry", "edit"] as const) {
    const markup = renderToStaticMarkup(createElement(Conversation, {
      state: {
        id:1, phase:"failed", question:"查询示例记录", answer:"", openui:null,
        error:{ message:"失败提示", primaryAction },
        sources:[], previous:[], startedAt:null, waitStartedAt:null, waitMs:0,
      },
      onEdit:noop, onStop:noop, onQuote:noop, onRetry:noop, onReconnect:noop, onLeave:noop,
    }));
    const first = primaryAction === "retry" ? "重试原问题" : "编辑问题";
    const second = primaryAction === "retry" ? "编辑问题" : "重试原问题";
    assert.match(markup, new RegExp('<div class="buttons"><button class="primary">.*' + first +
      '</button><button class="text-action">.*' + second + '</button>'));
  }
});
