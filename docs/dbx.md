# DBX MCP 接入与查询校验

[系统架构](README.md) · [启动配置](../README.md) · [验证与排障](validation.md)

[工具扩展](../server/piTools.ts) 持有本轮的表描述、执行回执与结果附件。[DBX 适配器](../server/dbxMcpClient.ts) 通过标准输入输出调用 MCP，负责执行前检查、参数传递、结果读取与取消。

## 连接与权限

| 环境变量 | 行为 |
|---|---|
| `DBX_MCP_COMMAND` | 受信任的 DBX MCP 命令。缺省时启动项目的模拟 MCP |
| `DBX_MCP_ARGS` | 启动参数，格式为 JSON 字符串数组 |
| `DBX_CONNECTION_ID`、`DBX_CONNECTION_NAME` | 服务配置的连接选择器，模型没有连接切换参数 |
| `DBX_DATABASE` | 执行默认库，优先于查询参数的 `database` |
| `DBX_DATABASES` | QueryMind 允许检索、描述和执行的数据库，逗号或分号分隔 |
| `DBX_MCP_TOOL` | 由服务指定查询工具，须符合对应只读查询契约 |

### 服务器内置 stdio 部署

服务器模式设置 `QUERYMIND_DEPLOYMENT=server`，由 QueryMind 进程通过 stdio 启动服务器上的 `dbx-mcp`。生产配置需要 `DBX_MCP_COMMAND`、`DBX_MCP_ARGS`、`DBX_CONNECTION_ID`、`DBX_DATABASE`、`DBX_DATABASES`、`DBX_DATA_DIR` 和 `DBX_SECRET_KEY_FILE`。

`DBX_DATA_DIR` 指向服务器 DBX 数据目录，`DBX_SECRET_KEY_FILE` 指向服务器密钥管理提供的私有文件。QueryMind 只向 DBX 子进程传递 DBX 运行值，不传递模型密钥或数据库密码。数据库密码保留在 DBX 支持的加密连接配置中。

生产模式要求 stdio 传输、固定连接 ID、私有数据目录和私有密钥文件。DBX 桌面应用、macOS Keychain、用户目录连接库和本机 LaunchAgent 不属于服务器部署依赖。

`DBX_DATABASES` 是 QueryMind 的数据库允许列表。`schema_databases` 只返回允许列表中的 DBX 目录项，`schema_search`、`schema_describe` 和 `execute_sql` 在调用 DBX 前拒绝其他库。单库配置时，QueryMind 还向 DBX 子进程设置 `DBX_MCP_SCOPE_DATABASE`。多库配置时，DBX 当前没有多库范围变量，QueryMind 不设置单库范围，允许列表检查和只读 MySQL 账号的数据库授权共同形成边界。`DBX_DATABASE` 只决定未限定表名的默认库，生产配置应让它出现在 `DBX_DATABASES` 中。

**租户与行访问范围由数据源强制执行。** 配置受限的只读连接，限定可访问的库、表、视图与租户行，禁止写入、文件访问、危险函数和存储例程。DBX 的连接和全局策略影响执行权限。QueryMind 不根据列名补写租户条件，没有用户到数据库行的权限映射。浏览器会话归属保护的是会话与结果。一个服务实例共用同一套 DBX 连接配置，不能用它分隔权限不同的用户。

MCP 子进程接收服务进程的环境变量。使用受信任的命令和受控的运行环境，禁止把凭据写入项目。

## 知识引用与查询授权

企业知识会话可读取获准仓库与去除样例值的正式表结构，不注册业务 SQL、结果校验或渲染工具。普通会话可按版本查阅笔记引用的表结构。知识中的限定表名、列和业务说明供 Agent 分析，查询仍须取得本轮正式描述。个人结果附件不进入企业知识会话。回看知识条目、纠正说明和原件从持久目录读取，不触发 DBX 查询。

## 表结构与原生查询

`schema_databases` 供 Agent 查阅当前连接可见且被服务允许的库名。DBX 声明 `dbx_list_databases` 时，工具按服务配置的连接请求目录，再按 `DBX_DATABASES` 过滤。库名按来源顺序存入可回读原件，`tool.result` 记录数量。目录不改变默认库或正式描述。工具缺失、访问被拒或响应格式异常时返回目录不可用。空目录表示本次返回零项，未列出的名称不能据此判定为不存在。

`schema_search` 提供候选表，`catalogOnly` 可限定为表目录。使用空检索词浏览所选范围。未指定表时，普通关键词无匹配会返回空结果，单字按输入内容匹配。结果范围受来源完整度约束。检索词中的点号不提供库表归属。

Agent 通过 `schema_describe` 指定表名或 `database.table`，工具记录获得列信息的正式描述。历史回执、搜索候选和别的库中的同名表不能代替本轮描述。

跨会话检索命中后，Agent 可读取当时的结构和注释，使用历史中确认的名称批量请求本轮描述。适配器按库分组，按对象身份去重，跳过目录检索。DBX 缺少从授权到执行的版本证明，因此这条路径仍会读取当前表结构。旧记录的时间、连接显示名和历史执行成功都不能替代版本证明。

再次描述某张表时，先前登记的该表资格失效。回执缺列、身份冲突、访问被拒或补读失败时，旧登记不能恢复。同批其他获准对象保留各自的结果。并发描述按请求对象核对，迟到的旧响应不能覆盖后发请求的结果。每份正式描述使用单次回执，历史列和当前列不拼接。

`schema_describe.database` 选择描述范围，不切换 SQL 的默认库。服务配置的 `DBX_DATABASE` 优先于 `execute_sql.database`。未限定库名的物理表按生效默认库解析，SQL 写明的 `库名.表名` 使用原始限定。执行元数据的 `defaultDatabase` 表示未限定表名时的解析库，无法确定时省略。跨库查询的实际来源以 SQL 为准。

表目录可按 `offset`、`limit` 选段，`total` 描述工具取得的候选数量。DBX 的传输批次与模型选择的范围分开。批量描述标记截断时，适配器尝试取得单表定义，以单份快照替代，禁止合并不同版本的列。来源完整度分为完整、部分和未知。列名出现在目录中不能作为 SQL 授权依据。

`execute_sql` 接受原生 MySQL 查询。下面的例子需要支持绑定的结构化工具，表与列须有本轮证据。

```json
{
  "sql": "SELECT f.group_id, COUNT(*) AS n FROM facts AS f WHERE f.id > ? GROUP BY f.group_id",
  "parameters": [{ "type": "int", "value": 10 }]
}
```

[执行检查](../server/nativeSql.ts) 使用 `sql-parser-cst` 0.48.0（GPL-2.0-or-later）。旧的字符串检查无法区分嵌套作用域、别名、注释和字面量。解析树用于识别语句、物理来源、函数调用和占位符，原始 SQL 传给 DBX。检查不决定分组、指标、关联关系或展示方式。

- 接受单条只读查询，包括别名、复合连接、嵌套查询、CTE、集合运算和窗口表达式。无法解析或确定物理来源时拒绝执行。写入、导出、锁定读取、会话变量与执行型注释受限。
- 每个物理来源按生效库和表名核对正式描述。作用域内可定位到物理表的限定列对照列证据。派生列和无前缀列按数据库名称解析规则处理。常量与参数表达式没有物理来源。
- 函数调用限制为支持的 MySQL 只读内建函数，避免执行副作用未知的例程。函数名使用原始标识符，名称紧接左括号。支持范围见 [readOnlyFunctions](../server/nativeSql.ts)。
- 函数语法须通过解析器检查。当前版本可以解析 `GROUP_CONCAT(DISTINCT item ORDER BY item)`，含 `SEPARATOR` 子句的写法会返回 `sql_invalid`，请求不会送往 DBX。
- `parameters` 按占位符顺序提供类型和标量值，接受字符串、布尔值、空值和有限数值。整数须在 JavaScript 安全范围内，大整数用精确字符串绑定。数量不匹配或工具缺少参数绑定能力时返回错误，禁止将参数拼入 SQL 文本。

## 结果与停止

适配器通过 `listTools` 发现服务能力。结构化工具 `dbx_query_structured` 使用 `contractVersion=1`、`resultMode=staged` 和请求标识，支持参数绑定。旧版 `dbx_execute_query` 接受无外部参数的查询。各工具的返回容量与运行资源由 MCP 和数据源决定。

- 内联数据保留真实列名、类型、行和完整性标记。对象行按表头读取，拒绝缺列、多列和重名。Markdown 文本依赖表格、末行统计和截断提示，空值、字符串与类型的区分受文本格式限制。
- 运行中按执行标识调用 `dbx_query_status`。暂存结果通过 `dbx_read_result_page` 读页，核对页序、表头、行数和结束标记。查询与读取发现归属冲突时拒绝结果。
- [结果校验器](../server/resultValidator.ts) 检查行宽、列名、声明行数、完整性与数值类型。截断、剩余页或缺少完整性证据时不签发结果标识。空结果附警告。校验覆盖返回数据，不证明业务范围、口径或文字结论正确。
- `validate_result` 接受本轮内的成功执行回执，返回真实列、行数、完整性和 `resultId`。未校验的执行标识可读取元数据，行列读取需要校验通过的结果标识。重复校验沿用原标识。校验前序执行不改变当前结果的展示资格。新执行、校验失败和无效绑定使旧视图失效。
- 发送 SQL 前持久记录请求身份，获得执行号后补记。终态不明时，停止本轮及同树的新 SQL 调用。重启时用原请求和执行标识核对支持状态查询的数据源。缺少终态证明时保留只读状态，禁止恢复时重发原 SQL。
- 用户停止时取消本轮 MCP 请求。结构化服务提供 `dbx_cancel_query` 时，适配器按原请求与执行标识请求取消。缺少终态确认时保留未确认状态。关闭 SSE、收到取消受理、结束模型生成均不能证明在途数据库查询停止。
