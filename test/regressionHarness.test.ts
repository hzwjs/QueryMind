import assert from "node:assert/strict";
import test from "node:test";
import { assertRegressionOutput, type RegressionCaseDefinition } from "../scripts/regressionHarness.ts";
import type { MvpResult, TurnOutput } from "../server/types.ts";

const queryCase: RegressionCaseDefinition = {
  name: "generic-query",
  question: "统计各组记录数",
  expectedStatus: "ready",
};
const readyResult: MvpResult = {
  resultId: "r1",
  openui: 'root = Stack([r0])\nr0 = Row([b0])\nb0 = Heading("查询结果")',
  columns: ["group", "count"],
  rows: [["A", 1]],
  rowCount: 1,
  complete: true,
  validation: { ok: true, checks: [], errors: [], warnings: [] },
};
const queryOutput: TurnOutput & { startedTools: string[] } = {
  status: "ready", answer: "一条记录。",
  evidence: [
    { source: "repository", kind: "repository_search", ref: "source-a", summary: "分组定义" },
    { source: "repository", kind: "repository_search", ref: "source-b", summary: "统计范围" },
    { source: "dbx", kind: "query_result", ref: "query-a", summary: "查询结果" },
  ],
  result: readyResult,
  startedTools: ["repo_search", "schema_search", "schema_describe", "execute_sql", "validate_result", "render_openui"],
};
const expectedRowsSha256 = "e86784cdbb1195868d76f5d88825f5f694ec99250cc9daa6828fd627e0770d91";

test("returns the validated query summary with evidence in source order", () => {
  const summary = assertRegressionOutput({
    ...queryCase,
    requiredTools: ["repo_search", "schema_describe", "execute_sql", "validate_result", "render_openui"],
    requiredEvidenceKinds: ["repository_search", "query_result"],
    requireValidation: true,
    minimumRowCount: 1,
    expectedColumns: ["group", "count"],
    expectedRowsSha256,
  }, queryOutput);

  assert.deepEqual(summary, {
    name: queryCase.name,
    status: "ready",
    validation: true,
    startedTools: queryOutput.startedTools,
    evidenceKinds: ["repository_search", "query_result"],
    rowCount: 1,
    rowsSha256: expectedRowsSha256,
  });
});

test("enforces the configured order and rejects missing recorded evidence", () => {
  assert.throws(() => assertRegressionOutput({
    ...queryCase, requiredTools: ["validate_result", "execute_sql"],
  }, queryOutput), /required tools/);
  assert.throws(() => assertRegressionOutput({
    ...queryCase, requiredEvidenceKinds: ["repository_read"],
  }, queryOutput), /missing evidence kind/);
});

test("accepts alternate result aliases and enforces their column order", () => {
  const alternatives = { ...queryCase, expectedColumns: ["group", "total"], expectedColumnsAny: [["group", "count"]] };
  assertRegressionOutput(alternatives, queryOutput);
  assert.throws(() => assertRegressionOutput({
    ...alternatives, expectedColumnsAny: [["count", "group"]],
  }, queryOutput), /columns differ/);
});

test("rejects incorrect row counts and changed results", () => {
  assert.throws(() => assertRegressionOutput(queryCase, {
    ...queryOutput, result: { ...readyResult, rowCount: 2 },
  }), /returned rows do not match rowCount/);
  assert.throws(() => assertRegressionOutput({ ...queryCase, minimumRowCount: 2 }, queryOutput), /row count is below minimum/);
  assert.throws(() => assertRegressionOutput({ ...queryCase, expectedRowsSha256 }, {
    ...queryOutput, result: { ...readyResult, rows: [["A", 2]] },
  }), /row fingerprint differs/);
});

test("a validated answer can be text or include a view according to the case", () => {
  const validated = { ...queryCase, requireValidation: true };
  const text = { ...queryOutput, result: { ...readyResult, openui: undefined }, startedTools: queryOutput.startedTools.slice(0, -1) };
  assertRegressionOutput(validated, text);
  assert.throws(() => assertRegressionOutput(validated, {
    ...text, result: { ...text.result, validation: undefined },
  }), /validation did not pass/);
  assert.throws(() => assertRegressionOutput({ ...validated, expectView: true }, text), /presentation order/);
  assert.throws(() => assertRegressionOutput(validated, {
    ...queryOutput, result: { ...readyResult, openui: " " },
  }), /missing OpenUI output/);
  assert.throws(() => assertRegressionOutput({ ...validated, expectView: false }, queryOutput), /unexpected OpenUI/);
});

test("ordinary conversation needs no tools or result attachment", () => {
  const definition: RegressionCaseDefinition = { ...queryCase, expectView: false, forbiddenTools: ["execute_sql"] };
  const turn: TurnOutput = { status: "ready", answer: "要查哪个时间段？", evidence: [] };
  const summary = assertRegressionOutput(definition, { ...turn, startedTools: [] });
  assert.equal(summary.status, "ready");
  assert.equal(summary.rowCount, undefined);
  assert.throws(() => assertRegressionOutput(definition, { ...turn, startedTools: ["execute_sql"] }), /forbidden tool/);
  assert.throws(() => assertRegressionOutput(definition, { ...turn, answer: "", startedTools: [] }), /empty reply/);
});
