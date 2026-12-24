import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import type { EvidenceRecord, TurnOutput } from "../server/types.ts";

export type RegressionCaseDefinition = {
  name: string;
  question: string;
  expectedStatus: "ready" | "failed";
  expectView?: boolean;
  requiredTools?: string[];
  forbiddenTools?: string[];
  requiredEvidenceKinds?: EvidenceRecord["kind"][];
  requireValidation?: boolean;
  minimumRowCount?: number;
  expectedColumns?: string[];
  expectedColumnsAny?: string[][];
  expectedRowsSha256?: string;
};

type RegressionCaseOutput = TurnOutput & {
  startedTools: string[];
};

export type RegressionCaseSummary = {
  name: string;
  status: TurnOutput["status"];
  validation: boolean | undefined;
  startedTools: string[];
  evidenceKinds: string[];
  rowCount?: number;
  rowsSha256?: string;
};

export function assertRegressionOutput(definition: RegressionCaseDefinition, { status, answer, evidence, result, startedTools }: RegressionCaseOutput): RegressionCaseSummary {
  assert.equal(status, definition.expectedStatus, `${definition.name}: unexpected result status`);
  if (status === "ready") assert.ok(answer.trim() || result?.openui, "empty reply");
  assertSubsequence(startedTools, definition.requiredTools ?? [], `${definition.name}: required tools`);
  for (const tool of definition.forbiddenTools ?? []) {
    assert.equal(startedTools.includes(tool), false, `${definition.name}: forbidden tool was called: ${tool}`);
  }
  const evidenceKinds = new Set(evidence.map(({ kind }) => kind));
  for (const kind of definition.requiredEvidenceKinds ?? []) {
    assert.equal(evidenceKinds.has(kind), true, `${definition.name}: missing evidence kind: ${kind}`);
  }
  if (result) assert.equal(result.rows.length, result.rowCount, `${definition.name}: returned rows do not match rowCount`);
  if (definition.requireValidation || definition.expectView || result?.openui !== undefined) {
    assert.equal(result?.validation?.ok, true, `${definition.name}: validation did not pass`);
  }
  if (definition.expectView === false) assert.equal(result?.openui, undefined, "unexpected OpenUI output");
  if (definition.expectView || result?.openui !== undefined) {
    assertSubsequence(startedTools, ["execute_sql", "validate_result", "render_openui"], "presentation order");
    assert.ok(result?.openui?.trim(), "missing OpenUI output");
  }
  if (definition.minimumRowCount !== undefined) assert.ok(result && result.rowCount >= definition.minimumRowCount, `${definition.name}: row count is below minimum`);
  const expectedColumnSets = [
    ...(definition.expectedColumns ? [definition.expectedColumns] : []),
    ...(definition.expectedColumnsAny ?? []),
  ];
  if (expectedColumnSets.length) {
    const matches = expectedColumnSets.some((columns) => JSON.stringify(result?.columns) === JSON.stringify(columns));
    assert.equal(matches, true, `${definition.name}: columns differ`);
  }
  const rowsSha256 = definition.expectedRowsSha256 && result && createHash("sha256").update(JSON.stringify(result.rows)).digest("hex");
  if (definition.expectedRowsSha256) assert.equal(rowsSha256, definition.expectedRowsSha256, `${definition.name}: row fingerprint differs`);
  return {
    name: definition.name,
    status,
    validation: result?.validation?.ok,
    startedTools,
    evidenceKinds: [...evidenceKinds],
    rowCount: result?.rowCount,
    rowsSha256,
  };
}

function assertSubsequence(actual: string[], expected: string[], message: string): void {
  if (!expected.length) return;
  let cursor = 0;
  for (const item of actual) {
    if (item === expected[cursor]) cursor += 1;
    if (cursor === expected.length) return;
  }
  assert.fail(`${message}. expected subsequence ${expected.join(" -> ")}, actual ${actual.join(" -> ")}`);
}
