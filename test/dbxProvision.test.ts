import test from "node:test";
import assert from "node:assert/strict";
import { buildDbxConnectionRequest } from "../server/dbxProvision.ts";

test("builds a headless MySQL connection request without changing credentials", () => {
  const request = buildDbxConnectionRequest({
    name: "production-readonly",
    host: "db.internal",
    port: 13306,
    username: "readonly-user",
    password: "synthetic-password",
    database: "analytics",
  });

  assert.deepEqual(request, {
    name: "production-readonly",
    db_type: "mysql",
    host: "db.internal",
    port: 13306,
    username: "readonly-user",
    password: "synthetic-password",
    database: "analytics",
    ssl: false,
  });
});
