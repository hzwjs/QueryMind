import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

export type DbxRuntimeConfig = {
  command: string;
  args: string[];
  connectionId?: string;
  connectionName?: string;
  database?: string;
  databases: string[];
  dataDir?: string;
  secretKeyFile?: string;
  deployment: "local" | "server";
};

export function dbxRuntimeConfig(env: NodeJS.ProcessEnv = process.env, fixtureArgs = ["--import", "tsx", "fixture-mcp.ts"]): DbxRuntimeConfig {
  const deployment = env.QUERYMIND_DEPLOYMENT === "server" ? "server" : "local";
  const externalCommand = env.DBX_MCP_COMMAND?.trim();
  const command = externalCommand || process.execPath;
  const args = parseArgs(env.DBX_MCP_ARGS, externalCommand !== undefined, fixtureArgs);
  const connectionId = env.DBX_CONNECTION_ID?.trim() || undefined;
  const connectionName = env.DBX_CONNECTION_NAME?.trim() || undefined;
  const database = env.DBX_DATABASE?.trim() || undefined;
  const databases = parseList(env.DBX_DATABASES || database);
  const dataDir = env.DBX_DATA_DIR?.trim() || undefined;
  const secretKeyFile = env.DBX_SECRET_KEY_FILE?.trim() || undefined;

  if (deployment === "server") {
    if (!externalCommand) invalid("DBX_MCP_COMMAND");
    if (!args.length || !args.includes("--transport") || args.at(args.indexOf("--transport") + 1) !== "stdio") {
      invalid("DBX_MCP_ARGS must select stdio transport");
    }
    if (!connectionId) invalid("DBX_CONNECTION_ID");
    if (!database) invalid("DBX_DATABASE");
    if (!databases.length) invalid("DBX_DATABASES");
    if (!databases.includes(database)) invalid("DBX_DATABASE must be included in DBX_DATABASES");
    if (!dataDir) invalid("DBX_DATA_DIR");
    if (!secretKeyFile) invalid("DBX_SECRET_KEY_FILE");
    if (env.DBX_MCP_TRANSPORT && env.DBX_MCP_TRANSPORT !== "stdio") invalid("DBX_MCP_TRANSPORT must be stdio");
    for (const key of ["DBX_DATABASE_PASSWORD", "DB_PASSWORD", "MYSQL_PWD"]) {
      if (env[key] !== undefined) invalid(`${key} must not be passed to QueryMind`);
    }
  }

  return {
    command,
    args,
    ...(connectionId ? { connectionId } : {}),
    ...(connectionName ? { connectionName } : {}),
    ...(database ? { database } : {}),
    databases,
    ...(dataDir ? { dataDir } : {}),
    ...(secretKeyFile ? { secretKeyFile } : {}),
    deployment,
  };
}

export function dbxChildEnvironment(env: NodeJS.ProcessEnv = process.env, config = dbxRuntimeConfig(env)): Record<string, string> {
  const child: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "LANG", "TMPDIR"]) {
    const value = env[key];
    if (value) child[key] = value;
  }
  if (config.deployment === "server") {
    child.DBX_DATA_DIR = config.dataDir!;
    child.DBX_SECRET_KEY_FILE = config.secretKeyFile!;
    child.DBX_MCP_TRANSPORT = "stdio";
    child.DBX_MCP_SCOPE_CONNECTION_ID = config.connectionId!;
    if (config.databases.length === 1) child.DBX_MCP_SCOPE_DATABASE = config.databases[0]!;
  }
  return child;
}

export function assertDbxServerFiles(config: DbxRuntimeConfig, stat = statSync): void {
  if (config.deployment !== "server") return;
  if (!config.dataDir || !isAbsolute(config.dataDir)) invalid("DBX_DATA_DIR must be an absolute path");
  if (!config.secretKeyFile || !isAbsolute(config.secretKeyFile)) invalid("DBX_SECRET_KEY_FILE must be an absolute path");
  const data = stat(config.dataDir);
  if (!data.isDirectory() || (data.mode & 0o077) !== 0) invalid("DBX_DATA_DIR must be a private directory");
  const secret = stat(config.secretKeyFile);
  if (!secret.isFile() || (secret.mode & 0o077) !== 0) invalid("DBX_SECRET_KEY_FILE must be a private file");
}

function parseArgs(value: string | undefined, externalCommand: boolean, fixtureArgs: string[]): string[] {
  if (!value?.trim()) return externalCommand ? [] : fixtureArgs;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    invalid("DBX_MCP_ARGS must be valid JSON");
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) invalid("DBX_MCP_ARGS must be a string array");
  return parsed as string[];
}

function parseList(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(/[;,]/).map((item) => item.trim()).filter(Boolean))];
}

function invalid(message: string): never {
  throw Object.assign(new Error(`Invalid DBX runtime configuration: ${message}`), { code: "dbx_config_invalid" });
}
