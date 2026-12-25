import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertDbxServerFiles, dbxChildEnvironment, dbxRuntimeConfig } from "../server/dbxRuntime.ts";

test("server DBX runtime requires a headless stdio profile", () => {
  const config = dbxRuntimeConfig({
    QUERYMIND_DEPLOYMENT: "server",
    DBX_MCP_COMMAND: "/opt/querymind/dbx/bin/dbx-mcp",
    DBX_MCP_ARGS: '["--transport","stdio"]',
    DBX_CONNECTION_ID: "server-connection",
    DBX_DATABASE: "analytics",
    DBX_DATABASES: "analytics",
    DBX_DATA_DIR: "/var/lib/querymind/dbx",
    DBX_SECRET_KEY_FILE: "/run/secrets/querymind-dbx-secret-key",
  });

  assert.deepEqual(config, {
    command: "/opt/querymind/dbx/bin/dbx-mcp",
    args: ["--transport", "stdio"],
    connectionId: "server-connection",
    database: "analytics",
    databases: ["analytics"],
    dataDir: "/var/lib/querymind/dbx",
    secretKeyFile: "/run/secrets/querymind-dbx-secret-key",
    deployment: "server",
  });
});

test("DBX child receives server runtime values without unrelated secrets", () => {
  const env = {
    QUERYMIND_DEPLOYMENT: "server",
    DBX_MCP_COMMAND: "/opt/querymind/dbx/bin/dbx-mcp",
    DBX_MCP_ARGS: '["--transport","stdio"]',
    DBX_CONNECTION_ID: "server-connection",
    DBX_DATABASE: "analytics",
    DBX_DATABASES: "analytics",
    DBX_DATA_DIR: "/var/lib/querymind/dbx",
    DBX_SECRET_KEY_FILE: "/run/secrets/querymind-dbx-secret-key",
    PATH: "/usr/bin",
    HOME: "/srv/querymind",
    LANG: "C.UTF-8",
    MAGPIE_API_KEY: "do-not-forward",
  };

  const child = dbxChildEnvironment(env);

  assert.deepEqual(child, {
    PATH: "/usr/bin",
    HOME: "/srv/querymind",
    LANG: "C.UTF-8",
    DBX_DATA_DIR: "/var/lib/querymind/dbx",
    DBX_SECRET_KEY_FILE: "/run/secrets/querymind-dbx-secret-key",
    DBX_MCP_TRANSPORT: "stdio",
    DBX_MCP_SCOPE_CONNECTION_ID: "server-connection",
    DBX_MCP_SCOPE_DATABASE: "analytics",
  });
});

test("multi-database server runtime does not narrow DBX to the default database", () => {
  const child = dbxChildEnvironment({
    QUERYMIND_DEPLOYMENT: "server",
    DBX_MCP_COMMAND: "/opt/querymind/dbx/bin/dbx-mcp",
    DBX_MCP_ARGS: '["--transport","stdio"]',
    DBX_CONNECTION_ID: "server-connection",
    DBX_DATABASE: "easygo_member",
    DBX_DATABASES: "easygo_member,easygo_trade",
    DBX_DATA_DIR: "/var/lib/querymind/dbx",
    DBX_SECRET_KEY_FILE: "/run/secrets/querymind-dbx-secret-key",
  });

  assert.equal(child.DBX_MCP_SCOPE_CONNECTION_ID, "server-connection");
  assert.equal(child.DBX_MCP_SCOPE_DATABASE, undefined);
});

test("server DBX runtime rejects missing secret path and database password", () => {
  assert.throws(() => dbxRuntimeConfig({
    QUERYMIND_DEPLOYMENT: "server",
    DBX_MCP_COMMAND: "/opt/querymind/dbx/bin/dbx-mcp",
    DBX_MCP_ARGS: '["--transport","stdio"]',
    DBX_CONNECTION_ID: "server-connection",
    DBX_DATABASE: "analytics",
    DBX_DATABASES: "analytics",
    DBX_DATA_DIR: "/var/lib/querymind/dbx",
  }), /DBX_SECRET_KEY_FILE/);

  assert.throws(() => dbxRuntimeConfig({
    QUERYMIND_DEPLOYMENT: "server",
    DBX_MCP_COMMAND: "/opt/querymind/dbx/bin/dbx-mcp",
    DBX_MCP_ARGS: '["--transport","stdio"]',
    DBX_CONNECTION_ID: "server-connection",
    DBX_DATABASE: "analytics",
    DBX_DATABASES: "analytics",
    DBX_DATA_DIR: "/var/lib/querymind/dbx",
    DBX_SECRET_KEY_FILE: "/run/secrets/querymind-dbx-secret-key",
    DBX_DATABASE_PASSWORD: "must-not-be-here",
  }), /DBX_DATABASE_PASSWORD/);
});

test("server DBX runtime requires the default database in the allowlist", () => {
  assert.throws(() => dbxRuntimeConfig({
    QUERYMIND_DEPLOYMENT: "server",
    DBX_MCP_COMMAND: "/opt/querymind/dbx/bin/dbx-mcp",
    DBX_MCP_ARGS: '["--transport","stdio"]',
    DBX_CONNECTION_ID: "server-connection",
    DBX_DATABASE: "easygo_member",
    DBX_DATABASES: "easygo_trade,easygo_equity",
    DBX_DATA_DIR: "/var/lib/querymind/dbx",
    DBX_SECRET_KEY_FILE: "/run/secrets/querymind-dbx-secret-key",
  }), /DBX_DATABASE.*DBX_DATABASES/);
});

test("server DBX runtime checks data directory and secret file permissions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "querymind-dbx-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const secretKeyFile = join(root, "dbx-secret-key");
  await mkdir(dataDir, { mode: 0o700 });
  await writeFile(secretKeyFile, "test-key", { mode: 0o600 });
  const config = dbxRuntimeConfig({
    QUERYMIND_DEPLOYMENT: "server",
    DBX_MCP_COMMAND: "/opt/querymind/dbx/bin/dbx-mcp",
    DBX_MCP_ARGS: '["--transport","stdio"]',
    DBX_CONNECTION_ID: "server-connection",
    DBX_DATABASE: "analytics",
    DBX_DATABASES: "analytics",
    DBX_DATA_DIR: dataDir,
    DBX_SECRET_KEY_FILE: secretKeyFile,
  });

  assert.doesNotThrow(() => assertDbxServerFiles(config));
  await chmod(secretKeyFile, 0o644);
  assert.throws(() => assertDbxServerFiles(config), /DBX_SECRET_KEY_FILE/);
});
