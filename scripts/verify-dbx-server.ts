import { DbxMcpClient } from "../server/dbxMcpClient.ts";

const client = new DbxMcpClient();
try {
  const catalog = await client.schemaDatabases();
  if ("unavailable" in catalog) throw new Error(`DBX database catalog unavailable: ${catalog.unavailable}`);
  const schema = await client.schemaSearch({ query: "", catalogOnly: true, limit: 1 });
  console.log(JSON.stringify({
    databases: catalog.databases,
    catalogCompleteness: catalog.completeness,
    tableCount: schema.total,
    schemaCompleteness: schema.truncated ? "partial" : "complete",
  }));
} finally {
  await client.close();
}
