import { readFileSync, statSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildDbxConnectionRequest } from "../server/dbxProvision.ts";

const env = process.env;
const command = required("DBX_MCP_COMMAND");
const args = parseArgs(env.DBX_MCP_ARGS || '["--transport","stdio"]');
if (!args.includes("--transport") || args.at(args.indexOf("--transport") + 1) !== "stdio") {
  throw new Error("DBX_MCP_ARGS must select stdio transport");
}
const dataDir = required("DBX_DATA_DIR");
const secretKeyFile = required("DBX_SECRET_KEY_FILE");
privateFile(secretKeyFile);
privateDirectory(dataDir);
const passwordFile = required("DBX_PROVISION_PASSWORD_FILE");
const password = readSecret(passwordFile);

const request = buildDbxConnectionRequest({
  name: required("DBX_PROVISION_NAME"),
  host: required("DBX_PROVISION_HOST"),
  port: Number(required("DBX_PROVISION_PORT")),
  username: required("DBX_PROVISION_USERNAME"),
  password,
  database: required("DBX_PROVISION_DATABASE"),
  ssl: env.DBX_PROVISION_SSL === "true",
});

const transport = new StdioClientTransport({
  command,
  args,
  env: {
    PATH: env.PATH || "/usr/bin:/bin",
    ...(env.HOME ? { HOME: env.HOME } : {}),
    ...(env.LANG ? { LANG: env.LANG } : {}),
    DBX_DATA_DIR: dataDir,
    DBX_SECRET_KEY_FILE: secretKeyFile,
    DBX_MCP_TRANSPORT: "stdio",
    DBX_MCP_ALLOW_WRITES: "1",
  },
});
const client = new Client({ name: "querymind-dbx-provision", version: "1.0.0" }, { capabilities: {} });
const requestMethod = client.request.bind(client);
client.request = ((input: unknown, resultSchema: unknown, options?: unknown) => {
  const requestValue = input as { params?: Record<string, unknown> };
  return requestMethod({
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

try {
  await client.connect(transport);
  const added = await client.callTool({ name: "dbx_add_connection", arguments: request });
  if (added.isError) throw new Error(safeText(added, password) || "DBX connection provisioning failed");
  const addedText = text(added);
  const connectionId = addedText.match(/id:\s*([0-9a-f-]{20,})/i)?.[1];
  const catalog = await client.callTool({
    name: "dbx_list_databases",
    arguments: { ...(connectionId ? { connection_id: connectionId } : { connection_name: request.name }) },
  });
  if (catalog.isError) throw new Error(safeText(catalog, password) || "DBX connection catalog verification failed");
  console.log(JSON.stringify({ provisioned: true, connectionId: connectionId ?? null, catalogVerified: true }));
} finally {
  await client.close();
}

function required(key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`${key} is required`);
  return value;
}

function parseArgs(value: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("DBX_MCP_ARGS must be valid JSON");
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) throw new Error("DBX_MCP_ARGS must be a string array");
  return parsed as string[];
}

function privateFile(path: string): void {
  const stat = statSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error(`${path} must be a private file`);
}

function privateDirectory(path: string): void {
  const stat = statSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error(`${path} must be a private directory`);
}

function readSecret(path: string): string {
  const value = readFileSync(path, "utf8").replace(/\r?\n$/, "");
  if (!value) throw new Error(`${path} is empty`);
  return value;
}

function text(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content.filter((item): item is { type: string; text?: string } => !!item && typeof item === "object" && (item as { type?: unknown }).type === "text")
    .map((item) => item.text ?? "").join(" ");
}

function safeText(result: unknown, secret: string): string {
  return text(result).split(secret).join("[redacted]");
}
