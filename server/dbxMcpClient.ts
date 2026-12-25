import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { JsonValue } from "@earendil-works/chord/json";
import type { QueryParameter, SchemaEvidence, StructuredResult } from "./types.ts";
import type { QueryReceipt, TurnArchive } from "./turnArchive.ts";
import { assertDbxServerFiles, dbxChildEnvironment, dbxRuntimeConfig } from "./dbxRuntime.ts";
import { assertConfiguredQueryDatabase, configuredQueryDatabases, effectiveQueryDatabase, validateNativeSql } from "./nativeSql.ts";
import {
  coverage,
  normalizeSchemaValue,
  parseMarkdownRow,
  parseSchemaObjectName,
  schemaDescriptionDenied,
  SchemaIdentityConflict,
  type SchemaDescribeArgs,
  type SchemaObjectName,
  type SchemaSearchArgs,
  type SchemaTableRefusal,
} from "./schemaExplorer.ts";

type QueryExecution = {
  client: Client;
  database?: string;
  requestId: string;
  structured: boolean;
  executionId?: string;
  settled: boolean;
  cancellation?: Promise<boolean>;
  archive?: Pick<TurnArchive, "recordQuery">;
};

type DatabaseCatalog = { databases: string[]; completeness: "complete" | "partial" | "unknown" }
  | { unavailable: "unsupported" | "failed" };

type DescriptionFailure = SchemaObjectName & { reason: "unavailable" | "identity_conflict" };
export type SchemaDescriptionEvidence = SchemaEvidence & { failures?: DescriptionFailure[] };

export function schemaDescribeTargets(args: SchemaDescribeArgs): SchemaObjectName[] {
  const defaultDatabase = assertConfiguredQueryDatabase(args.database?.trim() || effectiveQueryDatabase());
  const targets = new Map<string, SchemaObjectName>();
  for (const value of args.tables) {
    if (!value.trim()) continue;
    const target = parseSchemaObjectName(value);
    if (!target) throw invalidDescriptionTarget();
    const database = assertConfiguredQueryDatabase(target.database ?? defaultDatabase);
    const { table } = target;
    targets.set(JSON.stringify([database, table]), database === undefined ? { table } : { database, table });
  }
  if (!targets.size) throw invalidDescriptionTarget();
  return [...targets.values()];
}

function invalidDescriptionTarget() {
  return Object.assign(new Error("schema_describe 需要明确的表名或库名.表名。"), { code: "schema_description_invalid" });
}

export class DbxMcpClient {
  constructor(private readonly archive?: Pick<TurnArchive, "recordQuery" | "executionBlocked">) {}

  private client: Client | undefined;
  private connection: Promise<Client> | undefined;
  private availableTools: Set<string> | undefined;
  private readonly abort = new AbortController();
  private active?: QueryExecution;
  private unknownCompletion = false;
  private cancellation?: Promise<boolean>;

  get executionUnconfirmed() {
    return this.unknownCompletion || Boolean(this.archive?.executionBlocked?.());
  }

  async executeSql(args: { sql: string; database?: string; parameters?: QueryParameter[] }, evidence?: SchemaEvidence): Promise<StructuredResult> {
    this.abort.signal.throwIfAborted();
    if (this.executionUnconfirmed) throw new Error("原查询的执行状态待确认。");
    const database = validateNativeSql(args, evidence);
    const toolArguments = withConnectionSelector({ sql: args.sql, database });
    const client = await this.connect();
    this.abort.signal.throwIfAborted();
    if (this.active) throw new Error("A DBX query is already in progress");
    const toolName = this.selectQueryTool();
    if (toolName !== "dbx_query_structured" && args.parameters?.length) {
      throw Object.assign(new Error(`DBX MCP ${toolName} does not support parameter binding. Use a DBX tool with the structured query contract.`), { code: "sql_invalid" });
    }
    const execution: QueryExecution = {
      client, database, requestId: `qm-${randomUUID()}`, settled: false,
      structured: toolName === "dbx_query_structured",
      archive: this.archive,
    };
    this.active = execution;
    if (toolName === "dbx_query_structured") {
      toolArguments.contractVersion = 1;
      toolArguments.dbxRequestId = execution.requestId;
      toolArguments.resultMode = "staged";
    }
    if (args.parameters?.length) {
      toolArguments.parameters = args.parameters;
      toolArguments.params = args.parameters;
    }
    // Persist the outbound identity before the first possible remote side effect.
    // Failure to journal must not be mistaken for an unconfirmed DBX execution.
    try {
      this.archive?.recordQuery(execution);
    } catch (error) {
      this.active = undefined;
      throw error;
    }
    try {
      const result = await client.callTool({ name: toolName, arguments: toolArguments }, undefined, { signal: this.abort.signal });
      if (result.isError) {
        execution.settled = !execution.structured;
        throw new Error(textFromResult(result) || "DBX MCP query failed");
      }
      const raw = result.structuredContent;
      const resultText = raw == null || raw === "" ? textFromResult(result) : undefined;
      const value = resultText === undefined ? raw : parseJsonText(resultText);
      let data: StructuredResult;
      if (value === undefined && resultText !== undefined) {
        if (execution.structured) throw new Error("DBX MCP structured query lacks a result receipt");
        execution.settled = true;
        this.abort.signal.throwIfAborted();
        data = normalizeResultFromText(resultText);
      } else {
        data = await this.resolveQueryResult(value, execution);
      }
      this.abort.signal.throwIfAborted();
      return database === undefined ? data : { ...data, defaultDatabase: database };
    } finally {
      if (!execution.settled && !await this.requestQueryCancellation(execution)) {
        this.unknownCompletion = true;
      }
      this.active = undefined;
      this.archive?.recordQuery({ ...execution, unconfirmed: !execution.settled });
    }
  }

  private async resolveQueryResult(value: unknown, execution: QueryExecution): Promise<StructuredResult> {
    const response = unwrapQueryResponse(value);
    verifyQueryReceipt(response, execution);
    if (isRunningState(response)) {
      if (!execution.executionId) throw new Error("DBX MCP running result lacks executionId");
      return this.pollQuery(execution, numberValue(response.pollAfterMs ?? response.poll_after_ms));
    }
    return this.finishQuery(response, execution);
  }

  private async finishQuery(response: Record<string, unknown>, execution: QueryExecution): Promise<StructuredResult> {
    execution.settled = terminalQueryState(response) || resultHandle(response) !== undefined || Array.isArray(response.rows);
    this.archive?.recordQuery(execution);
    if (isFailedState(response)) throw new Error(queryErrorMessage(response));
    if (hasStagedHandle(response)) return this.readStagedResult(response, execution);
    return normalizeResult(response);
  }

  private async pollQuery(execution: QueryExecution, initialPollAfterMs?: number): Promise<StructuredResult> {
    let pollAfterMs = boundedNumber(initialPollAfterMs, 200, 10, 5_000);
    while (true) {
      await delay(pollAfterMs, undefined, { signal: this.abort.signal });
      const status = await this.callToolValue("dbx_query_status", querySelector(execution));
      const response = unwrapQueryResponse(status);
      verifyQueryReceipt(response, execution);
      if (isRunningState(response)) {
        pollAfterMs = boundedNumber(response.pollAfterMs ?? response.poll_after_ms, pollAfterMs, 10, 5_000);
        continue;
      }
      return this.finishQuery(response, execution);
    }
  }

  cancel(): Promise<boolean> {
    if (this.cancellation) return this.cancellation;
    const execution = this.active;
    this.abort.abort();
    return this.cancellation = (async () => {
      const settled = !execution || execution.settled || await this.requestQueryCancellation(execution);
      return settled && !this.unknownCompletion;
    })();
  }

  private async requestQueryCancellation(execution: QueryExecution): Promise<boolean> {
    if (!execution.structured || !this.availableTools?.has("dbx_cancel_query")) return execution.settled;
    return execution.cancellation ??= (async () => {
      try {
        const result = await execution.client.callTool({ name: "dbx_cancel_query", arguments: querySelector(execution) });
        const payload = result.structuredContent ?? parseJsonText(textFromResult(result));
        if (!result.isError && payload) {
          const response = unwrapQueryResponse(payload);
          verifyQueryReceipt(response, execution);
          const state = stringValue(response.state ?? response.status)?.toLowerCase();
          if (state === "cancelled" || state === "canceled") {
            execution.settled = true;
            this.archive?.recordQuery(execution);
          }
        }
      } catch { /* No terminal receipt. */ }
      return execution.settled;
    })();
  }

  // Status inspection never submits, resumes, or cancels a query. A server
  // that cannot confirm the same identity leaves the tree in read-only mode.
  async inspectExecution(receipt: QueryReceipt): Promise<boolean> {
    if (receipt.settled) return true;
    if (!receipt.structured) return false;
    const client = await this.connect();
    if (!this.availableTools?.has("dbx_query_status")) return false;
    const response = unwrapQueryResponse(await this.callToolValue("dbx_query_status", querySelector({ ...receipt, client })));
    const sameRequest = stringValue(response.dbxRequestId ?? response.dbx_request_id) === receipt.requestId;
    const sameExecution = receipt.executionId && stringValue(response.executionId ?? response.execution_id) === receipt.executionId;
    if (!sameRequest && !sameExecution) return false;
    verifyQueryReceipt(response, { ...receipt, client });
    return terminalQueryState(response);
  }

  private async readStagedResult(response: Record<string, unknown>, execution: QueryExecution): Promise<StructuredResult> {
    const handle = resultHandle(response);
    if (!handle) throw new Error("DBX MCP staged result lacks a result handle");
    const { names: columns, types } = normalizeColumnData(response.columns);
    let columnTypes = queryColumnTypes(response, types);
    const rows: JsonValue[][] = [];
    let cursor: unknown = undefined;
    let expectedPage = 0;
    const declaredTotal = numberValue(response.rowCount ?? response.row_count);
    let lastReportedRows: number | undefined;
    let complete = false;
    let hasMore = true;
    let truncated = response.truncated === true;
    while (hasMore) {
      const page = await this.callToolValue("dbx_read_result_page", withConnectionSelector({
        result_handle: handle,
        resultHandle: handle,
        cursor,
        page: expectedPage,
        ...querySelector(execution),
      }));
      const pageValue = unwrapQueryResponse(page);
      verifyQueryReceipt(pageValue, execution, handle);
      if (isFailedState(pageValue) || isRunningState(pageValue)) throw new Error("DBX MCP result page is unavailable");
      const record = pageValue;
      const { names: pageColumns, types: pageTypes } = normalizeColumnData(record.columns);
      const providedTypes = queryColumnTypes(record, pageTypes);
      if (pageColumns.length && columns.length &&
        (pageColumns.length !== columns.length || pageColumns.some((name, index) => name !== columns[index]))) {
        throw new Error("DBX MCP result page columns mismatch");
      }
      if (!columns.length && pageColumns.length) columns.push(...pageColumns);
      if (providedTypes && columnTypes &&
          (providedTypes.length !== columnTypes.length || providedTypes.some((type, index) => type !== columnTypes?.[index]))) {
        throw new Error("DBX MCP result page column types mismatch");
      }
      columnTypes ??= providedTypes;
      if (!Array.isArray(record.rows)) throw new Error("DBX MCP result page lacks rows");
      const pageRows = record.rows.map((row) => normalizeRow(row, columns));
      for (const row of pageRows) rows.push(row);
      const pageNumber = numberValue(record.page ?? record.pageIndex ?? record.page_index);
      if (pageNumber !== undefined && pageNumber !== expectedPage) throw new Error("DBX MCP result page order mismatch");
      lastReportedRows = numberValue(record.rowCount ?? record.row_count) ?? lastReportedRows;
      hasMore = record.hasMore === true || record.has_more === true;
      complete = record.complete === true && !hasMore;
      truncated = truncated || record.truncated === true;
      cursor = record.nextCursor ?? record.next_cursor;
      expectedPage += 1;
      if (hasMore && cursor === undefined && pageRows.length === 0) throw new Error("DBX MCP result page has no continuation cursor");
    }
    return { columns, columnTypes, rows, rowCount: declaredTotal ?? lastReportedRows ?? rows.length, complete, truncated, hasMore: false, executionId: execution.executionId };
  }

  async schemaDatabases(): Promise<DatabaseCatalog> {
    try {
      await this.connect();
      this.abort.signal.throwIfAborted();
      if (!this.availableTools?.has("dbx_list_databases")) return { unavailable: "unsupported" };
      const value = await this.callToolValue("dbx_list_databases", connectionSelector());
      if (!value || typeof value !== "object" || Array.isArray(value)) return { unavailable: "failed" };
      const response = value as Record<string, unknown>;
      const { databases } = response;
      const denied = [response.state, response.status].some((status) => isFailedState({ status }) ||
        (typeof status === "string" && /^(?:denied|forbidden|unauthorized|rejected)$/i.test(status)));
      if (response.ok === false || response.success === false || response.isError === true || response.error != null || denied || !Array.isArray(databases) ||
          !databases.every((name): name is string => typeof name === "string" && Boolean(name.trim()) && !/[\u0000-\u001f\u007f]/.test(name))) {
        return { unavailable: "failed" };
      }
      const allowed = new Set(configuredQueryDatabases());
      return {
        databases: allowed.size ? databases.filter((name) => allowed.has(name)) : databases,
        completeness: coverage(response).completeness ?? "unknown",
      };
    } catch {
      this.abort.signal.throwIfAborted();
      return { unavailable: "failed" };
    }
  }

  async schemaSearch(args: SchemaSearchArgs): Promise<SchemaEvidence> {
    const groups = new Map<string, string[]>();
    for (const hint of extractQualifiedTableHints(args.tableHints)) {
      const tables = groups.get(hint.database) ?? [];
      tables.push(hint.table);
      groups.set(hint.database, tables);
    }
    const tasks = groups.size
      ? [...groups].map(([database, tables]) => ({ database, search: { ...args, tableHints: [...new Set(tables)] } }))
      : databaseCandidates(args.database).map((database) => ({ database, search: args }));
    const [first] = tasks;
    if (tasks.length <= 1) return selectPage(await this.schemaSearchSingle(first?.search ?? args, first?.database), args);
    const evidences: SchemaEvidence[] = [];
    for (const batch of chunk(tasks, 3)) {
      const results = await Promise.allSettled(batch.map(({ database, search }) => this.schemaSearchSingle(search, database)));
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        evidences.push(result.value);
      }
    }
    return selectPage(mergeSchemaEvidence(evidences), args);
  }

  private async schemaSearchSingle(args: SchemaSearchArgs, database?: string): Promise<SchemaEvidence> {
    database = assertConfiguredQueryDatabase(database);
    let catalogNames: string[] = [];
    let catalogPartial = false;
    // A context window can contain a semantically unrelated table that happens
    // to match one column term. Use the DBX catalog for every unconstrained
    // search so table comments participate in the ranking before descriptions
    // are fetched.
    if (args.catalogOnly || !args.tableHints?.length) {
      const tableList = await this.callSchemaTool("dbx_list_tables", {
        database,
      });
      const descriptors = parseTableDescriptors(tableList);
      const catalog = catalogCoverage(tableList);
      catalogNames = descriptors.map(({ name }) => name);
      catalogPartial = catalog.truncated === true;
      if (args.catalogOnly) {
        const hints = new Set(args.tableHints?.map((hint) => parseTableRequest(hint).table.toLowerCase()));
        const candidates = descriptors
          .filter(({ name }) => !hints.size || hints.has(name.toLowerCase()))
          .map(({ name, text }) => ({ name, comment: text.slice(name.length).trim(), columns: [] }));
        const ranked = filterSchemaEvidence({ source: "dbx", tables: candidates, ...catalog }, args.query, hints.size > 0);
        return withDatabase(ranked, database);
      }
      const descriptorByName = new Map(descriptors.map((table) => [table.name.toLowerCase(), table]));
      const tableNames = rankTableDescriptors(descriptors, args.query).map((table) => table.name);
      const chunks = chunk(tableNames, schemaBatchSize);
      const collected: SchemaEvidence["tables"] = [];
      let partial = catalog.truncated;
      for (const candidateTables of chunks) {
        const candidateValue = await this.callSchemaTool("dbx_get_schema_context", {
          database,
          tables: candidateTables,
          max_tables: candidateTables.length,
        });
        const candidates = candidateValue && typeof candidateValue === "object" && "tables" in candidateValue
          ? candidateValue.tables : candidateValue;
        if (Array.isArray(candidates) && !candidates.length) { partial = true; continue; }
        const candidateEvidence = normalizeSchemaValue(candidateValue);
        if (candidateEvidence.truncated || candidateEvidence.tables.length < candidateTables.length) partial = true;
        collected.push(...candidateEvidence.tables.map((table) => {
          const descriptor = descriptorByName.get(table.name.toLowerCase());
          if (!descriptor || table.comment) return table;
          const comment = descriptor.text.replace(new RegExp(`^${escapeRegExp(descriptor.name)}\\s*`, "i"), "").trim();
          return comment ? { ...table, comment } : table;
        }));
      }
      if (collected.length) {
        return withDatabase(filterSchemaEvidence({ source: "dbx", tables: deduplicateTables(collected),
          ...(partial ? { truncated: true, completeness: "partial" } : {}) }, args.query), database);
      }
    }
    const batches: Array<string[] | undefined> = args.tableHints?.length ? chunk(args.tableHints, schemaBatchSize) : [undefined];
    const results: SchemaEvidence[] = [];
    for (const tables of batches) {
      const value = await this.callSchemaTool("dbx_get_schema_context", { database, tables, max_tables: tables?.length ?? schemaBatchSize });
      const evidence = normalizeSchemaValue(value);
      const covered = new Set(evidence.tables.map(({ name }) => parseTableRequest(name).table));
      if (!tables) {
        // A keyword can occur only in a column beyond the first DBX batch.
        // Continue across the known catalog instead of filtering that batch
        // as if it were the entire search domain.
        const remaining = catalogNames.filter((name) => !covered.has(name));
        batches.push(...chunk(remaining, schemaBatchSize));
        if (catalogPartial || (!catalogNames.length && evidence.tables.length >= schemaBatchSize)) evidence.truncated = true;
      } else if (tables.some((name) => !covered.has(parseTableRequest(name).table))) {
        evidence.truncated = true;
      }
      results.push(evidence);
    }
    return withDatabase(filterSchemaEvidence(mergeSchemaEvidence(results), args.query), database);
  }

  async schemaDescribe(args: SchemaDescribeArgs): Promise<SchemaDescriptionEvidence> {
    const targets = schemaDescribeTargets(args);
    const groups = new Map<string | undefined, string[]>();
    for (const { database, table } of targets) {
      const group = groups.get(database) ?? [];
      group.push(table);
      groups.set(database, group);
    }

    const evidences: SchemaEvidence[] = [];
    const failures: DescriptionFailure[] = [];
    for (const [database, group] of groups) {
      const selected = new Map<string, SchemaEvidence["tables"][number]>();
      const fail = (table: string, reason: DescriptionFailure["reason"]) => {
        failures.push({ ...(database === undefined ? {} : { database }), table, reason });
      };
      for (const names of chunk(group, schemaBatchSize)) {
        const context = await this.getDescriptionResponse("dbx_get_schema_context", { database, tables: names, max_tables: names.length });
        if (context === undefined) {
          for (const table of names) fail(table, "unavailable");
          continue;
        }
        const batch = selectFormalDescriptions(context, database, names);
        for (const table of names) {
          if (batch.denied.has(table)) {
            fail(table, "unavailable");
            continue;
          }
          const candidate = batch.tables.get(table);
          if (candidate && !candidate.truncated) {
            selected.set(table, candidate);
            continue;
          }
          const response = await this.getDescriptionResponse("dbx_describe_table", { database, table });
          if (response === undefined) {
            fail(table, "unavailable");
            continue;
          }
          const detail = selectFormalDescriptions(response, database, [table], table);
          const replacement = detail.tables.get(table);
          // Never stitch independent snapshots together. An explicitly partial
          // response requires an affirmative signal to claim completeness.
          if (detail.denied.has(table)) fail(table, "unavailable");
          else if (replacement) selected.set(table, candidate?.truncated && replacement.completeness !== "complete"
            ? { ...replacement, completeness: "partial", truncated: true } : replacement);
          else if (detail.conflicts.has(table) || batch.conflicts.has(table)) fail(table, "identity_conflict");
          else if (detail.malformed || batch.malformed) fail(table, "unavailable");
        }
      }
      evidences.push({ source: "dbx", database, databases: database ? [database] : undefined, tables: [...selected.values()],
        truncated: selected.size < group.length || [...selected.values()].some((table) => table.truncated) });
    }
    const evidence = mergeSchemaEvidence(evidences);
    if (!evidence.tables.length && failures.some(({ reason }) => reason === "unavailable")) {
      throw Object.assign(new Error("本次未能取得正式表结构描述。"), { code: "schema_description_unavailable" });
    }
    return failures.length ? { ...evidence, failures } : evidence;
  }

  private async getDescriptionResponse(name: string, args: Record<string, unknown>): Promise<unknown | undefined> {
    try {
      const value = await this.callSchemaTool(name, args);
      return schemaDescriptionDenied(value) ? undefined : value;
    } catch {
      this.abort.signal.throwIfAborted();
      return undefined;
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.connection = undefined;
    this.availableTools = undefined;
    await client?.close();
  }

  private selectQueryTool(): string {
    const configured = process.env.DBX_MCP_TOOL?.trim();
    if (configured) return configured;
    if (this.availableTools?.has("dbx_query_structured")) return "dbx_query_structured";
    if (this.availableTools?.has("dbx_execute_query")) return "dbx_execute_query";
    return process.env.DBX_MCP_COMMAND ? "dbx_query_structured" : "dbx_execute_query";
  }

  private async callSchemaTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const client = await this.connect();
    this.abort.signal.throwIfAborted();
    const toolArguments = withConnectionSelector(args);
    const result = await client.callTool({ name, arguments: toolArguments }, undefined, { signal: this.abort.signal });
    if (result.isError) throw new Error(textFromResult(result) || `DBX MCP ${name} failed`);
    const value = result.structuredContent;
    if (value !== undefined && value !== null && value !== "") return value;
    const text = textFromResult(result);
    if (!text) throw new Error(`DBX MCP ${name} returned an empty result`);
    return text;
  }

  private async callToolValue(name: string, args: Record<string, unknown>): Promise<unknown> {
    const client = await this.connect();
    this.abort.signal.throwIfAborted();
    const result = await client.callTool({ name, arguments: args }, undefined, { signal: this.abort.signal });
    if (result.isError) throw new Error(textFromResult(result) || `DBX MCP ${name} failed`);
    const value = result.structuredContent;
    if (value !== undefined && value !== null && value !== "") return value;
    const text = textFromResult(result);
    const parsed = parseJsonText(text);
    if (parsed !== undefined) return parsed;
    if (!text) throw new Error(`DBX MCP ${name} returned an empty result`);
    return text;
  }

  private connect(): Promise<Client> {
    this.abort.signal.throwIfAborted();
    if (this.connection) return this.connection;
    const connection = this.openClient();
    this.connection = connection;
    void connection.catch(() => {
      if (this.connection === connection) return this.close().catch(() => undefined);
    });
    return connection;
  }

  private async openClient(): Promise<Client> {
    const runtime = dbxRuntimeConfig(process.env, ["--import", "tsx", new URL("../scripts/fixture-mcp.ts", import.meta.url).pathname]);
    assertDbxServerFiles(runtime);
    const transport = new StdioClientTransport({
      command: runtime.command,
      args: runtime.args,
      env: dbxChildEnvironment(process.env, runtime),
    });
    const client = this.client = new Client({ name: "querymind-mvp", version: "0.1.0" }, { capabilities: {} });
    // DBX MCP currently requires the protocol negotiation fields in request
    // metadata in addition to the standard initialize parameters.
    const request = client.request.bind(client);
    client.request = ((input: unknown, resultSchema: unknown, options?: unknown) => {
      const requestValue = input as { params?: Record<string, unknown> };
      return request({
        ...(input as Record<string, unknown>),
        params: {
          ...(requestValue.params ?? {}),
          _meta: {
            ...(requestValue.params?._meta as Record<string, unknown> | undefined),
            "io.modelcontextprotocol/protocolVersion": "2025-06-18",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      } as never, resultSchema as never, options as never);
    }) as typeof client.request;
    await client.connect(transport);
    let availableTools: Set<string> | undefined;
    try {
      const listed = await client.listTools(undefined, { signal: this.abort.signal });
      availableTools = new Set(listed.tools.map((tool) => tool.name));
    } catch { /* Query tool selection has a fallback if discovery is unavailable. */ }
    if (this.client !== client) throw new Error("DBX MCP connection closed during initialization");
    this.availableTools = availableTools;
    return client;
  }
}

function querySelector({ executionId, requestId, database }: QueryExecution): Record<string, unknown> {
  return withConnectionSelector({
    execution_id: executionId, executionId, dbx_request_id: requestId, dbxRequestId: requestId, database,
  });
}

function resultHandle(value: Record<string, unknown>): string | undefined {
  return stringValue(value.resultHandle ?? value.result_handle ?? value.handle ?? value.resultId ?? value.result_id);
}

function verifyQueryReceipt(value: Record<string, unknown>, execution: QueryExecution, expectedHandle?: string): void {
  const requestId = stringValue(value.dbxRequestId ?? value.dbx_request_id);
  const executionId = stringValue(value.executionId ?? value.execution_id);
  const handle = resultHandle(value);
  if ((requestId && requestId !== execution.requestId) ||
      (executionId && execution.executionId && executionId !== execution.executionId) ||
      (handle && expectedHandle && handle !== expectedHandle)) {
    throw new Error("DBX MCP result receipt does not match this query");
  }
  if (!execution.executionId && executionId) {
    execution.executionId = executionId;
    execution.archive?.recordQuery(execution);
  }
}

function connectionSelector(): Record<string, string> {
  const result: Record<string, string> = {};
  if (process.env.DBX_CONNECTION_ID) result.connection_id = process.env.DBX_CONNECTION_ID;
  if (process.env.DBX_CONNECTION_NAME) result.connection_name = process.env.DBX_CONNECTION_NAME;
  return result;
}

function withConnectionSelector(args: Record<string, unknown>): Record<string, unknown> {
  const result = { ...args, ...connectionSelector() };
  if (result.database === undefined) result.database = effectiveQueryDatabase();
  for (const key of Object.keys(result)) if (result[key] === undefined) delete result[key];
  return result;
}

// DBX transport batch size only. It never limits the set the caller may read.
const schemaBatchSize = 20;

function catalogCoverage(response: unknown) {
  if (typeof response === "string") return coverage({ truncated: /^(?:\.\.\.|\[|warning).*truncated/im.test(response) });
  if (!response || typeof response !== "object") return {};
  const value = unwrapQueryResponse(response);
  return coverage(value);
}

function selectPage(evidence: SchemaEvidence, { offset = 0, limit }: SchemaSearchArgs) {
  if (!Number.isSafeInteger(offset) || offset < 0 || (limit != null && (!Number.isSafeInteger(limit) || limit < 1))) {
    throw new Error("Invalid schema range");
  }
  const total = evidence.tables.length;
  const tables = evidence.tables.slice(offset, limit == null ? undefined : offset + limit);
  const end = offset + tables.length;
  return { ...evidence, tables, total, offset, ...(end < total ? { nextOffset: end } : {}) };
}

function filterSchemaEvidence(evidence: SchemaEvidence, query: string, includeUnmatchedHints = false): SchemaEvidence {
  const terms = queryTerms(query);
  const scored = evidence.tables.map((table) => {
    const ranking = scoreTable(table, terms);
    return {
      ...table,
      matchScore: ranking.score,
      matchReasons: ranking.reasons,
      matchTermCount: ranking.matchedTerms,
    };
  });
  const matching = terms.length ? scored.filter((table) => (table.matchScore ?? 0) > 0) : scored;
  const candidates = includeUnmatchedHints && !matching.length ? scored : matching;
  const selected = candidates.sort((left, right) => (right.matchScore ?? 0) - (left.matchScore ?? 0));
  return { ...evidence, tables: selected };
}

function countOccurrences(value: string, term: string): number {
  if (!term) return 0;
  let count = 0;
  let offset = 0;
  while (true) {
    const index = value.indexOf(term, offset);
    if (index < 0) return count;
    count += 1;
    offset = index + term.length;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function scoreTable(table: SchemaEvidence["tables"][number], terms: string[]): { score: number; reasons: string[]; matchedTerms: number } {
  if (!terms.length) return { score: 0, reasons: [], matchedTerms: 0 };
  const tableName = table.name.toLowerCase();
  const tableComment = (table.comment ?? "").toLowerCase();
  let score = 0;
  let matchedTerms = 0;
  const reasons: string[] = [];
  for (const term of terms) {
    const tableNameMatches = countOccurrences(tableName, term);
    const tableCommentMatches = countOccurrences(tableComment, term);
    const columnNameMatches = table.columns.reduce((total, column) => total + countOccurrences(column.name.toLowerCase(), term), 0);
    const columnCommentMatches = table.columns.reduce((total, column) => total + countOccurrences((column.comment ?? "").toLowerCase(), term), 0);
    const keyMatches = (table.keys ?? []).reduce((total, key) => total + key.columns.reduce((count, column) => count + countOccurrences(column.toLowerCase(), term), 0), 0);
    if (tableNameMatches || tableCommentMatches || columnNameMatches || columnCommentMatches || keyMatches) matchedTerms++;
    score += tableNameMatches * 8 + tableCommentMatches * 4 + columnNameMatches * 5 + columnCommentMatches * 2 + keyMatches * 2;
    if (tableNameMatches) reasons.push(`${term} matches table name`);
    if (tableCommentMatches) reasons.push(`${term} matches table comment`);
    if (columnNameMatches) reasons.push(`${term} matches column name`);
    if (columnCommentMatches) reasons.push(`${term} matches column comment`);
    if (keyMatches) reasons.push(`${term} matches key`);
  }
  return { score, reasons, matchedTerms };
}

function parseTableDescriptors(value: unknown): Array<{ name: string; text: string }> {
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const tables = unwrapQueryResponse(record).tables;
    if (Array.isArray(tables)) {
      const names = tables.map((table) => {
        if (!table || typeof table !== "object") return "";
        const record = table as Record<string, unknown>;
        const name = typeof record.name === "string" ? record.name : typeof record.table === "string" ? record.table : "";
        const comment = typeof record.comment === "string" ? record.comment : typeof record.description === "string" ? record.description : "";
        return name ? { name, text: `${name} ${comment}` } : "";
      }).filter((item): item is { name: string; text: string } => Boolean(item));
      if (names.length) return deduplicateDescriptors(names);
    }
  }
  const text = typeof value === "string" ? value : textFromResult(value);
  const names = text.split(/\r?\n/).flatMap((line) => {
    const bullet = line.trim().match(/^-\s+([^\s(]+)(?:\s*\([^)]*\))?\s*(?:--\s*(.*))?$/);
    if (bullet) return [{ name: bullet[1], text: `${bullet[1]} ${bullet[2] ?? ""}` }];
    if (line.trim().startsWith("|") && line.trim().endsWith("|")) {
      const cells = line.trim().slice(1, -1).split("|").map((cell) => cell.trim());
      if (cells.length && cells[0] && !/^table$/i.test(cells[0]) && !/^[- ]+$/.test(cells[0])) return [{ name: cells[0], text: cells.join(" ") }];
    }
    return [];
  });
  return deduplicateDescriptors(names);
}

function chunk<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size));
  return chunks;
}

function rankTableDescriptors(names: Array<{ name: string; text: string }>, query: string): Array<{ name: string; text: string }> {
  const terms = queryTerms(query);
  const scored = names.map((item) => {
    const tableName = item.name.toLowerCase();
    const descriptor = item.text.toLowerCase();
    const score = terms.reduce((total, term) => total + countOccurrences(tableName, term) * 8 + countOccurrences(descriptor, term), 0);
    return { ...item, score };
  });
  const matching = terms.length ? scored.filter((item) => item.score > 0) : scored;
  return matching
    .sort((left, right) => right.score - left.score)
    .map(({ score: _score, ...item }) => item);
}

function deduplicateDescriptors(values: Array<{ name: string; text: string }>): Array<{ name: string; text: string }> {
  const seen = new Map<string, { name: string; text: string }>();
  for (const value of values) seen.set(value.name.toLowerCase(), value);
  return [...seen.values()];
}

function queryTerms(query: string): string[] {
  const terms: string[] = [];
  const normalized = query.trim().toLowerCase();
  if (/^[*%_?\s]*$/.test(normalized)) return [];
  for (const token of normalized.match(/[a-z][a-z0-9_$]*(?:[-_][a-z0-9_$]+)*/g) ?? []) {
    if (token.length >= 2) terms.push(token);
  }
  for (const chinese of normalized.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let index = 0; index < chinese.length - 1; index += 1) {
      const term = chinese.slice(index, index + 2);
      if (![...term].some((character) => QUERY_STOP_CHARACTERS.has(character))) terms.push(term);
    }
  }
  return terms.length ? [...new Set(terms)] : [normalized];
}

const QUERY_STOP_CHARACTERS = new Set(["的", "了", "吗", "呢", "和", "与", "按", "从", "到", "中", "请", "我", "你", "有", "是", "为", "各", "个", "这", "那"]);

function deduplicateTables(tables: SchemaEvidence["tables"]): SchemaEvidence["tables"] {
  const byName = new Map<string, SchemaEvidence["tables"][number]>();
  for (const table of tables) {
    const key = JSON.stringify([table.database, table.name]);
    const existing = byName.get(key);
    if (!existing || existing.columns.length < table.columns.length) byName.set(key, table);
  }
  return [...byName.values()];
}

function databaseCandidates(explicit?: string): string[] {
  const configured = explicit || process.env.DBX_DATABASES || process.env.DBX_DATABASE;
  if (!configured) return [];
  return [...new Set(configured.split(/[;,]/).map((value) => value.trim()).filter(Boolean))];
}

function extractQualifiedTableHints(tableHints?: string[]): Array<{ database: string; table: string }> {
  const configured = new Set(databaseCandidates());
  const hints: Array<{ database: string; table: string }> = [];
  for (const value of tableHints ?? []) {
    const { database, table } = parseTableRequest(value);
    if (database && configured.has(database)) hints.push({ database, table });
  }
  return [...new Map(hints.map((hint) => [JSON.stringify([hint.database, hint.table]), hint])).values()];
}

function parseTableRequest(value: string, defaultDatabase?: string): { database?: string; table: string } {
  const normalized = value.replace(/[`]/g, "").trim();
  const parts = normalized.split(".").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 2) {
    return { database: parts.at(-2), table: parts.at(-1)! };
  }
  return { database: defaultDatabase, table: normalized };
}

function selectFormalDescriptions(value: unknown, database: string | undefined, names: string[], fallbackTable?: string) {
  const tables = new Map<string, SchemaEvidence["tables"][number]>();
  const conflicts = new Set<string>();
  const denied = new Set<string>();
  const refusals: SchemaTableRefusal[] = [];
  let batch: SchemaEvidence | undefined;
  let malformed = false;
  try {
    batch = normalizeSchemaValue(value, fallbackTable, refusals);
  } catch (error) {
    if (error instanceof SchemaIdentityConflict) for (const name of names) conflicts.add(name);
    else malformed = true;
  }
  const wanted = new Set(names);
  let unscopedDenial = false;
  for (const refusal of refusals) {
    const candidates = new Set([...refusal.databases, batch?.database].filter((item) => item !== undefined));
    if (database !== undefined && candidates.size === 1 && !candidates.has(database)) continue;
    if (!refusal.table) unscopedDenial = true;
    else if (wanted.has(refusal.table)) denied.add(refusal.table);
  }
  const seen = new Set<string>();
  for (const candidate of batch?.tables ?? []) {
    const reported = parseSchemaObjectName(candidate.name);
    if (!reported || !wanted.has(reported.table)) continue;
    const { table } = reported;
    if (denied.has(table)) continue;
    const { database: reportedDatabase, ...definition } = candidate;
    const identities = new Set([reported.database, reportedDatabase, batch?.database, database].filter((item) => item !== undefined));
    if (conflicts.has(table) || seen.has(table) || identities.size > 1) {
      tables.delete(table);
      conflicts.add(table);
      continue;
    }
    seen.add(table);
    if (!candidate.columns.length) continue;
    // An unqualified request describes the connection default, even if DBX
    // names that database. It does not authorize a separately qualified table.
    tables.set(table, { ...definition, ...coverage(batch!, candidate), name: table, ...(database === undefined ? {} : { database }) });
  }
  if (unscopedDenial) for (const table of names) if (!tables.has(table)) denied.add(table);
  if (fallbackTable && batch?.tables.length && !seen.has(fallbackTable)) conflicts.add(fallbackTable);
  return { tables, conflicts, malformed, denied };
}

function withDatabase(evidence: SchemaEvidence, database?: string): SchemaEvidence {
  if (!database) return evidence;
  return {
    ...evidence,
    database,
    databases: [database],
    tables: evidence.tables.flatMap((table) => {
      const reported = parseTableRequest(table.name, table.database ?? evidence.database);
      return reported.database && reported.database !== database
        ? [] : [{ ...table, database }];
    }),
  };
}

function mergeSchemaEvidence(evidences: SchemaEvidence[]): SchemaEvidence {
  const tables = deduplicateTables(evidences.flatMap((evidence) => evidence.tables));
  const databases = [...new Set(evidences.flatMap((evidence) => evidence.databases ?? (evidence.database ? [evidence.database] : [])))];
  // A batch name would qualify every bare table in downstream consumers.
  const allTablesQualified = tables.every((table) => Boolean(parseTableRequest(table.name, table.database).database));
  const truncated = evidences.some((item) => item.truncated) || tables.some((item) => item.truncated);
  return {
    source: "dbx",
    truncated,
    completeness: truncated ? "partial" : (tables.length && tables.every((item) => item.completeness === "complete")) ? "complete" : "unknown",
    database: databases.length === 1 && allTablesQualified ? databases[0] : undefined,
    databases: databases.length ? databases : undefined,
    tables,
  };
}

function textFromResult(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content.filter((item): item is { type: string; text?: string } => Boolean(item && typeof item === "object" && "type" in item)).filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n");
}

export function normalizeResult(value: unknown): StructuredResult {
  const result = unwrapQueryResponse(value) as Partial<StructuredResult>;
  if (!Array.isArray(result.columns) || !Array.isArray(result.rows)) throw new Error("DBX MCP result lacks columns or rows");
  const normalizedColumnData = normalizeColumnData(result.columns);
  const record = result as Partial<StructuredResult> & Record<string, unknown>;
  const hasMore = record.hasMore === true || record.has_more === true;
  const truncated = record.truncated === true;
  const hasEndOfRows = record.hasMore === false || record.has_more === false;
  return {
    columns: normalizedColumnData.names,
    rows: result.rows.map((row) => normalizeRow(row, normalizedColumnData.names)),
    rowCount: typeof record.rowCount === "number" ? record.rowCount : typeof record.row_count === "number" ? record.row_count : result.rows.length,
    complete: !hasMore && !truncated && (record.complete === true || (record.complete === undefined && hasEndOfRows)),
    columnTypes: queryColumnTypes(record, normalizedColumnData.types),
    truncated,
    hasMore,
    executionId: typeof record.executionId === "string" ? record.executionId : typeof record.execution_id === "string" ? record.execution_id : undefined,
  };
}

function queryColumnTypes(record: Record<string, unknown>, descriptors: string[]): string[] | undefined {
  const value = record.columnTypes ?? record.column_types;
  return Array.isArray(value) ? value.map((type) => typeof type === "string" ? type : "") : descriptors.length ? descriptors : undefined;
}

function normalizeColumnData(value: unknown): { names: string[]; types: string[] } {
  if (!Array.isArray(value)) return { names: [], types: [] };
  const names: string[] = [];
  const types: string[] = [];
  for (const column of value) {
    if (typeof column === "string") {
      names.push(column);
      continue;
    }
    if (!column || typeof column !== "object") throw new Error("DBX MCP result contains an invalid column");
    const record = column as Record<string, unknown>;
    const name = stringValue(record.name ?? record.column ?? record.columnName);
    if (!name) throw new Error("DBX MCP result column lacks a name");
    names.push(name);
    const type = stringValue(record.logicalType ?? record.sourceType ?? record.dataType);
    if (type) types.push(type);
  }
  return { names, types: types.length === names.length ? types : [] };
}

function normalizeRow(row: unknown, columns: string[]): JsonValue[] {
  if (Array.isArray(row)) return row;
  if (!row || typeof row !== "object" || !columns.length || Object.keys(row).length !== columns.length ||
      new Set(columns).size !== columns.length || columns.some((name) => !Object.hasOwn(row, name))) {
    throw new Error("DBX MCP result row does not match declared columns");
  }
  return columns.map((name) => (row as Record<string, JsonValue>)[name]!);
}

function unwrapQueryResponse(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") throw new Error("DBX MCP result is invalid");
  const record = value as Record<string, unknown>;
  const body = record.result ?? record.data;
  const nested = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
  const response = { ...record, ...nested };
  const aliases = [
    ["state", "status"], ["rowCount", "row_count"], ["dbxRequestId", "dbx_request_id"],
    ["executionId", "execution_id"], ["resultHandle", "result_handle", "handle"],
    ["resultId", "result_id"], ["page", "pageIndex", "page_index"],
  ];
  for (const names of aliases) {
    const values = [record, nested].flatMap((entry) => names.map((name) => entry?.[name])).filter((item) => item != null);
    if (new Set(values).size > 1) throw new Error("DBX MCP result contains conflicting metadata");
  }
  if (record.complete === false || nested?.complete === false) response.complete = false;
  if (record.truncated === true || nested?.truncated === true) response.truncated = true;
  if (record.hasMore === true || record.has_more === true || nested?.hasMore === true || nested?.has_more === true) response.hasMore = true;
  return response;
}

function isRunningState(value: Record<string, unknown>): boolean {
  const state = stringValue(value.state ?? value.status)?.toLowerCase();
  return state === "running" || state === "queued" || state === "pending" || state === "submitted";
}

function isFailedState(value: Record<string, unknown>): boolean {
  const state = stringValue(value.state ?? value.status)?.toLowerCase();
  return state === "failed" || state === "error" || state === "cancelled" || state === "canceled" || state === "expired";
}

function terminalQueryState(value: Record<string, unknown>): boolean {
  const state = stringValue(value.state ?? value.status)?.toLowerCase();
  return state === "completed" || state === "failed" || state === "cancelled" || state === "canceled";
}

function hasStagedHandle(value: Record<string, unknown>): boolean {
  const mode = stringValue(value.resultMode ?? value.result_mode)?.toLowerCase();
  const handle = value.resultHandle ?? value.result_handle ?? value.handle ?? value.resultId ?? value.result_id;
  return Boolean(handle) || (mode === "staged" && !Array.isArray(value.rows));
}

function queryErrorMessage(value: Record<string, unknown>): string {
  const error = value.error;
  if (error && typeof error === "object") {
    const message = stringValue((error as Record<string, unknown>).message);
    if (message) return `DBX MCP query failed: ${message}`;
  }
  return `DBX MCP query failed: ${stringValue(value.message) ?? stringValue(value.code) ?? "unknown error"}`;
}

function parseJsonText(text: string): unknown | undefined {
  const value = text.trim();
  if (!value || (!value.startsWith("{") && !value.startsWith("["))) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function boundedNumber(value: unknown, fallback: number, minimum: number, maximum: number): number {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, number)) : fallback;
}

function normalizeResultFromText(text: string): StructuredResult {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (/^Query returned 0 rows\.$/i.test(text.trim())) return { columns: [], rows: [], rowCount: 0, complete: true };
  const tableLines = lines.filter((line) => line.startsWith("|") && line.endsWith("|"));
  if (tableLines.length < 2) throw new Error("DBX MCP returned an unstructured query result");
  const columns = parseMarkdownRow(tableLines[0]);
  const cells = tableLines.slice(2).map(parseMarkdownRow);
  const rows = cells.map((row) => row.map(parseCell));
  const stats = /^\((\d+) rows?, \d+ms\)$/i.exec(lines.at(-1) ?? "");
  const truncated = lines.some((line) => /^\.\.\. \(showing \d+ rows, result may be truncated\)$/i.test(line)) ||
    cells.some((row) => row.some((cell) => cell.endsWith("...") && Buffer.byteLength(cell) >= 200));
  const separators = parseMarkdownRow(tableLines[1]);
  const wellFormed = columns.length > 0 && separators.length === columns.length && separators.every((cell) => /^-{3,}$/.test(cell)) &&
    lines.length === tableLines.length + 1 && Number(stats?.[1]) === rows.length;
  return {
    columns,
    rows,
    rowCount: stats ? Number(stats[1]) : rows.length,
    complete: wellFormed && !truncated,
    truncated,
    hasMore: truncated,
  };
}

function parseCell(value: string): JsonValue {
  if (value.toUpperCase() === "NULL") return null;
  if (/^-?\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  if (value === "true" || value === "false") return value === "true";
  return value;
}
