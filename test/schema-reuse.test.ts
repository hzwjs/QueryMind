import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { DbxMcpClient, type SchemaDescriptionEvidence } from "../server/dbxMcpClient.ts";
import { validateNativeSql } from "../server/nativeSql.ts";
import { TurnTools } from "../server/piTools.ts";
import type { SchemaEvidence } from "../server/types.ts";

function checkedTools(t: TestContext) {
  const tools = new TurnTools();
  t.after(() => tools.close());
  const sent: string[] = [];
  t.mock.method(DbxMcpClient.prototype, "executeSql", async (args: { sql: string }, evidence: SchemaEvidence) => {
    validateNativeSql(args, evidence);
    sent.push(args.sql);
    return { columns: ["value"], rows: [[1]], rowCount: 1, complete: true };
  });
  const code = async (sql: string) => (await tools.executeSql({ sql })).value as { code?: string };
  return { tools, sent, code };
}

const facts = { database: "main", name: "facts", columns: [{ name: "id" }, { name: "old_value" }] };
const other = { ...facts, database: "other" };
const newer = { ...facts, columns: [{ name: "id" }, { name: "new_value" }] };
const both = { source: "dbx" as const, tables: [facts, other] };
const current = "SELECT f.new_value FROM main.facts f";
const older = "SELECT f.old_value FROM main.facts f";
const unaffected = "SELECT f.old_value FROM other.facts f";

test("reusing a historical definition is a read, not a grant; refresh changes only the requested source", async (t) => {
  const { tools, sent, code } = checkedTools(t);
  const queue: SchemaDescriptionEvidence[] = [both, { source: "dbx", tables: [newer] }];
  const describe = t.mock.method(DbxMcpClient.prototype, "schemaDescribe", async () => queue.shift()!);
  const search = t.mock.method(DbxMcpClient.prototype, "schemaSearch", async () => assert.fail("no directory lookup"));
  const prior = await tools.reads.save("earlier", { kind: "schema_describe", text: "main.facts\nold_value", completeness: "complete" });
  assert.equal((await tools.readMemory(prior.id)).existing?.text, prior.text);
  assert.equal((await code(older)).code, "schema_describe_required");
  await tools.describeSchema({ tables: ["main.facts", "other.facts"] });
  assert.equal((await code(older)).code, undefined);
  const refresh = await tools.describeSchema({ tables: ["main.facts"] });
  assert.match(refresh.source!.text, /new_value/);
  assert.doesNotMatch(refresh.source!.text, /old_value/);
  assert.equal((await code(older)).code, "schema_describe_required");
  assert.equal((await code(current)).code, undefined);
  assert.equal((await code(unaffected)).code, undefined);
  assert.equal(describe.mock.callCount(), 2);
  assert.equal(search.mock.callCount(), 0);
  assert.deepEqual(sent, [older, current, unaffected]);
});

test("a denied, missing or conflicting refresh cannot leave stale grants or discard unrelated objects", async (t) => {
  const { tools, sent, code } = checkedTools(t);
  let response: SchemaDescriptionEvidence | undefined;
  t.mock.method(DbxMcpClient.prototype, "schemaDescribe", async () => {
    if (!response) throw new Error("private cause");
    return response;
  });
  for (const failure of [undefined, { source: "dbx" as const, tables: [] }, {
    source: "dbx" as const, tables: [], failures: [{ database: "main", table: "facts", reason: "identity_conflict" as const }],
  }]) {
    response = both;
    await tools.describeSchema({ tables: ["main.facts", "other.facts"] });
    response = failure;
    const result = await tools.describeSchema({ tables: ["main.facts"] });
    assert.doesNotMatch(JSON.stringify(result), /private cause/);
    assert.equal((await code(older)).code, "schema_describe_required");
    assert.equal((await code(unaffected)).code, undefined);
  }
  response = { source: "dbx", tables: [newer],
    failures: [{ database: "other", table: "facts", reason: "unavailable" }] };
  const mixed = await tools.describeSchema({ tables: ["main.facts", "other.facts"] });
  assert.equal(mixed.source?.completeness, "partial");
  assert.match(JSON.stringify(mixed.source?.data), /unavailable/);
  assert.equal((await code(unaffected)).code, "schema_describe_required");
  assert.equal((await code(current)).code, undefined);
  assert.deepEqual(sent, [unaffected, unaffected, unaffected, current]);
});

test("a late batch cannot replace a newer description or revive a rejected one", async (t) => {
  const { tools, sent, code } = checkedTools(t);
  const first = Promise.withResolvers<SchemaDescriptionEvidence>();
  const queue = [Promise.resolve(both), first.promise, Promise.resolve({ source: "dbx", tables: [newer] })];
  t.mock.method(DbxMcpClient.prototype, "schemaDescribe", async () => queue.shift()!);
  await tools.describeSchema({ tables: ["main.facts", "other.facts"] });
  const delayed = tools.describeSchema({ tables: ["main.facts", "other.facts"] });
  assert.equal((await code(older)).code, "schema_describe_required");
  await tools.describeSchema({ tables: ["main.facts", "other.facts"] });
  first.resolve(both);
  await delayed;
  assert.equal((await code(older)).code, "schema_describe_required");
  assert.equal((await code(unaffected)).code, "schema_describe_required");
  assert.equal((await code(current)).code, undefined);
  assert.deepEqual(sent, [current]);
});
