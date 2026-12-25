import type { JsonValue } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { arr, bool, int, obj, oneOf, opt, str, unknown as anySchema } from "@earendil-works/pi-schema";
import { defineExtension, defineTool, GenerationTask, hook, section, ToolTask, type ConversationId, type ToolExecutionApi } from "@earendil-works/pi-durable";
import {
  AgentRead, AgentReadError, memoryReadOptions, readOptions, resultReadOptions, schemaReadOptions,
  schemaText, type ReadDocument, type ReadOptions,
} from "./agentRead.ts";
import { DbxMcpClient, schemaDescribeTargets, type SchemaDescriptionEvidence } from "./dbxMcpClient.ts";
import type { NoteQuery, NoteRead, NoteWrite } from "./knowledgeContract.ts";
import type { LearningPlanInput } from "./learningContract.ts";
import { memoryKinds, type MemoryQuery } from "./memorySearch.ts";
import { renderOpenUi, renderOpenUiToolSchema } from "./openui.ts";
import { validateResult } from "./resultValidator.ts";
import {
  RepositoryExplorer, repositoryCitationRef, repositoryLimitResult, repositorySummary,
  type RepositoryReadArgs, type RepositorySearchArgs, type RepositoryTraceArgs, type RepositoryCitation,
  type RepositorySearchResult,
} from "./repositoryExplorer.ts";
import type { SchemaDescribeArgs, SchemaSearchArgs } from "./schemaExplorer.ts";
import type { ReadSource, TurnArchive } from "./turnArchive.ts";
import type { EvidenceRecord, MvpResult, QueryParameter, QueryRunStatus, SchemaEvidence, SchemaTable, StructuredResult, TurnOutput, ValidationReport } from "./types.ts";

export type RunCallbacks = {
  onToolStart: (tool: string, args: unknown) => void;
  onToolResult: (tool: string, result: unknown) => void;
  onState?: (status: QueryRunStatus, data: Record<string, unknown>) => void;
  onToolRoundProgress?: (lines: string[]) => void;
};

const answerPresentationGuidance = [
  "默认面向非技术人员，除非用户明确要求技术细节，用户可见正文、标题、表格列名和单元格禁止出现原始字段名、表名、状态码、内部代码和工具名等实现标识。",
  "组织用户可见回答时，判断技术名称是否是理解结论所需的信息。",
  "字段名、表名、状态码、工具名和其他实现标识属于技术名称。",
  "技术名称不是理解结论所需信息时，从回答中省略，使用问题和业务上下文中的自然表达。",
  "没有依据时不得猜测技术名称的业务含义。",
  "技术名称影响结论、解释错误、说明查询依据或用户要求技术细节时，保留原名称。",
  "省略技术名称不得改变数值、单位、时间范围、筛选条件和结论。",
  "视图中的列名和单元格同样遵循技术名称规则，无法用已有依据解释的技术列从用户视图中省略，不猜测列值的业务名称。",
  "状态码没有有据的业务名称时，正文和视图都禁止出现原始代码，优先省略状态列并在正文保留可读汇总；有据的业务名称才可替换代码。",
  "SQL、Schema、校验结果、渲染绑定和证据中的原名称不受本规则影响。",
  "回答开头提供可读结论，正文承担直接结论、时间范围、统计口径、关键数值和必要说明。",
  "视图承担明细、分组和趋势，正文不要完整重复视图中的明细。",
  "没有视图时，文字可以承载必要的表格信息。",
  "标题、说明和表格分行组织，视图标题放在对应明细的上方，不要把标题和表格并排列在同一行。",
  "使用标题说明表格或图表时，标题独占一行，表格或图表放在后续独立行；render_openui 的 heading 不得与 table 或 chart 放在同一 items 数组。",
  "标题、说明、表格和图表按层级分行组织，标题与说明分别独占一行，表格和图表分别独占一行，同一 items 数组只放同一层级组件。",
  "同一轮只保留一个与视图对应的主标题。",
  "统计口径、时间名称和状态名称在正文与视图中保持一致，没有依据时保留结果中的业务表达，不改写状态含义。",
  "根据结果决定是否需要视图、表格、指标或图表，不为每个问题套用固定布局。",
].join(" ");

type Receipt = {
  value: object;
  text?: string;
  caption?: string;
  source?: ReadDocument;
  existing?: ReadSource;
  selected?: { start: number; end: number };
  execution?: PendingExecution;
  validation?: { executionId: string; result: ValidationValue; report: ValidationReport };
  repositorySearch?: { tool: RepositorySearchTool; result: RepositorySearchResult };
};
type RepositorySearchTool = "repo_search" | "repo_trace";
type SqlInput = { sql: string; database?: string; parameters?: QueryParameter[] };
type Execution = { id: string; sql: string };
type PendingExecution = Execution & { data: StructuredResult };
type ValidationValue = Pick<MvpResult, "resultId" | "columns" | "rows" | "rowCount" | "complete"> & {
  ok: true;
  columnTypes?: string[];
  warnings: string[];
};
type ExecutionResult = { data: StructuredResult } | { resultId: string; report: ValidationReport } | { report: ValidationReport };

export class TurnTools {
  private readonly dbx: DbxMcpClient;
  private readonly repository: RepositoryExplorer;
  readonly reads: AgentRead;
  private readonly evidence = new Map<string, EvidenceRecord>();
  private readonly descriptions = new Map<string, { table?: SchemaTable }>();
  private readonly executions = new Map<string, ExecutionResult>();
  private callbacks?: RunCallbacks;
  private canceled = false;
  private latestExecution?: Execution;
  private validated?: MvpResult;
  private viewSourceId?: string;

  constructor(repositoryRoot?: string, private readonly archive?: TurnArchive) {
    this.dbx = new DbxMcpClient(archive);
    this.repository = new RepositoryExplorer(repositoryRoot);
    this.reads = new AgentRead(archive);
  }

  start(callbacks: RunCallbacks) {
    this.callbacks = callbacks;
    this.callbacks.onState?.("received", {});
  }

  showToolRoundProgress(message: AssistantMessage) {
    const callbacks = this.callbacks;
    if (this.canceled || !callbacks?.onToolRoundProgress || message.stopReason !== "toolUse" ||
        !message.content.some((block) => block.type === "toolCall")) return;
    const lines = message.content.flatMap((block) => {
      if (block.type === "text") return [block.text];
      if (block.type === "toolCall") return [block.name];
      return [];
    });
    callbacks.onToolRoundProgress(lines);
  }

  async cancel(): Promise<boolean> {
    this.canceled = true;
    return this.dbx.cancel();
  }

  async close(): Promise<void> {
    this.callbacks = undefined;
    this.executions.clear();
    this.latestExecution = undefined;
    await this.reads.close();
    await this.dbx.close();
  }

  complete(answer: string): TurnOutput {
    if (!answer && !this.validated?.openui) return this.failed();
    this.stageResult();
    const output = { answer, status: "ready" as const, evidence: [...this.evidence.values()] };
    return this.validated ? { ...output, result: this.validated } : output;
  }

  failed(): TurnOutput {
    this.invalidate("execute_sql");
    this.callbacks?.onState?.("failed", {});
    return { answer: "", status: "failed", evidence: [...this.evidence.values()] };
  }

  async invoke(tool: string, status: QueryRunStatus, args: unknown, operation: () => Receipt | Promise<Receipt>,
    api: ToolExecutionApi, context: Context, read?: ReadOptions) {
    const canceled = () => this.canceled || context.abortSignal?.aborted;
    if (canceled()) return toolResult(failure("canceled", "本轮运行已请求停止。"));
    let source: ReadSource | undefined;
    let finishActivity: (() => void) | undefined;
    try {
      if (this.archive?.waitForPermit) await this.reads.waitForPermit(context.abortSignal);
      finishActivity = this.archive?.beginLearningActivity?.();
      this.archive?.checkAccess?.();
      this.callbacks?.onToolStart(tool, args);
      this.callbacks?.onState?.(status, { tool });
      let receipt = await operation();
      if (canceled()) return toolResult(failure("canceled", "本轮运行已请求停止。"));
      this.archive?.checkAccess?.();
      try {
        source = receipt.existing ?? (receipt.source && await this.reads.save(api.callId, receipt.source));
      } catch (error) {
        if (!receipt.repositorySearch || !repositoryArchiveTooLarge(error)) throw error;
        const { tool, result } = receipt.repositorySearch;
        receipt = repositorySearchReceipt(tool, repositoryLimitResult(result));
      }
      if (canceled()) return toolResult(failure("canceled", "本轮运行已请求停止。"));
      this.archive?.checkAccess?.();
      if (source && receipt.repositorySearch) {
        const { tool, result } = receipt.repositorySearch;
        for (const citation of result.matches) this.citeRepository(tool === "repo_search" ? "repository_search" : "repository_trace", citation);
      }
      if (source && receipt.execution) this.saveExecution(receipt.execution);
      if (receipt.validation) this.saveValidation(receipt.validation);
      if (tool === "render_openui" && source?.kind === "render_openui") this.viewSourceId = source.id;
      this.stageResult();
      if (!source) {
        this.callbacks?.onToolResult(tool, receipt.value);
        return toolResult(receipt);
      }
      const agent = await api.agent(context);
      const model = agent.model && api.models.getModel(agent.model.provider, agent.model.modelId);
      const selection = (receipt.value as { ok?: boolean }).ok === false ? undefined : read;
      const { token, placeholder } = await this.reads.offer(api.callId, tool, source, selection, model, receipt.caption, receipt.selected);
      if (canceled()) return toolResult(failure("canceled", "本轮运行已请求停止。"));
      this.archive?.checkAccess?.();
      this.callbacks?.onToolResult(tool, receipt.value);
      const fixture = process.env.QUERYMIND_MODE === "fixture" ? receipt.value : {};
      return toolResult({ value: { ...fixture, queryMindRead: token }, text: placeholder });
    } catch (error) {
      if (canceled()) return toolResult(failure("canceled", "本轮运行已请求停止。"));
      if (tool === "render_openui" || tool === "validate_result") this.invalidate(tool);
      const receipt = error instanceof AgentReadError ? failure("read_invalid", error.message) : failure("lookup_failed", "未取得可用资料。");
      if (error instanceof AgentReadError && tool === "execute_sql" && this.latestExecution && source) {
        // A selection error cannot undo a completed SQL execution.
        receipt.value = { ...receipt.value, ref: source.id, executionId: this.latestExecution.id, executed: true };
      }
      this.callbacks?.onToolResult(tool, receipt.value);
      return toolResult(receipt);
    } finally {
      finishActivity?.();
    }
  }

  invalidate(tool: string) {
    if (tool === "execute_sql") this.latestExecution = undefined;
    if (tool === "execute_sql" || tool === "validate_result") this.validated = undefined;
    if (tool === "render_openui" && this.validated) this.validated.openui = undefined;
    if (tool === "execute_sql" || tool === "validate_result" || tool === "render_openui") this.viewSourceId = undefined;
    this.stageResult();
  }

  async searchRepository(args: RepositorySearchArgs, signal?: AbortSignal): Promise<Receipt> {
    const result = await this.repository.search(args, signal);
    return repositorySearchReceipt("repo_search", result);
  }

  async readRepository(args: RepositoryReadArgs, signal?: AbortSignal): Promise<Receipt> {
    const { result, selection } = await this.repository.readSource(args, signal);
    if (!result.citation || !selection) return { value: result, text: result.message };
    this.citeRepository("repository_read", result.citation);
    const citation = repositoryCitationRef(result.citation);
    return {
      value: result, caption: citation,
      source: { kind: "repo_read", text: selection.text, completeness: "complete", data: { metadata: { path: result.citation.path, citation } } },
      selected: { start: selection.from, end: selection.to },
    };
  }

  async traceRepository(args: RepositoryTraceArgs, signal?: AbortSignal): Promise<Receipt> {
    const result = await this.repository.trace(args, signal);
    return repositorySearchReceipt("repo_trace", result);
  }

  async readDatabaseCatalog(): Promise<Receipt> {
    const catalog = await this.dbx.schemaDatabases();
    if ("unavailable" in catalog) {
      const message = catalog.unavailable === "unsupported" ? "当前 DBX 未提供数据库目录，无法确认此连接可用的库。"
        : "本次未能读取数据库目录，无法确认此连接可用的库。";
      const code = "schema_databases_unavailable";
      return { ...readableFailure(code, message), value: { ok: false, code } };
    }
    const { databases, completeness } = catalog;
    const databaseCount = databases.length;
    return { value: { ok: true, databaseCount }, source: {
      kind: "schema_databases", text: JSON.stringify({ databases }, null, 2), completeness,
      data: { metadata: { databaseCount } },
    } };
  }

  async searchSchema(args: SchemaSearchArgs) {
    let evidence: SchemaEvidence;
    try {
      evidence = await this.dbx.schemaSearch(args);
    } catch {
      return readableFailure("schema_search_unavailable", "本次范围未能完成目录检索，无法判断是否有匹配的数据表。");
    }
    const names = evidence.tables.map((table) => tableRef(table, evidence.database));
    this.cite({ source: "dbx", kind: "schema_search", ref: `dbx:schema_search:${args.database ? args.database + ":" : ""}${args.query}`,
      summary: `Schema 搜索返回 ${names.length} 张候选表` });
    const tables = evidence.tables.map(withoutSamples);
    const schema = schemaDocuments(tables, evidence.database, evidence.completeness);
    const text = schemaText(schema);
    return {
      value: { ...evidence, tables },
      source: { kind: "schema_search", text: text || (evidence.truncated
        ? "已取得的部分目录没有命中。可通过 catalogOnly 查阅目录或用 tableHints 指定对象。" : "未找到候选表。"), completeness: schemaCompleteness(evidence),
        data: { schema, metadata: { total: evidence.total ?? tables.length, offset: evidence.offset ?? 0,
          nextOffset: evidence.nextOffset ?? null } } },
    };
  }

  async describeSchema(args: SchemaDescribeArgs) {
    // A new lookup replaces the grant for just its targets before any I/O.
    // A late concurrent response cannot renew an older or revoked grant.
    const requested = new Map<string, { table?: SchemaTable }>();
    let evidence: SchemaDescriptionEvidence;
    try {
      for (const { database, table } of schemaDescribeTargets(args)) {
        const key = JSON.stringify([database, table]);
        const slot = {};
        requested.set(key, slot);
        this.descriptions.set(key, slot);
      }
      evidence = await this.dbx.schemaDescribe(args);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "schema_description_invalid") {
        return readableFailure("schema_description_invalid", error.message);
      }
      return readableFailure("schema_description_unavailable", "本次未能核对所选表的结构。先前描述不能代替本次核对。");
    }
    const tables = evidence.tables.map(withoutSamples).filter((table) => {
      const database = table.database ?? evidence.database;
      const key = JSON.stringify([database, table.name]);
      const slot = requested.get(key);
      if (!slot || slot !== this.descriptions.get(key) || !table.columns.length) return false;
      const ref = tableRef(table, evidence.database);
      slot.table = { ...table, database };
      this.cite({ source: "dbx", kind: "schema_describe", ref: `dbx:schema_describe:${ref}`, summary: `Schema 描述 ${ref}` });
      return true;
    });
    if (!tables.length) {
      if (evidence.failures?.length) return readableFailure("schema_description_unavailable", "返回的对象与所选表不符，无法确认结构。", { failures: evidence.failures });
      return failure("schema_description_empty", "本次没有取得有效的带列信息的表结构。");
    }
    const incomplete = tables.length !== requested.size;
    const schema = schemaDocuments(tables, evidence.database, evidence.completeness);
    return {
      value: { ...evidence, tables },
      source: { kind: "schema_describe", text: schemaText(schema), completeness: incomplete ? "partial" as const : schemaCompleteness(evidence),
        data: { schema, metadata: { tables: tables.length, objects: tables.map((t) => tableRef(t, evidence.database)),
          ...(evidence.failures ? { failures: evidence.failures } : {}) } } },
    };
  }

  async executeSql(args: SqlInput): Promise<Receipt> {
    this.invalidate("execute_sql");
    let data: StructuredResult;
    try {
      data = await this.dbx.executeSql(args, { source: "dbx", tables: [...this.descriptions.values()].flatMap((slot) => slot.table ?? []) });
    } catch (error) {
      if (this.dbx.executionUnconfirmed) return failure("execution_unconfirmed", "原查询的执行状态待确认，本会话暂停发起数据库查询。");
      if (error instanceof Error && "code" in error && (error.code === "sql_invalid" || error.code === "schema_describe_required")) {
        return readableFailure(error.code, error.message);
      }
      return failure("dbx_query_failed", "DBX 未返回查询结果。");
    }
    if (this.canceled) return failure("canceled", "本轮运行已请求停止。");
    const id = randomUUID();
    const metadata = { executionId: id, rowCount: data.rowCount,
      ...(data.defaultDatabase === undefined ? {} : { defaultDatabase: data.defaultDatabase }) };
    const value = { ...metadata, columns: data.columns, complete: data.complete };
    return { value, execution: { id, sql: args.sql, data }, source: {
      id, kind: "execute_sql", text: JSON.stringify(value), completeness: data.complete ? "complete" : "partial",
      data: { metadata },
    } };
  }

  private saveExecution({ id, sql, data }: PendingExecution) {
    this.latestExecution = { id, sql };
    this.executions.set(id, { data });
    this.cite({ source: "dbx", kind: "query_result", ref: `dbx:query_result:${id}`, summary: `查询返回 ${data.rowCount} 行` });
  }

  async validate(executionId: string): Promise<Receipt> {
    const execution = this.executions.get(executionId);
    if (!execution || !await this.reads.get(executionId)) {
      this.invalidate("validate_result");
      return failure("execution_mismatch", "executionId 必须引用本轮获准的查询执行回执。");
    }
    if ("resultId" in execution) {
      const existing = await this.reads.get(execution.resultId);
      if (!existing || existing.kind !== "validate_result") {
        this.invalidate("validate_result");
        return failure("read_unavailable", "当前无法读取原校验结果。");
      }
      const value = JSON.parse(existing.text) as ValidationValue;
      return { value, existing, validation: { executionId, result: value, report: execution.report } };
    }
    const report = "data" in execution ? validateResult(execution.data) : execution.report;
    if (!report.ok) {
      this.executions.set(executionId, { report });
      this.invalidate("validate_result");
      return readableFailure("validation_failed", report.errors.join("\n"), report);
    }
    if (!("data" in execution)) throw new Error("缺少待校验的查询结果。");
    const { data } = execution;
    const resultId = randomUUID();
    const value: ValidationValue = { ok: true, resultId, columns: data.columns, columnTypes: data.columnTypes,
      rowCount: data.rowCount, complete: data.complete, warnings: report.warnings, rows: data.rows };
    return { value, validation: { executionId, result: value, report }, source: {
      id: resultId, kind: "validate_result", text: JSON.stringify(value), completeness: data.complete ? "complete" : "partial",
      data: { parentRef: executionId, metadata: { ok: true, resultId, rowCount: data.rowCount }, result: { columns: data.columns, rows: data.rows } },
    } };
  }

  private saveValidation({ executionId, result, report }: NonNullable<Receipt["validation"]>) {
    const { resultId, columns, rows, rowCount, complete } = result;
    // The archived validated result replaces the unvalidated data in memory.
    this.executions.set(executionId, { resultId, report });
    if (this.latestExecution?.id === executionId && this.validated?.resultId !== resultId) {
      this.validated = { resultId, columns, rows, rowCount, complete, sql: this.latestExecution.sql, validation: report };
    }
  }

  render(args: unknown): Receipt {
    this.invalidate("render_openui");
    try {
      const openui = renderOpenUi(this.validated, args);
      this.validated!.openui = openui;
      const value = { ok: true, resultId: this.validated!.resultId };
      return { value, source: {
        kind: "render_openui", text: openui, completeness: "complete", data: { parentRef: value.resultId, metadata: value },
      } };
    } catch (error) {
      return readableFailure("render_invalid", error instanceof Error ? error.message : "视图生成失败。");
    }
  }

  async searchMemory(query: MemoryQuery, signal?: AbortSignal): Promise<Receipt> {
    if (!this.archive?.searchHistory) return failure("search_unavailable", "此会话没有持久历史目录。");
    const source = await this.archive.searchHistory(query, signal);
    const { hitCount, complete } = (source.data as { metadata: { hitCount: number; complete: boolean } }).metadata;
    return { value: { ok: true, hitCount, complete }, source };
  }

  async searchKnowledge(input: NoteQuery): Promise<Receipt> {
    const knowledge = this.archive?.knowledge;
    return knowledge ? knowledge.search(input) : failure("knowledge_unavailable", "此会话无法访问知识工作区。");
  }

  async readKnowledge(input: NoteRead): Promise<Receipt> {
    const knowledge = this.archive?.knowledge;
    return knowledge ? knowledge.read(input) : failure("knowledge_unavailable", "此会话无法访问知识工作区。");
  }

  async writeKnowledge(input: NoteWrite, callId: string): Promise<Receipt> {
    const knowledge = this.archive?.knowledge;
    if (!knowledge) return failure("knowledge_unavailable", "此会话无法访问知识工作区。");
    if (input.scope !== undefined && input.scope !== knowledge.mode) {
      return failure("knowledge_unavailable", knowledge.mode === "enterprise" ? "企业知识会话只能维护企业笔记。"
        : "普通会话维护个人笔记。企业笔记在企业知识会话中维护。");
    }
    if (input.action === "create") {
      if (!input.title?.trim() || !input.body?.trim() || !input.sources?.length) {
        return failure("knowledge_invalid", "创建笔记需要 title、body 和非空 sources。");
      }
    } else {
      if (!input.id?.trim() || input.baseVersion === undefined) {
        return failure("knowledge_invalid", "修改笔记需要 id 和 baseVersion。");
      }
      if (input.action === "revise" && (!input.body?.trim() || !input.sources?.length)) {
        return failure("knowledge_invalid", "修订笔记需要 body 和非空 sources。");
      }
      if (input.action === "rollback" && input.version === undefined) {
        return failure("knowledge_invalid", "回退笔记需要 version 指定要恢复的版本。");
      }
    }
    return knowledge.write(input, callId);
  }

  async planLearning(input: LearningPlanInput, callId: string): Promise<Receipt> {
    const learning = this.archive?.learning;
    if (!learning) return failure("learning_unavailable", "此会话没有持久学习工作区。");
    return { value: await learning.plan(input, callId) };
  }

  async readMemory(ref?: string, history?: boolean): Promise<Receipt> {
    if (history && ref !== undefined) return failure("read_invalid", "ref 和 history 需要选择一项。");
    if (history) return { value: { ok: true }, source: await this.reads.history() };
    if (ref === undefined) return { value: { ok: true }, source: await this.reads.catalog() };
    const existing = await this.reads.get(ref);
    return existing ? { value: { ok: true }, existing } : failure("read_unavailable",
      "ref 不存在或当前无法读取。请核对资料目录中的 ref，或检索返回的 matches[].ref、related[].ref、branchRefs[] 原值。");
  }

  async argumentError(callId: string, name: string, message: string) {
    if (this.canceled) return;
    this.archive?.checkAccess?.();
    const receipt = readableFailure("invalid_arguments", message);
    const source = await this.reads.save(callId, receipt.source!);
    const { token, placeholder } = await this.reads.offer(callId, name, source, undefined, undefined);
    return { ...toolResult({ value: { ...receipt.value, queryMindRead: token }, text: placeholder }), isError: true, diagnostics: [] };
  }

  private stageResult() {
    this.archive?.stageResult(this.validated, [...this.evidence.values()], this.viewSourceId);
  }

  private citeRepository(kind: EvidenceRecord["kind"], citation: RepositoryCitation) {
    this.cite({ source: "repository", kind, ref: repositoryCitationRef(citation), summary: citation.reason, excerpt: citation.excerpt });
  }

  private cite(evidence: EvidenceRecord) {
    this.evidence.set(`${evidence.kind}/${evidence.ref}`, evidence);
  }
}

export function createQueryMindExtension(
  active: ReadonlyMap<ConversationId, TurnTools>,
  storage: "memory" | "durable" | "enterprise" = "memory",
  { learning, role }: { learning?: "foreground" | "background"; role?: "observer" } = {},
) {
  const turn = (conversationId: ConversationId) => {
    const scope = active.get(conversationId);
    if (!scope) throw new Error("当前工具调用没有活动的运行。");
    return scope;
  };

  const repoSearch = defineTool({
    name: "repo_search",
    description: "按词、表列名、符号或文件名搜索仓库。matches 提供原文与行号，pathHints 提供候选路径。",
    parameters: obj({ query: str(), paths: opt(arr(str())), limit: opt(int({ minimum: 1 })), offset: opt(int({ minimum: 0 })),
      contextLines: opt(int({ minimum: 0 })), read: opt(readOptions) }),
    execute: (args, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("repo_search", "inspecting", args, () => scope.searchRepository(args, context.abortSignal), api, context, args.read);
    },
  });
  const repoRead = defineTool({
    name: "repo_read",
    description: "读取获准仓库的相对路径或 repository/<path>#Lx-Ly 引用。可选全文、起止行号或长行的 UTF-16 偏移量。",
    parameters: obj({ path: str(), startLine: opt(int({ minimum: 1 })), endLine: opt(int({ minimum: 1 })), read: opt(readOptions) }),
    execute: (args, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("repo_read", "inspecting", args, () => scope.readRepository(args, context.abortSignal), api, context, args.read);
    },
  });
  const repoTrace = defineTool({
    name: "repo_trace",
    description: "搜索仓库中指定的符号、配置键或调用。匹配结果包含原文与行号。",
    parameters: obj({ symbol: str(), paths: opt(arr(str())), limit: opt(int({ minimum: 1 })), offset: opt(int({ minimum: 0 })),
      contextLines: opt(int({ minimum: 0 })), read: opt(readOptions) }),
    execute: (args, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("repo_trace", "inspecting", args, () => scope.traceRepository(args, context.abortSignal), api, context, args.read);
    },
  });
  const schemaDatabases = defineTool({
    name: "schema_databases",
    description: "从 DBX 读取当前配置连接返回的获准数据库目录。目录提供库名，不包含工作区笔记。正式表结构由 schema_describe 提供。",
    parameters: obj({ read: opt(readOptions) }),
    execute: (args, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("schema_databases", "inspecting", args, () => scope.readDatabaseCatalog(), api, context, args.read);
    },
  });
  const schemaSearch = defineTool({
    name: "schema_search",
    description: "从 DBX 搜索候选表的物理结构，结果不包含工作区笔记。空关键词可浏览所选范围。catalogOnly 为 true 时仅查表目录，按表名和注释匹配。未指定候选表时，搜索可能跨配置的数据库并分批读取表和字段。limit 和 offset 只对返回结果分页。未指定表时，非空关键词无匹配则返回空，检索范围的缺口以回执完整度为准。执行证据来自 schema_describe。",
    parameters: obj({ query: str(), database: opt(str()), tableHints: opt(arr(str())), limit: opt(int({ minimum: 1 })),
      offset: opt(int({ minimum: 0 })), catalogOnly: opt(bool()), read: opt(schemaReadOptions) }),
    execute: (args, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("schema_search", "inspecting", args, () => scope.searchSchema(args), api, context, args.read);
    },
  });
  const schemaDescribe = defineTool({
    name: "schema_describe",
    description: "批量读取选定表的列、类型、注释及键。tables 接受表名或库名.表名，可直接使用历史中获知的名称，无须先查目录。SQL 的来源表须有本轮正式描述。重新描述时按对象更新，缺失或失败的表失去旧资格。",
    parameters: obj({ tables: arr(str(), { minItems: 1 }), database: opt(str()), read: opt(schemaReadOptions) }),
    execute: (args, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("schema_describe", "inspecting", args, () => scope.describeSchema(args), api, context, args.read);
    },
  });
  const executeSql = defineTool({
    name: "execute_sql",
    description: "提交一条原生只读 SQL。表来源须有本轮 Schema 描述。提交新查询会撤销前一个结果的展示资格，保留获准的读取引用。执行成功返回 executionId 和结果元数据。本轮可按各自的 executionId 校验多个查询。read 可选择元数据的全文、范围、关键词或规模。",
    parameters: obj({
      sql: str({ minLength: 1 }),
      database: opt(str({ description: "未限定库名的物理表使用服务配置的 DBX_DATABASE，execute_sql.database 参数无法覆盖该配置。服务未配置默认库时，execute_sql.database 指定默认库。需要查其他获准的库，请在 SQL 中明确写库名.表名。成功回执的 defaultDatabase 是未限定表使用的已知默认库。" })),
      parameters: opt(arr(obj({ type: str(), value: anySchema() }), {
        description: "按 SQL 中 ? 占位符的顺序提供绑定值。连接必须支持参数绑定。",
      })),
      read: opt(readOptions),
    }),
    executionMode: "sequential",
    execute: ({ read, ...args }, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("execute_sql", "executing", args, () => scope.executeSql(args as SqlInput), api, context, read);
    },
  });
  const validateResultTool = defineTool({
    name: "validate_result",
    description: "按 executionId 核对本轮获准查询的执行回执。通过后返回该执行的 resultId 和可读数据。本轮最新执行校验通过后可绑定视图，较早执行的成功校验供阅读。校验失败撤销当前视图。read 可选择行列、全文或资料规模。",
    parameters: obj({ executionId: str(), read: opt(resultReadOptions) }),
    executionMode: "sequential",
    execute: (args, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("validate_result", "validating", args, () => scope.validate(args.executionId), api, context, args.read);
    },
  });
  const renderOpenUiTool = defineTool({
    name: "render_openui",
    description: "用本轮最新执行且校验通过的 resultId 和真实列名绑定 OpenUI 布局。默认面向非技术人员，用户未要求技术细节时，表格列名和单元格禁止出现原始字段名、表名、状态码和内部代码，无法用已有依据转换的技术列应省略。图表可用 rowNumbers 指定绘图行，同一结果中的表格保留全部行。有效视图会显示在本轮 Markdown 正文下方。正文可概括结论、补充说明，无需重复列出视图中的明细。使用标题说明表格或图表时，标题独占一行，说明独占一行，表格和图表各占一行，heading 不得与 table 或 chart 放在同一 items 数组，同一 items 数组只放同一层级组件。新查询、校验失败或渲染失败使视图失效。调用失败返回绑定错误。回读结果不会恢复展示资格。",
    parameters: renderOpenUiToolSchema,
    executionMode: "sequential",
    execute: ({ read, ...args }, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("render_openui", "rendering", args, () => scope.render(args), api, context, read ?? { mode: "info" });
    },
  });
  const memorySearch = defineTool({
    name: "memory_search",
    description: [
      "跨会话检索当前用户获准的已发布问答、纠正、表结构、仓库资料、结果和图表。按原文子串匹配，不区分大小写，空 query 浏览选定范围。",
      "返回时间、session、matches 的原文位置和 ref、同轮资料 related、各分支全文 branchRefs。用 memory_read 的 ref 展开选定原件或分支。",
      "related 中 schema_describe 的 objects 标明当时描述过的库表。历史线索不授予本轮 SQL 或展示资格。检索不查询业务数据库。",
    ].join(" "),
    parameters: obj({
      query: str(), source: opt(oneOf(memoryKinds)), session: opt(str({ minLength: 1, description: "取自检索结果的会话编号，用于范围筛选。" })),
      from: opt(str({ description: "起始时间，包含。ISO 日期或带时区的时间。" })),
      until: opt(str({ description: "截止时间，不含。ISO 日期或带时区的时间。" })),
      read: opt(readOptions),
    }),
    execute: ({ read, ...args }, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("memory_search", "inspecting", args, () => scope.searchMemory(args, context.abortSignal), api, context, read);
    },
  });
  const memoryRead = defineTool({
    name: "memory_read",
    description: [
      learning === "background" ? "本研究会话可以按目录引用读取委托选中的获准原件和本轮资料。" : storage !== "memory"
        ? "QueryMind 持久保存本会话的问答原文和用户纠正。关闭页面或重启服务后，有已发布回答的原分支在授权有效且可写时可续接。"
        : "临时会话的问答原文和用户纠正存于服务进程内存，重启服务后无法恢复。",
      learning === "background" ? "" : storage === "durable"
        ? "续接沿用所选分支。新会话不自动继承其他会话内容。memory_search 可跨会话检索，传入其 ref 或 branchRefs 中的一项可读原件或整段分支。"
        : storage === "enterprise" ? "续接沿用所选企业知识会话的分支，资料范围限本分支。"
          : "临时会话不支持跨会话检索。",
      learning === "background" ? "" : storage === "durable" ? "普通会话的用户纠正保存在本分支，不会写入共享知识。knowledge_write 支持维护有据的个人笔记。"
        : storage === "enterprise" ? "企业知识会话的公开用户原话可以作为企业笔记来源。" : "",
      learning === "background" ? "" : "有会话档案时，history=true 读取本分支获准的已发布问答原文。无档案时，回读范围为本轮资料。",
      storage === "enterprise" ? "按 ref 回读本分支获准的资料或知识回执。历史引用不授予数据执行权限。"
        : "按 ref 回读获准资料，无需重新查询。resultId 引用校验后的数据，executionId 引用执行元数据，后续查询保留这些读取引用。历史引用不授予本轮执行或展示权限。",
      "省略 ref 和 history 列出资料目录。read 可选全文、范围、关键词或规模。next 是续读位置。",
    ].filter(Boolean).join(" "),
    parameters: obj({ ref: opt(str({ minLength: 1, description: storage === "durable" && learning !== "background"
      ? "原样传入资料 ref 或 branchRefs 中的一个值。session 用于检索筛选。"
      : "原样传入获准资料的 ref。" })),
      history: opt(bool()), read: opt(memoryReadOptions) }),
    execute: (args, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("memory_read", "inspecting", args, () => scope.readMemory(args.ref, args.history), api, context, args.read);
    },
  });
  const knowledgeScope = oneOf(["personal", "enterprise"]);
  const knowledgeSearch = defineTool({
    name: "knowledge_search",
    description: [
      storage === "enterprise" ? "跨会话检索企业知识。" : "跨会话检索个人知识和获准的企业知识。",
      "检索工作区本地存储的笔记，笔记可包含团队约定和适用期。检索不访问业务数据库。按标题、目录、正文和适用范围匹配。query 为空可浏览，scope 和 path 可筛选。",
      "结果列出笔记 id、版本、标题、归属、目录和适用范围。正文与来源由 knowledge_read 提供。知识不授予执行权限。",
    ].join(" "),
    parameters: obj({ query: str(), scope: opt(knowledgeScope), path: opt(str()), read: opt(readOptions) }),
    execute: ({ read, ...args }, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("knowledge_search", "inspecting", args, () => scope.searchKnowledge(args), api, context, read);
    },
  });
  const knowledgeRead = defineTool({
    name: "knowledge_read",
    description: "读取工作区本地存储的笔记与获准原件，不访问业务数据库。笔记可包含团队约定和适用期。按笔记 id 读取正文、适用范围和来源目录。省略 version 读当前版本。source 为从 1 起算的来源序号，指定时读取该来源原件。read 可选全文、范围、关键词或规模，按回执 ref 用 memory_read 续读。",
    parameters: obj({
      id: str({ minLength: 1 }),
      version: opt(int({ minimum: 1 })),
      source: opt(int({ minimum: 1 })),
      read: opt(readOptions),
    }),
    execute: ({ read, ...args }, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("knowledge_read", "inspecting", args, () => scope.readKnowledge(args), api, context, read);
    },
  });
  const originalSourceRefs = "仓库原件使用 repo_read 的 ref。repo_search 和 repo_trace 的命中列表用于定位，不能作为原件。表结构使用 schema_describe 的 ref。";
  const knowledgeWrite = defineTool({
    name: "knowledge_write",
    description: [
      ...(learning === "background" ? [
        storage === "enterprise"
          ? "维护获准的企业知识。发布的条目与选用原件可由本工作区的获准成员复用，研究答复仅供任务归属人查阅。来源包括获准仓库、正式 Schema 和企业笔记。"
          : "维护本任务归属人的个人笔记，来源包括获准仓库、正式 Schema、已校验结果和可读笔记。",
        "委托所选原件可在 memory_read 的目录中查阅。使用原件 ref 引用用户原话。唤醒事件仅提供触发原因。",
      ] : storage === "enterprise" ? [
        "在企业知识会话中，用户把资料交给你整理，委托你维护团队跨会话使用的知识。是否发布、如何组织和选用哪些依据由你判断。",
        "会话归发起人，文字回复不会产生共享笔记。本工具发布的企业条目和选定原件可由同一授权范围的成员跨会话复用。sources 含 question 时共享本轮用户原话全文。",
        "来源限本企业知识会话原话、获准的仓库原件、正式 Schema 或企业笔记。",
      ] : ["维护个人笔记，来源可用本轮原话、获准历史单件、仓库原件、正式 Schema、已校验结果或可读笔记。"]),
      "create 需要 title、body 和非空 sources。revise 需要 id、baseVersion、body 和非空 sources。withdraw 需要 id 和 baseVersion。rollback 另需目标 version。",
      "修订时，本笔记的 id 沿用当前版来源，本笔记的正文 ref 沿用所读版本的来源。使用 knowledge_read 指定 source 得到的本笔记 ref，沿用这一项原件。其他笔记的 id 指向可读的当前版，ref 指向所读版本及选定的原件。",
      "path 用于整理，appliesTo 描述适用范围或时段，reason 记录变更理由。scope 省略时沿用此会话的知识范围。",
      "写入随本轮回答成功发布。发生版本冲突时，读取返回的差异或当前版本，再决定是否修订。",
    ].join(" "),
    parameters: obj({
      action: oneOf(["create", "revise", "withdraw", "rollback"]),
      scope: opt(knowledgeScope),
      id: opt(str({ minLength: 1 })),
      baseVersion: opt(int({ minimum: 1 })),
      title: opt(str({ minLength: 1 })),
      path: opt(str()),
      body: opt(str({ minLength: 1, description: "跨会话复用的知识正文，可记录定义、数值的含义与量纲。回答和所引原件不会并入正文。" })),
      appliesTo: opt(str()),
      reason: opt(str()),
      sources: opt(arr(str({ minLength: 1 }), {
        minItems: 1,
        description: "填写获准原件的 ref 或可读笔记的 id。" + originalSourceRefs +
          (learning === "background" ? "用户原话可引用任务资料中的原件 ref。" : "使用 question 引用本轮用户原话。"),
      })),
      version: opt(int({ minimum: 1 })),
      read: opt(readOptions),
    }),
    executionMode: "sequential",
    execute: ({ read, ...args }, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("knowledge_write", "inspecting", args, () => scope.writeKnowledge(args, api.callId), api, context, read);
    },
  });
  const learningPlan = defineTool({
    name: "learning_plan",
    description: [
      learning === "background" ? "记录学习决定，或为待研究的问题选择下一次机会。" : "留下值得在后台研究的问题，并选择唤醒条件。",
      storage === "enterprise" ? "研究使用企业知识范围。" : "研究使用个人范围。",
      "topic 写你选择研究的问题。when 的可选项为 idle（前台任务都结束后的空闲事件）、at（指定时刻）、knowledge_changed（选定笔记更新）、connected（服务接入）和 skip（跳过）。",
      "at 传带时区的未来 ISO 时间。knowledge_changed 用 noteId 指定获准笔记。reason 可记录判断依据。",
      "定时触发的研究若再次改期，新的时间需要新的前台机会或用户恢复才生效。",
      "决定随本轮回答成功保存。普通回答可结束本轮。",
    ].join(" "),
    parameters: obj({
      topic: str({ minLength: 1 }),
      when: oneOf(["idle", "at", "knowledge_changed", "connected", "skip"]),
      at: opt(str({ description: "带时区的未来 ISO 8601 时间。" })),
      noteId: opt(str({ minLength: 1, description: "知识工作区内可查阅的笔记 ID。" })),
      reason: opt(str()),
      sources: opt(arr(str({ minLength: 1 }), {
        description: "填写获准原件的 ref 或可读笔记的 id。使用 question 引用发起轮的用户原话。"
          + originalSourceRefs + "研究时可用 memory_read 查阅所选原件。",
      })),
    }),
    executionMode: "sequential",
    execute: (args, api, context) => {
      const scope = turn(api.conversationId);
      return scope.invoke("learning_plan", "inspecting", args, () => scope.planLearning(args, api.callId), api, context);
    },
  });

  const tools = role === "observer"
    ? [memoryRead, ...(storage === "memory" ? [] : [knowledgeWrite])]
    : [repoSearch, repoRead, repoTrace, schemaDatabases, schemaSearch, schemaDescribe,
      ...(storage === "enterprise" ? [] : [executeSql, validateResultTool, renderOpenUiTool]),
      ...(storage === "durable" && learning !== "background" ? [memorySearch] : []), memoryRead,
      ...(storage === "memory" ? [] : [knowledgeSearch, knowledgeRead, knowledgeWrite]),
      ...(learning ? [learningPlan] : [])];

  return defineExtension({
    name: "querymind",
    tools,
    sections: [section("answer-presentation", () => answerPresentationGuidance)],
    hooks: [hook(ToolTask, {
      afterTool: async (call, result, api) => {
        if (!result.isError) return;
        const scope = active.get(api.conversationId);
        scope?.invalidate(call.name);
        const argumentError = result.diagnostics?.find(({ code }) => code === "invalid_arguments");
        if (!call.parent && argumentError) return scope?.argumentError(call.id, call.name, argumentError.message);
      },
    }), hook(GenerationTask, {
      async beforeRequest({ messages }, api, context) {
        context.abortSignal?.throwIfAborted();
        const prepared = await active.get(api.conversationId)?.reads.beforeRequest(api.taskId, messages,
          (provider, id) => api.models.getModel(provider, id));
        context.abortSignal?.throwIfAborted();
        return prepared && { messages: prepared };
      },
      async beforeProviderRequest({ model, payload }, api, context) {
        context.abortSignal?.throwIfAborted();
        const prepared = await active.get(api.conversationId)?.reads.beforeProviderRequest(api.taskId, model, payload);
        context.abortSignal?.throwIfAborted();
        return prepared && { payload: prepared };
      },
      async afterResponse(message, api, context) {
        const scope = active.get(api.conversationId);
        const status = message.stopReason === "error" || message.stopReason === "aborted" ? "failed" : "responded";
        await scope?.reads.finish(api.taskId, status);
        if (!context.abortSignal?.aborted) scope?.showToolRoundProgress(message);
      },
    })],
  });
}

function failure(code: string, message: string): Receipt {
  return { value: { ok: false, code, message } };
}

function readableFailure(code: string, message: string, details?: object): Receipt {
  const value = { ...details, ok: false, code, message };
  return {
    value, source: { kind: "tool_error", text: JSON.stringify(value), completeness: "complete", data: { metadata: { code } } },
  };
}

function toolResult({ value, text }: Receipt) {
  return { output: [{ type: "text" as const, text: text ?? JSON.stringify(value) }], details: value as JsonValue };
}

function tableRef(table: SchemaTable, database?: string) {
  const scope = table.database ?? database;
  return scope ? `${scope}.${table.name}` : table.name;
}

function repositoryArchiveTooLarge(error: unknown): boolean {
  return error instanceof Error && (
    (error instanceof RangeError && (error.message === "Invalid string length" || "code" in error && error.code === "ERR_STRING_TOO_LONG")) ||
    ("code" in error && error.code === "ERR_SQLITE_ERROR" && "errcode" in error && error.errcode === 18)
  );
}

function repositorySearchReceipt(kind: RepositorySearchTool, result: RepositorySearchResult): Receipt {
  const { matchCount, offset, nextOffset, skippedFiles, unscannedDirectories } = result;
  if (result.resourceLimit) {
    const start = offset ?? 0;
    return { value: {
      ok: false, code: result.resourceLimit.code, truncated: true, completeness: "partial",
      matchCount, offset: start, skippedFiles: skippedFiles ?? 0, unscannedDirectories: unscannedDirectories ?? 0,
      retry: { tool: kind, offset: start, preserveOtherArguments: true, parameter: "limit" },
      message: result.message ?? "本次匹配的原件超出可保存大小。可使用相同检索参数和 offset，选用较小的 limit 重查。仓库变更可能影响结果。",
    } };
  }
  const caption = result.matches.length === 1 ? repositoryCitationRef(result.matches[0]) : undefined;
  if (!result.context.available || matchCount === undefined) return { value: result, text: repositorySummary(result) };
  return { value: result, caption, repositorySearch: { tool: kind, result }, source: {
    kind, text: repositorySummary(result), completeness: result.completeness ?? "unknown",
    data: { metadata: { matchCount, offset: offset ?? 0, nextOffset: nextOffset ?? null,
      skippedFiles: skippedFiles ?? 0, unscannedDirectories: unscannedDirectories ?? 0 } },
  } };
}

function schemaCompleteness(evidence: SchemaEvidence) {
  return evidence.truncated || evidence.tables.some((table) => table.truncated || table.completeness === "partial")
    ? "partial" : evidence.completeness ?? "unknown";
}

function withoutSamples(table: SchemaTable): SchemaTable {
  return { ...table, columns: table.columns.map(({ sampleValues: _samples, ...column }) => column) };
}

function schemaDocuments(tables: SchemaTable[], database?: string, completeness?: SchemaEvidence["completeness"]) {
  return tables.map((table) => {
    const coverage = table.truncated ? "partial" : table.completeness ?? completeness ?? "unknown";
    const heading = [`${tableRef(table, database)} [${coverage}]`, table.comment].filter(Boolean).join(" — ");
    const columns = table.columns.map((column) => {
      const type = column.sourceType ?? column.logicalType;
      const nullable = column.nullable === false ? "NOT NULL" : column.nullable === true ? "NULL" : undefined;
      const text = [column.name, type, nullable, column.isPrimaryKey ? "PK" : undefined, column.comment].filter(Boolean).join(" ");
      return { name: column.name, text };
    });
    const keys = table.keys?.map(({ kind, columns, referencedTable, referencedColumns }) =>
      [`${kind} (${columns.join(", ")})`, referencedTable, referencedColumns?.length ? `(${referencedColumns.join(", ")})` : undefined]
        .filter(Boolean).join(" ")) ?? [];
    return { heading, columns, keys };
  });
}
