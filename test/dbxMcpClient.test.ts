import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { DbxMcpClient, normalizeResult } from "../server/dbxMcpClient.ts";
import { validateResult } from "../server/resultValidator.ts";
import type { SchemaEvidence } from "../server/types.ts";
import type { QueryReceipt } from "../server/turnArchive.ts";

test("normalizes structured DBX column descriptors", () => {
  assert.deepEqual(normalizeResult({
    columns: [{ name: "amount", logicalType: "decimal", sourceType: "decimal(18,2)" }],
    rows: [["1.00"]],
    rowCount: 1,
    complete: true,
  }), {
    columns: ["amount"],
    columnTypes: ["decimal"],
    rows: [["1.00"]],
    rowCount: 1,
    complete: true,
    truncated: false,
    hasMore: false,
    executionId: undefined,
  });
});

test("does not infer completeness from a missing DBX flag", () => {
  const result = normalizeResult({ columns: ["x"], rows: [[1]] });
  assert.equal(result.complete, false);
  assert.equal(normalizeResult({ columns: ["x"], rows: [[1]], truncated: false }).complete, false);
});

test("normalizes DBX execute_query snake_case fields", () => {
  assert.deepEqual(normalizeResult({
    columns: ["value"],
    column_types: ["bigint"],
    rows: [["1"]],
    has_more: false,
    truncated: false,
  }), {
    columns: ["value"],
    columnTypes: ["bigint"],
    rows: [["1"]],
    rowCount: 1,
    complete: true,
    truncated: false,
    hasMore: false,
    executionId: undefined,
  });
});

test("does not return unrelated schema candidates", async () => {
  const client = new DbxMcpClient();
  try {
    const evidence = await client.schemaSearch({ query: "users", tableHints: ["users"] });
    assert.deepEqual(evidence.tables, []);
  } finally {
    await client.close();
  }
});

test("database catalog preserves the authorized names and only sends the configured connection selector", async (t) => {
  const previous = { DBX_DATABASE: process.env.DBX_DATABASE, DBX_DATABASES: process.env.DBX_DATABASES,
    DBX_CONNECTION_ID: process.env.DBX_CONNECTION_ID, DBX_CONNECTION_NAME: process.env.DBX_CONNECTION_NAME };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.DBX_DATABASE = "fixture_default";
  process.env.DBX_DATABASES = "fixture_default,fixture_other";
  process.env.DBX_CONNECTION_ID = "fixture_selector";
  delete process.env.DBX_CONNECTION_NAME;
  const databases = ["fixture_other", "unrelated", "fixture_default", "fixture_other"];
  const calls = mockToolText(t, () => JSON.stringify({ databases, note: "ignore this field" }), "dbx_list_databases");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  assert.equal(calls.mock.callCount(), 0);
  assert.deepEqual(await client.schemaDatabases(), { databases: ["fixture_other", "fixture_default", "fixture_other"], completeness: "unknown" });
  delete process.env.DBX_CONNECTION_ID;
  process.env.DBX_CONNECTION_NAME = "fixture_name";
  assert.deepEqual(await client.schemaDatabases(), { databases: ["fixture_other", "fixture_default", "fixture_other"], completeness: "unknown" });
  assert.deepEqual(calls.mock.calls.map(({ arguments: [request] }) => request), [
    { name: "dbx_list_databases", arguments: { connection_id: "fixture_selector" } },
    { name: "dbx_list_databases", arguments: { connection_name: "fixture_name" } },
  ]);
});

test("database catalog filters DBX results to the configured database allowlist", async (t) => {
  const previous = { DBX_DATABASE: process.env.DBX_DATABASE, DBX_DATABASES: process.env.DBX_DATABASES,
    DBX_CONNECTION_ID: process.env.DBX_CONNECTION_ID, DBX_CONNECTION_NAME: process.env.DBX_CONNECTION_NAME };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.DBX_DATABASE = "fixture_default";
  process.env.DBX_DATABASES = "fixture_default,fixture_trade";
  process.env.DBX_CONNECTION_ID = "fixture_selector";
  delete process.env.DBX_CONNECTION_NAME;
  mockToolText(t, () => JSON.stringify({ databases: ["fixture_trade", "information_schema", "fixture_default"] }), "dbx_list_databases");
  const client = new DbxMcpClient();
  t.after(() => client.close());

  assert.deepEqual(await client.schemaDatabases(), { databases: ["fixture_trade", "fixture_default"], completeness: "unknown" });
});

test("schema search rejects a database outside the configured allowlist before DBX", async (t) => {
  const previous = { DBX_DATABASE: process.env.DBX_DATABASE, DBX_DATABASES: process.env.DBX_DATABASES };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.DBX_DATABASE = "fixture_default";
  process.env.DBX_DATABASES = "fixture_default,fixture_trade";
  const calls = mockToolText(t, () => assert.fail("An unauthorized database must not reach DBX."));
  const client = new DbxMcpClient();
  t.after(() => client.close());

  await assert.rejects(
    client.schemaSearch({ query: "facts", database: "fixture_forbidden", tableHints: ["facts"] }),
    (error: Error & { code?: string }) => error.code === "dbx_database_scope" && /fixture_forbidden/.test(error.message),
  );
  assert.equal(calls.mock.callCount(), 0);
});

test("schema describe rejects a database outside the configured allowlist before DBX", async (t) => {
  const previous = { DBX_DATABASE: process.env.DBX_DATABASE, DBX_DATABASES: process.env.DBX_DATABASES };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.DBX_DATABASE = "fixture_default";
  process.env.DBX_DATABASES = "fixture_default,fixture_trade";
  const calls = mockToolText(t, () => assert.fail("An unauthorized database must not reach DBX."));
  const client = new DbxMcpClient();
  t.after(() => client.close());

  await assert.rejects(
    client.schemaDescribe({ tables: ["fixture_forbidden.facts"] }),
    (error: Error & { code?: string }) => error.code === "dbx_database_scope" && /fixture_forbidden/.test(error.message),
  );
  assert.equal(calls.mock.callCount(), 0);
});

test("SQL rejects a database outside the configured allowlist before DBX", async (t) => {
  const previous = { DBX_DATABASE: process.env.DBX_DATABASE, DBX_DATABASES: process.env.DBX_DATABASES };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.DBX_DATABASE = "fixture_default";
  process.env.DBX_DATABASES = "fixture_default,fixture_trade";
  const calls = mockToolText(t, () => assert.fail("An unauthorized database must not reach DBX."));
  const client = new DbxMcpClient();
  t.after(() => client.close());

  await assert.rejects(
    client.executeSql({ sql: "SELECT 1 FROM `fixture_forbidden`.`facts`", database: "fixture_forbidden" }, {
      source: "dbx", tables: [{ database: "fixture_forbidden", name: "facts", columns: [] }],
    }),
    (error: Error & { code?: string }) => error.code === "dbx_database_scope" && /fixture_forbidden/.test(error.message),
  );
  assert.equal(calls.mock.callCount(), 0);
});

test("database catalog checks DBX discovery before issuing any catalog or SQL calls", async (t) => {
  const calls = mockToolText(t, () => assert.fail("An unadvertised catalog must not be called"));
  const client = new DbxMcpClient();
  t.after(() => client.close());
  assert.deepEqual(await client.schemaDatabases(), { unavailable: "unsupported" });
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(await client.cancel(), true);
  await assert.rejects(client.schemaDatabases(), { name: "AbortError" });
  assert.equal(calls.mock.callCount(), 0);
});

test("database catalog separates empty, partial, malformed and unavailable replies", async (t) => {
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({
    tools: [{ name: "dbx_list_databases", inputSchema: { type: "object" as const } }],
  }));
  const opaque = "fixture DBX private failure details";
  const replies = [
    { content: [], structuredContent: { databases: [], complete: true } },
    { content: [], structuredContent: { databases: ["visible"], complete: false, extra: opaque } },
    { content: [], structuredContent: { databases: ["visible", { name: opaque }] } },
    { content: [], structuredContent: { databases: ["visible", "   "] } },
    { content: [], structuredContent: { databases: [opaque], ok: false } },
    { content: [], structuredContent: { result: { databases: [opaque] } } },
    { content: [], structuredContent: { databases: [opaque], ok: false, result: { ok: true, databases: [opaque] } } },
    { content: [], structuredContent: { databases: [opaque], state: "completed", status: "denied" } },
    { content: [{ type: "text", text: opaque }] },
    { isError: true, content: [{ type: "text", text: opaque }] },
    new Error(opaque),
  ];
  const calls = t.mock.method(Client.prototype, "callTool", async (_request: ToolRequest, _options: unknown, transportOptions: { signal?: AbortSignal }) => {
    assert.ok(transportOptions.signal);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  assert.deepEqual(await client.schemaDatabases(), { databases: [], completeness: "complete" });
  assert.deepEqual(await client.schemaDatabases(), { databases: ["visible"], completeness: "partial" });
  for (let count = 0; count < 9; count++) assert.deepEqual(await client.schemaDatabases(), { unavailable: "failed" });
  assert.equal(calls.mock.callCount(), 11);
});

type ToolRequest = Parameters<Client["callTool"]>[0];

function mockToolText(t: TestContext, respond: (request: ToolRequest) => string, tool = "dbx_execute_query") {
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({
    tools: [{ name: tool, inputSchema: { type: "object" as const } }],
  }));
  return t.mock.method(Client.prototype, "callTool", async (request: ToolRequest) => ({
    content: [{ type: "text" as const, text: respond(request) }],
  }));
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

test("empty schema selectors retain the configured search set and the actual description database", async (t) => {
  const { DBX_DATABASE, DBX_DATABASES } = process.env;
  t.after(() => {
    for (const [key, value] of Object.entries({ DBX_DATABASE, DBX_DATABASES })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const calls = mockToolText(t, ({ name }) => name === "dbx_list_tables"
    ? "- facts (BASE TABLE)" : "## facts\n- id BIGINT NOT NULL");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  process.env.DBX_DATABASE = "db_a";
  process.env.DBX_DATABASES = "db_a,db_b";
  for (const database of ["", undefined]) {
    const described = await client.schemaDescribe({ tables: ["facts"], database });
    assert.equal(described.tables[0]?.database, "db_a");
    const result = await client.schemaSearch({ query: "facts", catalogOnly: true, database });
    assert.deepEqual(result.tables.map((table) => table.database), ["db_a", "db_b"]);
  }
  delete process.env.DBX_DATABASE;
  const unnamed = await client.schemaDescribe({ tables: ["facts"], database: "" });
  assert.equal(unnamed.tables[0]?.database, undefined);
  assert.deepEqual(calls.mock.calls.map(({ arguments: [request] }) => request.arguments?.database),
    ["db_a", "db_a", "db_b", "db_a", "db_a", "db_b", undefined]);
});

test("staged pages use the database selected for execution, including an empty configured default", async (t) => {
  const original = process.env.DBX_DATABASE;
  t.after(() => {
    if (original === undefined) delete process.env.DBX_DATABASE;
    else process.env.DBX_DATABASE = original;
  });
  const calls = mockToolText(t, ({ name }) => name === "dbx_query_structured"
    ? '{"resultHandle":"page","columns":["id"]}'
    : '{"columns":["id"],"rows":[[1]],"hasMore":false,"complete":true}', "dbx_query_structured");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  for (const database of ["db_a", ""]) {
    process.env.DBX_DATABASE = database;
    await client.executeSql({ sql: "SELECT id FROM facts", database: "db_b" }, {
      ...evidence, database: database || "db_b",
    });
  }
  assert.deepEqual(calls.mock.calls.map(({ arguments: [request] }) => request.arguments?.database),
    ["db_a", "db_a", "db_b", "db_b"]);
});

test("a conflicting database argument explains missing unqualified physical sources before DBX is called", async (t) => {
  const original = { DBX_DATABASE: process.env.DBX_DATABASE, DBX_DATABASES: process.env.DBX_DATABASES };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.DBX_DATABASE = " db_a ";
  process.env.DBX_DATABASES = "db_a,db_b";
  const calls = mockToolText(t, () => assert.fail("A rejected query must not reach DBX."));
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const second: SchemaEvidence = { source: "dbx", tables: [{ name: "facts", database: "db_b", columns: [{ name: "id" }] }] };
  for (const sql of [
    "SELECT id FROM facts",
    "WITH selected AS (SELECT f.id FROM facts AS f) SELECT a.id FROM selected AS a",
    "SELECT t.id FROM (SELECT id FROM facts) AS t",
    "TABLE facts",
  ]) {
    await assert.rejects(client.executeSql({ sql, database: " db_b " }, second), (error: Error & { code: string }) => {
      assert.equal(error.code, "schema_describe_required");
      assert.match(error.message, /缺少本轮表结构描述 db_a\.facts/);
      assert.match(error.message, /execute_sql\.database 参数 "db_b".*DBX_DATABASE.*"db_a"/);
      assert.match(error.message, /`库名`\.`表名`/);
      assert.doesNotMatch(error.message, /db_a\.(?:selected|f|a|t)(?!\w)/);
      return true;
    });
  }
  for (const { sql, database } of [
    { sql: "SELECT id FROM db_a.facts", database: "db_b" },
    { sql: "SELECT id FROM facts", database: " db_a " },
    { sql: "SELECT id FROM facts", database: " " },
  ]) {
    await assert.rejects(client.executeSql({ sql, database }, second), (error: Error & { code: string }) => {
      assert.equal(error.code, "schema_describe_required");
      assert.match(error.message, /db_a\.facts/);
      assert.doesNotMatch(error.message, /execute_sql\.database/);
      return true;
    });
  }
  await assert.rejects(client.executeSql({
    sql: "SELECT f.id FROM facts AS f JOIN db_b.unlisted AS u ON f.id = u.id", database: "db_b",
  }, { source: "dbx", tables: [{ name: "facts", database: "db_a", columns: [{ name: "id" }] }] }),
  (error: Error & { code: string }) => {
    assert.equal(error.code, "schema_describe_required");
    assert.match(error.message, /db_b\.unlisted/);
    assert.doesNotMatch(error.message, /execute_sql\.database/);
    return true;
  });
  assert.equal(calls.mock.callCount(), 0);
});

test("actual execution reports the effective database for same-named tables without changing qualified SQL or parameters", async (t) => {
  const original = { DBX_DATABASE: process.env.DBX_DATABASE, DBX_DATABASES: process.env.DBX_DATABASES };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.DBX_DATABASE = " db_a ";
  process.env.DBX_DATABASES = "db_a,db_b";
  const unqualified = "SELECT id FROM facts";
  const qualified = "WITH facts AS (SELECT id FROM `db_b`.`facts` WHERE id > ?) SELECT f.id FROM facts AS f";
  const parameters = [{ type: "int", value: 0 }];
  const firstDb = new DatabaseSync(":memory:"), secondDb = new DatabaseSync(":memory:");
  t.after(() => { firstDb.close(); secondDb.close(); });
  firstDb.exec("CREATE TABLE facts (id INTEGER); INSERT INTO facts VALUES (11)");
  secondDb.exec("CREATE TABLE facts (id INTEGER); INSERT INTO facts VALUES (22)");
  for (const database of [firstDb, secondDb]) {
    database.exec("ATTACH DATABASE ':memory:' AS db_b; CREATE TABLE db_b.facts (id INTEGER); INSERT INTO db_b.facts VALUES (22)");
  }
  const calls = mockToolText(t, ({ arguments: args }) => {
    const database = args?.database === "db_a" ? firstDb : secondDb;
    const values = (args?.parameters as { value: number }[] | undefined ?? []).map(({ value }) => value);
    const rows = database.prepare(String(args?.sql)).all(...values).map(({ id }) => [id]);
    return JSON.stringify({ columns: ["id"], rows, rowCount: rows.length, complete: true });
  }, "dbx_query_structured");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const matching: SchemaEvidence = { source: "dbx", tables: ["db_a", "db_b"].map((database) => ({
    name: "facts", database, columns: [{ name: "id" }],
  })) };
  const defaultResult = await client.executeSql({ sql: unqualified, database: "db_b" }, matching);
  assert.equal(defaultResult.defaultDatabase, "db_a");
  assert.deepEqual(defaultResult.rows, [[11]]);
  const explicitResult = await client.executeSql({ sql: qualified, database: "db_b", parameters }, matching);
  assert.equal(explicitResult.defaultDatabase, "db_a");
  assert.deepEqual(explicitResult.rows, [[22]]);
  delete process.env.DBX_DATABASE;
  const suppliedResult = await client.executeSql({ sql: unqualified, database: " db_b " }, matching);
  assert.equal(suppliedResult.defaultDatabase, "db_b");
  assert.deepEqual(suppliedResult.rows, [[22]]);
  const unknownDefault = await client.executeSql({ sql: qualified, parameters }, matching);
  assert.equal(Object.hasOwn(unknownDefault, "defaultDatabase"), false);
  assert.deepEqual(calls.mock.calls.map(({ arguments: [request] }) => [request.arguments?.sql, request.arguments?.database, request.arguments?.parameters]), [
    [unqualified, "db_a", undefined], [qualified, "db_a", parameters],
    [unqualified, "db_b", undefined], [qualified, undefined, parameters],
  ]);
});

function mockStagedResult(t: TestContext, metadata: Record<string, unknown>, pages: Record<string, unknown>[]) {
  mockToolText(t, ({ name, arguments: args }) => {
    if (name === "dbx_query_structured") return JSON.stringify({ resultHandle: "fixture-result", ...metadata });
    assert.equal(name, "dbx_read_result_page");
    const page = Number(args?.page);
    assert.ok(Number.isInteger(page) && page >= 0 && page < pages.length);
    assert.equal(args?.cursor, page === 0 ? undefined : pages[page - 1]?.nextCursor);
    return JSON.stringify({ page, ...pages[page] });
  }, "dbx_query_structured");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  return client;
}

const stagedSql = "SELECT label, COUNT(*) AS amount FROM facts GROUP BY label";
const stagedColumns = ["label", "amount"];
const evidence: SchemaEvidence = {
  source: "dbx",
  tables: [{ name: "facts", columns: ["id", "label", "amount", "count"].map((name) => ({ name })) }],
};

test("object rows follow declared column names in both inline and staged results", async (t) => {
  const row = { amount: 7, label: "a" };
  const inline = normalizeResult({ columns: stagedColumns, rows: [row], complete: true });
  assert.deepEqual(inline.rows, [["a", 7]]);
  const staged = mockStagedResult(t, { columns: stagedColumns, rowCount: 2 }, [
    { rows: [row], rowCount: 1, hasMore: true, nextCursor: "p2" },
    { rows: [{ amount: null, label: "b" }], rowCount: 1, complete: true },
  ]);
  const result = await staged.executeSql({ sql: stagedSql }, evidence);
  assert.equal(result.rowCount, 2);
  assert.deepEqual(result.rows, [["a", 7], ["b", null]]);
});

test("object rows cannot silently add, drop, duplicate or replace columns", () => {
  const row = { amount: 7, label: "a" };
  for (const columns of [[], ["amount"], ["label", "absent"], ["label", "label"], ["label", "toString"]]) {
    assert.throws(() => normalizeResult({ columns, rows: [row], complete: true }), /column/i);
  }
  assert.throws(() => normalizeResult({ columns: stagedColumns, rows: [{ label: "a" }], complete: true }), /column/i);
});

test("a page count cannot conceal a missing row from the result handle", async (t) => {
  const staged = mockStagedResult(t, { columns: stagedColumns, rowCount: 2 }, [
    { rows: [["a", 1]], row_count: 1, complete: true },
  ]);
  const result = await staged.executeSql({ sql: stagedSql }, evidence);
  assert.equal(result.rowCount, 2);
  assert.equal(validateResult(result).ok, false);
});

test("staged pages inherit columns and derive row count only when it is absent", async (t) => {
  const client = mockStagedResult(t, {}, [
    { columns: [{ name: "label" }, { name: "amount" }], rows: [["a", 2]], hasMore: true, nextCursor: "next-page" },
    { rows: [["b", 3]], complete: true },
  ]);
  const result = await client.executeSql({ sql: stagedSql }, evidence);
  assert.deepEqual(result.columns, stagedColumns);
  assert.deepEqual(result.rows, [["a", 2], ["b", 3]]);
  assert.equal(result.rowCount, 2);
  assert.equal(validateResult(result).ok, true);
});

for (const [reason, changed] of [
  ["rename", ["label", "other"]],
  ["reorder", ["amount", "label"]],
  ["different column count", ["label"]],
] as const) {
  test("staged pages reject a " + reason + " in explicitly supplied columns", async (t) => {
    const client = mockStagedResult(t, { columns: stagedColumns }, [
      { columns: [{ name: "label" }, { name: "amount" }], rows: [["a", 2]], hasMore: true, nextCursor: "next-page" },
      { columns: changed, rows: [[3, "b"]], complete: true },
    ]);
    await assert.rejects(client.executeSql({ sql: stagedSql }, evidence), /result page columns mismatch/);
  });
}

for (const [where, metadata, pageCount] of [
  ["handle", { rowCount: 0 }, {}],
  ["page", {}, { row_count: 0 }],
] as const) {
  test("staged result preserves an explicit zero row count from the " + where + " for validation", async (t) => {
    const client = mockStagedResult(t, { columns: stagedColumns, ...metadata }, [
      { ...pageCount, rows: [["a", 2]], complete: true },
    ]);
    const result = await client.executeSql({ sql: stagedSql }, evidence);
    assert.equal(result.rowCount, 0);
    const validation = validateResult(result);
    assert.equal(validation.ok, false);
    assert.ok(validation.checks.some(({ name, status }) => name === "row_count" && status === "failed"));
  });
}

test("staged result accepts explicitly complete empty data", async (t) => {
  const client = mockStagedResult(t, { columns: stagedColumns, rowCount: 0 }, [
    { rows: [], complete: true },
  ]);
  const result = await client.executeSql({ sql: stagedSql }, evidence);
  assert.equal(result.rowCount, 0);
  assert.equal(validateResult(result).ok, true);
});

for (const [reason, firstPage, lastPage] of [
  ["missing final completeness", {}, {}],
  ["earlier truncation", { truncated: true }, { complete: true }],
] as const) {
  test("staged result cannot pass validation with " + reason, async (t) => {
    const client = mockStagedResult(t, { columns: stagedColumns, rowCount: 2 }, [
      { ...firstPage, rows: [["a", 2]], hasMore: true, complete: true, nextCursor: "next-page" },
      { ...lastPage, rows: [["b", 3]] },
    ]);
    const result = await client.executeSql({ sql: stagedSql }, evidence);
    const validation = validateResult(result);
    assert.equal(validation.ok, false);
    assert.ok(validation.checks.some(({ name, status }) => name === "completeness" && status === "failed"));
  });
}

test("parallel schema requests share a completed handshake", async (t) => {
  let releaseHandshake!: () => void;
  const handshake = new Promise<void>((resolve) => { releaseHandshake = resolve; });
  const connect = t.mock.method(Client.prototype, "connect", () => handshake);
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  const callTool = t.mock.method(Client.prototype, "callTool", async () => ({
    content: [{ type: "text" as const, text: "## facts\n- id BIGINT NOT NULL" }],
  }));
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const operations = [client.schemaSearch({ query: "facts", tableHints: ["facts"] }), client.schemaDescribe({ tables: ["facts"] })];
  try {
    await Promise.resolve();
    assert.equal(connect.mock.callCount(), 1);
    assert.equal(callTool.mock.callCount(), 0);
  } finally {
    releaseHandshake();
  }
  const results = await Promise.all(operations);
  assert.equal(callTool.mock.callCount(), 2);
  assert.deepEqual(results.map(({ tables }) => tables.map(({ name }) => name)), [["facts"], ["facts"]]);
});

test("cross-database candidates run in batches of three and merge in request order", { timeout: 5_000 }, async (t) => {
  const databases = ["db_a", "db_b", "db_c", "db_d", "db_e"];
  const releases = new Map(databases.map((database) => [database, gate()]));
  const firstStarted = gate();
  const laterStarted = gate();
  const firstTwoReturned = gate();
  const started: string[] = [];
  const returned: string[] = [];
  const perDatabase = new Map<string, string[]>();
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  t.mock.method(Client.prototype, "callTool", async ({ name, arguments: args }: ToolRequest) => {
    const database = String(args?.database);
    const previous = perDatabase.get(database) ?? [];
    perDatabase.set(database, [...previous, name]);
    if (name === "dbx_list_tables") {
      return { content: [{ type: "text" as const, text: "- facts (BASE TABLE)" }] };
    }
    assert.deepEqual(args?.tables, ["facts"]);
    started.push(database);
    if (started.length === 3) firstStarted.release();
    if (started.length === 5) laterStarted.release();
    await releases.get(database)!.wait;
    returned.push(database);
    if (returned.length === 2) firstTwoReturned.release();
    return { content: [{ type: "text" as const, text: `## facts\n- ${database}_id BIGINT NOT NULL` }] };
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const result = client.schemaSearch({ query: "facts", database: databases.join(",") });
  await firstStarted.wait;
  assert.deepEqual(started, databases.slice(0, 3));
  releases.get("db_c")!.release();
  releases.get("db_b")!.release();
  await firstTwoReturned.wait;
  assert.deepEqual(started, databases.slice(0, 3));
  releases.get("db_a")!.release();
  await laterStarted.wait;
  releases.get("db_e")!.release();
  releases.get("db_d")!.release();
  const evidence = await result;
  assert.deepEqual(returned, ["db_c", "db_b", "db_a", "db_e", "db_d"]);
  assert.deepEqual(evidence.databases, databases);
  assert.deepEqual(evidence.tables.map((table) => [table.database, table.name, table.columns[0]?.name]),
    databases.map((database) => [database, "facts", `${database}_id`]));
  for (const database of databases) {
    assert.deepEqual(perDatabase.get(database), ["dbx_list_tables", "dbx_get_schema_context"]);
  }
});

test("a qualified search waits for its batch, throws its first ordered error and skips later batches", { timeout: 5_000 }, async (t) => {
  const configured = process.env.DBX_DATABASES;
  process.env.DBX_DATABASES = "db_a,db_b,db_c,db_d";
  t.after(() => {
    if (configured === undefined) delete process.env.DBX_DATABASES;
    else process.env.DBX_DATABASES = configured;
  });
  const first = gate();
  const third = gate();
  const started = gate();
  let fail = true;
  const requests: Array<[string, unknown]> = [];
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  t.mock.method(Client.prototype, "callTool", async ({ name, arguments: args }: ToolRequest) => {
    assert.equal(name, "dbx_get_schema_context");
    const database = String(args?.database);
    requests.push([database, args?.tables]);
    if (requests.length === 3) started.release();
    if (fail) {
      if (database === "db_b") {
        await first.wait;
        throw new Error("first requested database failed");
      }
      if (database === "db_a") throw new Error("second requested database failed");
      if (database === "db_c") await third.wait;
    }
    const table = (args?.tables as string[])[0];
    return { content: [{ type: "text" as const, text: `## ${table}\n- id BIGINT NOT NULL` }] };
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const search = { query: "facts summary", tableHints: ["db_b.facts", "db_a.summary", "db_c.facts", "db_d.facts"] };
  const result = client.schemaSearch(search);
  let finished = false;
  void result.catch(() => { finished = true; });
  await started.wait;
  first.release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  third.release();
  await assert.rejects(result, /first requested database failed/);
  assert.deepEqual(requests, [
    ["db_b", ["facts"]], ["db_a", ["summary"]], ["db_c", ["facts"]],
  ]);

  fail = false;
  const retried = await client.schemaSearch(search);
  assert.deepEqual(retried.databases, ["db_b", "db_a", "db_c", "db_d"]);
  assert.deepEqual(requests.slice(3), [
    ["db_b", ["facts"]], ["db_a", ["summary"]], ["db_c", ["facts"]], ["db_d", ["facts"]],
  ]);
});

test("catalog discovery ranks names and comments without loading every candidate's columns", async (t) => {
  const callTool = mockToolText(t, () => "- facts (BASE TABLE) -- numeric records\n- other (BASE TABLE)");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const result = await client.schemaSearch({ database: "fixture", query: "numeric records", catalogOnly: true });
  assert.deepEqual(result.tables.map(({ database, name, comment, columns }) => ({ database, name, comment, columns })),
    [{ database: "fixture", name: "facts", comment: "numeric records", columns: [] }]);
  const hinted = await client.schemaSearch({ database: "fixture", query: "numeric records", tableHints: ["other"], catalogOnly: true });
  assert.deepEqual(hinted.tables.map(({ name }) => name), ["other"]);
  const missing = await client.schemaSearch({ database: "fixture", query: "unrelated", catalogOnly: true });
  assert.equal(missing.tables.length, 0);
  assert.deepEqual(callTool.mock.calls.map(({ arguments: [request] }) => request.name), Array(3).fill("dbx_list_tables"));
});

test("lookup counts matched terms without assigning business meaning to table names", async (t) => {
  const call = mockToolText(t, ({ name }) => name === "dbx_list_tables"
    ? "- sample_history (BASE TABLE) -- sample sample sample\n- entries (BASE TABLE) -- sample value"
    : "## sample_history\n- sample_value BIGINT NOT NULL -- value value\n## entries\n- id BIGINT NOT NULL");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const args = { database: "fixture", query: "sample value sample" };
  const catalog = await client.schemaSearch({ ...args, catalogOnly: true });
  assert.deepEqual(catalog.tables.map(({ name, matchTermCount, matchScore }) => ({ name, matchTermCount, matchScore })), [
    { name: "sample_history", matchTermCount: 1, matchScore: 20 },
    { name: "entries", matchTermCount: 2, matchScore: 8 },
  ]);
  const detailed = await client.schemaSearch(args);
  assert.deepEqual(detailed.tables.map(({ name, matchTermCount, matchScore }) => ({ name, matchTermCount, matchScore })), [
    { name: "sample_history", matchTermCount: 2, matchScore: 34 },
    { name: "entries", matchTermCount: 2, matchScore: 8 },
  ]);
  assert.equal(call.mock.callCount(), 3);
});

test("search requests only ranked candidate schema when the catalog yields a match", async (t) => {
  const callTool = mockToolText(t, ({ name, arguments: args }) => {
    if (name === "dbx_list_tables") return "- facts (BASE TABLE) -- numeric records\n- other (BASE TABLE)";
    assert.deepEqual(args?.tables, ["facts"]);
    return "## facts\n- id BIGINT NOT NULL";
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const result = await client.schemaSearch({ query: "numeric records", database: "fixture" });
  assert.deepEqual(result.tables.map(({ name, comment }) => ({ name, comment })), [{ name: "facts", comment: "numeric records" }]);
  assert.deepEqual(callTool.mock.calls.map(({ arguments: [request] }) => request.name), ["dbx_list_tables", "dbx_get_schema_context"]);
});

test("search falls back to general schema when no candidate description is available", async (t) => {
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  const callTool = t.mock.method(Client.prototype, "callTool", async ({ name, arguments: args }: ToolRequest) => {
    if (name === "dbx_list_tables") return { content: [{ type: "text" as const, text: "- facts (BASE TABLE)" }] };
    if (args?.tables) return { content: [], structuredContent: { tables: [] } };
    return { content: [{ type: "text" as const, text: "## facts\n- id BIGINT NOT NULL\n## archive\n- id BIGINT NOT NULL" }] };
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  assert.deepEqual((await client.schemaSearch({ query: "archive", database: "fixture" })).tables.map(({ name }) => name), ["archive"]);
  assert.deepEqual((await client.schemaSearch({ query: "facts", database: "fixture" })).tables.map(({ name }) => name), ["facts"]);
  assert.deepEqual(callTool.mock.calls.map(({ arguments: [request] }) => [request.name, request.arguments?.tables]), [
    ["dbx_list_tables", undefined], ["dbx_get_schema_context", undefined],
    ["dbx_list_tables", undefined], ["dbx_get_schema_context", ["facts"]], ["dbx_get_schema_context", undefined],
  ]);
});

test("failed catalog and candidate requests propagate without an unrelated schema request", async (t) => {
  let catalogFails = true;
  const callTool = mockToolText(t, ({ name }) => {
    if (name === "dbx_list_tables") {
      if (catalogFails) throw new Error("catalog unavailable");
      return "- facts (BASE TABLE)";
    }
    throw new Error("candidate unavailable");
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  await assert.rejects(client.schemaSearch({ query: "facts", database: "fixture" }), /catalog unavailable/);
  catalogFails = false;
  await assert.rejects(client.schemaSearch({ query: "facts", database: "fixture" }), /candidate unavailable/);
  assert.deepEqual(callTool.mock.calls.map(({ arguments: [request] }) => [request.name, request.arguments?.tables]), [
    ["dbx_list_tables", undefined], ["dbx_list_tables", undefined], ["dbx_get_schema_context", ["facts"]],
  ]);
  await assert.rejects(client.schemaSearch({ query: "archive", database: "fixture" }), /candidate unavailable/);
  assert.partialDeepStrictEqual(callTool.mock.calls.at(-1)?.arguments[0], { name: "dbx_get_schema_context", arguments: { database: "fixture" } });
});

test("groups and deduplicates table descriptions by database", async (t) => {
  const description = [
    "| Column | Type | Nullable | Default | Comment |",
    "|---|---|---|---|---|",
    "| id (PK) | BIGINT | NO | | key \\| index |",
  ].join("\n");
  const callTool = mockToolText(t, ({ name, arguments: args }) => {
    if (name === "dbx_describe_table") return description;
    assert.equal(name, "dbx_get_schema_context");
    return args?.database === "db_a"
      ? ["## facts", "Type: BASE TABLE", description].join("\n")
      : "## other\n- id BIGINT NOT NULL";
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const evidence = await client.schemaDescribe({ database: "db_a", tables: ["facts", "db_a.facts", "db_b.facts"] });
  const requests = callTool.mock.calls.map(({ arguments: [request] }) => request);
  assert.equal(requests.length, 3);
  assert.partialDeepStrictEqual(requests, [
    { name: "dbx_get_schema_context", arguments: { database: "db_a", tables: ["facts"], max_tables: 1 } },
    { name: "dbx_get_schema_context", arguments: { database: "db_b", tables: ["facts"], max_tables: 1 } },
    { name: "dbx_describe_table", arguments: { database: "db_b", table: "facts" } },
  ]);
  assert.deepEqual(evidence.databases, ["db_a", "db_b"]);
  assert.deepEqual(evidence.tables, ["db_a", "db_b"].map((database) => ({
    database,
    name: "facts",
    columns: [{ name: "id", sourceType: "BIGINT", nullable: false, comment: "key | index" }],
    keys: [{ columns: ["id"], kind: "primary" }],
  })));
});

test("formal describe targets preserve exact identities and reject ambiguous requests", async (t) => {
  const { schemaDescribeTargets } = await import("../server/dbxMcpClient.ts");
  const prior = process.env.DBX_DATABASE;
  process.env.DBX_DATABASE = "fixture_default";
  t.after(() => {
    if (prior === undefined) delete process.env.DBX_DATABASE;
    else process.env.DBX_DATABASE = prior;
  });
  assert.deepEqual(schemaDescribeTargets({ tables: ["facts", "`fixture_default`.`facts`", "fixture_default.Facts", "named.facts"] }), [
    { database: "fixture_default", table: "facts" }, { database: "fixture_default", table: "Facts" },
    { database: "named", table: "facts" },
  ]);
  assert.deepEqual(schemaDescribeTargets({ database: " explicit ", tables: ["facts"] }), [{ database: "explicit", table: "facts" }]);
  for (const table of ["name..facts", ".facts", "name.", "a.b.c", "`name`.`facts", "`name`.", "`name`.`facts` extra"]) {
    assert.throws(() => schemaDescribeTargets({ tables: [table] }), { code: "schema_description_invalid" }, table);
  }
});

test("formal descriptions isolate failed targets without losing a successful batch or inventing a scope", async (t) => {
  const calls: [unknown, unknown][] = [];
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  t.mock.method(Client.prototype, "callTool", async ({ name, arguments: args }: ToolRequest) => {
    calls.push([name, args]);
    if (args?.database === "denied" || args?.table === "partial_entry") {
      return { isError: true, content: [{ type: "text" as const, text: "internal fixture permission failure" }] };
    }
    if (args?.database === "other") return { content: [], structuredContent: { tables: [{ name: "facts", columns: [{ name: "fresh_other" }] }] } };
    if (args?.table === "conflict") {
      return { content: [], structuredContent: { database: "actual", name: "conflict", columns: [{ name: "not_requested" }] } };
    }
    return { content: [], structuredContent: { tables: [
      { name: "facts", columns: [{ name: "fresh" }] },
      { name: "partial_entry", truncated: true, columns: [{ name: "must_disappear" }] },
      { name: "conflict", database: "actual", columns: [{ name: "wrong_database" }] },
    ] } };
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const result = await client.schemaDescribe({ tables: ["fixture.facts", "fixture.partial_entry", "fixture.conflict", "denied.facts", "other.facts"] });
  assert.deepEqual(result.tables.map(({ database, name, columns }) => [database, name, columns[0].name]), [
    ["fixture", "facts", "fresh"], ["other", "facts", "fresh_other"],
  ]);
  assert.equal(result.completeness, "partial");
  assert.deepEqual(result.failures, [
    { database: "fixture", table: "partial_entry", reason: "unavailable" },
    { database: "fixture", table: "conflict", reason: "identity_conflict" },
    { database: "denied", table: "facts", reason: "unavailable" },
  ]);
  assert.equal(calls.filter(([name, args]) => name === "dbx_describe_table" && (args as { database?: string }).database === "denied").length, 0);
  assert.ok(calls.every(([name]) => name === "dbx_get_schema_context" || name === "dbx_describe_table"));
  assert.doesNotMatch(JSON.stringify(result), /internal fixture permission failure|not_requested|must_disappear|wrong_database/);
  const beforeSql = calls.length;
  await assert.rejects(client.executeSql({ sql: "SELECT p.must_disappear FROM fixture.partial_entry AS p" }, result),
    { code: "schema_describe_required" });
  await assert.rejects(client.executeSql({ sql: "SELECT f.fresh FROM denied.facts AS f" }, result),
    { code: "schema_describe_required" });
  assert.equal(calls.length, beforeSql);
});

test("formal descriptions resolve an ambiguous batch with one fresh single-table snapshot", async (t) => {
  const calls = mockToolText(t, ({ name }) => name === "dbx_get_schema_context"
    ? ["## facts", "- first_value BIGINT", "## facts", "- second_value BIGINT"].join("\n")
    : "## facts\n- current_value BIGINT");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const result = await client.schemaDescribe({ tables: ["fixture.facts"] });
  assert.deepEqual(result.tables[0].columns.map(({ name }) => name), ["current_value"]);
  assert.deepEqual(calls.mock.calls.map(({ arguments: [request] }) => request.name), ["dbx_get_schema_context", "dbx_describe_table"]);
});

test("a refused formal description neither publishes a table nor retries it through another tool", async (t) => {
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  const calls = t.mock.method(Client.prototype, "callTool", async (_request: ToolRequest) => ({
    content: [], structuredContent: { ok: false, error: "internal fixture refusal",
      result: { ok: true, tables: [{ name: "facts", columns: [{ name: "must_not_escape" }] }] } },
  }));
  const client = new DbxMcpClient();
  t.after(() => client.close());
  await assert.rejects(client.schemaDescribe({ tables: ["fixture.facts"] }), (error: Error & { code: string }) => {
    assert.equal(error.code, "schema_description_unavailable");
    assert.doesNotMatch(error.message, /internal fixture refusal|must_not_escape/);
    return true;
  });
  assert.equal(calls.mock.callCount(), 1);
});

test("an explicitly refused object in a schema batch cannot disclose columns, authorize SQL or trigger another lookup", async (t) => {
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  const calls = t.mock.method(Client.prototype, "callTool", async ({ name }: ToolRequest) => {
    assert.equal(name, "dbx_get_schema_context");
    return { content: [], structuredContent: { database: "fixture", complete: true, tables: [
      { name: "restricted", ok: false, status: "denied", columns: [{ name: "private_fixture_column" }] },
      { name: "accessible", columns: [{ name: "allowed" }] },
      { name: "restricted", columns: [{ name: "another_private_fixture_column" }] },
      { name: "denied_without_columns", status: "denied" },
    ] } };
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const result = await client.schemaDescribe({ tables: ["fixture.restricted", "fixture.accessible", "fixture.denied_without_columns"] });
  assert.deepEqual(result.tables.map(({ name, columns }) => [name, columns[0].name]), [["accessible", "allowed"]]);
  assert.deepEqual(result.failures, [
    { database: "fixture", table: "restricted", reason: "unavailable" },
    { database: "fixture", table: "denied_without_columns", reason: "unavailable" },
  ]);
  assert.equal(result.completeness, "partial");
  assert.doesNotMatch(JSON.stringify(result), /private_fixture_column/);
  await assert.rejects(client.executeSql({ sql: "SELECT r.private_fixture_column FROM fixture.restricted AS r" }, result),
    { code: "schema_describe_required" });
  assert.equal(calls.mock.callCount(), 1);
  const search = await client.schemaSearch({ query: "private_fixture_column", database: "fixture", tableHints: ["restricted"] });
  assert.deepEqual(search.tables, []);
  assert.doesNotMatch(JSON.stringify(search), /private_fixture_column/);
  assert.equal(calls.mock.callCount(), 2);
});

test("same-named rows with conflicting database identities are ineligible in either batch order", async (t) => {
  let foreignFirst = true;
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  const calls = t.mock.method(Client.prototype, "callTool", async ({ name, arguments: args }: ToolRequest) => {
    if (name === "dbx_describe_table") {
      assert.partialDeepStrictEqual(args, { database: "fixture", table: "facts" });
      return { content: [{ type: "text" as const, text: "No columns found." }] };
    }
    assert.equal(name, "dbx_get_schema_context");
    const other = { name: "other.facts", columns: [{ name: "wrong_scope" }] };
    const named = { name: "facts", database: "fixture", columns: [{ name: "ambiguous_snapshot" }] };
    return { content: [], structuredContent: { tables: [
      ...(foreignFirst ? [other, named] : [named, other]), { name: "unrelated", columns: [{ name: "allowed" }] },
    ] } };
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  for (const order of [true, false]) {
    foreignFirst = order;
    const result = await client.schemaDescribe({ tables: ["fixture.facts", "fixture.unrelated"] });
    assert.deepEqual(result.tables.map(({ name }) => name), ["unrelated"]);
    assert.deepEqual(result.failures, [{ database: "fixture", table: "facts", reason: "identity_conflict" }]);
    assert.doesNotMatch(JSON.stringify(result), /wrong_scope|ambiguous_snapshot/);
  }
  assert.equal(calls.mock.callCount(), 4);
});

test("a denied same-named table in a different explicit database cannot supply or block the requested description", async (t) => {
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  const calls = t.mock.method(Client.prototype, "callTool", async ({ name }: ToolRequest) => {
    assert.equal(name, "dbx_get_schema_context");
    return { content: [], structuredContent: { tables: [
      { name: "other.facts", ok: false, columns: [{ name: "foreign_private_column" }] },
      { name: "fixture.facts", columns: [{ name: "local_public_column" }] },
    ] } };
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const result = await client.schemaDescribe({ tables: ["fixture.facts"] });
  assert.deepEqual(result.tables.map(({ database, name, columns }) => [database, name, columns[0].name]),
    [["fixture", "facts", "local_public_column"]]);
  assert.equal(result.failures, undefined);
  assert.doesNotMatch(JSON.stringify(result), /foreign_private_column/);
  assert.equal(calls.mock.callCount(), 1);
});

test("a known qualified table is described at the source again without enumerating either database", async (t) => {
  let column = "initial_value";
  const calls = mockToolText(t, ({ name, arguments: args }) => {
    assert.equal(name, "dbx_get_schema_context");
    assert.deepEqual(args?.tables, ["facts"]);
    return `Database: ${args?.database}\n## facts\n- ${args?.database === "fixture" ? column : "unrelated_value"} BIGINT`;
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const previous = await client.schemaDescribe({ tables: ["fixture.facts", "other.facts"] });
  column = "current_value";
  const next = await client.schemaDescribe({ tables: ["fixture.facts"] });
  assert.deepEqual(previous.tables.map(({ columns }) => columns[0].name), ["initial_value", "unrelated_value"]);
  assert.deepEqual(next.tables.map(({ columns }) => columns[0].name), ["current_value"]);
  assert.deepEqual(calls.mock.calls.map(({ arguments: [request] }) => [request.name, request.arguments?.database]), [
    ["dbx_get_schema_context", "fixture"], ["dbx_get_schema_context", "other"], ["dbx_get_schema_context", "fixture"],
  ]);
});

test("anonymous schema search columns do not invent a table but formal single-table lookups use their known name", async (t) => {
  const columns = [{ name: "id", sourceType: "BIGINT" }];
  let context: unknown = columns;
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  const callTool = t.mock.method(Client.prototype, "callTool", async ({ name }: ToolRequest) => ({
    content: [], structuredContent: { result: name === "dbx_describe_table" ? columns : context },
  }));
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const search = { query: "unknown id", tableHints: ["unknown"], database: "fixture", catalogOnly: false };
  assert.deepEqual((await client.schemaSearch(search)).tables, []);
  context = { columns };
  assert.deepEqual((await client.schemaSearch(search)).tables, []);
  context = { tables: [{ name: "unknown", columns }] };
  assert.deepEqual((await client.schemaSearch(search)).tables.map(({ name }) => name), ["unknown"]);
  context = { columns };
  const described = await client.schemaDescribe({ tables: ["unknown"], database: "fixture" });
  assert.deepEqual(described.tables.map(({ name, database }) => [name, database]), [["unknown", "fixture"]]);
  assert.deepEqual(callTool.mock.calls.slice(-2).map(({ arguments: [request] }) => request.name), ["dbx_get_schema_context", "dbx_describe_table"]);
});

test("formal description fills empty and missing tables and excludes tables still lacking columns", async (t) => {
  const cols = [{ name: "id" }];
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  const callTool = t.mock.method(Client.prototype, "callTool", async ({ name, arguments: args }: ToolRequest) => ({
    content: [], structuredContent: {
      result: name === "dbx_get_schema_context" ? { tables: [
        { name: "available", columns: cols }, { name: "empty", columns: [] }, { name: "still_empty", columns: [] },
      ] } : { name: args?.table, columns: args?.table === "still_empty" ? [] : cols },
    },
  }));
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const result = await client.schemaDescribe({ database: "fixture", tables: ["available", "empty", "missing", "still_empty"] });
  assert.deepEqual(result.tables.map(({ name }) => name), ["available", "empty", "missing"]);
  assert.deepEqual(callTool.mock.calls.slice(1).map(({ arguments: [request] }) => request.arguments?.table), ["empty", "missing", "still_empty"]);
  assert.deepEqual((await client.schemaDescribe({ database: "fixture", tables: ["still_empty"] })).tables, []);
});

test("a reported database can describe the connection default without authorizing it by name", async (t) => {
  const description = { tables: [{ name: "physical.facts", database: "physical", columns: [{ name: "id" }] }] };
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  const callTool = t.mock.method(Client.prototype, "callTool", async (_request: ToolRequest) => ({
    content: [], structuredContent: { result: description },
  }));
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const defaults = await client.schemaDescribe({ tables: ["facts"] });
  assert.deepEqual(defaults.tables.map(({ name, database }) => [name, database]), [["facts", undefined]]);
  assert.equal(callTool.mock.callCount(), 1);
  assert.deepEqual((await client.schemaDescribe({ tables: ["other.facts"] })).tables, []);
  assert.deepEqual(callTool.mock.calls.slice(1).map(({ arguments: [request] }) => [request.name, request.arguments?.database]), [
    ["dbx_get_schema_context", "other"], ["dbx_describe_table", "other"],
  ]);
  assert.deepEqual((await client.schemaDescribe({ tables: ["physical.facts"] })).tables.map(({ name, database }) => [name, database]), [["facts", "physical"]]);
});

test("a mixed default and named description keeps same-named tables separate in request order", async (t) => {
  const previous = process.env.DBX_DATABASE;
  delete process.env.DBX_DATABASE;
  t.after(() => {
    if (previous === undefined) delete process.env.DBX_DATABASE;
    else process.env.DBX_DATABASE = previous;
  });
  const callTool = mockToolText(t, ({ name, arguments: args }) => {
    assert.equal(name, "dbx_get_schema_context");
    assert.deepEqual(args?.tables, ["facts"]);
    return `## facts\n- ${args?.database ? "named_id" : "default_id"} BIGINT NOT NULL`;
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  for (const databases of [[undefined, "named"], ["named", undefined]]) {
    const result = await client.schemaDescribe({
      tables: databases.map((database) => database ? `${database}.facts` : "facts"),
    });
    assert.equal(result.database, undefined);
    assert.deepEqual(result.databases, ["named"]);
    assert.deepEqual(result.tables.map(({ database, name, columns }) => [database, name, columns[0]?.name]),
      databases.map((database) => [database, "facts", database ? "named_id" : "default_id"]));
  }
  const named = await client.schemaDescribe({ database: "named", tables: ["facts", "named.facts"] });
  assert.equal(named.database, "named");
  assert.deepEqual(named.databases, ["named"]);
  assert.deepEqual(named.tables.map(({ database, name, columns }) => [database, name, columns[0]?.name]),
    [["named", "facts", "named_id"]]);
  assert.deepEqual(callTool.mock.calls.map(({ arguments: [request] }) => request.arguments?.database),
    [undefined, "named", "named", undefined, "named"]);
});

test("a legacy Schema context from a different database cannot authorize a named table", async (t) => {
  const calls = mockToolText(t, ({ name }) => name === "dbx_get_schema_context"
    ? "Connection: fixture\nDatabase: other\n\n## facts\n- id INT NOT NULL"
    : "No columns found.");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  assert.deepEqual((await client.schemaDescribe({ tables: ["facts"], database: "main" })).tables, []);
  assert.equal(calls.mock.callCount(), 2);
});

test("requires a rows array even if a staged page claims an empty complete result", async (t) => {
  const client = mockStagedResult(t, { columns: stagedColumns, rowCount: 0 }, [{ complete: true }]);
  await assert.rejects(client.executeSql({ sql: stagedSql }, evidence), /lacks rows/);
});

test("preserves outer staged result counts and truncation flags", async (t) => {
  const client = mockStagedResult(t, {
    rowCount: 1, truncated: true,
    result: { columns: stagedColumns, truncated: false },
  }, [{ data: { rows: [["a", 1]], complete: true } }]);
  const result = await client.executeSql({ sql: stagedSql }, evidence);
  assert.equal(result.rowCount, 1);
  assert.equal(result.truncated, true);
  assert.equal(validateResult(result).ok, false);
});

test("rejects conflicting envelope or page receipt metadata", async (t) => {
  const columns = stagedColumns;
  for (const raw of [
    { rowCount: 1, result: { row_count: 2, columns, rows: [["a", 1]], complete: true } },
    { state: "completed", result: { status: "running", columns, rows: [["a", 1]], complete: true } },
  ]) assert.throws(() => normalizeResult(raw), /conflicting metadata/);
  const client = mockStagedResult(t, { columns, executionId: "fixture-execution" }, [
    { result: { resultHandle: "wrong-result", rows: [["a", 1]], complete: true } },
  ]);
  await assert.rejects(client.executeSql({ sql: stagedSql }, evidence), /does not match this query/);
});

test("preserves escaped pipes in Markdown query values", async (t) => {
  mockToolText(t, () => "| label | count |\n|---|---|\n| x\\|y | 3 |\n(1 row, 0ms)");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const result = await client.executeSql({ sql: "SELECT label, count FROM facts" }, evidence);
  assert.deepEqual(result, {
    columns: ["label", "count"],
    rows: [["x|y", 3]],
    rowCount: 1,
    complete: true,
    truncated: false,
    hasMore: false,
  });
});

test("legacy Markdown requires a consistent row receipt and detects clipped values", async (t) => {
  const head = "| label | count |\n|---|---|\n";
  const cases = [
    [head + "| label | 3 |", false],
    [head + "| label | 3 |\n(2 rows, 0ms)", false],
    [head + "| label | 3 |\n... (showing 1 rows, result may be truncated)\n(1 row, 0ms)", false],
    [head + `| ${"x".repeat(200)}... | 3 |\n(1 row, 0ms)`, false],
    [head + "| label | 9007199254740993 |\n(1 row, 0ms)", true],
  ] as const;
  let response = "";
  mockToolText(t, () => response);
  const client = new DbxMcpClient();
  t.after(() => client.close());
  for (const [text, complete] of cases) {
    response = text;
    const result = await client.executeSql({ sql: "SELECT label, count FROM facts" }, evidence);
    assert.equal(validateResult(result).ok, complete);
    if (complete) assert.equal(result.rows[0]?.[1], "9007199254740993");
  }
});

test("a cancelled legacy call cannot report its SQL as stopped", async (t) => {
  const dispatched = gate();
  mockToolText(t, () => "unexpected reply");
  const calls = t.mock.method(Client.prototype, "callTool", async (
    _request: ToolRequest,
    _schema: unknown,
    options: { signal: AbortSignal },
  ) => {
    dispatched.release();
    return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const execution = assert.rejects(client.executeSql({ sql: "SELECT id FROM facts" }, evidence), { name: "AbortError" });
  await dispatched.wait;
  assert.equal(await client.cancel(), false);
  await execution;
  await assert.rejects(client.schemaDescribe({ tables: ["facts"] }), { name: "AbortError" });
  await assert.rejects(client.executeSql({ sql: "SELECT id FROM facts" }, evidence), { name: "AbortError" });
  assert.equal(calls.mock.callCount(), 1);
});

for (const status of ["cancelled", "cancelling", "failed"]) {
  test(`DBX cancellation reports only a terminal receipt as confirmed (${status})`, async (t) => {
    const polling = gate();
    t.mock.method(Client.prototype, "connect", async () => {});
    t.mock.method(Client.prototype, "listTools", async () => ({
      tools: ["dbx_query_structured", "dbx_query_status", "dbx_cancel_query"].map((name) => ({ name, inputSchema: { type: "object" as const } })),
    }));
    let requestId: unknown;
    const calls = t.mock.method(Client.prototype, "callTool", async (
      { name, arguments: args }: ToolRequest,
      _schema: unknown,
      options?: { signal: AbortSignal },
    ) => {
      if (name === "dbx_query_structured") {
        requestId = args?.dbxRequestId;
        return { content: [], structuredContent: { status: "running", executionId: "fixture-id", pollAfterMs: 10 } };
      }
      assert.equal(args?.dbxRequestId, requestId);
      assert.equal(args?.executionId, "fixture-id");
      if (name === "dbx_query_status") {
        polling.release();
        return new Promise((_, reject) => options?.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
      }
      assert.equal(name, "dbx_cancel_query");
      assert.equal(options?.signal, undefined);
      return { content: [], structuredContent: { status } };
    });
    const client = new DbxMcpClient();
    t.after(() => client.close());
    const execution = assert.rejects(client.executeSql({ sql: "SELECT id FROM facts" }, evidence), { name: "AbortError" });
    await polling.wait;
    const stopped = client.cancel();
    assert.equal(stopped, client.cancel());
    assert.equal(await stopped, status === "cancelled");
    await execution;
    assert.equal(calls.mock.callCount(), 3);
  });
}

for (const message of ["fixture status unavailable", "Tool not found: dbx_query_status"]) {
  test(`a lost poll triggers one cancellation before dropping the execution handle (${message})`, async (t) => {
    t.mock.method(Client.prototype, "connect", async () => {});
    t.mock.method(Client.prototype, "listTools", async () => ({
      tools: ["dbx_query_structured", "dbx_query_status", "dbx_cancel_query"].map((name) => ({ name, inputSchema: { type: "object" as const } })),
    }));
    const calls = t.mock.method(Client.prototype, "callTool", async ({ name, arguments: args }: ToolRequest) => {
      if (name === "dbx_query_structured") {
        return { content: [], structuredContent: { status: "running", executionId: "fixture-id", pollAfterMs: 10 } };
      }
      if (name === "dbx_query_status") return { content: [{ type: "text" as const, text: message }], isError: true };
      assert.equal(name, "dbx_cancel_query");
      assert.equal(args?.executionId, "fixture-id");
      return { content: [], structuredContent: { status: "cancelled", executionId: "unrelated-id" } };
    });
    const client = new DbxMcpClient();
    t.after(() => client.close());
    await assert.rejects(client.executeSql({ sql: "SELECT id FROM facts" }, evidence), { message });
    assert.equal(await client.cancel(), false);
    assert.equal(calls.mock.callCount(), 3);
  });
}

test("stop before execution prevents dispatch and does not invent a running query", async (t) => {
  const connecting = gate();
  const handshake = gate();
  mockToolText(t, () => "unexpected reply");
  t.mock.method(Client.prototype, "connect", async () => {
    connecting.release();
    await handshake.wait;
  });
  const calls = t.mock.method(Client.prototype, "callTool");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const execution = assert.rejects(client.executeSql({ sql: "SELECT id FROM facts" }, evidence), { name: "AbortError" });
  await connecting.wait;
  assert.equal(await client.cancel(), true);
  handshake.release();
  await execution;
  assert.equal(calls.mock.callCount(), 0);
});

test("rejects missing, redundant, and legacy query parameters before dispatch", async (t) => {
  const callTool = mockToolText(t, () => { throw new Error("unexpected query"); });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const parameters = [{ type: "int", value: 7 }];
  await assert.rejects(client.executeSql({ sql: "SELECT '?' FROM facts WHERE id = ?" }), /expected 1.*received 0/i);
  await assert.rejects(client.executeSql({ sql: "SELECT '?' FROM facts", parameters }), /expected 0.*received 1/i);
  await assert.rejects(client.executeSql({ sql: "SELECT id FROM facts WHERE id = ?", parameters }, evidence), /dbx_execute_query.*parameter binding/i);
  assert.equal(callTool.mock.callCount(), 0);
});

test("forwards exact positional parameters through the structured query tool", async (t) => {
  const sql = "SELECT '?' FROM facts WHERE id = ? AND label = ?";
  const parameters = [{ type: "int", value: 7 }, { type: "text", value: "`demo`.`label`?" }];
  const callTool = mockToolText(t, () => '{"columns":["value"],"rows":[[1]],"complete":true}', "dbx_query_structured");
  const client = new DbxMcpClient();
  t.after(() => client.close());
  await assert.rejects(client.executeSql({ sql: "SELECT id FROM facts WHERE id = 1?", parameters: parameters.slice(0, 1) }), /独立的 \? 占位符/);
  await client.executeSql({ sql, parameters }, evidence);
  assert.equal(callTool.mock.callCount(), 1);
  assert.partialDeepStrictEqual(callTool.mock.calls[0]?.arguments[0], {
    name: "dbx_query_structured", arguments: { sql, parameters, params: parameters },
  });
});

test("schema pagination is agent-selected; DBX transport batches never hide a later table or column", async (t) => {
  const names = Array.from({ length: 47 }, (_, i) => "record_" + i);
  const note = "注释".repeat(20_000) + "末尾";
  const calls = mockToolText(t, ({ name, arguments: args }) => {
    if (name === "dbx_list_tables") return names.map((n) => "- " + n + " (BASE TABLE)").join("\n");
    assert.equal(name, "dbx_get_schema_context");
    const tables = args!.tables as string[];
    assert.equal(tables.length, args!.max_tables);
    return tables.map((n) => "## " + n + "\n- seq BIGINT -- " + (n === names.at(-1) ? note : "value")).join("\n");
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const page = await client.schemaSearch({ query: "", catalogOnly: true, offset: 21, limit: 24 });
  assert.equal(page.nextOffset, 45);
  assert.equal(page.total, names.length);
  assert.deepEqual(page.tables.map((table) => table.name), names.slice(21, 45));
  const tail = await client.schemaSearch({ query: "", catalogOnly: true, offset: page.nextOffset });
  assert.equal(tail.nextOffset, undefined);
  assert.deepEqual(tail.tables.map((table) => table.name), names.slice(45));
  const all = await client.schemaDescribe({ tables: names });
  assert.deepEqual(all.tables.map((table) => table.name), names);
  assert.equal(all.tables.at(-1)?.columns[0].comment, note);
  assert.equal(all.completeness, "unknown");
  assert.deepEqual(calls.mock.calls.slice(2).map((c) => c.arguments[0].arguments?.max_tables), [20, 20, 7]);
  assert.deepEqual((await client.schemaSearch({ query: "", tableHints: names })).tables.map((table) => table.name), names);
});

test("a nonempty truncated Schema needs its own replacement, without combining versions", async (t) => {
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  const mock = t.mock.method(Client.prototype, "callTool", async ({ name, arguments: args }: ToolRequest) => {
    const content = name === "dbx_get_schema_context" ? { truncated: true, result: { complete: true, tables: [
      { name: "one", columns: [{ name: "old" }] }, { name: "two", columns: [{ name: "old" }] },
    ] } } : { result: { name: args!.table, complete: args!.table === "one", columns: [{ name: "new" }] } };
    return { structuredContent: content, content: [] };
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const response = await client.schemaDescribe({ tables: ["one", "two"] });
  assert.equal(mock.mock.callCount(), 3);
  assert.equal(response.completeness, "partial");
  assert.deepEqual(response.tables.map((item) => [item.name, item.completeness, item.columns.map((c) => c.name)]),
    [["one", "complete", ["new"]], ["two", "partial", ["new"]]]);
});

test("a column-only match outside the first default catalog batch remains searchable", async (t) => {
  const names = Array.from({ length: 45 }, (_, i) => "source_" + i);
  const calls = mockToolText(t, ({ name, arguments: args }) => {
    if (name === "dbx_list_tables") return names.map((item) => "- " + item + " (BASE TABLE)").join("\n");
    const tables = (args?.tables as string[] | undefined) ?? names.slice(0, 20);
    return tables.map((item) => "## " + item + "\n- " + (item === "source_43" ? "needle_value" : "seq") + " BIGINT").join("\n");
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const match = await client.schemaSearch({ query: "needle_value", database: "fixture" });
  assert.deepEqual(match.tables.map(({ name }) => name), ["source_43"]);
  assert.equal(calls.mock.callCount(), 4);
});

test("Chinese and Latin misses return no schema and use the same catalog batches", async (t) => {
  const names = Array.from({ length: 83 }, (_, index) => `entry_${index}`);
  const calls = mockToolText(t, ({ name, arguments: args }) => {
    if (name === "dbx_list_tables") return names.map((table) => `- ${table} (BASE TABLE)`).join("\n");
    assert.equal(name, "dbx_get_schema_context");
    const batch = (args?.tables as string[] | undefined) ?? names.slice(0, 20);
    return batch.map((table) => `## ${table}\n- item BIGINT -- ${table === names.at(-1) ? "罕见指纹" : "example note"}`).join("\n");
  });
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const expected = [
    ["dbx_list_tables", undefined], ["dbx_get_schema_context", undefined],
    ...[20, 40, 60, 80].map((start) => ["dbx_get_schema_context", names.slice(start, start + 20)]),
  ];
  for (const query of ["风铃蔓藤", "unmatched_literal", "铃", "9xq"]) {
    const start = calls.mock.callCount();
    const result = await client.schemaSearch({ query, database: "fixture" });
    assert.deepEqual(result.tables, [], query);
    assert.equal(result.total, 0, query);
    assert.equal(result.nextOffset, undefined, query);
    assert.deepEqual(calls.mock.calls.slice(start).map(({ arguments: [request] }) => [request.name, request.arguments?.tables]), expected);
  }
  const hit = await client.schemaSearch({ query: "罕见指纹", database: "fixture" });
  assert.deepEqual(hit.tables.map(({ name, columns }) => [name, columns[0].comment]), [["entry_82", "罕见指纹"]]);
  const singleHit = await client.schemaSearch({ query: "罕", database: "fixture" });
  assert.deepEqual(singleHit.tables.map(({ name }) => name), ["entry_82"]);
});

test("single-character and numeric catalog searches match text instead of browsing every table", async (t) => {
  const names = ["x_items", "entry_7", "乙类"];
  const calls = mockToolText(t, () => names.map((table) => `- ${table} (BASE TABLE)`).join("\n"));
  const client = new DbxMcpClient();
  t.after(() => client.close());
  for (const [query, expected] of [["x", ["x_items"]], ["7", ["entry_7"]], ["乙", ["乙类"]], ["z", []], ["8", []], ["丁", []], ["!!!", []]] as const) {
    const found = await client.schemaSearch({ query, catalogOnly: true });
    assert.deepEqual(found.tables.map(({ name }) => name), expected, query);
    assert.equal(found.total, expected.length, query);
  }
  for (const query of ["", "  \t ", "*", "%", "_"]) {
    const browse = await client.schemaSearch({ query, catalogOnly: true, offset: 1, limit: 1 });
    assert.deepEqual(browse.tables.map(({ name }) => name), ["entry_7"], query);
    assert.equal(browse.total, names.length);
    assert.equal(browse.nextOffset, 2);
  }
  assert.ok(calls.mock.calls.every(({ arguments: [request] }) => request.name === "dbx_list_tables"));
});

test("empty schema searches keep full definitions and catalog misses retain incomplete coverage", async (t) => {
  const names = ["entries", "groups"];
  const calls = mockToolText(t, ({ name, arguments: args }) => name === "dbx_list_tables"
    ? "Warning: truncated catalog\n" + names.map((table) => `- ${table} (BASE TABLE)`).join("\n")
    : ((args?.tables as string[] | undefined) ?? names).map((table) => `## ${table}\n- id BIGINT -- reference number`).join("\n"));
  const client = new DbxMcpClient();
  t.after(() => client.close());
  const browse = await client.schemaSearch({ query: " \t ", offset: 1, limit: 1 });
  assert.deepEqual(browse.tables.map(({ name, columns }) => [name, columns[0].comment]), [["groups", "reference number"]]);
  assert.equal(browse.total, 2);
  assert.equal(browse.completeness, "partial");
  const miss = await client.schemaSearch({ query: "风铃蔓藤" });
  assert.deepEqual(miss.tables, []);
  assert.equal(miss.completeness, "partial");
  const scoped = await client.schemaSearch({ query: "风铃蔓藤", tableHints: ["groups"], catalogOnly: true });
  assert.deepEqual(scoped.tables.map(({ name }) => name), ["groups"]);
  const specified = await client.schemaSearch({ query: "", tableHints: ["groups"] });
  assert.deepEqual(specified.tables.map(({ name }) => name), ["groups"]);
  assert.deepEqual(calls.mock.calls.at(-1)?.arguments[0].arguments?.tables, ["groups"]);
});

test("journals the request before dispatch and reconciles an execution only by matching identity", async (t) => {
  const log: QueryReceipt[] = [];
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({
    tools: ["dbx_query_structured", "dbx_query_status"].map((name) => ({ name, inputSchema: { type: "object" as const } })),
  }));
  let identity = "execution-a";
  const calls = t.mock.method(Client.prototype, "callTool", async ({ name, arguments: args }: ToolRequest) => {
    if (name === "dbx_query_structured") {
      assert.equal(log[0]?.requestId, args!.dbxRequestId);
      assert.equal(log[0].settled, false);
      return { structuredContent: { state: "running", executionId: identity, pollAfterMs: 10 }, content: [] };
    }
    assert.equal(name, "dbx_query_status");
    assert.equal(log[1]?.executionId, "execution-a");
    return { structuredContent: { state: "completed", executionId: identity, columns: ["id"], rows: [[1]], complete: true }, content: [] };
  });
  const client = new DbxMcpClient({ recordQuery({ requestId, structured, executionId, settled }) {
    log.push({ requestId, structured, executionId, settled });
  } });
  t.after(() => client.close());
  await client.executeSql({ sql: "SELECT id FROM facts" }, evidence);
  assert.equal(log.at(-1)?.settled, true);
  assert.equal(await client.inspectExecution(log[1]), true);
  identity = "different";
  assert.equal(await client.inspectExecution(log[1]), false);
  assert.equal(calls.mock.calls.filter((c) => c.arguments[0].name === "dbx_query_structured").length, 1);
  const broken = new DbxMcpClient({ recordQuery() { throw new Error("no storage"); } });
  t.after(() => broken.close());
  await assert.rejects(broken.executeSql({ sql: "SELECT id FROM facts" }, evidence), /no storage/);
  assert.equal(calls.mock.calls.filter((c) => c.arguments[0].name === "dbx_query_structured").length, 1);
});

test("a lost terminal receipt blocks another dispatch on this client without comparing SQL strings", async (t) => {
  const recorded: boolean[] = [];
  const call = mockToolText(t, () => { throw new Error("transport closed"); });
  const client = new DbxMcpClient({ recordQuery({ unconfirmed }) { recorded.push(Boolean(unconfirmed)); } });
  t.after(() => client.close());
  await assert.rejects(client.executeSql({ sql: "SELECT 1" }), /transport closed/);
  assert.equal(client.executionUnconfirmed, true);
  assert.deepEqual(recorded, [false, true]);
  await assert.rejects(client.executeSql({ sql: "SELECT 2" }), /待确认/);
  assert.equal(call.mock.callCount(), 1);
});
