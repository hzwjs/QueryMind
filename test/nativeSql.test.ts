import assert from "node:assert/strict";
import test from "node:test";
import { validateNativeSql } from "../server/nativeSql.ts";
import type { SchemaEvidence } from "../server/types.ts";

const schema: SchemaEvidence = {
  source: "dbx",
  tables: [
    { name: "facts", database: "main", columns: [{ name: "id" }, { name: "group_id" }, { name: "tenant_id" }] },
    { name: "categories", database: "reference", columns: [{ name: "id" }, { name: "tenant_id" }, { name: "label" }] },
  ],
};

test("uses native composite joins, scopes and window expressions", () => {
  assert.doesNotThrow(() => validateNativeSql({
    database: "main",
    sql: `WITH joined AS (
      SELECT f.id, g.label
      FROM facts AS f LEFT JOIN reference.categories AS g
        ON f.group_id = g.id AND f.tenant_id = g.tenant_id
      WHERE f.id > ?
    )
    SELECT id, label, ROW_NUMBER() OVER (PARTITION BY label ORDER BY id) AS line_index
    FROM joined UNION ALL SELECT id, label, 0 FROM joined WHERE label IS NULL`,
    parameters: [{ type: "int", value: 1 }],
  }, schema));
});

test("checks physical sources in nested queries, set branches and CTE definitions", () => {
  const missingSource = { code: "schema_describe_required", message: /main\.archive/ };
  for (const sql of [
    "SELECT (SELECT COUNT(*) FROM archive) FROM facts",
    "SELECT * FROM (SELECT id FROM archive) a",
    "SELECT id FROM facts UNION SELECT id FROM archive",
    "WITH q AS (SELECT id FROM archive) SELECT id FROM q",
    "WITH q AS (SELECT id FROM archive), archive AS (SELECT id FROM facts) SELECT id FROM q",
    "WITH archive AS (SELECT id FROM archive) SELECT id FROM archive",
    "SELECT id FROM facts WHERE EXISTS (SELECT 1 FROM archive)",
    "TABLE archive",
  ]) {
    assert.throws(() => validateNativeSql({ database: "main", sql }, schema), missingSource, sql);
  }
});

test("distinguishes CTE names from explicitly qualified physical sources", () => {
  const recursive = `WITH RECURSIVE q AS (
    SELECT id FROM facts UNION ALL SELECT q.id + 1 FROM q WHERE q.id < 2
  ) SELECT id FROM q`;
  assert.doesNotThrow(() => validateNativeSql({ database: "main", sql: recursive }, schema));
  assert.throws(() => validateNativeSql({
    database: "main",
    sql: "WITH q AS (SELECT id FROM facts) SELECT id FROM main.q",
  }, schema), { code: "schema_describe_required", message: /main\.q/ });
  assert.throws(() => validateNativeSql({
    database: "main",
    sql: "SELECT (WITH archive AS (SELECT id FROM facts) SELECT MIN(id) FROM archive) FROM archive",
  }, schema), { code: "schema_describe_required", message: /main\.archive/ });
});

test("binds only real table references and checks qualified columns with unambiguous sources", () => {
  assert.doesNotThrow(() => validateNativeSql({
    database: "main",
    sql: "SELECT f.id, 'other.archive', g.label AS facts FROM facts f LEFT JOIN reference.categories g ON f.group_id = g.id",
  }, schema));
  assert.throws(() => validateNativeSql({
    database: "main",
    sql: "SELECT f.absent FROM facts AS f",
  }, schema), { code: "schema_describe_required", message: /f\.absent/ });
  assert.throws(() => validateNativeSql({
    database: "main",
    sql: "SELECT main.facts.absent FROM main.facts",
  }, schema), { code: "schema_describe_required", message: /main\.facts\.absent/ });
  assert.doesNotThrow(() => validateNativeSql({
    database: "main",
    sql: "SELECT f.metric FROM (SELECT id + 1 AS metric FROM facts) f",
  }, schema));
  assert.doesNotThrow(() => validateNativeSql({
    database: "main",
    sql: "SELECT f.id FROM facts f WHERE EXISTS (SELECT 1 FROM reference.categories AS f WHERE f.label IS NULL)",
  }, schema));
});

test("matches the exact physical database and table identity", (t) => {
  const previous = process.env.DBX_DATABASE;
  t.after(() => {
    if (previous === undefined) delete process.env.DBX_DATABASE;
    else process.env.DBX_DATABASE = previous;
  });
  process.env.DBX_DATABASE = "main";
  assert.doesNotThrow(() => validateNativeSql({ database: "other", sql: "SELECT id FROM facts" }, schema));
  assert.throws(() => validateNativeSql({ sql: "SELECT id FROM Facts" }, schema), { code: "schema_describe_required" });
  assert.throws(() => validateNativeSql({ sql: "SELECT id FROM reference.facts" }, schema), { code: "schema_describe_required" });
  assert.throws(() => validateNativeSql({ sql: "SELECT id FROM facts" }, {
    source: "dbx", tables: [{ name: "facts", columns: [{ name: "id" }] }],
  }), { code: "schema_describe_required" });
  assert.throws(() => validateNativeSql({ sql: "SELECT id FROM facts" }, {
    source: "dbx", database: "main", tables: [{ name: "facts", columns: [] }],
  }), { code: "schema_describe_required" });
});

test("keeps SQL binding positional and ignores comment and string punctuation", () => {
  const sql = "SELECT '?', ? /* ? */ FROM main.facts WHERE id < ?; -- evidence?";
  const parameters = [{ type: "text", value: "label" }, { type: "int", value: 42 }];
  assert.doesNotThrow(() => validateNativeSql({ sql, parameters }, schema));
  assert.throws(() => validateNativeSql({ sql, parameters: parameters.slice(0, 1) }, schema), /expected 2.*received 1/);
  assert.throws(() => validateNativeSql({ sql: "SELECT ?", parameters: [{ type: "int", value: 9_007_199_254_740_992 }] }, schema),
    { code: "sql_invalid" });
  assert.doesNotThrow(() => validateNativeSql({ sql: "SELECT ?", parameters: [{ type: "int", value: "9007199254740992" }] }, schema));
  assert.doesNotThrow(() => validateNativeSql({ sql: "SELECT 1" }));
});

test("accepts read-only statements and rejects statements with effects or indeterminate sources", () => {
  for (const sql of [
    "UPDATE main.facts SET id = 1",
    "SELECT id FROM main.facts; SELECT 1",
    "SELECT id FROM main.facts FOR UPDATE",
    "SELECT id FROM main.facts INTO @selected_id",
    "SELECT @selected_id",
    "SELECT LAST_INSERT_ID(1)",
    "SELECT reference.custom_routine()",
    "SELECT unknown_function()",
    "SELECT unknown_function(id) FROM main.facts",
    "SELECT `COUNT`(id) FROM main.facts",
    "SELECT COUNT (id) FROM main.facts",
    "SELECT id FROM main.facts /*! annotation */",
    "WITH /*+ annotation */ q AS (SELECT id FROM main.facts) SELECT * FROM q",
    "SELECT 1; /*! annotation */",
    "SELECT 1 --annotation",
    "SELECT 'a\\n'",
  ]) assert.throws(() => validateNativeSql({ sql }, schema), { code: "sql_invalid" }, sql);
});

test("accepts supported aggregate, date, cast, string and JSON functions", () => {
  const sql = `SELECT COUNT(DISTINCT id), CAST(SUM(id) AS DECIMAL(30, 2)),
    DATE_FORMAT(DATE_SUB(NOW(), INTERVAL 1 DAY), '%Y-%m-%d'),
    LOWER(TRIM(CONCAT('name', ' '))), JSON_EXTRACT(JSON_OBJECT('id', 1), '$.id')
    FROM main.facts`;
  assert.doesNotThrow(() => validateNativeSql({ sql }, schema));
});
