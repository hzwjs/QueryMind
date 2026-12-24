import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";

const server = new McpServer({ name: "querymind-dbx-fixture", version: "0.3.0" });

server.registerTool("dbx_list_tables", { description: "Generic fixture table list", inputSchema: { database: z.string().optional() } }, async () => ({
  content: [{ type: "text", text: "- facts (BASE TABLE) -- generic facts 明细记录，供数量统计\n- dimensions (BASE TABLE) -- generic dimensions" }],
}));

server.registerTool("dbx_get_schema_context", {
  description: "Generic fixture schema context",
  inputSchema: { database: z.string().optional(), tables: z.array(z.string()).optional(), max_tables: z.number().optional() },
}, async ({ tables, max_tables }) => ({ content: [{ type: "text", text: schemaContext(tables, max_tables) }] }));

server.registerTool("dbx_describe_table", { description: "Generic fixture table description", inputSchema: { database: z.string().optional(), table: z.string() } }, async ({ table }) => ({ content: [{ type: "text", text: describeTable(table) }] }));

server.registerTool("dbx_execute_query", { description: "Generic fixture read-only query execution", inputSchema: { database: z.string().optional(), sql: z.string() } }, async ({ sql }) => {
  const result = fixtureResult(sql);
  return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
});

function schemaContext(requested: string[] | undefined, maxTables: number | undefined): string {
  const tables = (requested?.length ? requested : ["facts", "dimensions"]).filter((table) => table === "facts" || table === "dimensions");
  if (!tables.length) return "No matching tables found.";
  return tables.slice(0, maxTables ?? 20).map((table) => table === "dimensions"
    ? "## dimensions\nType: BASE TABLE\n- id BIGINT NOT NULL PK\n- label VARCHAR(64) NOT NULL\n- created_at DATETIME NOT NULL"
    : "## facts\nType: BASE TABLE\n- id BIGINT NOT NULL PK\n- dimension_id BIGINT NOT NULL\n- amount DECIMAL(18,2) NOT NULL\n- created_at DATETIME NOT NULL").join("\n\n");
}

function describeTable(table: string): string {
  if (table !== "facts" && table !== "dimensions") return "No columns found.";
  if (table === "dimensions") return "| Column | Type | Nullable | Default | Comment |\n|---|---|---|---|---|\n| id (PK) | BIGINT | NO |  | identifier |\n| label | VARCHAR(64) | NO |  | label |\n| created_at | DATETIME | NO |  | creation time |";
  return "| Column | Type | Nullable | Default | Comment |\n|---|---|---|---|---|\n| id (PK) | BIGINT | NO |  | identifier |\n| dimension_id | BIGINT | NO |  | related identifier |\n| amount | DECIMAL(18,2) | NO |  | numeric value |\n| created_at | DATETIME | NO |  | creation time |";
}

function fixtureResult(sql: string) {
  if (/SUM\([^)]*amount[^)]*\)/i.test(sql)) return { columns: [extractAlias(sql) ?? "amount_total"], rows: [[1280000]], rowCount: 1, complete: true };
  if (/COUNT\(\*\)/i.test(sql)) return { columns: [extractAlias(sql) ?? "row_count"], rows: [[42]], rowCount: 1, complete: true };
  return { columns: [extractAlias(sql) ?? "value"], rows: [[1]], rowCount: 1, complete: true };
}

function extractAlias(sql: string): string | undefined {
  return sql.match(/\bAS\s+[`"]?([A-Za-z_][\w$]*)[`"]?/i)?.[1];
}

await server.connect(new StdioServerTransport());
