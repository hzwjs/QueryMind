# 技术附录 · 会话里的 Schema 怎样读取与复用

[当前架构](README.md) · [DBX 接入](dbx.md) · [Agent 读取契约](../server/agentRead.ts) · [工具注册](../server/piTools.ts)

本文说明现行代码中的 Schema 取证、原件读取和历史复用。旧版的 `schema_read`、固定列数、固定搜索额度和 QueryPlan 不属于现行接口。

## Schema 取证链

数据库工具按三步提供依据。每步的回执都保存为本轮可回读原件，候选和历史记录不能替代正式描述。

| 工具 | 现行行为 | 不能做什么 |
|---|---|---|
| `schema_databases` | 读取当前 DBX 连接返回的获准数据库目录 | 目录不授予表或 SQL 执行权限 |
| `schema_search` | 按关键词、库名、表名提示或目录模式查找候选表，返回范围、完整度和分页位置 | 候选表不构成本轮 SQL 来源授权 |
| `schema_describe` | 按表名或 `database.table` 读取列、类型、注释和键，并登记本轮正式描述 | 同名对象、历史回执和搜索候选不能补足缺失描述 |

`schema_describe` 重新请求同一对象时，旧描述资格先失效。响应按请求对象核对身份，缺列、拒绝、冲突或迟到的旧响应不能恢复旧资格。跨库批量描述按库分组并去重，失败对象与成功对象分别处理。

## Agent 选择读取范围

Schema 回执通过通用 `read` 参数交给 Agent 自主选择正文。工具不把固定摘要、固定列数或固定页数写入分析流程。

| 范围 | Schema 支持 | 查询结果和历史原件支持 |
|---|---|---|
| `full` | 读取完整 Schema 正文 | 读取完整文本或结果 |
| `range` | UTF-16 `start`、`end` 选择区间 | 同左，结果也支持 `rowStart`、`rowEnd` |
| `search` | 在当前 Schema 正文中按原文关键词选行 | 在文本原件中按原文关键词选行 |
| `info` | 只返回规模、完整度和读取入口 | 同左 |

`schema_read_options.columns` 按真实列名投影 Schema。`memory_read_options` 和 `result_read_options` 允许按真实列名投影已校验结果，结果行号从 1 起算。起止位置使用 UTF-16，越界、反向区间和切开代理对会返回错误。`next` 只表示当前获准原件的续读位置，不会触发补查或重发 SQL。

每次来源取得、选段和模型交付都保留独立引用。`AgentRead` 在 Pi 的 `beforeRequest` 和 `beforeProviderRequest` 钩子中按当前模型、上下文估算、网关输入限制和请求字节限制组装正文。请求失败不推进续读位置。被压缩移除的正文仍可用 `memory_read` 按引用读取，前提是当前分支和权限仍有效。

## 历史复用与执行资格

`memory_search` 可以按原文、来源、时间或会话定位已发布消息、Schema、仓库资料、结果和图表。`memory_read` 可以读取目录、选段、结果行列或本分支历史。历史引用只提供分析线索和原件读取权，不授予本轮 SQL、校验或渲染权限。

Agent 可以使用历史中确认过的表名，跳过目录检索并直接请求本轮 `schema_describe`。执行前，`nativeSql.ts` 解析原生只读 SQL，按生效数据库、物理表和列核对本轮正式描述。系统不根据点号、同名字段或历史成功记录猜测关联关系，也不改写 SQL。

查询链保持独立的资格状态。

1. `execute_sql` 只接受单条原生只读 SQL 和绑定参数。新执行会撤销旧视图绑定，但保留已获准原件的读取入口。
2. `validate_result` 按本轮 `executionId` 核对真实列、行数、行宽、完整度和数值类型，成功后签发 `resultId`。
3. `render_openui` 只能使用本轮最新执行且校验通过的 `resultId` 和真实列名。回读旧结果不会恢复展示资格。

## 验证边界

自动化验证覆盖数据库目录发现、空目录与不可用目录的区别、跨库候选、正式描述刷新、同名对象冲突、历史复用不授予执行权限、读取范围与代理对边界、结果行列投影、校验和 OpenUI 绑定。

- [Agent 读取测试](../test/agentRead.test.ts)
- [DBX 适配器测试](../test/dbxMcpClient.test.ts)
- [Schema 复用测试](../test/schema-reuse.test.ts)
- [原生 SQL 测试](../test/nativeSql.test.ts)
- [展示运行时测试](../test/presentation-runtime.test.ts)

真实业务口径、租户权限和结构版本仍需在项目外的授权环境验证。测试中的模拟数据不证明生产库的列、行和业务定义。
