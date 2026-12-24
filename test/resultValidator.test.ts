import assert from "node:assert/strict";
import test from "node:test";
import { validateResult } from "../server/resultValidator.ts";
import type { StructuredResult } from "../server/types.ts";

const complete: StructuredResult = {
  columns: ["label", "total"], columnTypes: ["text", "decimal"],
  rows: [["one", "9007199254740993.25"]], rowCount: 1, complete: true,
};

test("accepts confirmed complete results and keeps exact decimal values", () => {
  assert.equal(validateResult(complete).ok, true);
  assert.equal(validateResult({ ...complete, rows: [["one", null]] }).ok, true);
  assert.equal(validateResult({ ...complete, rows: [], rowCount: 0 }).ok, true);
  assert.equal(validateResult({ columns: [], rows: [], rowCount: 0, complete: true }).ok, true);
});

test("rejects unsupported completeness claims", () => {
  for (const flags of [{ complete: false }, { hasMore: true }, { truncated: true }]) {
    assert.ok(validateResult({ ...complete, ...flags }).checks.some(
      ({ name, status }) => name === "completeness" && status === "failed",
    ));
  }
});

test("rejects duplicate headers, malformed rows and inaccurate row counts", () => {
  for (const values of [
    { columns: ["label", "label"] }, { columns: ["label", ""] },
    { rows: [["one"]] }, { rowCount: 2 }, { rowCount: -1 }, { rowCount: 1.25 },
  ]) assert.equal(validateResult({ ...complete, ...values }).ok, false);
});

test("rejects invalid and imprecise numeric data", () => {
  for (const value of ["not numeric", 9_007_199_254_740_992, Infinity, "0xff", ""]) {
    assert.equal(validateResult({ ...complete, rows: [["one", value]] }).ok, false);
  }
});
