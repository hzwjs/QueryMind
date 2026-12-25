import { parse, type Node, type WithClause } from "sql-parser-cst";
import type { QueryParameter, SchemaEvidence } from "./types.ts";

type SqlArgs = { sql: string; database?: string; parameters?: QueryParameter[] };
type TableBinding = { name: string; physical?: { database?: string; table: string; alias: boolean } };
type QueryScope = { tables: TableBinding[]; outer?: QueryScope };

export function effectiveQueryDatabase(database?: string): string | undefined {
  return assertConfiguredQueryDatabase(process.env.DBX_DATABASE?.trim() || database?.trim());
}

export function configuredQueryDatabases(): string[] {
  return [...new Set((process.env.DBX_DATABASES || "")
    .split(/[;,]/).map((value) => value.trim()).filter(Boolean))];
}

export function assertConfiguredQueryDatabase(database?: string): string | undefined {
  const selected = database?.trim() || undefined;
  const allowed = configuredQueryDatabases();
  if (selected && allowed.length && !allowed.includes(selected)) {
    sqlError(`数据库 ${JSON.stringify(selected)} 不在服务配置的授权库范围内。`, "dbx_database_scope");
  }
  return selected;
}

function sqlError(message: string, code = "sql_invalid"): never {
  throw Object.assign(new Error(message), { code });
}

export function validateNativeSql(args: SqlArgs, evidence?: SchemaEvidence): string | undefined {
  let program: ReturnType<typeof parse>;
  try {
    program = parse(args.sql, { dialect: "mysql", paramTypes: ["?"], includeComments: true, includeRange: true });
  } catch {
    sqlError("需要一条可解析的 MySQL 只读 SELECT，参数使用独立的 ? 占位符。");
  }
  const statements = program.statements.filter((statement) => statement.type !== "empty");
  if (statements.length !== 1 || !isSelect(statements[0])) {
    sqlError("每次执行接受一条只读 SELECT。");
  }

  const defaultDatabase = effectiveQueryDatabase(args.database);
  const sources = new Map<string | undefined, Set<string>>();
  const unqualifiedTables = new Set<string>();
  const handledWith = new Set<WithClause>();
  const relationNames = new Set<Node>();
  const missingColumns = new Set<string>();
  let placeholders = 0;

  function recordTable(table: Node, ctes: ReadonlySet<string>, scope: QueryScope, alias?: string): void {
    switch (table.type) {
      case "identifier":
        if (ctes.has(table.name)) scope.tables.push({ name: alias ?? table.name });
        else {
          unqualifiedTables.add(table.name);
          addSource(defaultDatabase, table.name, scope, alias);
        }
        return;
      case "member_expr":
        if (table.object.type === "identifier" && table.property.type === "identifier") {
          relationNames.add(table);
          addSource(table.object.name, table.property.name, scope, alias);
          return;
        }
        break;
      case "join_expr":
        recordTable(table.left, ctes, scope);
        recordTable(table.right, ctes, scope);
        return;
      case "alias":
        recordTable(table.expr, ctes, scope, table.alias.name);
        return;
      case "paren_expr":
      case "lateral_derived_table":
        recordTable(table.expr, ctes, scope, alias);
        return;
      case "partitioned_table":
        recordTable(table.table, ctes, scope, alias);
        return;
      case "select_stmt":
      case "compound_select_stmt":
        if (alias) scope.tables.push({ name: alias });
        return;
      case "dual_table":
        return;
    }
    sqlError("无法确定 FROM 中的物理表来源。");
  }

  function addSource(database: string | undefined, table: string, scope: QueryScope, alias?: string) {
    database = assertConfiguredQueryDatabase(database);
    const tables = sources.get(database) ?? new Set<string>();
    tables.add(table);
    sources.set(database, tables);
    scope.tables.push({ name: alias ?? table, physical: { database, table, alias: alias !== undefined } });
  }

  function description(database: string | undefined, table: string) {
    return evidence?.tables.find((entry) => entry.name === table && entry.columns.length > 0 &&
      (entry.database ?? evidence.database) === database);
  }

  function checkColumn(reference: Extract<Node, { type: "member_expr" }>, scope?: QueryScope): void {
    if (relationNames.has(reference) || reference.property.type !== "identifier") return;
    const qualifier = reference.object;
    const table = qualifier.type === "identifier" ? qualifier
      : qualifier.type === "member_expr" && qualifier.property.type === "identifier" ? qualifier.property : undefined;
    const database = qualifier.type === "member_expr" && qualifier.object.type === "identifier" ? qualifier.object.name : undefined;
    if (!table || (qualifier.type !== "identifier" && database === undefined)) return;
    for (let current = scope; current; current = current.outer) {
      // Leave unqualified and ambiguous name resolution to the database.
      const matches = current.tables.filter((binding) => binding.name.toLowerCase() === table.name.toLowerCase() &&
        (database === undefined || (binding.physical?.database === database && !binding.physical.alias)));
      if (!matches.length) continue;
      const [match] = matches;
      if (matches.length !== 1 || !match?.physical || match.name !== table.name) return;
      const columns = description(match.physical.database, match.physical.table)?.columns;
      const name = reference.property.name.toLowerCase();
      if (columns && !columns.some((column) => column.name.toLowerCase() === name)) {
        missingColumns.add(`${database !== undefined ? database + "." : ""}${table.name}.${reference.property.name}`);
      }
      return;
    }
  }

  function walk(value: unknown, ctes: ReadonlySet<string>, scope?: QueryScope): void {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, ctes, scope);
      return;
    }
    if (!value || typeof value !== "object" || !("type" in value)) return;
    const node = value as Node | { type: "block_comment"; text: string } | { type: "line_comment"; text: string };
    if (node.type === "block_comment" || node.type === "line_comment") {
      if ((node.type === "block_comment" && /^\/\*(?:[Mm]!|[!+])/.test(node.text)) ||
          (node.type === "line_comment" && node.text.startsWith("--") && !/^--[\t\r\n\f\v ]/.test(node.text))) {
        sqlError("查询不支持执行型注释、优化器指令和不符合 MySQL 语法的行注释。");
      }
      return;
    }
    if (node.type.endsWith("_stmt") && !isSelect(node)) sqlError("查询只接受只读 SELECT。");
    if (node.type.startsWith("into_") || node.type === "for_clause" || node.type === "lock_in_share_mode_clause" ||
        node.type === "variable" ||
        (node.type === "binary_expr" && node.operator === ":=")) {
      sqlError("查询不支持写入、锁定读取和会话变量。");
    }
    if (node.type === "string_literal" && node.text.includes("\\")) {
      sqlError("含反斜线的字符串值需要用参数绑定，避免受连接的字符串转义模式影响。");
    }
    if (node.type === "func_call") {
      const { name, args } = node;
      if (name.type !== "identifier" || !/^[a-z_][a-z_0-9]*$/i.test(name.text) ||
          !readOnlyFunctions.has(name.text.toUpperCase()) ||
          (args && name.range?.[1] !== args.range?.[0])) {
        sqlError("查询函数须为已支持的 MySQL 只读内建函数，函数名不使用限定符、引号或括号前空白。");
      }
    }
    if (node.type === "parameter") placeholders++;
    if (node.type === "member_expr") {
      checkColumn(node, scope);
      if (node.object.type === "member_expr") relationNames.add(node.object);
    }
    if (isSelect(node)) {
      // The parser attaches WITH to the leftmost SELECT of a set operation.
      const withClause = leadingWith(node);
      if (withClause && !handledWith.has(withClause)) {
        handledWith.add(withClause);
        const local = new Set(ctes);
        for (const cte of withClause.tables.items) {
          if (withClause.recursiveKw) local.add(cte.table.name);
          walk(cte, local, scope);
          local.add(cte.table.name);
        }
        const { tables: { items: _items, ...list }, ...withFields } = withClause;
        walk(Object.values(withFields), ctes);
        walk(Object.values(list), ctes);
        ctes = local;
      }
    }
    if (node.type === "with_clause") return;
    if (node.type === "select_stmt") {
      scope = { tables: [], outer: scope };
      for (const clause of node.clauses) {
        if (clause.type === "from_clause") recordTable(clause.expr, ctes, scope);
        if (clause.type === "table_clause") recordTable(clause.table, ctes, scope);
      }
    }
    for (const child of Object.values(node)) walk(child, ctes, scope);
  }

  walk(program, new Set());
  const parameters = args.parameters ?? [];
  if (placeholders !== parameters.length) {
    sqlError(`SQL parameters: expected ${placeholders} for ? placeholders, received ${parameters.length}`);
  }
  if (parameters.some(({ type, value }) => !type.trim() ||
      (value !== null && typeof value !== "string" && typeof value !== "boolean" &&
        !(typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))))) {
    sqlError("SQL 参数需要类型及标量值，大整数使用字符串绑定。");
  }

  const missing: string[] = [];
  let missingUnqualified = false;
  for (const [database, tables] of sources) {
    for (const table of tables) {
      if (description(database, table)) continue;
      missing.push(database === undefined ? table : `${database}.${table}`);
      if (database === defaultDatabase && unqualifiedTables.has(table)) missingUnqualified = true;
    }
  }
  if (missing.length) {
    const requestedDatabase = args.database?.trim();
    if (missingUnqualified && defaultDatabase && requestedDatabase && defaultDatabase !== requestedDatabase) {
      sqlError(`缺少本轮表结构描述 ${missing.join("、")}。execute_sql.database 参数 ${JSON.stringify(requestedDatabase)} 未覆盖服务配置 DBX_DATABASE ${JSON.stringify(defaultDatabase)}，未限定库名的物理表使用该默认库。需要查其他获准的库时，请在 SQL 中写 \`库名\`.\`表名\`，并核对该库表的本轮 Schema 描述。`, "schema_describe_required");
    }
    sqlError(`缺少本轮表结构描述 ${missing.join("、")}，请调用 schema_describe。`, "schema_describe_required");
  }
  if (missingColumns.size) {
    sqlError(`表结构描述中找不到列 ${[...missingColumns].join("、")}。`, "schema_describe_required");
  }
  return defaultDatabase;
}

function isSelect(node: Node): node is Extract<Node, { type: "select_stmt" | "compound_select_stmt" }> {
  return node.type === "select_stmt" || node.type === "compound_select_stmt";
}

function leadingWith(node: Extract<Node, { type: "select_stmt" | "compound_select_stmt" }>): WithClause | undefined {
  const left = node.type === "compound_select_stmt" ? node.left : node;
  if (!isSelect(left)) return;
  return left.type === "select_stmt" ? left.clauses.find((clause) => clause.type === "with_clause") : leadingWith(left);
}

// MySQL resolves unquoted, unqualified native calls before stored routines.
// Limit calls to built-ins that compute values without changing session state or reading external files.
// https://dev.mysql.com/doc/refman/8.0/en/built-in-function-reference.html
const readOnlyFunctions = new Set(`
  AVG BIT_AND BIT_OR BIT_XOR COUNT GROUP_CONCAT GROUPING MAX MIN STD STDDEV
  STDDEV_POP STDDEV_SAMP SUM VARIANCE VAR_POP VAR_SAMP
  CUME_DIST DENSE_RANK FIRST_VALUE LAG LAST_VALUE LEAD NTH_VALUE NTILE
  PERCENT_RANK RANK ROW_NUMBER
  CASE CAST COALESCE CONVERT ELT FIELD GREATEST IF IFNULL INTERVAL ISNULL LEAST NULLIF
  ABS ACOS ASIN ATAN ATAN2 CEIL CEILING CONV COS COT CRC32 DEGREES EXP FLOOR
  LN LOG LOG10 LOG2 MOD PI POW POWER RADIANS RAND ROUND SIGN SIN SQRT TAN TRUNCATE
  ASCII BIN BIT_COUNT BIT_LENGTH CHAR CHARACTER_LENGTH CHAR_LENGTH CONCAT CONCAT_WS
  EXPORT_SET FIND_IN_SET FORMAT FROM_BASE64 HEX INSERT INSTR LCASE LEFT LENGTH
  LOCATE LOWER LPAD LTRIM MAKE_SET MID OCT OCTET_LENGTH ORD POSITION
  QUOTE REGEXP_INSTR REGEXP_LIKE REGEXP_REPLACE REGEXP_SUBSTR REPEAT REPLACE REVERSE
  RIGHT RPAD RTRIM SOUNDEX SPACE STRCMP SUBSTR SUBSTRING SUBSTRING_INDEX TO_BASE64
  TRIM UCASE UNHEX UPPER WEIGHT_STRING
  ADDDATE ADDTIME CONVERT_TZ CURDATE CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP
  CURTIME DATE DATE_ADD DATE_FORMAT DATE_SUB DATEDIFF DAY DAYNAME DAYOFMONTH
  DAYOFWEEK DAYOFYEAR EXTRACT FROM_DAYS FROM_UNIXTIME GET_FORMAT HOUR LAST_DAY
  LOCALTIME LOCALTIMESTAMP MAKEDATE MAKETIME MICROSECOND MINUTE MONTH MONTHNAME
  NOW PERIOD_ADD PERIOD_DIFF QUARTER SEC_TO_TIME SECOND STR_TO_DATE SUBDATE
  SUBTIME SYSDATE TIME TIME_FORMAT TIME_TO_SEC TIMEDIFF TIMESTAMP TIMESTAMPADD
  TIMESTAMPDIFF TO_DAYS TO_SECONDS UNIX_TIMESTAMP UTC_DATE UTC_TIME UTC_TIMESTAMP
  WEEK WEEKDAY WEEKOFYEAR YEAR YEARWEEK
  JSON_ARRAY JSON_ARRAYAGG JSON_ARRAY_APPEND JSON_ARRAY_INSERT JSON_CONTAINS
  JSON_CONTAINS_PATH JSON_DEPTH JSON_EXTRACT JSON_INSERT JSON_KEYS JSON_LENGTH JSON_MERGE
  JSON_MERGE_PATCH JSON_MERGE_PRESERVE JSON_OBJECT JSON_OBJECTAGG JSON_PRETTY JSON_QUOTE
  JSON_REMOVE JSON_REPLACE JSON_SEARCH JSON_SET JSON_STORAGE_FREE JSON_STORAGE_SIZE
  JSON_TYPE JSON_UNQUOTE JSON_VALID
`.trim().split(/\s+/));
