import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { AgentRead, type ReadDocument } from "../server/agentRead.ts";
import { PiRunner } from "../server/piRunner.ts";
import { RepositoryExplorer, repositoryLimitResult, type RepositorySearchArgs, type RepositorySearchResult } from "../server/repositoryExplorer.ts";

const callbacks = { onToolStart() {}, onToolResult() {} };

test("a follow-up can reread a repository citation from the native tool transcript", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "querymind-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "stages.md");
  await writeFile(file, "stage_label\nA = first\nB = second\nother");
  const path = "repository/stages.md#L1-L3";
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    if (last?.role === "user" && last.content === "查名称") {
      return fauxAssistantMessage(fauxToolCall("repo_search", { query: "stage_label", contextLines: 2 }), { stopReason: "toolUse" });
    }
    if (last?.role === "user" && last.content === "核对原文") {
      const toolResult = messages.find((message) => message.role === "toolResult" && message.toolName === "repo_search");
      assert.match(JSON.stringify(toolResult?.content), /repository\/stages.md#L1-L3/);
      return fauxAssistantMessage(fauxToolCall("repo_read", { path }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("资料已查阅。");
  });
  const first = new PiRunner(root), next = new PiRunner(root);
  t.after(async () => { await Promise.all([first.close(), next.close()]); });
  const initial = await first.run("查名称", callbacks);
  assert.deepEqual(initial.evidence.map(({ ref, excerpt }) => [ref, excerpt]), [[path, "stage_label\nA = first\nB = second"]]);
  const branch = first.branch();
  t.after(() => branch.release());
  await first.close();
  await writeFile(file, "stage_label\nA = renamed\nB = second\nother");
  const followUp = await next.run("核对原文", callbacks, branch);
  assert.deepEqual(followUp.evidence.map(({ kind, ref, excerpt }) => [kind, ref, excerpt]), [
    ["repository_read", path, "stage_label\nA = renamed\nB = second"],
  ]);
});

test("unavailable repository evidence still permits an ordinary answer", async (t) => {
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    if (last?.role === "user") {
      return fauxAssistantMessage(fauxToolCall("repo_search", { query: "definition" }), { stopReason: "toolUse" });
    }
    assert.ok(last?.role === "toolResult");
    assert.equal((last.details as { context: { available: boolean } }).context.available, false);
    return fauxAssistantMessage("缺少指标定义。");
  });
  const runner = new PiRunner("");
  t.after(() => runner.close());
  const { answer, status, result } = await runner.run("请根据定义统计总值", callbacks);
  assert.equal(answer, "缺少指标定义。");
  assert.equal(status, "ready");
  assert.equal(result, undefined);
});

test("path hints become citations after an explicit repository read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "querymind-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "Lookup-Guide.ts"), "export const title = '示例名称';\n");
  const steps = [
    fauxToolCall("repo_search", { query: "LookupGuide" }),
    fauxToolCall("repo_read", { path: "Lookup-Guide.ts" }),
  ];
  t.mock.method(fixtureAgent, "respond", async () => {
    const step = steps.shift();
    return step ? fauxAssistantMessage(step, { stopReason: "toolUse" }) : fauxAssistantMessage("结束。");
  });
  const runner = new PiRunner(root);
  t.after(() => runner.close());
  let search: unknown;
  const { evidence } = await runner.run("查字段定义", {
    onToolStart() {},
    onToolResult(tool, value) { if (tool === "repo_search") search = value; },
  });
  assert.partialDeepStrictEqual(search, { matches: [], pathHints: ["Lookup-Guide.ts"] });
  assert.deepEqual(evidence.map(({ kind, ref }) => [kind, ref]), [
    ["repository_read", "repository/Lookup-Guide.ts#L1-L2"],
  ]);
});

test("repository search and trace capacity errors provide a retry without claiming unarchived evidence", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "querymind-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "retained.md"), "可回读的先前资料。\n");
  const fakeResult = (args: RepositorySearchArgs): RepositorySearchResult => ({
    context: { name: "合成仓库", available: true, rootLabel: "repository" }, query: args.query,
    matches: [{ path: "CALL_ARGUMENT_PRIVATE.md", lineStart: 2, lineEnd: 2, excerpt: "UNARCHIVED_EXCERPT", reason: "合成匹配" }],
    pathHints: ["UNARCHIVED_HINT.md"], truncated: false, completeness: "complete", matchCount: 70,
    offset: args.offset, nextOffset: 99, skippedFiles: 2, unscannedDirectories: 3,
  });
  t.mock.method(RepositoryExplorer.prototype, "search", async (args: RepositorySearchArgs) => {
    const result = fakeResult(args);
    return args.query.startsWith("EXPLORER_") ? repositoryLimitResult(result) : result;
  });
  const unarchived: string[] = [];
  let failure: Error | undefined;
  const save = AgentRead.prototype.save;
  t.mock.method(AgentRead.prototype, "save", function (this: AgentRead, callId: string, document: ReadDocument) {
    if (document.kind === "repo_search" || document.kind === "repo_trace") {
      unarchived.push(document.kind);
      if (failure) throw failure;
    }
    return save.call(this, callId, document);
  });
  const sqlite = (errcode: number) => Object.assign(new Error("UNARCHIVED_FAILURE"), { code: "ERR_SQLITE_ERROR", errcode });
  const cases = [
    { tool: "repo_search", field: "query", value: "EXPLORER_PRIVATE_QUERY", offset: 11, code: "selection_too_large" },
    { tool: "repo_trace", field: "symbol", value: "EXPLORER_PRIVATE_SYMBOL", offset: 12, code: "selection_too_large" },
    { tool: "repo_search", field: "query", value: "ARCHIVE_PRIVATE_QUERY", offset: 13, code: "selection_too_large", failure: new RangeError("Invalid string length") },
    { tool: "repo_trace", field: "symbol", value: "ARCHIVE_PRIVATE_SYMBOL", offset: 14, code: "selection_too_large", failure: sqlite(18) },
    { tool: "repo_search", field: "query", value: "ARCHIVE_PRIVATE_BUSY", offset: 15, code: "lookup_failed", failure: sqlite(5) },
  ];
  let nextCase = -1;
  const responses: unknown[] = [];
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    if (nextCase === -1) {
      nextCase = 0;
      return fauxAssistantMessage(fauxToolCall("repo_read", { path: "retained.md" }), { stopReason: "toolUse" });
    }
    if (nextCase > 0) {
      const prior = cases[nextCase - 1];
      assert.ok(last?.role === "toolResult");
      const details = last.details;
      assert.partialDeepStrictEqual(details, { ok: false, code: prior.code });
      if (prior.code === "selection_too_large") {
        assert.partialDeepStrictEqual(details, {
          matchCount: 70, offset: prior.offset, skippedFiles: 2, unscannedDirectories: 3,
          truncated: true, completeness: "partial", retry: { tool: prior.tool, offset: prior.offset, preserveOtherArguments: true, parameter: "limit" },
        });
        assert.match(JSON.stringify(last.content), /仓库变化/);
      }
      assert.doesNotMatch(JSON.stringify({ details, content: last.content }), /PRIVATE_|UNARCHIVED_|nextOffset|queryMindRead|"ref"/);
    }
    const item = cases[nextCase++];
    if (!item) return fauxAssistantMessage("保留先前材料，当前页可缩小检索范围。");
    failure = item.failure;
    return fauxAssistantMessage(fauxToolCall(item.tool, { [item.field]: item.value,
      paths: ["CALL_ARGUMENT_PRIVATE.md"], offset: item.offset }), { stopReason: "toolUse" });
  });
  const runner = new PiRunner(root);
  t.after(() => runner.close());
  const { evidence, status } = await runner.run("核对合成资料", { onToolStart() {},
    onToolResult(tool, value) { if (tool === "repo_search" || tool === "repo_trace") responses.push(value); },
  });
  assert.equal(status, "ready");
  assert.deepEqual(unarchived, ["repo_search", "repo_trace", "repo_search"]);
  assert.equal(responses.length, cases.length);
  responses.forEach((value, index) => {
    assert.partialDeepStrictEqual(value, { ok: false, code: cases[index].code });
    assert.doesNotMatch(JSON.stringify(value), /PRIVATE_|UNARCHIVED_|nextOffset|queryMindRead|"ref"/);
  });
  assert.deepEqual(evidence.map(({ kind, ref }) => [kind, ref]), [["repository_read", "repository/retained.md#L1-L2"]]);
});

test("the fixture uses Pi tools with native SQL and a validated OpenUI binding", async (t) => {
  const runner = new PiRunner("");
  t.after(() => runner.close());
  const tools: string[] = [];
  const args: Record<string, unknown> = {};
  const outputs: Record<string, unknown> = {};
  const { result, answer, status, evidence } = await runner.run("统计记录数", {
    onToolStart(tool, value) { tools.push(tool); args[tool] = value; },
    onToolResult(tool, value) { outputs[tool] = value; },
  });
  assert.deepEqual(tools, ["schema_search", "schema_describe", "execute_sql", "validate_result", "render_openui"]);
  assert.deepEqual(args.execute_sql, { sql: "SELECT COUNT(*) AS row_count FROM facts" });
  const execution = outputs.execute_sql as { executionId: string; resultId?: string };
  assert.ok(execution.executionId);
  assert.equal(execution.resultId, undefined);
  assert.ok(result);
  assert.partialDeepStrictEqual(outputs.validate_result, { resultId: result.resultId, rows: [[42]] });
  assert.match(result.openui ?? "", /Metric\("记录数", "42"/);
  assert.equal(status, "ready");
  assert.equal(result.validation?.ok, true);
  assert.equal(answer, "查询完成。");
  const dbxEvidence = evidence.filter(({ source }) => source === "dbx");
  assert.deepEqual(new Set(dbxEvidence?.map(({ kind }) => kind)), new Set(["schema_search", "schema_describe", "query_result"]));
});
