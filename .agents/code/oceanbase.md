# OceanBase 接入与审查统一规范（SSOT）

本文是 FastGPT **OceanBase（4.3+ / SeekDB，MySQL 兼容模式，`mysql2` + `Kysely`）** 领域仓储**开发改造与 PR 审查（一审、二审、推前自检）共用的唯一规范**，与 [DAL 设计规范](./dal.md)（核心五不变量与 Mongo 实现）互补，对抗性实库探测明细见 [OceanBase 对抗性验收用例库](../skills/system/pr-review/references/oceanbase-verify-cases.md)。

- 架构背景与边界见 [多数据库适配与领域仓储设计](../design/common/dal/multi-db-repository-architecture.md)；
- 静态包边界与契约纯净度由 `fastgpt/dal-contract-purity`、`packages/dal/privateBoundary.mjs` 与 `schema-drift-guard.test.ts` 机械守卫；三态哨兵列棘轮由 `fastgpt/no-ob-null-sentinel-columns` 与 `packages/dal/oceanbaseNullSentinelAllowlist.mjs` 守卫，本文不重复罗列其已拦截项。

---

## 0. MongoDB 改动范围与双引擎契约

1. **按 PR 目标和实际差异核对范围**
   - 按 [DAL 提交边界](./dal.md#pr-分工) 核对 PR 目标及主仓、Pro 的实际差异。普通 PR 混入 OceanBase 适配时，要求将适配拆到独立 PR。检查范围包括共享文件中的 OceanBase 专用逻辑。
   - **OceanBase 流水线 PR** 不得新增、修改或删除 MongoDB 集合、Schema、字段、索引、仓储及底层实现。双库契约冲突无法在适配范围内解决时转 `needs_human`，确需调整 MongoDB 的部分另开普通 PR。

2. **两端遵守同一 `repo.type.ts`，以对外可观测的最终结果验收**
   - 相同业务输入下，核对返回 DTO（字段集合、`null` / `undefined`、毫秒精度 `Date`、小写 24-hex `EntityId`）、持久化结果、筛选、计数、分页及错误契约（含非法 ID、空结果与唯一冲突）。上层 Service / API 不感知方言。
   - 优先使用各引擎原生能力。允许物理建模、查询、分片、锁与事务步骤、未约定决胜键的平局顺序等实现差异。常规回收与强时效按 [DAL §3.6](./dal.md#36-复用基类原语保持有界) 区分。
   - 共用断言只检查结果和契约。方言细节单独验证，禁止仅为统一实现过程而修改 MongoDB 或判 `必须修复`。

3. **全新私有化部署边界与方案 A 两态例外（不做 Mongo → OB 迁移）**
   - OceanBase 后端仅面向**全新私有化部署**，不提供存量 MongoDB → OceanBase 的在线或离线数据迁移。
   - **GA 前原地精简 DDL，禁写 `DROP COLUMN` / `ALTER` 迁移**：在 OceanBase GA（正式发布）前，`schema-drift-guard` 开启 `forbidAlterMigrations` 静态强断言每张表的 `oceanbase/table.ts` 与 `oceanbase/migrations/registry.ts` 初始建表 DDL 经归一化后逐字一致，调整未发布表列结构（含清理三态哨兵列）直接同步原地更新二者，**严禁**新增 `ALTER TABLE` / `DROP COLUMN` 迁移；首个 OB GA 版本发版时将已发布迁移 SHA-256 冻结至 `FROZEN_PUBLISHED_OCEANBASE_MIGRATION_CHECKSUMS`，之后历史迁移不可篡改，所有改表按 §4.6 追加向前兼容（Expand-Contract）版本化迁移。
   - **方案 A 两态边界例外**：在 OceanBase 存储与读侧，允许将历史缺失（`undefined`）与显式空值（`null`）统一归并为同一 SQL `NULL` / 两态语义（与有效零值 `0`、`false`、`''` 区分）；不得为了 1:1 复刻 MongoDB 的 `undefined` vs `null` 差异而引入额外的三态哨兵列。写入 Patch 语义仍须严格区分三态（见 [代码规范 · 空值、缺省与增量更新语义](./syntax.md#空值缺省与增量更新语义)）。

---

## 1. 目录与架构整洁铁律（防发散红线）

每个 OceanBase PR 必须遵守以下 5 条约束：

1. **标准双文件目录，严禁新建平行 `helpers.ts` / `utils.ts`**
   - 每个物理表仓储域的 `oceanbase/` 目录**只允许包含 `table.ts` 与 `repo.ts`**（CQRS 只读视图只允许包含 `repo.ts`）：
     ```text
     packages/dal/db/repos/<domain>/oceanbase/      # 或 pro/admin/src/dal/db/repos/<domain>/oceanbase/
     ├── table.ts   # 行类型、表名常量、纯静态字面量 DDL 字符串（零运行期副作用）
     └── repo.ts    # 继承 OceanBaseRepositoryBase，实现 ../repo.type.ts 全部公开方法
     ```
   - **严禁**在单个业务域 `oceanbase/` 目录或 `pro/admin/src/dal/db/oceanbase/` 下新建 `helpers.ts`、`utils.ts`、`queryBuilder.ts` 或另起篡改 `constraint` / `table` 归因语义的平行 `with*UniqueConflict` 包装。
   - 跨 2 个及以上仓储（或跨主仓与 `pro/`）复用的 OceanBase 原语，一律沉淀至 `packages/dal/db/oceanbase/base.ts`，由 `pro/admin/src/dal/` 直接导入复用。
2. **反过度抽象，对齐已合入标杆**
   - 严禁在单个 PR 内自研通用「Mongo Filter → SQL 翻译器」、动态字段映射 DSL、装饰器或额外的中间抽象基类。
   - 优先平铺直白的 Kysely 查询，显式维护 `SELECT_COLUMNS` 常量与私有 `mapRow` 映射；新建仓储前先对照已合入标杆 `packages/dal/db/repos/openApi/oceanbase/` 与 `openApiTag/oceanbase/` 保持结构、命名与错误处理风格统一。
3. **单 PR 改动面严格收敛与增量清债授权**
   - 限于目标域的 OceanBase 实现、表与索引、Token 挂载、DDL/迁移/TTL 注册、双库测试及必要的方言收尾。**增量适配流水线 PR 显式授权同步清债**：收紧来源普通 PR 留下的 `repo.type.ts` 过渡 `?:` 为必选、删除已退役的过渡回退方法与 `oceanbase/repo.ts` 残留死方法、移除 `@ob-pending`、解锁 `skipIf` / 合并历史 `*.mongo.test.ts`、并清理同一事务全部适配后上层 Service/API 的过渡期能力探测与临时方言指定（不视为夹带业务改造）。
   - **主仓与 Pro 无死锁合入序**：契约在主仓而调用方或跨表视图在 Pro 时，① 若 Pro 跨表视图（如 `adminTeamSearch`/`adminUserSearch`）或单测 Mock 需提前兼容，先合 Pro 兼容准备 PR（补 Mock，**保留** `if (repo.fn)` 判空以防 Pro CI `TS2722`）；② 再合主仓 OB 适配 PR（收紧 `?:` 为必选、清主仓降级并同步 Pro 指针）；③ Pro 侧冗余判空在后续清理。
   - 所有 PR 均不得夹带无关业务改造或改动无关契约。MongoDB 变更范围见 §0.1。
4. **方法与契约对齐，零预测性方法**
   - 契约纯净度及类型按 [DAL §2](./dal.md#2-仓储契约repotypets) 核对，不得泄露 `Kysely`、`mysql2`、SQL 或物理列名。
   - `oceanbase/repo.ts` 实现 `repo.type.ts` 声明的全部公开方法，对外最终结果与同域契约一致；严禁为 SQL 方便新增无生产调用方的预测性方法，严禁在 `@fastgpt/dal` 外暴露 `oceanbase/*` 私有实现。
5. **方言修复遵守[根因修复与迭代纪律](./root-cause-fix.md#review-迭代纪律)**
   - 能从初始 DDL 消除 `PAD SPACE` 时优先选 `VARBINARY(N)`，不要在旧谓词上层叠 `sqlOceanBaseBinary`。替换绑定、解析或事务原语后清除旧实现，禁止按 `chunks.length > 1` 分叉新旧语义。已发布表按 §4.6 迁移。

---

## 2. 共享基类原语唯一入口（禁止自造轮子）

编码与审查前均须以**最新 `upstream/main`**（即使 PR 的 `MERGE_BASE` 已落后）的 `packages/dal/db/oceanbase/base.ts` 做 `rg` 对照，下表原语**必须直接复用**，不得在域内重写等价函数或调用已被 `main` 删除的旧 API（如 `this.runWithTx`）：

| 能力分类 | 唯一基类/模块原语（`packages/dal/db/oceanbase/base.ts`） | 典型误区（禁止） |
| --- | --- | --- |
| 执行器与会话校验 | `this.readDb({ tx, useReadReplica })` / `this.db(tx)` / `getOceanBaseExecutor(...)` | 延迟到 ID 校验或空数组早退之后才调 `readDb`/`db` |
| 隐式/显式写事务 | `const writeTx = this.prepareWriteTx(tx)` + `writeTx.executor` / `writeTx.run(fn)`（回调接收 `(exec, activeTx)` 透传子表） | 在 `pro/` 或单域另写 `runWithOceanBaseTx` 且漏透传 `activeTx`，或外传独立 `executor` 绕过 `this.db(tx)` |
| 字节绑定与 `NO-PAD` 等值 | `sqlOceanBaseUtf8Bin(v)` / `sqlOceanBaseBinary(v)` | 用 `CAST(${str} AS BINARY)` 绑定明文 JS 字符串（`NO_BACKSLASH_ESCAPES` 下翻倍 `\`），或在同一谓词混用明文 `=` 与 `Buffer` 绑定 |
| 非反斜杠 `LIKE` 与大小写不敏感匹配 | `escapeOceanBaseLikePattern(v)` / `sqlLikeWithEscape(col, pattern)` / `sqlCaseInsensitiveContains(col, keyword)` | 裸 `LIKE`、反斜杠 `ESCAPE`、在域仓储手写 `sql\`... LIKE ...\``，或跨 PR 重复粘贴 Unicode 折叠表 |
| 数据库服务端时钟与 UTC 解析 | `this.getServerTime(tx)` / `queryOceanBaseServerTime(db)` / `parseOceanBaseUtcDate(raw)` | 用 `new Date()` 做跨节点租约/TTL 判定，或在域内重复手写 `SELECT UTC_TIMESTAMP(3)` |
| UTF-8 序与参数预算分批 | `compareOceanBaseUtf8(a, b)` / `chunkOceanBaseByParamBudget({ items, estimateParams })` | 跨分片归并用 JS `<`/`>` 排序或仅按外层分支数切批导致参数爆炸 |
| 偏移分页 | 先计数再查列表用 `this.runPagedCountAndSelect`。并发查询用 [`isQueryOffsetOutOfRange(offset, limit)`](../../packages/dal/db/parse.ts) 判断分页上界，越界时保留总数并跳过列表查询 | 仅检查 `clampQueryOffset(offset) > Number.MAX_SAFE_INTEGER`，该条件永远不成立 |
| ID 规范化 | `this.tryNormalizeId(id)` / `this.normalizeId(id)` / `this.normalizeIds(ids)` | 手写正则或未转小写直接拼 SQL |
| 列双态/安全解码 | `parseOceanBaseJsonColumn(raw)` / `parseOceanBaseIntegerColumn(raw)` / `parseOceanBaseTinyIntBoolean(raw)` | 各域重复手写解析；对超 `Number.MAX_SAFE_INTEGER` 的 `BIGINT` 盲用 `Number(...)` 静默丢精度；将 `undefined` 强转 `null` |
| 唯一冲突归因 | `this.withUniqueConflict(fn, { table, constraint })` / `this.isUniqueConflictOnKey(...)` / `extractOceanBaseDuplicateKeyName(err)` | 另写 `withXxxUniqueConflict` 或加 `resolveConstraint` 钩子抹除驱动物理索引证据，或解析用户键值文本 |
| 分片与批量写 | `this.chunkBatch(items, size)` / `this.insertChunked(...)` / `this.upsertRow(...)` | 无分片直接把无界数组塞入单条 `VALUES` 或 `IN`，或先构造行数组掩盖首行 `this.db(tx)` 外方言报错 |
| 悲观行锁与队列抢占 | `this.selectForUpdate(...)` / `this.claimOneWithSkipLocked(...)` | 直接 `SELECT ... LIMIT 1 FOR UPDATE SKIP LOCKED`（触发 OB LIMIT 下推空读） |
| 权限位掩码 | `sqlBitmaskHasAll` / `sqlBitmaskHasAny` / `sqlBitmaskHasNone` / `sqlBitmaskOr` / `sqlBitmaskClear` | 各域手写原始位运算 SQL 漏 `UNSIGNED` 转换 |

**`base.ts` 扩展与准入红线**：
1. **先同步 `upstream/main` 查重**：新增任何 `base.ts` 导出前，先对照最新 `upstream/main:packages/dal/db/oceanbase/base.ts` 检索同类原语，严禁重复引入等价实现。
2. **Fail-Closed 入参校验**：通用原语须校验数值边界（如 `batchSize`/`chunkSize` 须为正有限整数 `Number.isInteger`，超界抛 `RangeError`；`BIGINT` 转整数校验 `Number.isSafeInteger`，超界原样交由 Zod 报错）。
3. **空值透传一致**：列解码原语统一透传 `undefined -> undefined`、`null -> null`（不得把 `undefined` 强转 `null` 破坏 `optional()` Schema）。
4. **保留驱动证据**：禁止向 `OceanBaseRepositoryBase` 新增可覆写/清空 `DbUniqueConflictError.constraint` 的通用钩子（如 `resolveConstraint`）；确需为特定生产分支转义业务约束名时，仅在调用方用 `this.isUniqueConflictOnKey` 精确映射该键，其余冲突原样保留物理索引名。

---

## 3. 表结构与 DDL 设计规范（`oceanbase/table.ts`）

1. **四信号拆表法则（拒绝机械拆表，善用原生 `JSON`）**
   - 仅当字段满足以下四个信号之一时才提炼为独立列或 ER 子表，其余嵌套配置、节点参数、静态元信息一律使用 OceanBase 原生 `JSON` 列，严禁按 JSON 嵌套层数机械拆表：
     1. 需进 `WHERE` / `ORDER BY` / `JOIN` 做过滤、排序或关联反查；
     2. 需高频局部原子更新、状态位流转、计数器增减（`col = col + ?`）或 CAS 抢占；
     3. 数组随运行**无上限增长**（如对话明细、审计流水、无限追加成员/分块记录——必须拆独立关系表，严禁塞入单行 `JSON` 数组）；
     4. 需跨行执行 `SUM` / `COUNT` / `AVG` / `GROUP BY` 聚合统计。
2. **字符集、主键、命名、类型与列宽红线**
   - 每张表强制以 `DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;` 结尾，严禁使用 `_ci` 排序规则。
   - 表名与物理列名统一 `snake_case`（在 `mapRow` 内收口 `snake_case ↔ camelCase` 映射）。
   - 实体主表及带独立 `_id` 的子表主键固定 `\`_id\` VARCHAR(24) NOT NULL`（存 24 位小写 Hex `EntityId`，严禁改用 `BIGINT AUTO_INCREMENT`）；例外：静态迁移任务状态表 `system_migration_states` 因主键为非 24-hex 静态迁移标识字符串，固定采用 `\`_id\` VARBINARY(764) NOT NULL`（覆盖 `VARCHAR(191)` utf8mb4 满字节上界，按原始 UTF-8 字节区分尾空格并免疫 `NO_BACKSLASH_ESCAPES`），普通业务实体主表不得援引此例外。纯关联 ER 子表（如 `openapi_key_tags`）允许使用复合自然主键（如 `PRIMARY KEY (\`key_id\`, \`tag_id\`)`）；纯 24-hex 外键用 `VARCHAR(24)`，历史上允许写入非 24-hex 业务标识的列（如 `'root'`、内置模型/插件 key、外部渠道 ID）按业务真实上界定宽（`VARCHAR(64)` / `VARCHAR(128)`）。
   - 时间列统一 `DATETIME(3)`（毫秒精度，配合连接池 `timezone: 'Z'`），严禁无精度的 `DATETIME` 或 `TIMESTAMP`。
   - 业务 Schema 未设长度上限的通用消息、日志、堆栈或正文列，初始 DDL 直接选用 `MEDIUMTEXT`（16MB），严禁使用 `TEXT`（64KB UTF-8 仅约 21K 汉字）。
   - **积分、金额与数值列保持 `DOUBLE`**：积分、余额、费用、金额及通用数值列（如 `total_points`、`surplus_points`、`usage_points`、`balance`、`amount`、`price`、`paid_amount`、`*_cost`）与 MongoDB / JS IEEE-754 `number` 及 `repo.type.ts` 契约一致，统一保持 `DOUBLE`；**严禁**擅自改为 `DECIMAL`（避免返回类型字符串化、浮点边界与聚合语义漂移及跨库契约不兼容）。确需定点十进制语义须另立需求评审与跨库契约变更。
   - **排序派生列 `name_sort_key` 必须双写**：承载名称/姓名排序的 `name_sort_key` 列（如 `team_members`、`dataset_collections`，采用 `VARBINARY(N)` 按原始 UTF-8 `NO-PAD` 字节序对齐 MongoDB 排序），在**全部**新建、改名及批量更新名称的写路径中必须同步双写 `name_sort_key`（新建按契约必填或落默认排序键，改名/批量更新严禁只改 `name` 漏写 `name_sort_key`），且对外 `ReadSchema` 投影不得透出内部 `nameSortKey`。
   - **BLOB 字符串排查须显式 `CAST(col AS CHAR)`**：对 `MEDIUMBLOB` / `LONGBLOB` / `VARBINARY` 存储的原始 UTF-8 文本列，在运维 SQL、实库对账或测试排查中查看/检索可读字符串时须显式使用 `CAST(col AS CHAR)`（配合连接 `utf8mb4` 字符集），避免驱动输出二进制/十六进制导致误判；业务 SQL 的精确等值匹配与唯一约束复验仍须保持原始字节比较（`Buffer` / `sqlOceanBaseBinary`），严禁将 `CAST(col AS CHAR)` 套在索引等值键列的 `WHERE` 条件上破坏 `NO-PAD` 语义或失效索引。
3. **索引命名、简洁 DDL、可空列哨兵与 `NO-PAD` 精确键**
   - 除 `PRIMARY KEY` 外，托管索引统一显式命名为 `fg_<table_short>_<purpose>[_vN]` 且 **≤ 63 ASCII 字节**。
   - 围绕真实读写与分页查询设计复合索引前缀（多租户表优先以 `team_id` 为前导列，列表分页覆盖过滤列 + 排序列 + `_id` 副键）；公网未鉴权入口或按业务 key 点查（如 `domain_key`）即使表行数少也必须建对应 `fg_` 索引，严禁以「小表」豁免 `TABLE FULL SCAN`；ER 拆表 `EXISTS` / 关联子查询须将外层时间/租户过滤同步下推进子查询；全文检索按需使用 `FULLTEXT KEY ... WITH PARSER ik`（中文/混合）或 `space`；不堆砌已被复合索引最左前缀覆盖的冗余单列索引；直接写命中复合索引的标准 `ORDER BY`，严禁破坏索引的 `CASE WHEN` 排序体操。
   - **零逻辑差异下的简洁 DDL 取舍**：在对外契约、唯一性、精确匹配、大小写敏感性与并发互斥语义**零差异**的前提下，允许适度退步非关键路径或低频查询性能以换取更简洁的 DDL（仍须满足 §5.1 执行计划与并发测试门禁）：
     - **去复杂 `JSON_EXTRACT` / 低频派生列**：避免为低频过滤或边缘管理查询在多层 `CASE` / `JSON_EXTRACT` / `JSON_LENGTH` 表达式上维护生成派生列，优先在查询侧直接读取原列或由应用层筛选；
     - **非唯一部分索引退化复合 B-tree**：MongoDB 的非唯一部分索引（`partialFilterExpression`）在 OceanBase 无需为剔除少数状态/软删行构造复杂生成列，优先退化为包含筛选列的标准复合 B-tree 索引；
     - **低频父行条件唯一可改 `FOR UPDATE`**：仅限低频且存在天然父行可串行化的场景（如同一父资源下的草稿/自动保存唯一行），可用事务内按一致顺序锁定父行（`this.selectForUpdate({ ..., skipLocked: false })`，因默认 `skipLocked: true` 竞争时可能返回空集；须确认取得父行后再检查、写入子行）替代复杂的条件唯一生成列，并补并发竞态测试证明互斥不退化；**严禁**移除或弱化全局/高频跨行 `UNIQUE KEY`（如主键、身份唯一键、幂等键、分布式锁）；
     - **唯一生成列优先 `STORED`**：确实需要保留的唯一约束生成列（含 `SHA2(..., 256)` 哈希唯一列与条件唯一列）优先选用 `STORED` 而非 `VIRTUAL`，降低 OceanBase/SeekDB 不同版本在虚拟生成列唯一索引维护与执行计划上的兼容风险。
   - **唯一索引可空列哨兵**：SQL 中 `UNIQUE KEY` 对 `NULL` 判定 `NULL != NULL`。凡参与唯一约束的可空业务列或软删列，严禁直接放入 `UNIQUE KEY`——必须用非空哨兵值（如 `NOT NULL DEFAULT ''`、未删除标记 `0` 或 `GENERATED ALWAYS AS (IFNULL(...)) STORED`）承载，并在 `mapRow` 无损还原 `undefined`。
   - **严禁新增三态哨兵列（`fastgpt/no-ob-null-sentinel-columns` 棘轮）**：区分 `undefined` 与 `null` 不得落盘为物理哨兵列。主仓与 Pro 的 `**/oceanbase/table.ts` 禁止在 `CREATE TABLE` DDL 或行类型中新增匹配 `/_is_null$/`、`/^explicit_null_mask$/`、`/^null_fields$/`、`/_set$/`、`/^indexes_state$/` 的列名。存量 13 个文件（主仓 12 + Pro 1）登记在 `packages/dal/oceanbaseNullSentinelAllowlist.mjs`（只缩不扩，严禁新增条目；仅当某域清理完毕后删除对应路径）。`scripts/eslint/diff.mjs`（`pnpm lint:diff`）对比基线与当前白名单：拒绝任何新增/回加及非静态改写，并对移出白名单的文件按整文件执行本规则（不受 changed-lines 过滤影响）。规则作用域锁定 `**/oceanbase/table.ts`（单文件逐域可收缩），不将聚合文件 `oceanbase/migrations/registry.ts` 纳入白名单——调整 `table.ts` 时须同步原地精简 `migrations/registry.ts` 初始建表 DDL（`schema-drift-guard` 保障表名/DDL 合规与建表幂等，列级一致性当前由 PR 审查与实库对账保障），GA 前禁写 `DROP COLUMN` 迁移。
   - **`NO-PAD` 精确键列与禁双列 `*_key` 影子**：`utf8mb4_bin` 遵循 `PAD SPACE`（`'id ' = 'id'`）。对**未 trim 且参与唯一约束或精确等值/安全过滤的业务字符串键**，严禁直接建 `VARCHAR utf8mb4_bin` 唯一键，须按长度边界选型（一次性解决尾空格冲突与 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍）：
     - **有界键直用 `VARBINARY(N)`**：须按各表写入契约及索引字节预算判断；仅当契约存在明确字符长度上限且满字节不超索引上限时，直接将原列定义为 `VARBINARY(N)`（`N` 按 UTF-8 最坏 4 字节/字符核算并满足索引键长度上限），配合 `Buffer.from(v, 'utf8')` 绑定；改动存量列前须核对无依赖 `utf8mb4` 排序规则的大小写不敏感 `LIKE` 或按字符数 `CHAR_LENGTH` 查询（确需时显式 `CONVERT(col USING utf8mb4)`）；
     - **无界键用 `MEDIUMTEXT` / `MEDIUMBLOB` + `SHA2(..., 256)` 原列复验**：契约无长度上限或满字节超索引上限的键列（如 `pays.order_id`、`team_invitation_links.link_id`、`team_enterprise_auths.unified_credit_code`、`team_enterprise_auth_tasks.unified_credit_code`），主列采用 `MEDIUMTEXT` 或 `MEDIUMBLOB`（原始字节精确存储优先 `MEDIUMBLOB`，避免 64KB 截断），另配 `CHAR(64) GENERATED ALWAYS AS (SHA2(col, 256)) STORED` 哈希列承载索引定位/唯一约束（可空列仍遵循上方唯一索引可空列哨兵规则）；**读写删始终叠加原列精确字节复验**（`MEDIUMBLOB` 直接等值比较 `Buffer`，`MEDIUMTEXT` 叠加 `CAST(col AS BINARY) = ${sqlOceanBaseBinary(...)}`），防理论哈希碰撞、`PAD SPACE` 与 `NO_BACKSLASH_ESCAPES` 失配；
     - **严禁双列 `*_key` 影子**：不得在保留 `VARCHAR` 原列的同时再冗余一个 `GENERATED ALWAYS AS (CAST(col AS BINARY)) STORED` 的 `*_key` 影子生成列（如 `plugin_id` + `plugin_id_key`）；有界键直接把原列设为 `VARBINARY(N)`，无界键走上述 `MEDIUMTEXT` / `MEDIUMBLOB` + `SHA2(..., 256)` 方案，禁止维护重复字节镜像列。
4. **静态字面量、注册归属与二次幂等**
   - `table.ts` 仅导出纯类型、表名常量与静态字面量 `CREATE TABLE IF NOT EXISTS` DDL（无模板插值，供 `schemaGuard` 静态解析），模块导入期零连库与建表副作用。
   - 开源表登记 `packages/dal/db/repos/registry.ts`（`coreOceanBaseDdls`），Pro 专属表落 `pro/admin/src/dal/db/repos/<domain>/oceanbase/` 并登记 `pro/admin/src/dal/db/repos/registry.ts`（`proOceanBaseDdls`，严禁 `@fastgpt/dal` 反向依赖或混入 Pro 表），同步登记版本化迁移 `oceanbase/migrations/registry.ts`；确认 `table.ts` 与迁移 `up` 建表一致、二次执行 100% 幂等。

---

## 4. 运行时、事务与高频实现范式

### 4.1 统一接口协议与最终结果对齐

遵循 §0.2「结果一致、允许过程与实现差异」原则，OceanBase 侧内部可采用最适合关系引擎的表结构、SQL 与查询策略，但**对外可观测结果**须满足统一接口协议：

- **DTO 与空值归一**：OceanBase 可空列返回 `null`，经 `mapRow` + `ReadSchema`（`optionalNullToUndefined` / `nullishToDefault`）归约为接口契约约定的 DTO 形态，不因驱动差异导致一边 `null`、一边 `undefined` 或 `''`。
- **类型无损转换**：连接池固定 `timezone: 'Z'`，`DATETIME(3)` 保持毫秒精度；`COUNT(*)` / `BIGINT`（`supportBigNumbers: true, bigNumberStrings: true` 返回字符串）及 Kysely `numDeletedRows`/`numUpdatedRows`（`bigint`）安全转为契约声明类型；`TINYINT(1)` 与 `boolean`、`JSON` 列（对象/字符串双态）、二进制列（`Buffer`/`PersistedBinarySchema`）无损映射。
- **ID 与范围作用域**：所有 ID 入参经 `this.tryNormalizeId` / `this.normalizeId` 归一为 24 位小写 Hex；非法 ID 早退返回值（`null`/`[]`/`0`/`false`）与接口契约一致；单复数作用域参数（如 `datasetId` + `datasetIds`）复用 `resolveEntityIdScope` 取交集并在交集为空时短路。
- **出口 Zod 分级与窄视图**：单行读取与写后返回走 `this.parseRow` / `this.parseNullable`（Fail-Fast 抛 `DbRecordCorruptedError`）；更新/删除/队列抢占返回使用调用方实际消费的 `.pick()` 窄视图（防无关脏列阻断清理或悬挂租约）；列表读取走 `this.parseList`（单遍 Warn & Skip），游标全扫/导出的 `nextCursor` 取本批实际扫描的最后一条原始物理行，权威读取严禁静默丢行。
- **唯一冲突归因**：主键 `_id` 与业务唯一键冲突（`1062`/`ER_DUP_ENTRY`）经 `this.withUniqueConflict(...)` 映射为 `DbUniqueConflictError`（区分具体键时精确匹配托管索引名 `fg_...`，禁解析用户键值文本）；**向 ER 子表写入时必须显式传入 `{ table: SubTableName }`**；底层 `QueryError` 不得裸露穿透。

### 4.2 首行执行器校验与空输入短路

```typescript
// ❌ 错误：先做非法 ID 或空数组早退，绕过运行时关闭检测与外方言 tx 拒绝
if (ids.length === 0) return [];
const executor = this.readDb({ tx, useReadReplica });

// ✅ 正确：首行解析执行器，再按参数契约处理空数组（空集合必无匹配的批量 ID 短路返回空防非法 IN ()；表示「不筛选」的可选过滤数组如 tags: [] 按接口契约继续查询）
const executor = this.readDb({ tx, useReadReplica });
const normalizedIds = toUniqueEntityIds(ids);
if (normalizedIds.length === 0) return [];
```

### 4.3 `NO_BACKSLASH_ESCAPES` 全链路防护（写入 JSON / 字符串、等值与 `LIKE`）

当前执行器（`packages/dal/db/oceanbase/runtime.ts`）经 `mysql2` 文本协议（`connection.query`）序列化参数。会话开启 `NO_BACKSLASH_ESCAPES` 时，写、读两条链路均可能受损：

1. **写入路径 — JSON 必爆 `ERROR 3140` & 字符串翻倍 `\`**：`mysql2.format` 会把 `JSON.stringify` 中的 `"` 转义为 `\"` 触发 `ERROR 3140 Invalid JSON text`，含 `\` 的普通字符串会翻倍为 `\\` 落库。需免疫 `NO_BACKSLASH_ESCAPES` 的写入走 `Buffer` 十六进制字面量绑定（字符串用 `sqlOceanBaseUtf8Bin(v)` / `VARBINARY` + `Buffer.from(v, 'utf8')`；JSON 用 `CAST(CONVERT(${Buffer.from(jsonText, 'utf8')} USING utf8mb4) AS JSON)`）。
2. **等值 / `IN` 谓词**：严禁 `CAST(${str} AS BINARY)`（绑定 JS 字符串仍翻倍 `\`），严禁在同一 `WHERE` 中混用明文 `=` 与 `Buffer` 绑定（含 `\` 记录恒不匹配）；统一复用 `sqlOceanBaseUtf8Bin(v)` / `sqlOceanBaseBinary(v)`。
3. **`LIKE` 模式转义**：严禁裸 `LIKE` 或反斜杠 `ESCAPE '\\'`（触发 `errno 1210`）；统一复用 `escapeOceanBaseLikePattern` + `sqlLikeWithEscape`（`ESCAPE '!'`）。

```typescript
// ❌ 错误：裸 LIKE / 反斜杠 ESCAPE / 字符串参数 CAST / 混用明文 = 与 Buffer 绑定
sql`${sql.ref('path')} LIKE ${`${escapeWithBackslash(prefix)}%`} ESCAPE '\\'`
query.where('chat_id', '=', chatId).where(sql`CAST(\`chat_id\` AS BINARY) = ${sqlOceanBaseBinary(chatId)}`)

// ✅ 正确：统一走 base.ts 的 Buffer 十六进制绑定原语（任意 sql_mode 无损且可命中索引）
sqlLikeWithEscape('path', `${escapeOceanBaseLikePattern(prefix)}%`)
query.where('chat_id', '=', sqlOceanBaseUtf8Bin(chatId)).where(sql`CAST(\`chat_id\` AS BINARY) = ${sqlOceanBaseBinary(chatId)}`)
```

### 4.4 `utf8mb4_bin` `PAD SPACE` 精确匹配与非空防护

MySQL / OceanBase `utf8mb4_bin` 按 `PAD SPACE` 忽略尾部空格（`'abc' = 'abc '`、`' ' = ''`），必须遵守 4 条硬规则：

1. **未 trim 唯一/精确业务键列用 `VARBINARY(N)`（或哈希+二进制复验）**：详见 §3.3；避免 `'k '` 撞 `'k'` 触发 `1062` 或误回收记录。
2. **非空字符串判断用 `OCTET_LENGTH(col) > 0`**：严禁用 `col > ''` 或 `col != ''`（漏掉合法纯空格 `' '` / `'\t'`）。
3. **未 trim 精确等值/`IN`/安全黑名单始终走二进制比较，禁按分片数分支**：无论单片还是多片均统一用 `VARBINARY` 或 `CAST(col AS BINARY)` + `sqlOceanBaseBinary`，严禁仅在 `chunks.length > 1` 时启用（防单片 `['ADMIN_LOGIN ']` 绕过黑名单）。
4. **喂给 UTF-8 内存归并的 SQL `ORDER BY` 须走 `NO-PAD`**：SQL `ORDER BY` 使用 `CAST(col AS BINARY)`（或 `VARBINARY` 列），且分片 `IN` 走二进制比较避免 `'u1'` / `'u1 '` 跨块重复计数。

### 4.5 多分支 `OR × IN` 参数预算分片与跨分片 UTF-8 序

- **多分支 `OR × IN`（B1）每条最终 SQL 的绑定参数总数 ≤ 2,000**。统计编译后的全部参数，含固定条件及 `CAST` 等重复绑定。按剩余预算调用 [`chunkOceanBaseByParamBudget`](../../packages/dal/db/oceanbase/base.ts) 切批。默认 1,500 是工具的批预算，10,000 仅为 `maxParams` 入参上界。单项超预算时工具会独立成批，调用方须再拆内部维度。行数与事务总量另按 [DAL §3.6](./dal.md#36-复用基类原语保持有界) 核算。
- **跨分片内存归并 UTF-8 序**：比较字符串排序键统一用 `compareOceanBaseUtf8`，严禁 JS UTF-16 `<` / `>`（会导致 4 字节 Emoji `'😀'` 与 BMP 高码点 `'\uFFFF'` 序偏离 `utf8mb4_bin`）。

### 4.6 事务、错误分类、运行时拓扑、版本化迁移与物理隔离

1. **显式 `tx?: DbSession`、短事务与并发原语**
   - 统一通过 `this.readDb({ tx, useReadReplica })` 与 `this.db(tx)` 获取执行器（带 `tx` 时自动走主写事务连接并禁用只读副本），严禁 `AsyncLocalStorage` 隐式传事务。
   - 仓储接入后检查主仓和 Pro 中使用该仓储的事务。需要保留 MongoDB 提交超时时，复用 [`withMongoCommitTimeout(repos)`](../../packages/dal/db/transaction.ts)，避免将 `timeoutScope: 'commit'` 传给 OceanBase。
   - 普通只读查询不加排他锁。读后更新或删除需要加锁时，核对调用方的并发场景，确保各写入路径按相同顺序锁定同一组资源。
   - **短事务铁律**：SQL 事务内严禁夹带 LLM 流式调用、S3 对象读写/删除或外部 HTTP 请求；事务提交后的缓存失效、队列投递、Redis `SignalPubSubChannel` 通知一律注册在 `tx.afterCommit`。
   - **并发原语不退化**：队列/任务抢占采用 `SELECT ... FOR UPDATE SKIP LOCKED`（经 `this.claimOneWithSkipLocked`）或单条条件 `UPDATE`（CAS），严禁无锁先查后改；Upsert（`ON DUPLICATE KEY UPDATE`）不误改不可变列（`_id`/`team_id`/`created_at`）。
2. **ER 父子拆表：同一快照防撕裂**
   - 按 [DAL §4.1](./dal.md#41-决策原子i2) 验证并发创建与联动更新。`openApi` 的[单条 JOIN](../../packages/dal/db/repos/openApi/oceanbase/repo.ts) 和[改名换标并发测试](../../packages/dal/test/db/repos/openApi/repo.contract.test.ts) 可作参照。
3. **事务错误分类与只读 `4012` 隔离**
   - 仅对确定已回滚的瞬态冲突/死锁/锁超时（`1213`/`1205`/`6002`/`6004`/`6210`/`6223`）允许 `runInTransaction` 自动重跑；
   - 写入提交结果未知错误（`6225`/`4012`，或 `COMMIT`/自动提交 DML 断连 `PROTOCOL_CONNECTION_LOST`/`PROTOCOL_SEQUENCE_TIMEOUT`/`ECONNRESET`/`ETIMEDOUT`）**必须抛 `DbTransactionOutcomeUnknownError` 保留 `cause`，严禁自动重放或静默吞错**；
   - **非事务只读 `SELECT` 触发 `errno 4012` 是确定性超时，严禁误判为 `DbTransactionOutcomeUnknownError`** 而中断整轮多表清理或饿死后续数据源。
4. **连接池拓扑、停机闭环、脱敏、版本化迁移与物理隔离**
   - `datasource: 'log'` 严格遵循 `logMode`（`shared` 复用主池，`separate` 路由独立 `logWriteUrl` 且禁与 `main` 混用同一 `tx`）；维持 `ob_query_timeout`/`ob_trx_timeout`；观测日志仅上报 `table`/`operation`/`durationMs`，**严禁打印 `query.parameters` 明文**。
   - **后台调度器停机闭环（DAL I5）**：清理/巡检调度器在 `trigger()` 入口检查 `runtime.getState() !== 'open'`（`'closing'` 态静默短路），并将 `stop()` 注册至 `dalRuntime.ts` 的 `beforeShutdownHooks`。
   - **版本化 DDL 迁移**：GA 后已发布 OB 表改结构须在 `packages/dal/db/oceanbase/migrations/` 提供向前兼容（Expand-Contract）版本化迁移脚本（Redis 租约锁 + `_fg_migrations` 账本，二次幂等，滚动升级期禁删列或破坏性缩窄列宽）。GA 前清理/精简未发布表结构（如移除三态哨兵列）按 §0.3 原地修改初始建表 DDL，禁写 `DROP COLUMN` 迁移。
   - **向量库物理隔离与范围外**：业务 DAL Repository 与 `VectorController`（`packages/service/common/vectorDB/oceanbase`）在连接池、表定义与事务边界上 100% 隔离；`dataset_image`（GridFS 只读空降级）与 `projects/marketplace/**` 不纳入主仓 OceanBase 建表。
   - **事务方言收尾**。按 [DAL §4.2](./dal.md#42-事务体可重放i3) 核对同事务的全部仓储、动态裁剪与外传 `tx` 路径，全部适配后移除临时方言和过时的 `*_TX_REPOS`。

### 4.7 慎用 `INSERT IGNORE`、TTL 语义与动态分段保护

- **慎用 `INSERT IGNORE`**：对含可变长业务列的表禁止直接用 `INSERT IGNORE`（含 `this.insertChunked({ ..., ignore: true })`，会把 `1406 Data too long` 降级为静默截断），改用 `ON DUPLICATE KEY UPDATE <immutable_col> = <immutable_col>` 仅吸收唯一冲突。
- **OceanBase TTL**。按 [DAL §3.6](./dal.md#36-复用基类原语保持有界) 区分物理回收和业务失效。
  - 物理回收登记主仓 `packages/dal/db/oceanbase/ttl/registry.ts` 或 Pro `pro/admin/src/dal/db/oceanbase/ttl/registry.ts`，建支撑 `ORDER BY <time_col> ASC LIMIT N` 的 `fg_` 索引并集中分批删除。常规生命周期表无需内联重试或给每个仓储新增清理方法。
  - 强时效表读与抢占 SQL 须内联未过期条件，使用 `UTC_TIMESTAMP(3)` / `NOW(3)`。写入撞 `1062` 且碰撞行刚过期时清理过期占位并有限重试（2–3 次），不得直接抛 `DbUniqueConflictError`。
  - **写后回查禁重附过期条件**：`UPDATE`/`INSERT` 写入唯一凭据（`owner_token` / `_id`）后回读本行时，**严禁**再叠加 `expired_time > UTC_TIMESTAMP(3)`（防短 TTL 跨界导致已持锁却返回 `null`）。
- **动态分段 SQL（如 IANA DST）**：探测跨度须设安全年份上限与粗粒度步长（7–14 天），禁止 12h 密步长无界循环阻塞事件循环；无上界查询的偏移表至少覆盖 `max(maxTime, now + 1d)`。

---

## 5. 测试门禁、审查流程与定级标准

### 5.1 测试门禁与提交前自查

1. **双引擎契约**。目标域 `repo.contract.test.ts` 的 `createContractBackends` 同时传非空 `oceanBaseTables` 和 `oceanBaseDdls`。同一 HEAD 配置真实 `FASTGPT_TEST_OCEANBASE_URI` 并启用 `FASTGPT_TEST_REQUIRED_OCEANBASE=1`，确认两端均实际执行且通过，归属 DDL 注册表二次建表幂等。CI 可能未配置 URI，须核对实际执行记录。
2. **SeekDB `EXPLAIN` 四条硬门槛（逐域必过）**：
   - 多域 PR 中**每个**新适配 OB 的域都必须在各自 `repo.contract.test.ts` 补齐 SeekDB `EXPLAIN`（复用 `@fastgpt/dal/testing` 的 `createOceanBaseExplainCapture`），严禁仅留 Mongo `explain` 或漏域；
   - `ANALYZE TABLE` 前向**主表与所有 ER 子表**写入足量多租户噪声行。按查询条件覆盖目标租户内的非命中数据与有代表性的时间分布，避免仅用其他租户的数据高估索引选择性。
   - 用**真实已写入数据**覆盖全部核心读写删及第 2 页 keyset `OR` 游标 / 跨双唯一索引 `OR` / `EXISTS` 子查询 / 管理分页分支（禁查 0 行空跑）；
   - 断言**显式拒绝 `TABLE FULL SCAN`**（禁宽松正则放行）并核对命中预期 `fg_*` / `PRIMARY` 索引。
   - **固化窄例外（仅以下两类无筛选例外 + 一类经维护者拍板的无索引子串管理检索例外，须经 `@fastgpt/dal/testing` 显式声明目标表启用）**：
     1. **无筛选精确 `COUNT(*)` 覆盖索引下推**（`allowedUnfilteredFullScans.exactCount`）：无 `WHERE`/`GROUP BY`/`JOIN` 单表 `SELECT COUNT(*) FROM <table>`，仅允许 `fg_*` 二级索引的 `TABLE FULL SCAN` 且详情同时含 `is_index_back=false` 与 `pushdown_aggregation([T_FUN_COUNT(*)])`、无 `SORT`；
     2. **无筛选稳定逆序分页**（`allowedUnfilteredFullScans.reversePagination`）：无 `WHERE` 单表 `ORDER BY <col1> DESC [, ...], _id DESC LIMIT n [OFFSET m]`，仅允许 `fg_*` 二级索引的 `TABLE FULL SCAN table(index,Reverse)` 且详情含 `limit(N)`、无 `SORT`；
     3. **无 `teamId`/`_id` 锚点的管理检索无索引 `REGEXP_LIKE` 子串过滤**（`allowedRegexpSubstringFullScans`，与 Mongo `COLLSCAN` 同源，维护者在 `FastGPT#9238` 拍板方案 A）：仅当单条平坦 `SELECT`（拒绝顶层 `UNION`/`INTERSECT`/`EXCEPT`/`MINUS`、`WITH`/CTE、多语句 `;`、注释、派生表/括号联表、未受控子句及 `ON`/`WHERE`/`HAVING` 内子查询）的 `WHERE` 实际含声明列的 `REGEXP_LIKE(<table>.<col>, ...)`，且完整语句的 `ON`/`WHERE`/`HAVING` 均**不含** `team_id` / `_id` 绑定锚点或未确认复杂表达式（仅保留纯列间 `=`/`<=>` 关联）时启用（须逐条 SQL 独立传入并经 `assertOceanBaseExplainEntries` 双向核验扫描算子）：
        - `regexpFilters`：允许无索引文本过滤基表裸表全扫（如 `teams.name`、`users.username`、`bill_invoices.team_name`）；
        - `coveringIndexes`：允许关联表显式登记的 `fg_*` 覆盖二级索引扫描（须 `is_index_back=false`）；
        - `reverseLimits`：允许无筛选联表逆序 `LIMIT` 驱动扫描（须 `Reverse` 且根 `LIMIT` 算子或本算子详情含 `limit(N)`，仅接受 `'PRIMARY'` 或显式 `fg_*` 索引）；
        - `hashJoinTables`：允许优化器在无 `teamId` 检索中选择 `HASH JOIN` 的显式登记关联裸表（该全扫算子自身所属的最近 `JOIN` 算子须为 `HASH [(LEFT|RIGHT|FULL) OUTER] JOIN`，中间仅允许单子透明包装算子）。
     - 除上述显式声明的窄例外外，任何带 `WHERE` 过滤查询、带 `team_id`/`_id` 锚点的查询、裸基表全扫、`PRIMARY` 全扫、未登记索引、无 `LIMIT` 倒扫或含 `SORT` 的无筛选扫描仍一律拒绝 `TABLE FULL SCAN`。
3. **提交前自查**。按 [DAL §7](./dal.md#7-测试要求) 执行通用门禁与混合测试隔离。用 `git diff --name-status "$MERGE_BASE"..HEAD` 及 Pro 新旧指针间的差异核对 §0.1（含 `**/mongo/**`、`mongoCollectionNames.ts` 与其他 MongoDB 变更），运行 `pnpm --silent db:ob:inspect -- --gaps` 核对目标域缺口清零，核查目标物理表是否被主仓/Pro 跨表 CQRS 视图（`adminTeamSelector`、`datasetTrainingError`、`evaluationRecovery`、`adminTeamSearch`、`adminUserSearch`）直查，并按[对抗用例库](../skills/system/pr-review/references/oceanbase-verify-cases.md) 自检适用项。

### 5.2 审查触发条件、一审输出与二审分工

- **适用范围**。按 §0.1 核对主仓及 Pro 的实际差异，包括共享文件中的 OceanBase 专用逻辑、SQL、DDL、注册、迁移、事务、运行时与专项测试。排除独立向量库 `packages/service/common/vectorDB/oceanbase/**`。

- **普通 PR** 按 [DAL §7](./dal.md#7-测试要求) 验证本次改动。只改 MongoDB 或共享契约，即使该仓储已有双库实现，也不要求 OceanBase 专项验证或前置适配 PR。实际编译失败、已有行为回归或混入 OceanBase 适配仍须指出。
- **OceanBase 流水线 PR** 执行 §5.1 及下列专项审查。首次接入与增量适配均适用。
- **一审**完成静态审查，按 [PR 审查报告模板](../skills/system/pr-review/SKILL.md#6-输出与结论) 输出专项结论。必须核对同一提交的双库实测证据。缺少必要证据时判 `blocked`，不得假设一定有二审。
- **触发交叉审核时**，在隔离 SeekDB 和 MongoDB 上独立验证。固定套件仅按 [DAL §7](./dal.md#审查时复用验证证据) 复用，逐项记录证据。复审轮次与增量范围按 [PR 审查 §5](../skills/system/pr-review/SKILL.md#5-复审与收敛) 执行。审查通过不授予合入权限。
  - T0 核对架构及改动范围。T1–T3 核验静态门禁、双库契约、结构守卫与 DDL 幂等，用 `SHOW CREATE TABLE` 和 `information_schema` 对照声明、迁移与实际结构。
  - T4 用独立输入逐个对拍目标仓储公开方法，按 §0.2 比较最终结果，覆盖非法 ID、空结果、冲突归因、事务提交与回滚、`afterCommit`。T4b 逐项核对用例库并实测适用边界与高风险并发。
  - T5 按 §5.1 对目标域全部 `SELECT` / `UPDATE` / `DELETE` 的实际 SQL 核验执行计划，列出各域已测数/总数，须全覆盖。包含子查询谓词下推，公网或业务 key 点查无小表豁免。
  - T6 按改动实测连接池路由、事务重试、未知结果不重放及迁移账本幂等。T7 触及 Mongo、共享契约或 Service 时核验 Mongo 契约及关联业务回归。

### 5.3 审查定级速查表

| 发现情形 | 默认定级 |
| --- | --- |
| 普通 PR 混入 OceanBase 适配、违反 §0.1 的 MongoDB 改动限制或 §1 的架构、复用与收敛要求 | `必须修复`（规范 / 方案 / 收敛） |
| 违反 §0.2 或 §2–4 的契约、DDL、SQL、事务、TTL、运行时与迁移硬约束 | `必须修复`（BUG / 兼容 / 规范） |
| 缺失 §5.1 强制契约、执行计划断言或适用的核心验证失败 | `必须修复`（测试） |
| 仅实现过程不同，满足最终结果及全部硬约束 | 不判问题 |
| 引擎能力限制要求维护者裁决契约或业务语义 | `讨论项` → `needs_human` |
| 无法完成适用的核心实测且无可复用证据 | `blocked` |

### 5.4 OceanBase DAL 的 PR 验收口径

仅适用于 §5.2 的 OceanBase 流水线 PR，含修复和优化。外部 QA 依据 PR 内容设计用例。首次提交及后续更新时，在主仓 PR 正文「边界情况」下写明 **OceanBase QA 验收口径**，包含配套 Pro 的影响。只写本次适用项，正文应能独立指导实测，不能只给规范链接、评论或审核结论。

- **场景与判据**。写明业务入口、数据前置条件、操作、预期返回与持久化结果，以及至少一个应判失败的反例。对允许的差异给出依据和适用范围。实测值、环境和未覆盖项放在「验证情况」，区分真实业务入口、仓储调用和等价 SQL。
- **改动初始 DDL 时**。按 §0.3 写清目标部署和升级范围。GA 前原地调整未发布 DDL 时，验收全新库初始化和同版本重复启动。对不在升级范围内的旧测试库，写明受影响的迁移及旧校验和可能触发的启动拒绝。仅此差异不判回归。不得据此推定存量库可清空，涉及需保留数据或已发布结构时须单独核实升级与回滚方案。
- **合并空值时**。列明字段、写入入口、缺失与显式 `null` 在两库的映射，以及实际读取方必须保持的结果。按 §0.3 保留 Patch 省略、清空和有效值的区别。影响筛选、权限或计费时，用同一业务入口核对最终结果，分别给出缺失、显式空值和有效值的对照。不能从存储两态直接推导业务允许的差异。

正文示例（按本次契约改写，不能把示例当作其他业务的默认授权）

| 前置条件与操作 | 预期结果与允许差异 | 应判失败的反例 |
| --- | --- | --- |
| GA 前精简未发布表，在全新 SeekDB 上连续启动两次 | 两次都成功，新表无已删除列。仅旧测试库登记过变更前 DDL 时，旧校验和可能不匹配 | 新库首次启动失败，或同版重启报校验和不匹配 |
| 给仅有直接授权的成员 A 单条授权，再全量替换为仅成员 B | 团队级 `resourceId` 在 OB 读侧可统一省略。重新查询只有 B 获权 | A 仍有权、B 无权或出现重复授权 |
| 已明确允许透支的免费套餐，无其他可扣来源，缺失余额按 0 记账，结算一笔 100 积分的消费 | 只结算一次，最终余额为 -100。另测正向入账。MongoDB 对显式 `null` 的原生报错不能单独决定缺失余额的预期 | 错扣其他套餐、重复扣费、结算成功但未入账，或在禁止透支的场景写出负余额 |
