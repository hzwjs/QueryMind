/// <reference lib="es2023.intl" />
import { arr, bool, compile, int, lit, nul, num, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";
import type { JsonValue } from "@earendil-works/chord/json";
import { readOptions } from "./agentRead.ts";
import type { MvpResult } from "./types.ts";

const label = str({ minLength: 1, pattern: "\\S" });
const title = opt(str({ minLength: 1, pattern: "\\S", description: "组件标题。" }));
const format = opt(oneOf(["text", "number", "percent", "ratio"], {
  description: "ratio 把 1 显示为 100%，percent 把 1 显示为 1%。text 保留原值，number 格式化数字。",
}));
const digits = opt(int({ minimum: 0, maximum: 20, description: "指定显示的小数位数，省略时保留数值精度。" }));
const field = str({ minLength: 1, description: "校验结果中的列名，须匹配大小写。" });
const blockSchema = union([
  obj({ kind: lit("heading"), text: label }),
  obj({ kind: lit("note"), text: label }),
  obj({
    kind: lit("metric"), label, field, format, digits,
    match: opt(obj({ field, value: union([str(), num(), bool(), nul()]) }, {
      description: "按 validate_result.rows 中的真实 JSON 值及其类型定位唯一行。数字字符串须按字符串传入。页面显示匹配字段和值。多行时与 aggregate 二选一，禁止同时使用。",
    })),
    aggregate: opt(oneOf(["sum", "constant"], {
      description: "sum 合计整列，constant 取每行相同的值。多行时与 match 二选一，禁止同时使用。",
    })),
  }),
  obj({ kind: lit("table"), title, columns: arr(obj({ field, label: opt(label), format, digits }), { minItems: 1 }) }),
  obj({ kind: oneOf(["bar", "line", "pie"]), title, categoryField: field, valueField: field, format, digits,
    rowNumbers: opt(arr(int({ minimum: 1 }), { minItems: 1,
      description: "选择此图的绘图行，按数组顺序取点。使用完整校验结果中从 1 起算的行号，不可重复。省略时绘制所有行，表格不受影响。" })),
  }),
]);

const renderParameters = {
  resultId: str({ minLength: 1, description: "本轮末次执行通过校验的结果标识，由 validate_result 返回。" }),
  layout: arr(obj({ items: arr(blockSchema, { minItems: 1, description: "此行并排显示的组件，按所给顺序排列。" }) }),
    { minItems: 1, description: "从上到下排列的组件行。" }),
};

const renderOpenUiSchema = obj(renderParameters);
export const renderOpenUiToolSchema = obj({ ...renderParameters, read: opt(readOptions) });

type Block = Static<typeof blockSchema>;
type FieldFormat = { format?: "text" | "number" | "percent" | "ratio"; digits?: number };
const validator = compile(renderOpenUiSchema);
const numberFormatters = new Map<string, Intl.NumberFormat>();

class BindingError extends Error {
  constructor(readonly field: string, message: string) { super(message); }
}

// The only executable syntax is emitted here. Both DB values and model copy are string literals.
export function renderOpenUi(result: MvpResult | undefined, input: unknown): string {
  if (!result?.validation?.ok) throw new Error("本轮末次执行尚无通过校验的结果，请调用 validate_result 核对该执行。");
  const parsed = validator.validate(input);
  if (!parsed.ok) throw new Error(parsed.errors.map(({ path, message }) => `${path} ${message}`).join("，"));
  const { resultId, layout } = parsed.value;
  if (resultId !== result.resultId) throw new Error("resultId 与本轮末次执行通过校验的结果不匹配，请使用该执行对应的结果标识。");
  const rows: string[] = [];
  const blocks: string[] = [];
  const lookup = columnLookup(result.columns);
  const rowIds = layout.map(({ items }, row) => {
    const ids = items.map((item, column) => {
      const id = `b${blocks.length}`;
      try {
        blocks.push(`${id} = ${bindBlock(result, item, lookup)}`);
      } catch (error) {
        const path = `layout[${row}].items[${column}]`;
        if (error instanceof BindingError) throw new Error(`${path}.${error.field} ${error.message}`);
        throw new Error(`${path} ${error instanceof Error ? error.message : String(error)}`);
      }
      return id;
    });
    rows.push(`r${row} = Row([${ids.join(", ")}])`);
    return `r${row}`;
  });
  return [`root = Stack([${rowIds.join(", ")}])`, ...rows, ...blocks].join("\n");
}

function columnLookup(columns: string[]) {
  const columnIndexes = new Map<string, number>();
  const duplicateColumns = new Set<string>();
  columns.forEach((name, index) => {
    if (columnIndexes.has(name)) duplicateColumns.add(name);
    else columnIndexes.set(name, index);
  });
  return (field: string) => {
    const index = columnIndexes.get(field);
    if (index === undefined || duplicateColumns.has(field)) throw new Error(`列 ${field} 不存在或重名，可用列为 ${columns.join(", ")}`);
    return index;
  };
}

function bindBlock(result: MvpResult, block: Block, column: (field: string) => number): string {
  const { rows } = result;
  const binding = (field: string, { format, digits }: FieldFormat) => ({ index: column(field), format, digits });
  const component = (name: string, ...args: string[]) => `${name}(${args.map((value) => JSON.stringify(value)).join(", ")})`;
  switch (block.kind) {
    case "heading": return component("Heading", block.text);
    case "note": return component("Note", block.text);
    case "metric": {
      const bound = binding(block.field, block);
      const { index } = bound;
      if (block.match && block.aggregate) throw new Error("match 与 aggregate 不能同时使用。");
      if (!rows.length && !block.match) throw new Error("空结果没有指标值。");
      let value: JsonValue;
      let scope = "";
      if (block.aggregate === "sum") {
        value = decimalSum(rows.map((row) => row[index]));
      } else if (block.aggregate === "constant") {
        const unique = new Set(rows.map((row) => row[index]));
        if (unique.size !== 1) throw new Error("constant 要求整列取值一致。");
        [value] = unique;
      } else {
        const match = block.match;
        const matchIndex = match && column(match.field);
        const selected = matchIndex === undefined ? rows : rows.filter((row) => row[matchIndex] === match!.value);
        if (selected.length !== 1) {
          const hint = "指标需要唯一一行，请用 match 精确选择或指定 aggregate。";
          if (match) throw new BindingError("match.value", `列 ${match.field} 匹配到 ${selected.length} 行，值与类型须与真实列值一致。${hint}`);
          throw new Error(`当前结果有 ${selected.length} 行。${hint}`);
        }
        const [single] = selected;
        value = single[index];
        if (match) scope = `${match.field} = ${plainText(match.value)}`;
      }
      return component("Metric", block.label, formatValue(value, bound), scope);
    }
    case "table": {
      const fields = block.columns.map((item) => ({ ...item, ...binding(item.field, item) }));
      const headers = fields.map((item) => item.label ?? item.field);
      const cells = rows.map((row) => fields.map((item) => formatValue(row[item.index], item)));
      return component("DataTable", block.title ?? "", JSON.stringify(headers), JSON.stringify(cells));
    }
    default: {
      const category = column(block.categoryField);
      const bound = binding(block.valueField, block);
      const value = bound.index;
      if (!rows.length) throw new Error("空结果没有可绘制的数据点。");
      const selected = block.rowNumbers;
      if (selected && (new Set(selected).size !== selected.length || selected.some((number) => number > rows.length))) {
        throw new BindingError("rowNumbers", `行号须在 1 至 ${rows.length} 之间，不能重复。`);
      }
      const points = selected?.map((number) => rows[number - 1]) ?? rows;
      const categories = points.map((row) => plainText(row[category]));
      const values = points.map((row, offset) => {
        try { return Number(numericText(row[value])); }
        catch {
          throw new BindingError("valueField", `第 ${selected?.[offset] ?? offset + 1} 行含空值或非数值，rowNumbers 可指定绘图行。`);
        }
      });
      if (block.kind === "pie" && (values.some((item) => item < 0) || !values.some((item) => item > 0))) {
        throw new Error("饼图需要非负数且总和大于零。");
      }
      const labels = points.map((row) => formatValue(row[value], bound));
      return component("Chart", block.kind, block.title ?? "", JSON.stringify(categories), JSON.stringify(values), JSON.stringify(labels));
    }
  }
}

function plainText(value: JsonValue): string {
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function numericText(value: JsonValue): `${number}` {
  if ((typeof value !== "number" && typeof value !== "string") ||
      !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(String(value)) || !Number.isFinite(Number(value))) {
    throw new Error("指定列含空值或非数值，无法作数值处理。");
  }
  return String(value) as `${number}`;
}

function formatValue(value: JsonValue, { format, digits }: FieldFormat): string {
  if (value === null || (!format && digits === undefined)) return plainText(value);
  if (format === "text") {
    if (digits !== undefined) throw new Error("文本格式不接受 digits。");
    return plainText(value);
  }
  // Intl in Node 22 accepts decimal strings without the rounding of Number(value).
  const key = `${format ?? "number"}:${digits ?? ""}`;
  let formatter = numberFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat("zh-CN", {
      style: format === "ratio" ? "percent" : "decimal",
      minimumFractionDigits: digits ?? 0, maximumFractionDigits: digits ?? 20,
    });
    numberFormatters.set(key, formatter);
  }
  return formatter.format(numericText(value)) + (format === "percent" ? "%" : "");
}

// Sum only when the model requests it. Preserve DB decimal strings and large integers.
function decimalSum(values: JsonValue[]): string {
  let units = 0n;
  let scale = 0;
  for (const value of values) {
    const text = numericText(value);
    if (/[eE]/.test(text)) throw new Error("sum 需要十进制数，请在查询中计算科学计数法数值的合计。");
    const digits = text.split(".")[1]?.length ?? 0;
    if (digits > scale) units *= 10n ** BigInt(digits - scale);
    scale = Math.max(scale, digits);
    units += BigInt(text.replace(".", "")) * 10n ** BigInt(scale - digits);
  }
  if (!scale) return String(units);
  const magnitude = (units < 0n ? -units : units).toString().padStart(scale + 1, "0");
  return `${units < 0n ? "-" : ""}${magnitude.slice(0, -scale)}.${magnitude.slice(-scale)}`;
}
