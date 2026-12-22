# OceanBase 接入与双引擎 DAL 仓储专项审查

本清单作为 [PR 审查](../SKILL.md) 的专项扩展，面向 FastGPT **OceanBase（4.3+ / SeekDB，MySQL 兼容模式，`mysql2` + `Kysely`）** 领域仓储接入、原生 DDL 建表、OceanBase 运行时/连接池/事务与版本化 DDL 迁移器 PR，与 [OceanBase 编码与架构规范](../../../../code/oceanbase.md)、[OceanBase 对抗性验收用例库](./oceanbase-verify-cases.md)、[多库仓储架构设计](../../../../design/common/dal/multi-db-repository-architecture.md)、[代码规范](../../../../code/syntax.md) 及 [领域仓储重构 SOP](../../multi-db-repo-refactor/SKILL.md) 保持一致。

> 背景：存量 MongoDB 集合向 `@fastgpt/dal/db/repos/`（及 `pro/admin/src/dal/db/repos/`）的 Phase 1A 结构迁移已收口完成；现阶段审查聚焦 **架构整洁与防发散、OceanBase 适配正确性、Repo 对外契约 100% 一致性、OceanBase 表与 DDL 设计原则以及真实 SeekDB / OceanBase 对抗实测可用性**。

## 触发条件与一审独立输出要求

PR 命中以下任意一项（不含历史既有向量库 `packages/service/common/vectorDB/oceanbase/**`）即必须执行本清单：

- 新增或修改 `packages/dal/**/oceanbase/**`、`pro/admin/src/dal/**/oceanbase/**` 或 `scripts/db/*oceanbase*`；
- 修改 `packages/dal/**` 或 `pro/admin/src/dal/**` 中涉及 OceanBase / SeekDB / Kysely 的代码（含 `coreOceanBaseDdls` / `proOceanBaseDdls` 注册表、`defineRepoToken({ mongo, oceanbase })` 双引擎挂载、OceanBase 运行时/连接池/事务/版本化迁移器、双引擎契约测试，或移除上层 Phase 1A 临时 `{ dialect: 'mongo' }` 事务方言收尾；不含纯 Phase 1A 注释与 `assertPhase1APureOceanBaseFailClosed`/`runPhase1AHybridVerification` 守卫单测）；
- PR 显式带有 `oceanbase` 标签。

> **非 DAL 业务 PR 过渡期豁免**：在全量 OceanBase 改造收口前，普通业务功能 PR 新增物理表或 CQRS 只读视图允许按 Mongo-only 形态落地（不要求同步创建 `oceanbase/`、登记 `coreOceanBaseDdls`/`proOceanBaseDdls` 与版本化建表迁移，也不必修改 `PENDING_OCEANBASE_REPOS`）；审查**不得**因此要求非 DAL PR 顺带补写 OceanBase 表。仅当 PR 主动引入/改动 `oceanbase/`，或修改**已适配 OceanBase 的存量仓储**导致其既有双引擎实现编译/契约失配时，才按本清单从严把关。

**一审强制输出要求（同轮独立小节）**：命中本清单的 PR，一审必须在报告 `## 验证与摘要` 中**单列 `- **OceanBase 接入专项审核**：` 子项**（遵守主 skill 固定顶层二级标题约束，不自造新的顶层 `##` 标题），逐项给出以下五部分核验结论；违反任一红线直接列 `必须修复`：
0. **架构整洁、MongoDB 零改动与防发散**：目录纯净度（仅 `table.ts`/`repo.ts`、无平行 `helpers.ts`）、对照 `packages/dal/db/oceanbase/base.ts` 的 `rg` 查重、Mongo 零越界（禁改表/索引与反向改写 `mongo/repo.ts`）、无过度抽象与改动收敛度；
1. **Repo 对外契约一致性**：`repo.type.ts` 纯净度及 `oceanbase/repo.ts` 与 `mongo/repo.ts` 公开方法/DTO/空值/ID/时间/排序分页/错误映射等价性；
2. **表结构与 DDL 设计原则**：四信号拆表、字符集/主键/列类型、索引命名与唯一键可空列哨兵值、DDL 注册与二次建表幂等；
3. **事务、运行时、TTL、迁移与物理隔离**：显式 `tx?: DbSession`、错误分类、TTL 内联过期过滤、方言收尾与向量库物理隔离；
4. **双引擎契约、对抗用例与实库验证门禁**：`FASTGPT_TEST_REQUIRED_OCEANBASE=1` 下 `repo.contract.test.ts`、对应 Main/Pro `schema-drift-guard.test.ts` 与 [对抗性验收用例库](./oceanbase-verify-cases.md) 命中项核对情况。

---

## 零、架构整洁与防发散（前置硬红线）

Phase 1B 并行接入多个领域仓储，防止各 PR 各自造轮子或架构漂移是与正确性同等优先级的一级门禁（完整编码范式见 [OceanBase 编码与架构规范](../../../../code/oceanbase.md)）：

1. **目录纯净、禁建平行 `helpers.ts` 与 `base.ts` 准入红线（`T0-1`）**
   - 物理表域的 `oceanbase/` 目录仅允许 `table.ts` 与 `repo.ts`（CQRS 只读视图仅允许 `repo.ts`）；严禁在任何业务域 `oceanbase/` 或 `pro/admin/src/dal/db/oceanbase/` 下新增 `helpers.ts`、`utils.ts`、`queryBuilder.ts` 等平行助手文件。
   - **对照最新 `upstream/main` 查重与防陈旧 API**：审查时必须以**最新 `upstream/main`（即使 PR 的 `MERGE_BASE` 已落后）**的 `packages/dal/db/oceanbase/base.ts` 与已合入标杆仓储做 `rg` 查重，拦截重复实现的 `parseJson*`、`escapeLike*`、`sqlCaseInsensitiveContains`、`readOceanBaseUtcServerTime`、`runWith*Tx`、`with*UniqueConflict` 及调用已删基类方法（如 `this.runWithTx`）的滞后分支，要求 rebase 并统一复用 `base.ts`。
   - **严审 `base.ts` 自身增量**：凡向 `base.ts` 新增原语，须核验数值参数 fail-closed（如 `batchSize`/`chunkSize` 校验 `Number.isInteger`、`BIGINT` 校验 `Number.isSafeInteger`）、列解码原语透传 `undefined -> undefined` / `null -> null`，且**严禁新增抹除驱动物理索引证据的通用钩子（如 `resolveConstraint`）**。
2. **反过度抽象、反过渡封装与多轮修复防发散（`T0-2`）**
   - 严禁在单个 OB 适配 PR 内自研通用 Filter-to-SQL 翻译器、动态字段映射框架、多余的中间抽象基类，或向无关域扩散的动态扩容回滚重试封装（如 `runInTransactionWithRepoExpansion`——低频/管理写路径优先直接静态声明 `{ repos }`）；要求平铺直白的 Kysely 查询 + 显式 `SELECT_COLUMNS` + 私有 `mapRow` 映射。
   - **多轮修复整体收敛审计（≥ 2 轮修复必查全量 `MERGE_BASE..HEAD`）**：防止每轮小修看似可控、累计 3–6 轮后代码严重发散和过度打补丁——必须整包核查是否存在：① 叠床架屋式双谓词/双路径/标志位（如保留旧 `VARCHAR` 或旧 `=` 又在 N 处外挂补丁、按 `chunks.length > 1` 分叉逻辑）；② 同文件或 `base.ts` 并存新旧多套等价字符串/JSON/事务 helper；③ 改方案后残留的过渡封装、死分支与冗余测试；④ 扩散到无关文件与无关域的膨胀改动面。命中即直接列 `必须修复`（类别：`收敛`），要求退回归属层做减法收口（优先源头改列/复用 `base.ts`/静态声明，而非继续叠补丁）。
   - 核验写事务统一使用 `const writeTx = this.prepareWriteTx(tx)` 与 `writeTx.run(fn)`（向子表透传 `activeTx`），不保留绕过 `this.db(tx)` 校验的冗余旁路参数。
3. **单 PR 改动面克制与 MongoDB 零改动红线**
   - OB 适配 PR 只允许包含目标域 OB 实现、`repo.ts` 挂载、注册表与版本化迁移登记、契约测试与必要的 `{ dialect: 'mongo' }` 方言收尾；严禁顺带修改无关业务逻辑或随意改动 `repo.type.ts` 契约。
   - **严禁因为 OceanBase 去修改 MongoDB，通过统一接口协议进行业务编排**：核查 `git diff --name-status` 中所有 `**/mongo/**` 与 `mongoCollectionNames.ts` 改动——**必须以既有 MongoDB 冻结索引与生产行为为基准，在 `repo.type.ts` 统一业务接口协议层完成双引擎编排**，**严禁**为 OceanBase 改造新建 MongoDB 集合、修改既有 `**/mongo/schema.ts`（字段或索引），亦**严禁**为了与 OB 实现细节对拍（例如追加同毫秒 `_id` 副键排序导致补 Mongo 索引或重写数百行边界回表排序、为对齐 OB 内联 TTL 重写 Mongo 读写/upsert/`bulkWrite`、或为迁就 OB `CONVERT_TZ` 改写 Mongo 原生时区聚合）而反向改造既有 `**/mongo/repo.ts`；命中且无维护者前置批准直接列 `必须修复`（若确因底层业务协议无法单侧收敛必须改动 Mongo，转 `needs_human` 交维护者裁决）。

---

## 一、Repo 对外契约 100% 一致性（第一红线）

OceanBase 与 MongoDB 是同一领域契约下的二选一运行时策略实现，上层 Service / API 不得感知底层方言差异：

1. **领域契约纯净度与单一事实源（`repo.type.ts`）**
   - `repo.type.ts` 必须 100% 数据库无关（通过 `fastgpt/dal-contract-purity` 门禁）：统一使用 24-hex `EntityId`、`DbReadOptions`（`{ tx?, useReadReplica? }`）、`DbWriteOptions`（`{ tx? }`）、`PersistedDateSchema` / `PersistedBinarySchema`，写输入类型一律用 `z.input<typeof ...WriteSchema>`；严禁泄漏 `Kysely`、`mysql2`、SQL 片段、物理 `snake_case` 列名或 Mongo `ObjectId` / `ClientSession` / `FilterQuery`。
   - 禁止为适配 SQL 新增无生产调用方的预测性仓储方法，禁止在 `@fastgpt/dal` 外暴露 `oceanbase/*` 私有实现（由 `packages/dal/privateBoundary.mjs` 与 `package-exports.test.ts` 守卫）。
2. **公开方法签名、返回 DTO 与空值归一严格对齐（`oceanbase/repo.ts` vs `mongo/repo.ts`）**
   - 逐方法比对 `repo.type.ts` 的全部接口：入参默认值、返回字段集合、嵌套对象/空数组形态、`deletedCount` / `matchedCount` / upsert 返回值必须与同域 `mongo/repo.ts` 100% 一致。
   - **SQL `NULL` 与 `undefined` 归一**：OceanBase 行记录的可空列返回 `null`，必须经 `mapRow` + `ReadSchema`（`optionalNullToUndefined` / `nullishToDefault`）与 Mongo 缺失或 `null` 字段归约为同一 DTO 形态，严禁一边返回 `null`、另一边返回 `undefined` 或 `''`。
3. **24-hex `EntityId` 规范化、首行执行器解析与非法 ID 早退语义**
   - 所有仓储方法必须在**首行**先调用 `this.readDb({ tx, useReadReplica })` 或 `this.db(tx)` 获取执行器（确保在空数组或非法 ID 早退前，同步完成 `DbRuntime.assertOpen` 以及 `tx` 方言与 `datasource` 一致性校验）。
   - 所有 ID 入参经 `this.tryNormalizeId(id)` / `this.normalizeId(id)` 归一为 24 位小写 Hex；遇到非法 ID 时的早退返回值（`null` / `[]` / `0` / `false`）必须与同域 `mongo/repo.ts` 完全一致（防止审计回表等链路把空结果误判为“资源已删除”，或在 `allowSystem` 作用域查询中误放行系统资源）；同时接收单复数作用域参数（如 `datasetId` + `datasetIds`）时统一复用 `resolveEntityIdScope` 取交集并在交集为空时短路。
4. **时间精度、数值、布尔、JSON 与二进制无损转换**
   - 连接池固定 `timezone: 'Z'`，时间列与 JS `Date` 保持**毫秒精度**（`DATETIME(3)`）。
   - `COUNT(*)` / `BIGINT`（`mysql2` 开启 `supportBigNumbers: true, bigNumberStrings: true` 返回字符串）及 Kysely `numDeletedRows` / `numUpdatedRows`（`bigint`）必须显式且安全地转换为契约声明类型（常规计数转 `Number(...)`，超 `MAX_SAFE_INTEGER` 计量走字符串契约）；`TINYINT(1)` 与 `boolean` 双向精确映射；`JSON` 列兼容驱动返回已解析对象或 JSON 字符串双态（防双重 `JSON.parse` 或把字符串直接塞入 Zod 对象校验报错）；二进制列统一对齐 `Buffer` / `PersistedBinarySchema`。
5. **过滤谓词、排序、分页、游标、分片与参数预算一致**
   - 排序方向与同值决胜副键（如 `ORDER BY updated_at DESC, _id DESC`）必须与 Mongo 一致，保证跨页稳定不重不漏；直接写命中复合索引的标准 `ORDER BY`，**严禁编写破坏索引的 `CASE WHEN` 排序体操**。
   - **跨分片归并字符序一致**：超分片查询在 JS 内存归并排序字符串键时，必须按 UTF-8 字节序（如 `Buffer.compare(Buffer.from(a), Buffer.from(b))` 或公共 UTF-8 比较函数）比较，严禁混用 JS UTF-16 `<` / `>` 导致非 BMP 字符顺序偏离 SQL `utf8mb4_bin`。
   - `offset` / `limit` 边界（含 `clampQueryLimit` / `clampQueryOffset` 或原契约 `0` / 无上限语义）、`keyset` 字典序游标（`_id > cursor` 在 `utf8mb4_bin` 下与 24-hex `EntityId` 完全等价）及 `count` 过滤口径一致。
   - **空数组 `IN` 防护与单条 SQL 总绑定参数预算**：任何 `where(..., 'in', list)` 在 `list.length === 0` 时必须在构造 SQL 前立即短路返回 `[]` 或 `0`（防生成非法 SQL）；大批量 `INSERT`、`IN` 查询与删除必须按 `chunkBatch` 分片执行。**涉及多分支 `OR` + `IN`（尤其含 `CAST(... AS BINARY)` 双倍占位符）的查询，必须按单条 SQL 累计绑定参数/总条目预算（建议单次查询 ≤ 1,000–2,000 个绑定参数）切批**，严禁仅按外层 `OR` 分支数切批导致乘积突破数万参数触发 SeekDB 租户内存耗尽（`errno 4013`）或协议 65,535 占位符上限。
   - **`NO_BACKSLASH_ESCAPES` 全链路（写入 JSON/字符串、等值与 `LIKE`）**：`mysql2` 文本协议（`connection.query`）会把字符串参数中的 `\` 序列化为 `'\\'`，在开启 `NO_BACKSLASH_ESCAPES` 的会话中引发三类破坏：① 写路径绑定 `JSON.stringify(...)` 会序列化 `\"` 直接报 **`ERROR 3140` 非法 JSON**，含 `\` 字符串会翻倍 `\\` 污染落库值与 `SHA2` 哈希；② 谓词写 `CAST(${str} AS BINARY)`（字符串参数）仍会翻倍 `\`，且同一查询混用明文 `=` 与 `Buffer` 绑定（`sqlOceanBaseBinary`）会导致含 `\` 记录**恒不匹配**；③ 裸 `LIKE` 失效且 `ESCAPE '\\'` / `ESCAPE ${'\\'}` 报 **`errno 1210`**。要求统一走 `base.ts` 的 `Buffer` 十六进制绑定原语（`sqlOceanBaseUtf8Bin` / `sqlOceanBaseBinary` / `sqlLikeWithEscape` + `ESCAPE '!'`；写路径 JSON 走 `CAST(CONVERT(Buffer USING utf8mb4) AS JSON)`），严禁 `CAST(${str} AS BINARY)` 与混用明文 `=` + `Buffer`。
   - **`utf8mb4_bin` `PAD SPACE` 与 Mongo `NO-PAD` 对齐**：MySQL/OceanBase `utf8mb4_bin` 忽略尾部空格（`'id ' = 'id'`、`' ' = ''`）。核查四项：① 非空字符串过滤须用 `OCTET_LENGTH(col) > 0`，严禁 `col > ''` 漏掉纯空格 `' '`；② 未 trim 的精确等值/`IN`/安全黑名单（如审计 `events`）**无论单片还是多片**都必须走二进制比较（`VARBINARY` 或 `sqlOceanBaseBinary`），严禁仅在 `chunks.length > 1` 时启用二进制比较致单片 `['ADMIN_LOGIN ']` 绕过 JS 黑名单；③ 喂给 `compareOceanBaseUtf8` 跨分片归并的 SQL `ORDER BY` 须走 `CAST(col AS BINARY)`（NO-PAD），且分片 `IN` 走二进制防 `'u1'`/`'u1 '` 重复计数；④ 唯一/精确业务字符串键列详见 §二.3。
   - **动态计算 SQL 分支必须有界且覆盖并发窗口**：如基于表内 `MIN..MAX` 构造 IANA 时区 DST `CASE WHEN` 分段表时，严禁以过密步长（如 12h）做无年份上限的同步循环（防止历史极值脏日期阻塞 Node 事件循环并膨胀 SQL）；探测步长应采用安全粗粒度（如 7–14 天）并约束年份边界，且无上界聚合的偏移表至少覆盖 `max(maxTime, now + 1d)`，避免两次查询间跨越 DST 切换的新写入落入旧偏移。
6. **出口 Zod 分级校验与窄视图隔离**
   - 单行读取与写后返回走 `this.parseRow` / `this.parseNullable`（Fail-Fast 抛 `DbRecordCorruptedError`）；更新/删除/队列抢占返回路径须使用调用方实际消费的 `.pick()` 窄视图，严禁绑定完整宽 `DomainReadSchema` 让无关历史脏列阻断资源清理或悬挂租约。
   - 列表读取走 `this.parseList`（单遍逐行 Warn & Skip）；游标全扫/导出的 `nextCursor` 必须取自本批实际扫描的最后一条原始物理行而非过滤后尾项；系统配置快照、引用保护与冷归档等权威读取严禁因非关键列脏值静默丢行。
7. **唯一冲突映射、公共基类收口、Token 双引擎挂载与事务方言收尾**
   - 主键 `_id` 冲突与业务唯一键冲突（OceanBase / MySQL 错误码 `1062` / `ER_DUP_ENTRY`）必须统一经 `this.withUniqueConflict(...)` / `isDbUniqueConflictError` 映射为 `DbUniqueConflictError`（需区分具体业务唯一键与主键时精确匹配托管索引名 `fg_...`，严禁解析错误消息中的用户键值文本）；**向 ER 子表写入时必须显式传入 `{ table: SubTableName }`**（避免缺表名时误归因主表）；底层 `QueryError` 不得裸露穿透。
   - **公共原语单一收口（禁平行 `helpers.ts` 与语义分裂）**：跨多个仓储或跨主仓/`pro` 复用的 OceanBase 原语（隐式写事务封装、JSON 列双态解析、服务端时间读取、非反斜杠 `LIKE` 转义、活跃事务判定）统一沉淀至 `@fastgpt/dal/db/oceanbase/base.ts`（`pro/admin/src/dal/` 直接导入复用）。隐式写事务封装须向回调透传 `activeTx: DbSession` 供子表直接复用基类 `insertChunked`/`upsertRow`，且不保留绕过 `this.db(tx)` 校验的冗余 `executor` 参数；**严禁在不同 PR 或 `pro/` 内新建重复 `helpers.ts` 或另写篡改 `constraint` 语义的平行 `with*UniqueConflict` 包装**。
   - **慎用 `INSERT IGNORE` 做幂等去重**：OceanBase/MySQL 下 `INSERT IGNORE`（含调用 `insertChunked({ ..., ignore: true })`）除跳过 `1062` 唯一冲突外，还会把 `1406 Data too long` 等严格模式错误降级为 warning 并静默截断数据；对含可变长业务文本列的幂等插入，优先使用 `ON DUPLICATE KEY UPDATE <immutable_col> = <immutable_col>` 仅吸收唯一键冲突并保留严格校验。
   - `repo.ts` 中 `defineRepoToken({ mongo, oceanbase })` 完整挂载双引擎；当某事务编排涉及的仓储均已补齐 `oceanbase/` 时，**必须同步清理上层 `runInTransaction` 中 Phase 1A 临时的 `{ dialect: 'mongo' }` 显式方言指定以及静态 `*_TX_REPOS` 列表中的已迁移仓储**，切回默认主方言事务（若同事务仍混有未适配 OB 的仓储，低频/管理写路径优先静态声明 `{ repos: [...] }`，拒绝泛化的动态扩容回滚重试封装；确需按事务外预读动态裁剪 `{ repos }` 时必须在事务内复验防 TOCTOU 漏声明，调整导出服务事务边界时外传 `tx` 分支不得静默丢失上下文写入）。

---

## 二、OceanBase 表结构与 DDL 设计原则（强制规范）

逐表审查 `oceanbase/table.ts` 与注册表，核验以下四项表设计原则：

1. **四信号拆表法则（拒绝机械拆表，善用原生 `JSON`）**
   - **严禁**按 Mongo 文档的 JSON 嵌套深度机械拆分成多张主从表并引入高频多表 `JOIN`。
   - 仅当字段满足以下**四个信号之一**时才提炼为独立关系列或独立子表，其余嵌套配置、节点参数、静态元信息一律存为 OceanBase 原生 `JSON` 列：
     1. 需要进入 `WHERE` / `ORDER BY` / `JOIN` 条件做过滤、排序或关联反查；
     2. 需要高频局部原子更新、状态位流转、计数器增减（`col = col + ?`）或 CAS 抢占；
     3. 数组元素随运行**无上限增长**（如对话明细、审计流水、无限追加成员/分块记录——必须拆独立关系表，严禁塞入单行 `JSON` 数组导致行大小膨胀超限与整列重写放大）；
     4. 需要跨行执行 `SUM` / `COUNT` / `AVG` / `GROUP BY` 聚合统计。
2. **字符集、主键、命名与列类型容量规范**
   - **强制 `utf8mb4_bin`**：建表 DDL 必须声明 `CREATE TABLE IF NOT EXISTS \`<table>\` (...) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`，确保与 MongoDB 一致的**区分大小写**等值比较与 24-hex 字典序语义（严禁使用 `_ci` 不区分大小写排序规则导致唯一键误冲突或查询串行）。
   - **主键与外键列宽**：实体主表及带独立 `_id` 的子表主键固定 `\`_id\` VARCHAR(24) NOT NULL`（存 24 位小写 Hex `EntityId`，严禁改用 `BIGINT AUTO_INCREMENT` 破坏跨库 `EntityId` 契约），纯关联 ER 子表（如 `openapi_key_tags`）允许使用复合自然主键；纯 24-hex 实体外键用 `VARCHAR(24)`，但**对历史上允许写入非 24-hex 业务标识的列（如根目录 `'root'`、内置模型/插件 key、外部渠道 ID）必须核实真实取值上界定宽（如 `VARCHAR(64)` / `VARCHAR(128)`）**，严禁盲目套用 `VARCHAR(24)` 触发 `1406 Data too long` 截断报错。
   - **物理命名与零导入副作用**：表名与物理列名统一 `snake_case`（表名对齐领域物理集合语义，在 `mapRow` 内收口 `snake_case ↔ camelCase` 映射）；`table.ts` 仅导出纯类型、表名常量与 DDL 字符串，模块导入期零数据库连接与建表副作用。
   - **时间与大字段容量（建表前一次性窗口核查）**：时间列统一用 `DATETIME(3)`（严禁无精度的 `DATETIME` 秒级截断，或受 2038 限制与会话时区影响的 `TIMESTAMP`）；文本与载荷列按业务真实上界选用 `VARCHAR(N)` / `TEXT`（64KB）/ `MEDIUMTEXT`（16MB）/ `LONGTEXT`（4GB）/ `JSON` / `LONGBLOB`，确保合法存量业务数据不截断。**凡业务 Schema 未设长度上限的通用消息、日志、堆栈或富文本列（如运维事件 `message`、正文 `content`），初始 DDL 须直接采用 `MEDIUMTEXT` 而非 `TEXT`（64KB UTF-8 仅约 21K 汉字）**，避免合入后再补版本化 `ALTER` 迁移。
3. **索引设计、命名规范与唯一索引 `NULL != NULL` 哨兵原则（高频必查）**
   - **托管索引命名**：除 `PRIMARY KEY` 外，所有 `KEY`、`UNIQUE KEY`、`FULLTEXT KEY` 必须显式命名为 `fg_<table_short>_<purpose>[_vN]`，且名称长度 **≤ 63 ASCII 字节**。
   - **最左前缀、公网点查与子查询谓词下推**：围绕真实读写与分页查询设计复合索引前缀（多租户表优先以 `team_id` 为前导列，列表分页覆盖过滤列 + 排序列 + `_id` 副键以消除 `filesort` 与全表扫描）；**公网未鉴权入口或高频非前导列点查（即使历史 Mongo 小表未单建索引，如按 `domain_key` 查验文件），初始建表 DDL 须直接补齐对应 `fg_` 索引防 `TABLE FULL SCAN`**；ER 拆表 `EXISTS` / 关联子查询须将外层时间/租户过滤（如冗余的 `create_time >= startTime`）同步下推进子查询以用满复合索引；全文检索按需使用 `FULLTEXT KEY ... WITH PARSER ik`（中文/混合）或 `space`。不堆砌已被复合索引最左前缀完全覆盖的冗余单列索引。
   - **唯一索引可空列哨兵与 `NO-PAD` 精确键列（规避 `NULL != NULL` 与 `PAD SPACE` 漏洞）**：
     - SQL 标准与 OceanBase 中，`UNIQUE KEY` 含 `NULL` 时允许多行重复并存（`NULL != NULL`），与 MongoDB 唯一索引将 `null`/缺失视为同一单值互斥的语义截然相反。凡参与 `UNIQUE KEY` 的可空业务列或软删除列（如根节点空 `parent_id`、未软删空 `delete_time`、可选 `app_id`/`tmb_id`），**严禁直接将可 `NULL` 列放入 `UNIQUE KEY`**——必须设计确定性非空哨兵列/默认值（如 `NOT NULL DEFAULT ''`、未删除标记 `0` 或 `GENERATED ALWAYS AS (IFNULL(...))` 虚拟列）承载唯一约束，并在 `mapRow` 中无损还原 DTO 可选字段。
     - **未 trim 唯一/精确业务字符串键禁走 `VARCHAR utf8mb4_bin`（`PAD SPACE`）**：`order_id`、`link_id`、`domain_key`、`request_id`、`resource_id`、`unified_credit_code` 等允许区分尾空格的业务键若直接建 `VARCHAR utf8mb4_bin` 唯一键，写入 `'k '` 会撞 `'k'` 触发 `1062` 甚至误回收过期 `'k'` 及其子记录；初始建表与迁移须采用 `VARBINARY(N)`（如 `*_key VARBINARY(1024) NOT NULL` 配合 `Buffer.from(..., 'utf8')` 绑定；超长无界串用 `SHA2(col, 256)` 哈希索引 + `sqlOceanBaseBinary` 复验），同时免疫 `NO_BACKSLASH_ESCAPES`。
   - **DDL 注册表归属与二次幂等**：开源表 DDL 必须登记进 `packages/dal/db/repos/registry.ts` 的 `coreOceanBaseDdls`；Pro 专属表落 `pro/admin/src/dal/db/repos/<domain>/oceanbase/` 并登记进 `pro/admin/src/dal/db/repos/registry.ts` 的 `proOceanBaseDdls`（严禁开源 `@fastgpt/dal` 反向依赖或混入 Pro 表），双边均须满足二次重复执行 DDL 100% 幂等。
4. **TTL 与过期数据内联过滤原则**
   - OceanBase 无 MongoDB TTL 索引自动即时淘汰机制，后台物理清理存在周期延迟。凡具过期语义的表（会话、验证码、幂等记录、租约锁、临时缓存等）：
     1. **所有读路径与抢占/续租路径必须在 SQL `WHERE` 中内联未过期条件**（如 `expires_at > NOW(3)` 或传入的基准时间），严禁假设过期行已被后台删净；
     2. **写后按唯一凭据回查严禁重附过期过滤**：`UPDATE`/`INSERT` 写入 `owner_token` 或 `_id` 后模拟 Mongo `findOneAndUpdate({ returnDocument: 'after' })` 回读本行时，**不得**再叠加 `expired_time > UTC_TIMESTAMP(3)`，避免短 TTL 或网络抖动跨界导致「调用方已持锁/写入，函数却返回 `null`」；
     3. 跨节点租约/锁抢占的过期判定优先使用数据库服务端时间 `UTC_TIMESTAMP(3)` / `NOW(3)` 防节点时钟漂移；**并发写入 TTL 唯一键命中 `1062` 后按「未过期条件」重试锁读/更新时，若碰撞行在瞬间过期导致未命中，须清理过期占位行并做有限次（2–3 次）重试，不得直接外抛 `DbUniqueConflictError`**；
     4. 过期列必须建有支撑后台 `deleteExpiredBefore` 有界分批清理（`ORDER BY expires_at ASC LIMIT N`）的 `fg_` 索引，严禁无 `LIMIT` 的全表扫描大删除。

---

## 三、事务、运行时拓扑、版本化迁移与物理隔离

1. **显式 `tx?: DbSession`、短事务、父子防撕裂与并发抢占原语**
   - 统一通过 `this.readDb({ tx, useReadReplica })` 与 `this.db(tx)` 获取 Kysely 执行器（携带 `tx` 时底层自动走主写事务连接并禁用只读副本，保证读己之写）；严禁 `AsyncLocalStorage` 隐式传事务。
   - **父子拆表无事务读取同一快照防撕裂**：聚合根拆分为父子表时，无 `tx` 读取严禁 `runReadPair` / `Promise.all` 并行读父子表，且必须保证返回**同一已提交版本**——对支持并发父子更新（如改名 + 换标）的聚合优先采用单条 `LEFT JOIN` 快照 SQL（参考 `openApi` 标杆），仅对无联动更新语义的子表允许「先查父表、命中后再查子表」两步顺序读。
   - **短事务铁律**：SQL 事务内严禁夹带 LLM 流式调用、S3 对象读写/删除或外部 HTTP 请求；事务提交后的缓存失效、队列投递、Redis `SignalPubSubChannel` 通知一律注册在 `tx.afterCommit`（事务冲突重跑前自动清空）。
   - **并发原语不退化**：队列/任务抢占优先采用 `SELECT ... FOR UPDATE SKIP LOCKED` 或单条条件 `UPDATE ... WHERE ...` 检查 `numUpdatedRows`（CAS），严禁退化为无锁“先查后改”竞态；Upsert（`ON DUPLICATE KEY UPDATE`）须核对冲突更新列与返回值语义不误改不可变字段（如 `_id`、`team_id`、`created_at`）。
2. **OceanBase 事务错误分类、只读 `4012` 隔离与严禁盲目重放未知提交**
   - 仅对确定已回滚的瞬态冲突/死锁/锁超时错误（如 `1213`、`1205`、`6002`、`6004`、`6210`、`6223`）允许由 `runInTransaction` 自动重跑；
   - **命中写入提交结果未知错误**（OceanBase `6225`、`4012`，或 `COMMIT` / 自动提交 DML 应答阶段连接断开 `PROTOCOL_CONNECTION_LOST` / `PROTOCOL_SEQUENCE_TIMEOUT` / `ECONNRESET` / `ETIMEDOUT`）**必须抛出 `DbTransactionOutcomeUnknownError` 保留 `cause`，严禁自动重放写事务或静默吞掉异常**；
   - **区分只读 `SELECT` 超时与提交歧义**：非事务只读 `SELECT` 触发 `errno: 4012`（`ob_query_timeout`）属于确定性只读超时而非提交结果未知，严禁裸判为 `DbTransactionOutcomeUnknownError` 穿透多表批量清理/巡检的 `catch` 中止整轮任务并饿死后续表与 `log` 数据源。
3. **连接池拓扑、会话超时、后台任务停机闭环与日志脱敏**
   - `datasource: 'log'` 严格遵循 `logMode` 双态（`shared` 复用主池零重复建池，`separate` 路由独立 `logWriteUrl` 连接池且禁止与 `main` 混用同一 `tx`）；
   - 新连接/重置连接（`COM_RESET_CONNECTION`）正确维持 `ob_query_timeout` / `ob_trx_timeout` 会话预算；Kysely 查询观测回调只上报 `table` / `operation` / `durationMs`，**严禁记录 `query.parameters` 绑定参数明文**；
   - **后台调度器/Cron 停机闭环（DAL I5）**：OceanBase 后台清理/巡检调度器须在 `trigger()` 入口检查 `runtime.getState() !== 'open'`（`'closing'` 态静默短路不打误错），并将 `task.stop()` / `scheduler.stop()` 注册至 `dalRuntime.ts` 的 `beforeShutdownHooks` 防止 `SIGTERM` 截断在途批次并遗留租约。
4. **版本化 DDL 迁移器（涉已合入 OB 表结构变更或 `oceanbase/migrations/` 时）**
   - 对已发布/已合入的 OceanBase 表新增列、改列宽或增删索引时，仅修改 `CREATE TABLE IF NOT EXISTS` 不会对存量库生效——必须按 `packages/dal/db/oceanbase/migrations/` 规范同步提供向前兼容（Expand-Contract）版本化迁移脚本，通过 Redis 租约锁 + `_fg_migrations` 账本保障多实例并发启动安全与二次执行幂等，滚动升级期严禁直接删列或破坏性缩窄列类型。
5. **向量库物理隔离与范围外禁区**
   - **100% 物理与事务隔离**：即便生产部署时业务库与 OceanBase / SeekDB 向量库指向同一集群，业务 DAL Repository 与 `VectorController`（`packages/service/common/vectorDB/oceanbase`）在连接池、表定义与事务边界上必须保持 100% 隔离，严禁共享连接池或事务。
   - **范围外保持不变**：`dataset_image`（Mongo GridFS 历史遗留走只读空降级）与 `projects/marketplace/**` 不纳入主仓 OceanBase 建表。

---

## 四、测试门禁与二审实库验证协同

1. **双引擎契约测试与 DDL 守卫门禁**
   - 未设置 `FASTGPT_TEST_OCEANBASE_URI` + `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 时，`createContractBackends` 与 `schema-drift-guard.test.ts` 会跳过 OceanBase SQL。因此新增/修改 `oceanbase/` 仓储时必须静态+动态核对：
     1. 目标域 `repo.contract.test.ts` 调用 `createContractBackends` **已同时传入非空 `oceanBaseTables` 与 `oceanBaseDdls`**（严禁遗漏参数导致 SeekDB 后端静默不注册）；
     2. 契约用例完整覆盖 CRUD、空值/`undefined`、非法 ID 早退、排序与分页游标边界、唯一键冲突（含可空列哨兵场景、尾空格 `NO-PAD` 场景及生产强依赖确定性主键 `_id` 初始化竞争场景）映射 `DbUniqueConflictError`、`NO_BACKSLASH_ESCAPES` 会话内写（含 JSON/`\`）+ 读闭环、事务提交/回滚与 TTL 内联过期过滤及写后回查；
     3. **逐域 SeekDB `EXPLAIN` 四红线**：PR 内**每个**新适配 OB 域的 `repo.contract.test.ts` 都必须复用 `createOceanBaseExplainCapture` 实跑 SeekDB `EXPLAIN`（严禁仅留 Mongo `explain` 或漏域）；`ANALYZE TABLE` 前须向**主表与所有 ER 子表**写入足量多租户噪声行；用真实命中数据覆盖全部读写删方法及第 2 页游标 `OR`/跨双唯一键 `OR`/后台分页分支（禁查 0 行状态空跑）；断言必须**显式拒绝 `TABLE FULL SCAN`**（禁宽松正则放行；仅允许 [OceanBase 编码与架构规范](../../../../code/oceanbase.md) §5.2 固化的两类无筛选窄例外：无 `WHERE` 精确 `COUNT(*)` 覆盖索引下推 `is_index_back=false` + `pushdown_aggregation([T_FUN_COUNT(*)])`、无 `WHERE` 的 `ORDER BY <col1> DESC [, <col2> DESC ...], _id DESC LIMIT n [OFFSET m]` 走 `fg_*` 索引 `Reverse` 扫描带 `limit(N)` 且无 `SORT`，且须经 `@fastgpt/dal/testing` 的 `allowedUnfilteredFullScans` 显式声明目标表/索引，其他全扫仍严格拒绝）；
     4. **混合测试夹具与并行 PR 解耦**：使用 `createHybridOceanBaseMongoTestHarness`（无 `oceanBaseExecutorResolver`）的 API/Service 测试须 mock 与被测链路无关的上游鉴权/读服务（如 `assertAuthModels`），防并行 PR 适配权限域后引发假红；
     5. 开源 DDL 由 `packages/dal/test/db/schema-drift-guard.test.ts` 覆盖二次幂等建表，Pro DDL 由 `pro/admin/test/dal/db/schema-drift-guard.test.ts`（`FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1`）覆盖，导出边界由 `packages/dal/test/db/package-exports.test.ts` 与受影响包 `typecheck` 覆盖。
2. **一审与二审（`gemini-4-neon-high` 实库验证）分工**
   - **一审**：对照 [OceanBase 编码与架构规范](../../../../code/oceanbase.md) 与 [OceanBase 对抗性验收用例库](./oceanbase-verify-cases.md)，完成架构整洁度、全量代码、契约一致性、表/DDL 设计原则与 SQL 执行路径静态深审，并在 `## 验证与摘要` 输出 `- **OceanBase 接入专项审核**：` 结论；若一审具备本地 SeekDB 或同一 `HEAD_SHA` 已通过的 CI SeekDB 日志则直接核验实库证据；若一审沙箱内无 SeekDB 实例且 CI 尚未跑完，在确认架构/代码/契约/DDL/测试无阻塞缺陷后如实注明“SeekDB 实库待二审/CI 验证”（自动审查流水线在一审 `pass` 后先执行确定性 diff 预扫激活命中的对抗用例，再启动独占临时 SeekDB + MongoDB 副本集，由 `gemini-4-neon-high` 实跑 `T0` 架构整洁门禁、双引擎契约、DDL 二次幂等、`SHOW CREATE TABLE`、逐方法双引擎对拍、`T4b` 对抗性边界与压力用例、全量 SQL `EXPLAIN` 及运行时/迁移校验；纯人工离线调用且无二审/同提交 CI SeekDB 证据时按 `blocked` 处理）。
   - **二审不自动合入**：二审实测通过且 CI 全绿后仅标记 `review: pass` 并推送通知，**不自动添加 `待合入` 标签**，最终合入由维护者人工确认。

## 五、定级速查表

| 发现情形 | 默认定级 |
| --- | --- |
| `oceanbase/repo.ts` 与 `mongo/repo.ts` 公开方法行为、返回 DTO、`null`/`undefined`、非法 ID 早退、毫秒时间、排序/分页/计数边界或跨分片 UTF-8 字符序不一致；`NO_BACKSLASH_ESCAPES` 下写 JSON 报 `ERROR 3140` / 写字符串翻倍 `\` / `CAST(${str} AS BINARY)` / 混用明文 `=` 与 `Buffer` 绑定 / `LIKE` 缺 `ESCAPE '!'`；`utf8mb4_bin` `PAD SPACE` 导致尾空格冲突、非空 `col > ''` 漏纯空格、单片 `IN` 绕过安全黑名单或排序/计数偏差；空数组 `IN ()` 未短路、单条 SQL 多分支 `OR`×`IN` 参数超预算、动态 DST 扫描无上限；父子表无事务并行读撕裂、唯一冲突漏映或子表漏传 `{ table }`、未在首行调 `readDb`/`db` | `必须修复`（BUG / 兼容 / 性能） |
| 违反表与 DDL 设计原则：按嵌套层数机械拆表或将无界增长数组塞入单行 `JSON`；漏写 `COLLATE=utf8mb4_bin`；主键非 `VARCHAR(24)` 或业务非 24-hex 列盲设 `VARCHAR(24)` 致截断；时间列非 `DATETIME(3)`；无长度上限通用消息/日志列误用 `TEXT(64KB)`；`UNIQUE KEY` 直接包含可 `NULL` 列引发 `NULL != NULL` 重复行，或未 trim 唯一/精确业务键仍用 `VARCHAR utf8mb4_bin` 引发 `PAD SPACE` 冲突/误删；索引未按 `fg_<short>_<purpose>`（≤63 字节）命名、公网/高频点查缺索引或 `EXISTS` 子查询漏下推时间过滤、`CASE WHEN` 排序；漏登记 `coreOceanBaseDdls` / `proOceanBaseDdls` 或 DDL 二次执行不幂等 | `必须修复`（方案 / 规范 / BUG） |
| TTL 表读/抢占 SQL 未内联过期过滤、写后按 `owner_token`/`_id` 回查冗余附带过期条件致已持锁返回 `null` 或 `1062` 过期碰撞未自愈；长事务跨 LLM/S3/HTTP、副作用未挂 `tx.afterCommit`；重放/吞掉写入 `DbTransactionOutcomeUnknownError` 或将只读 `SELECT` `4012` 误判为提交歧义饿死后续表；后台调度器未在 `'closing'` 态短路或未接 `beforeShutdownHooks`；日志记录参数明文；与 `VectorController` 混用连接池/事务；已合入 OB 表改结构缺版本化迁移；同事务全适配后遗留 `{ dialect: 'mongo' }` 或静态 `*_TX_REPOS` 脏项、动态裁剪 `{ repos }` 缺 TOCTOU 防护或导出服务外传 `tx` 丢失上下文写入；`repo.contract.test.ts` 未传非空 `oceanBaseTables`+`oceanBaseDdls` 或违反 SeekDB `EXPLAIN` 四红线（漏域/弱正则放行全表扫/子表零噪声/零行漏测分支；未按规范 §5.2 固化两类无筛选窄例外并经 helper `allowedUnfilteredFullScans` 显式声明的放行同属违规） | `必须修复`（规范 / BUG / 测试） |
| `repo.type.ts` 泄露驱动/SQL/物理列名、违反 `@fastgpt/dal` 私有子路径隔离、`pro` 指针未同步、暴露零调用预测方法，或违反架构整洁、MongoDB 零改动与多轮防发散红线（新建平行 `helpers.ts`/`utils.ts`、对照最新 `upstream/main` 重复造 `base.ts` 既有轮子或调用已删 API、`base.ts` 新原语缺边界/安全整数/`undefined` 透传校验、新增 `resolveConstraint` 等抹除驱动索引证据的钩子、自造 mini-ORM 或向无关域扩散的动态扩容重试封装、多轮修复后出现双路径/多套并存 helper/叠补丁膨胀/残骸未清、非必要新建/修改 MongoDB 集合或 `mongo/schema.ts`（字段/索引）或 `mongoCollectionNames.ts`、夹带无关业务或无充分依据改动既有 `mongo/repo.ts`） | `必须修复`（方案 / 收敛 / 规范） |
| 存在存储引擎底层语义差异导致客观无法保持双引擎行为一致、需调整领域契约或业务语义 | `讨论项` → `needs_human`（交维护者拍板） |
| 无自动二审宿主且缺少同一 `HEAD_SHA` 的真实 SeekDB / OceanBase 契约与归属注册表 DDL 实测证据 | `blocked` |
