import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renderOpenUi } from "../server/openui.ts";
import { OpenUiResult } from "../src/client/openui.tsx";
import type { MvpResult } from "../server/types.ts";

const result: MvpResult = {
  resultId: "valid", columns: ["group", "n", "share", "total"],
  rows: [["A", 1, "0.00001", 100000], ["B", 99999, "0.99999", 100000]],
  rowCount: 2, complete: true,
  validation: { ok: true, checks: [], errors: [], warnings: [] },
};
const render = (item: unknown, source = result) =>
  renderOpenUi(source, { resultId: source.resultId, layout: [{ items: [item] }] });
const html = (response: string) => renderToStaticMarkup(createElement(OpenUiResult, { response }));
const metric = { kind: "metric", label: "记录数", field: "n" };
const chart = { kind: "pie", categoryField: "group", valueField: "share", format: "ratio" };
const table = { kind: "table", columns: [{ field: "share", label: "百分比", format: "ratio" }, { field: "group" }] };

test("the same data supports distinct layouts without automatic titles, metrics or tables", () => {
  const first = html(render(table));
  assert.match(first, /<th scope="col">百分比<\/th><th scope="col">group<\/th>/);
  assert.match(first, /<td>0\.001%<\/td><td>A<\/td>/);
  assert.doesNotMatch(first, /<h2|metric-card|<figure|<caption/);
  const second = html(renderOpenUi(result, { resultId: "valid", layout: [
    { items: [chart, { ...metric, aggregate: "sum", format: "number" }] },
    { items: [{ kind: "note", text: "说明" }] },
  ] }));
  assert.equal(second.match(/class="result-row"/g)?.length, 2);
  assert.match(second, /<figure.*0\.001%.*99\.999%.*<strong>100,000<\/strong>.*说明/);
  assert.doesNotMatch(second, /<table/);
});

test("explicit title arrangements remain renderable with layout guidance", () => {
  const title = "记录分布";
  const heading = { kind: "heading", text: title };
  const titledChart = { ...chart, title };
  const sideBySide = renderOpenUi(result, { resultId: "valid", layout: [{ items: [heading, titledChart] }] });
  assert.match(sideBySide, /r0 = Row\(\[b0, b1\]\)/);
  assert.match(sideBySide, /Heading\("记录分布"\)/);
  assert.match(sideBySide, /Chart\("pie", "记录分布"/);
  const stacked = renderOpenUi(result, { resultId: "valid", layout: [{ items: [heading] }, { items: [chart] }] });
  assert.match(stacked, /r0 = Row\(\[b0\]\)\nr1 = Row\(\[b1\]\)/);
  assert.match(stacked, /Chart\("pie", ""/);
});

test("a metric needs an explicit value source and keeps the selected group visible", () => {
  assert.throws(() => render(metric), /layout\[0\]\.items\[0\].*唯一/);
  assert.throws(() => render({ ...metric, match: { field: "group", value: "Z" } }), /唯一/);
  assert.throws(() => render({ ...metric, match: { field: "total", value: 100000 } }), /唯一/);
  assert.throws(() => render({ ...metric, aggregate: "constant" }), /一致/);
  assert.throws(() => render({ ...metric, value: 10 }));
  const pick = { ...metric, match: { field: "group", value: "B" } };
  assert.match(html(render(pick)), /<strong>99999<\/strong>.*group = B/);
  assert.equal(render(pick), render(pick, { ...result, rows: result.rows.slice().reverse() }));
  assert.match(html(render({ ...metric, field: "total", aggregate: "constant" })), /<strong>100000<\/strong>/);
});

test("metric binding errors give the match path and actual matching row count", () => {
  assert.throws(() => render({ ...metric, match: { field: "n", value: "1" } }),
    /layout\[0\]\.items\[0\]\.match\.value.*0 行.*类型.*唯一/);
  assert.throws(() => render({ ...metric, match: { field: "total", value: 100000 } }),
    /layout\[0\]\.items\[0\]\.match\.value.*2 行.*类型.*唯一/);
  assert.throws(() => render({ ...metric, match: { field: "group", value: "A" } }, { ...result, rows: [], rowCount: 0 }),
    /layout\[0\]\.items\[0\]\.match\.value.*0 行.*唯一/);
  assert.throws(() => render({ ...metric, match: { field: "group", value: "A" }, aggregate: "sum" }),
    /match 与 aggregate 不能同时使用/);
  assert.match(html(render({ ...metric, match: { field: "n", value: 1 } })), /<strong>1<\/strong>/);
});

test("decimal sums, percentage points and fractions preserve the chosen units and precision", () => {
  const source = { ...result, columns: ["n"], rows: [["9007199254740993.01"], ["-1.005"]] };
  assert.match(html(render({ ...metric, aggregate: "sum", format: "number" }, source)), /9,007,199,254,740,992\.005/);
  const scalar = { ...source, rowCount: 1, rows: [["0.031"]] };
  assert.match(render({ ...metric, format: "percent" }, scalar), /"0.031%"/);
  assert.match(render({ ...metric, format: "ratio", digits: 2 }, scalar), /"3.10%"/);
});

test("ratio and percent formats round the supplied decimal at the display boundary", () => {
  const source = {
    ...result,
    columns: ["fraction", "percentage"],
    rows: [
      ["0.428349999999999999", "42.8349999999999999"],
      ["0.42835", "42.835"],
      ["0.428350000000000000", "42.8350000000000000"],
      ["0.428350000000000001", "42.8350000000000001"],
    ],
    rowCount: 4,
  };
  const markup = html(render({ kind: "table", columns: [
    { field: "fraction", format: "text" },
    { field: "fraction", format: "ratio", digits: 2 },
    { field: "percentage", format: "percent", digits: 2 },
  ] }, source));
  // The second row represents input rounded upstream. The third is an exact tie.
  const dataRow = /<tr><td>([^<]+)<\/td><td>([^<]+)<\/td><td>([^<]+)<\/td><\/tr>/g;
  const rows = Array.from(markup.matchAll(dataRow), ([, raw, ratio, percent]) => [raw, ratio, percent]);
  assert.deepEqual(rows, [
    ["0.428349999999999999", "42.83%", "42.83%"],
    ["0.42835", "42.84%", "42.84%"],
    ["0.428350000000000000", "42.84%", "42.84%"],
    ["0.428350000000000001", "42.84%", "42.84%"],
  ]);
});

test("the agent chooses the same result column's units without SQL inference", () => {
  const source = { ...result, columns: ["n"], rows: [["0.8125"]], rowCount: 1 };
  assert.match(render({ ...metric, format: "ratio" }, source), /81\.25%/);
  assert.match(render({ ...metric, format: "percent" }, source), /0\.8125%/);
  assert.throws(() => render({ ...metric, format: "unknown" }, source));
});

test("bad references, invalid data and unsupported layouts produce errors rather than substitutes", () => {
  assert.throws(() => render({ ...chart, valueField: "missing" }), /missing/);
  assert.throws(() => render({ ...table, columns: [{ field: "missing" }] }), /missing/);
  assert.throws(() => render(table, { ...result, columns: ["group", "group", "share", "total"] }), /重名/);
  for (const value of [null, false, "abc", " ", "Infinity"]) {
    assert.throws(() => render(chart, { ...result, rows: [["A", 0, value, 1]] }), /非数值/);
  }
  for (const value of [-1, 0]) assert.throws(() => render(chart, { ...result, rows: [["A", 1, value, 1]] }), /饼图/);
  assert.throws(() => render({ kind: "script", text: "run()" }));
  assert.throws(() => render({ ...chart, digits: 999 }));
  assert.throws(() => renderOpenUi(result, { resultId: "valid", layout: [] }));
});

test("only the current validated result can be bound, including text-only layouts", () => {
  const page = { resultId: "valid", layout: [{ items: [{ kind: "note", text: "说明" }] }] };
  assert.throws(() => renderOpenUi(undefined, page), /本轮末次执行.*validate_result/);
  assert.throws(() => renderOpenUi({ ...result, validation: undefined }, page), /validate_result/);
  assert.throws(() => renderOpenUi({ ...result, validation: { ...result.validation!, ok: false } }, page), /validate_result/);
  assert.throws(() => renderOpenUi(result, { ...page, resultId: "old" }), /resultId.*本轮末次执行通过校验的结果/);
});

test("empty results allow an explanation or an empty table without fabricated numbers", () => {
  const empty = { ...result, rowCount: 0, rows: [] };
  assert.match(html(render({ kind: "note", text: "没有数据" }, empty)), /没有数据/);
  assert.match(html(render(table, empty)), /<tbody><\/tbody>/);
  assert.throws(() => render({ ...metric, aggregate: "sum" }, empty), /空结果/);
  assert.throws(() => render(chart, empty), /空结果/);
});

test("user and DB strings remain text through OpenUI parsing and React rendering", () => {
  const text = 'x")\nb0 = Heading("<script>")\n\\end';
  const markup = html(render({ kind: "table", title: text, columns: [{ field: "group" }] },
    { ...result, rows: [[text, 1, "0.001", 1]], rowCount: 1 }));
  assert.doesNotMatch(markup, /<h2|<script>/);
  assert.equal(markup.match(/&lt;script&gt;/g)?.length, 2);
});

test("the chart can bind explicit validated rows while the table preserves the complete result", () => {
  const values: MvpResult = {
    ...result, rowCount: 4, rows: [["A", 0, "0", 5], ["B", 5, "1", 5], ["C", 0, "0", 5], ["D", 5, null, 5]],
  };
  const input = { resultId: "valid", layout: [{ items: [{ ...chart, rowNumbers: [3, 2, 1] }, table] }] };
  const view = renderOpenUi(values, input);
  const chartLine = view.split("\n").find((line) => line.includes("Chart("))!;
  assert.match(chartLine, /C.*B.*A/);
  assert.match(chartLine, /\[0,1,0\]/);
  assert.doesNotMatch(chartLine, /D/);
  assert.match(html(view), /<td>D<\/td>/);
  assert.throws(() => render(chart, values), /valueField.*第 4 行.*rowNumbers/);
  for (const selection of [[1, 1], [2, 5]]) {
    assert.throws(() => render({ ...chart, rowNumbers: selection }, values), /items\[0\]\.rowNumbers/);
  }
  for (const selection of [[0], [-1], [], [1.5]]) {
    assert.throws(() => render({ ...chart, rowNumbers: selection }, values));
  }
  assert.throws(() => render({ ...chart, rowNumbers: [2, 4] }, values), /第 4 行/);
  assert.throws(() => render({ ...chart, rowNumbers: [1, 3] }, values), /饼图/);
  assert.equal(render(chart), render({ ...chart, rowNumbers: [1, 2] }));
});
