import type { StructuredResult, ValidationCheck, ValidationReport } from "./types.ts";

export function validateResult(result: StructuredResult): ValidationReport {
  const checks: ValidationCheck[] = [];
  if (result.columns.some((column) => !column.trim()) || new Set(result.columns).size !== result.columns.length) {
    checks.push({ name: "columns", status: "failed", message: "结果列名缺失或重复" });
  }
  if (result.columns.length === 0 && result.rows.length > 0) {
    checks.push({ name: "columns", status: "failed", message: "有数据行的结果需要列名" });
  }
  if (result.columnTypes && result.columnTypes.length !== result.columns.length) {
    checks.push({ name: "columns", status: "failed", message: "结果列类型数量与列名数量不一致" });
  }
  checkRows(result, checks);
  checkCompleteness(result, checks);
  checkNumericValues(result, checks);
  const errors = checks.filter(({ status }) => status === "failed").map(({ message }) => message);
  const warnings = checks.filter(({ status }) => status === "warning").map(({ message }) => message);
  return { ok: errors.length === 0, checks, errors, warnings };
}

function checkRows(result: StructuredResult, checks: ValidationCheck[]): void {
  const widthMismatch = result.rows.some((row) => row.length !== result.columns.length);
  if (widthMismatch) {
    checks.push({ name: "row_shape", status: "failed", message: "结果行字段数量与列数量不一致" });
    return;
  }
  if (!Number.isSafeInteger(result.rowCount) || result.rowCount < 0) {
    checks.push({ name: "row_count", status: "failed", message: "结果行数必须是非负整数" });
    return;
  }
  if (result.rowCount !== result.rows.length) {
    checks.push({ name: "row_count", status: "failed", message: "结果声明行数与返回数据行数不一致" });
    return;
  }
  checks.push({ name: "row_shape", status: "passed", message: "结果行字段数量一致" });
  if (result.rowCount === 0) checks.push({ name: "empty_result", status: "warning", message: "查询结果为空，项目不对空结果作业务解释" });
}

function checkCompleteness(result: StructuredResult, checks: ValidationCheck[]): void {
  const incomplete = result.complete !== true || result.truncated === true || result.hasMore === true;
  checks.push(incomplete
    ? { name: "completeness", status: "failed", message: "结果缺少完整性确认，或存在截断和未取完数据" }
    : { name: "completeness", status: "passed", message: "结果未标记截断且数据完整" });
}

function checkNumericValues(result: StructuredResult, checks: ValidationCheck[]): void {
  const numeric = result.columns.map((_, index) => /^(?:(?:tiny|small|medium|big)?int(?:eger)?|number|numeric|decimal|float|double|real)\b/i.test(
    result.columnTypes?.[index] ?? "",
  ));
  for (const [rowIndex, row] of result.rows.entries()) {
    for (const [index, value] of row.entries()) {
      if (value === null) continue;
      const valid = typeof value === "number" ? Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))
        : !numeric[index] || (typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value));
      if (valid) continue;
      checks.push({ name: "numeric_values", status: "failed", message: `${result.columns[index]} 第 ${rowIndex + 1} 行数值无效或无法保留精度` });
      return;
    }
  }
  checks.push({ name: "numeric_values", status: "passed", message: "结果的数值字段通过检查" });
}
