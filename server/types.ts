import type { JsonValue } from "@earendil-works/chord/json";

export type QueryRunStatus =
  | "received"
  | "inspecting"
  | "executing"
  | "validating"
  | "rendering"
  | "completed"
  | "failed";

export type SchemaColumn = {
  name: string;
  sourceType?: string;
  logicalType?: string;
  nullable?: boolean;
  comment?: string;
  sampleValues?: unknown[];
  isPrimaryKey?: boolean;
};

export type SchemaKey = {
  columns: string[];
  kind: "primary" | "foreign" | "unique";
  referencedTable?: string;
  referencedColumns?: string[];
};

export type SchemaTable = {
  completeness?: "complete" | "partial" | "unknown";
  truncated?: boolean;
  name: string;
  database?: string;
  comment?: string;
  columns: SchemaColumn[];
  keys?: SchemaKey[];
  matchScore?: number;
  matchReasons?: string[];
  matchTermCount?: number;
};

export type SchemaEvidence = {
  completeness?: "complete" | "partial" | "unknown";
  truncated?: boolean;
  total?: number;
  offset?: number;
  nextOffset?: number;
  database?: string;
  databases?: string[];
  tables: SchemaTable[];
  source: "dbx";
};

export type EvidenceRecord = {
  source: "repository" | "dbx";
  kind: "repository_search" | "repository_read" | "repository_trace" | "schema_search" | "schema_describe" | "query_result";
  ref: string;
  summary: string;
  excerpt?: string;
};

export type QueryParameter = {
  type: string;
  value: JsonValue;
};

export type StructuredResult = {
  columns: string[];
  columnTypes?: string[];
  rows: JsonValue[][];
  rowCount: number;
  complete: boolean;
  truncated?: boolean;
  hasMore?: boolean;
  executionId?: string;
  defaultDatabase?: string;
};

export type ValidationCheckStatus = "passed" | "warning" | "failed";

export type ValidationCheck = {
  name: string;
  status: ValidationCheckStatus;
  message: string;
};

export type ValidationReport = {
  ok: boolean;
  checks: ValidationCheck[];
  errors: string[];
  warnings: string[];
};

export type MvpResult = {
  resultId: string;
  columns: string[];
  rows: JsonValue[][];
  rowCount: number;
  complete: boolean;
  sql?: string;
  validation?: ValidationReport;
  openui?: string;
};

export type TurnOutput = {
  status: "ready" | "failed";
  answer: string;
  evidence: EvidenceRecord[];
  result?: MvpResult;
};

export type MvpEvent = {
  id: number;
  type: string;
  data: Record<string, unknown>;
};
