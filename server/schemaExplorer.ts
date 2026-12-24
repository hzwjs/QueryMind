import type { JsonValue } from "@earendil-works/chord/json";
import type {
  SchemaColumn,
  SchemaEvidence,
  SchemaKey,
  SchemaTable,
} from "./types.ts";

type ParsedSchemaEvidence = SchemaEvidence;
export type SchemaSearchArgs = {
  query: string;
  database?: string;
  tableHints?: string[];
  limit?: number;
  offset?: number;
  catalogOnly?: boolean;
};

export type SchemaDescribeArgs = {
  tables: string[];
  database?: string;
  includeColumns?: boolean;
  includeKeys?: boolean;
  includeSamples?: boolean;
};
export type SchemaObjectName = { database?: string; table: string };
export type SchemaTableRefusal = { table?: string; databases: string[] };

export class SchemaIdentityConflict extends Error {}

const schemaObjectName = /^\s*(\x60(?:[^\x60\p{Cc}]|\x60\x60)+\x60|[^.\x60\p{Cc}]+?)(?:\s*\.\s*(\x60(?:[^\x60\p{Cc}]|\x60\x60)+\x60|[^.\x60\p{Cc}]+?))?\s*$/u;

export function parseSchemaObjectName(value: string): SchemaObjectName | undefined {
  const match = schemaObjectName.exec(value);
  if (!match) return;
  const unwrap = (part: string) => part.startsWith("`") ? part.slice(1, -1).replaceAll("``", "`") : part.trim();
  const first = unwrap(match[1]);
  const second = match[2] === undefined ? undefined : unwrap(match[2]);
  if (!first.trim() || (second !== undefined && !second.trim())) return;
  return second === undefined ? { table: first } : { database: first, table: second };
}

function schemaResponseBody(record: Record<string, unknown>) {
  return [record.result, record.data, record.schema, record.tables]
    .find((candidate) => candidate !== undefined && candidate !== null && candidate !== "");
}

export function schemaDescriptionDenied(value: unknown): boolean {
  while (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.ok === false || record.success === false || record.isError === true || Boolean(record.error) ||
        [record.state, record.status].some((status) => typeof status === "string" &&
          /^(?:failed|error|denied|forbidden|unauthorized|rejected|cancelled|canceled|expired)$/i.test(status))) return true;
    const nested = schemaResponseBody(record);
    if (nested === value) break;
    value = nested;
  }
  return false;
}

export function normalizeSchemaValue(value: unknown, fallbackTable?: string, observedRefusals?: SchemaTableRefusal[]): ParsedSchemaEvidence {
  const refusals = observedRefusals ?? [];
  const evidence = parseSchemaValue(value, fallbackTable, refusals);
  if (!refusals.length) return evidence;
  const tables = evidence.tables.filter((table) => {
    const identity = schemaObjectIdentity(table.name, table.database, evidence.database);
    return !refusals.some((refusal) => {
      if (!refusal.table || refusal.table !== identity.table) return false;
      const rejectedDatabases = new Set([...refusal.databases, evidence.database].filter((database) => database !== undefined));
      return rejectedDatabases.size !== 1 || identity.databases.length !== 1 || rejectedDatabases.has(identity.databases[0]);
    });
  });
  // The formal caller reports per-object failures, independently of coverage
  // of permitted objects in the same batch.
  return { ...evidence, ...(observedRefusals ? {} : { truncated: true, completeness: "partial" }), tables };
}

function parseSchemaValue(value: unknown, fallbackTable: string | undefined, refusals: SchemaTableRefusal[]): ParsedSchemaEvidence {
  if (typeof value === "string") return parseSchemaText(value, fallbackTable);
  if (Array.isArray(value)) return normalizeSchemaArray(value, fallbackTable, refusals);
  if (!value || typeof value !== "object") throw new Error("DBX MCP schema result is empty");
  if (schemaDescriptionDenied(value)) throw new Error("DBX MCP schema result was refused");

  const record = value as Record<string, unknown>;
  const database = stringValue(record.database);
  const nested = schemaResponseBody(record);
  if (nested !== undefined && nested !== value) {
    const normalized = parseSchemaValue(nested, fallbackTable, refusals);
    if (database && normalized.database && database !== normalized.database) {
      throw new SchemaIdentityConflict("DBX MCP schema response contains conflicting database identities");
    }
    return {
      ...normalized,
      ...(database ? { database } : {}),
      ...coverage(record, normalized),
    };
  }

  if (Array.isArray(record.columns)) {
    const table = schemaTableName(record) ?? fallbackTable;
    return {
      source: "dbx",
      database,
      tables: table ? [normalizeTable(record, table)] : [],
      ...coverage(record),
    };
  }

  const table = schemaTableName(record);
  if (table) {
    return {
      source: "dbx",
      database,
      tables: [normalizeTable(record, table)],
      ...coverage(record),
    };
  }

  throw new Error("DBX MCP schema result has no tables");
}

// Negative evidence at either envelope level wins. An absent remote flag
// cannot prove that the transport returned the entire object.
export function coverage(record: Record<string, unknown>, inner?: Pick<SchemaEvidence, "truncated" | "completeness">):
    Pick<SchemaEvidence, "truncated" | "completeness"> {
  if (record.truncated === true || record.completeness === "partial" || record.complete === false || record.hasMore === true || record.has_more === true ||
      inner?.truncated || inner?.completeness === "partial") return { truncated: true, completeness: "partial" };
  if (record.complete === true || record.completeness === "complete" || inner?.completeness === "complete") return { truncated: false, completeness: "complete" };
  return {};
}

function parseSchemaText(text: string, fallbackTable?: string): ParsedSchemaEvidence {
  if (/^No (?:matching tables|columns) found\.$/.test(text.trim())) return { source: "dbx", tables: [] };
  const lines = text.split(/\r?\n/);
  const tables: SchemaTable[] = [];
  let database: string | undefined;
  let current: SchemaTable | undefined;
  let truncated = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!line.startsWith("|") && !/^[-*]\s+\S+\s+\S+\s+.*--/.test(line) && /\btruncated\b/i.test(line)) truncated = true;

    if (!current && /^Database:\s+/.test(line)) database = line.slice("Database:".length).trim();
    const heading = line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (heading) {
      if (current) tables.push(current);
      current = { name: heading[1].trim(), columns: [] };
      continue;
    }

    if (!current) continue;
    if (line.startsWith("-") && !line.startsWith("--")) {
      const value = line.slice(1).trim();
      const column = parseContextColumn(value);
      if (column) {
        current.columns.push(column);
        if (/\bPK\b/i.test(value)) addPrimaryKey(current, column.name);
      }
      continue;
    }
    appendDescribeColumn(current, line);
  }
  if (current) tables.push(current);

  if (!tables.length && fallbackTable) {
    const table: SchemaTable = { name: fallbackTable, columns: [] };
    for (const rawLine of lines) appendDescribeColumn(table, rawLine.trim());
    return { source: "dbx", database, tables: table.columns.length ? [table] : [], truncated };
  }
  if (!tables.length) throw new Error("DBX MCP schema text has no table definitions");
  return { source: "dbx", database, tables, truncated };
}

function normalizeSchemaArray(values: unknown[], fallbackTable: string | undefined, refusals: SchemaTableRefusal[]): SchemaEvidence {
  const available = values.filter((value) => {
    if (!schemaDescriptionDenied(value)) return true;
    const record = value as Record<string, unknown>;
    refusals.push(schemaObjectIdentity(schemaTableName(record) ?? fallbackTable, stringValue(record.database)));
    return false;
  });
  const tables = available.flatMap((value) => {
    const record = normalizeTableRecord(value);
    if (!record || !(Array.isArray(record.columns) || stringValue(record.table) || stringValue(record.tableName))) return [];
    const table = schemaTableName(record);
    return table ? [normalizeTable(record, table)] : [];
  });
  if (tables.length) {
    return { source: "dbx", tables };
  }
  if (available.length && available.every((value) => isColumnRecord(value))) {
    return {
      source: "dbx",
      tables: fallbackTable ? [{ name: fallbackTable, columns: available.map((value) => normalizeColumn(value as Record<string, unknown>)) }] : [],
    };
  }
  if (available.every((value) => Array.isArray(normalizeTableRecord(value)?.columns))) return { source: "dbx", tables: [] };
  throw new Error("DBX MCP schema array has no table or column definitions");
}

function schemaTableName(value: Record<string, unknown>): string | undefined {
  return stringValue(value.name) ?? stringValue(value.table) ?? stringValue(value.tableName);
}

function schemaObjectIdentity(name: string | undefined, ...declared: Array<string | undefined>): SchemaTableRefusal {
  const parsed = name === undefined ? undefined : parseSchemaObjectName(name);
  const databases = [...new Set([parsed?.database, ...declared].filter((database) => database !== undefined))];
  return { table: parsed?.table, databases };
}

function normalizeTable(value: Record<string, unknown>, name: string): SchemaTable {
  const columns = Array.isArray(value.columns)
    ? value.columns.filter(isColumnRecord).map((column) => normalizeColumn(column as Record<string, unknown>))
    : [];
  const keys = Array.isArray(value.keys)
    ? value.keys.filter((key) => key && typeof key === "object").map((key) => normalizeKey(key as Record<string, unknown>))
    : undefined;
  const table: SchemaTable = {
    ...coverage(value),
    name,
    database: stringValue(value.database),
    columns,
    comment: stringValue(value.comment) ?? stringValue(value.description),
    keys,
  };
  if (!table.database) delete table.database;
  if (!table.comment) delete table.comment;
  if (!table.keys?.length) delete table.keys;
  return table;
}

function normalizeColumn(value: Record<string, unknown>): SchemaColumn {
  const column: SchemaColumn = {
    name: stringValue(value.name) ?? stringValue(value.column) ?? stringValue(value.columnName) ?? "unknown",
    sourceType: stringValue(value.sourceType) ?? stringValue(value.dataType) ?? stringValue(value.type),
    logicalType: stringValue(value.logicalType),
    nullable: booleanValue(value.nullable) ?? booleanValue(value.isNullable),
    comment: stringValue(value.comment) ?? stringValue(value.description),
    sampleValues: arrayValue(value.sampleValues ?? value.samples),
    isPrimaryKey: booleanValue(value.isPrimaryKey) ?? booleanValue(value.primaryKey) ?? stringValue(value.key)?.toUpperCase() === "PRI",
  };
  if (!column.sourceType) delete column.sourceType;
  if (!column.logicalType) delete column.logicalType;
  if (column.nullable === undefined) delete column.nullable;
  if (!column.comment) delete column.comment;
  if (!column.sampleValues) delete column.sampleValues;
  if (column.isPrimaryKey === undefined) delete column.isPrimaryKey;
  return column;
}

function normalizeKey(value: Record<string, unknown>): SchemaKey {
  const kind = stringValue(value.kind)?.toLowerCase();
  const key: SchemaKey = {
    columns: arrayStringValue(value.columns ?? value.column),
    kind: kind === "foreign" || kind === "unique" ? kind : "primary",
  };
  const referencedTable = stringValue(value.referencedTable)
    ?? stringValue(value.referenced_table)
    ?? stringValue(value.referencesTable)
    ?? stringValue(value.references_table);
  const referencedColumns = arrayStringValue(value.referencedColumns ?? value.referenced_columns ?? value.referencesColumns ?? value.references_columns);
  if (referencedTable) key.referencedTable = referencedTable;
  if (referencedColumns.length) key.referencedColumns = referencedColumns;
  return key;
}

function normalizeTableRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function isColumnRecord(value: unknown): boolean {
  const record = normalizeTableRecord(value);
  return Boolean(record && (stringValue(record.column) || stringValue(record.columnName) || (stringValue(record.name) && !Array.isArray(record.columns))));
}

function parseContextColumn(value: string): SchemaColumn | undefined {
  const commentSeparator = value.indexOf(" -- ");
  const body = commentSeparator >= 0 ? value.slice(0, commentSeparator).trim() : value;
  const comment = commentSeparator >= 0 ? value.slice(commentSeparator + 4).trim() : undefined;
  const tokens = body.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return undefined;
  const name = tokens.shift()!;
  const sourceType = tokens.shift();
  const nullable = tokens.includes("NOT") && tokens.includes("NULL") ? false : tokens.includes("NULL") ? true : undefined;
  return {
    name,
    sourceType,
    nullable,
    comment,
  };
}

function appendDescribeColumn(table: SchemaTable, line: string): void {
  if (!line.startsWith("|") || !line.endsWith("|")) return;
  const [rawName, sourceType, nullableText, , comment] = parseMarkdownRow(line);
  if (comment === undefined || !rawName || rawName.toLowerCase() === "column" || /^[- ]+$/.test(rawName)) return;
  const name = rawName.replace(/\s*\(PK\)\s*$/i, "").trim();
  const nullable = nullableText.toLowerCase();
  table.columns.push({
    name,
    sourceType: sourceType || undefined,
    nullable: nullable === "yes" ? true : nullable === "no" ? false : undefined,
    comment: comment || undefined,
  });
  if (/\(PK\)\s*$/i.test(rawName)) addPrimaryKey(table, name);
}

function addPrimaryKey(table: SchemaTable, column: string): void {
  const primary = table.keys?.find((key) => key.kind === "primary");
  if (primary) {
    if (!primary.columns.includes(column)) primary.columns.push(column);
    return;
  }
  table.keys = [{ columns: [column], kind: "primary" }];
}

export function parseMarkdownRow(line: string): string[] {
  const body = line.slice(1, -1);
  const cells: string[] = [];
  let cell = "";
  for (let index = 0; index < body.length; index++) {
    const character = body[index];
    if (character === "\\" && /[|\\]/.test(body[index + 1] ?? "")) {
      cell += body[++index];
    } else if (character === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += character;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function arrayValue(value: unknown): JsonValue[] | undefined {
  return Array.isArray(value) ? value as JsonValue[] : undefined;
}

function arrayStringValue(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
  const single = stringValue(value);
  return single ? [single] : [];
}
