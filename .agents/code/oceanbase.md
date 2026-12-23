# OceanBase 接入与审查统一规范（SSOT）

本文是 FastGPT **OceanBase（4.3+ / SeekDB，MySQL 兼容模式，`mysql2` + `Kysely`）** 领域仓储**开发改造与 PR 审查（一审、二审、推前自检）共用的唯一规范**，与 [DAL 设计规范](./dal.md)（核心五不变量与 Mongo 实现）互补，对抗性实库探测明细见 [OceanBase 对抗性验收用例库](../skills/system/pr-review/references/oceanbase-verify-cases.md)。

- 架构背景与边界见 [多数据库适配与领域仓储设计](../design/common/dal/multi-db-repository-architecture.md)；
- 静态包边界与契约纯净度由 `fastgpt/dal-contract-purity`、`packages/dal/privateBoundary.mjs` 与 `schema-drift-guard.test.ts` 机械守卫，本文不重复罗列其已拦截项；
- **非 DAL 任务过渡期放宽**：全量 OceanBase 改造收口前，普通业务 PR 新增集合或只读视图允许以 Mongo-only 形态落地（不强制补齐 `oceanbase/`、`coreOceanBaseDdls`/`proOceanBaseDdls` 或 `oceanbase/migrations`，审查不得因此判 `必须修复`）；一旦 PR 主动新增/修改 `oceanbase/` 或涉及已适配 OceanBase 的存量仓储，按 §5.2 执行专项审查。

---

## 0. MongoDB 改动范围与双引擎契约

1. **仅带 `refactor-dal` 标签的 PR 要求 MongoDB 零改动**
   - 一审、复审和二审均读取当前 PR 的 GitHub 标签，标签信息缺失时先补查。主仓 PR 同时核对其引入的 Pro 变更。创建 PR 前按任务明确指定的标签自查。命中 §5.2 专项审查、带 `oceanbase` 标签、标题或路径涉及 DAL 均不能代替 `refactor-dal`。
   - **带 `refactor-dal`** 的 PR 禁止新增、修改或删除 MongoDB 集合、Schema、字段、索引、仓储及底层实现。OceanBase 的事务、批量、索引或 SQL 限制通过 OceanBase 实现、统一接口协议（`repo.type.ts`）或上层编排解决。确需改 MongoDB 的独立需求或修复另开不带该标签的 PR。跨引擎契约冲突无法在本次迁移内解决时转 `needs_human`。
   - **未带 `refactor-dal`** 时，新功能、缺陷修复等可在同一 PR 内按需修改 MongoDB 和 OceanBase，无须按引擎拆分。例如为已适配的仓储新增业务字段，可同时更新契约、Mongo Schema 与索引、OceanBase DDL 与两端仓储。仍须核对存量兼容、索引与迁移规范、双引擎编译和契约测试。

2. **优先利用数据库原生能力与最终结果一致原则（允许实现与数据过程存在差异）**
   - MongoDB 与 OceanBase 是同一统一接口协议（`repo.type.ts`）下的二选一存储引擎实现，上层 Service / API 不感知底层方言。
   - **尽可能使用各数据库原生能力，减少业务与仓储手动处理**：MongoDB 优先复用原生 TTL 索引（接受其约 60 秒后台清理窗口）、原生 `$dateToString` 时区聚合与原生文档嵌套；OceanBase 优先复用原生 `JSON`、`FOR UPDATE SKIP LOCKED`、`FULLTEXT ... WITH PARSER ik/space`、关系复合索引与自身侧的内联过期过滤 + 后台分批清理。
   - **允许实现方式与数据过程存在差异**：不强求双引擎在物理建模（拆表 vs 原生 `JSON`）、查询/聚合管道形态、分批与游标内部步骤、锁与事务中间过程，或引擎特有内部机制（如未声明决胜键时的同毫秒平局顺序、Mongo 后台 TTL 索引 vs OceanBase 内联过期过滤、Mongo 原生 `$dateToString` vs OceanBase 时区分段、树遍历内部递归 vs 分层查询等）上保持一致。
   - **只要求正常业务下对外可观测的最终结果一致**：相同合法业务输入下，两端对外返回的 DTO 形态（字段集合、`null`/`undefined`、毫秒精度 `Date`、小写 24-hex `EntityId`）、数据持久态、业务筛选/计数/分页结果及约定的错误类型（如 `DbUniqueConflictError`、非法 ID 早退语义）一致即可。
   - **契约测试与 Review 同样遵循结果一致原则**：双引擎共用测试仅断言最终业务结果与接口契约，**严禁**拿某一引擎的内部过程细节反向倒逼修改 MongoDB（例如不得要求 Mongo 侧常规 TTL 集合补写内联过期过滤或过期占位回收），也**不得**在 Review 中仅因双引擎实现方式或数据过程不同而判 `必须修复`。

---

## 1. 目录与架构整洁铁律（防发散红线）

Phase 1B 并行接入几十个领域仓储，**架构一致性优先于局部个人风格**。每个 OceanBase PR 必须遵守以下 5 条硬约束：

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
3. **单 PR 改动面严格收敛**
   - 带 `refactor-dal` 标签的 OceanBase 适配 PR 仅涉及目标域 `oceanbase/{table.ts,repo.ts}`、必要的 `repo.type.ts` 契约及编排调整、`repo.ts` 双引擎挂载、`registry.ts` 与版本化 `migrations/registry.ts` 登记、目标域 `repo.contract.test.ts` 启用 SeekDB 后端、从 `PENDING_OCEANBASE_REPOS` 移除该域，以及同事务全量适配后的 `{ dialect: 'mongo' }` / 静态 `*_TX_REPOS` 方言收尾。
   - MongoDB 改动按 §0.1 判定。所有 PR 均严禁顺带改造无关业务逻辑或随意改动未涉及的 `repo.type.ts` 契约。
4. **方法与契约对齐，零预测性方法**
   - `repo.type.ts` 必须 100% 数据库无关（通过 `fastgpt/dal-contract-purity` 门禁：仅 24-hex `EntityId`、`DbReadOptions`/`DbWriteOptions`、`PersistedDateSchema`/`PersistedBinarySchema` 与 `z.input<typeof ...WriteSchema>`，禁泄露 `Kysely`/`mysql2`/SQL/物理列名/Mongo 驱动类型）。
   - `oceanbase/repo.ts` 实现 `repo.type.ts` 声明的全部公开方法，对外最终结果与同域契约一致；严禁为 SQL 方便新增无生产调用方的预测性方法，严禁在 `@fastgpt/dal` 外暴露 `oceanbase/*` 私有实现。
5. **多轮修复防发散与减法重构铁律（严禁叠补丁）**
   - PR 经历 **≥ 2 轮** review 修复后，严禁按单条评论「只增不减」地往上叠补丁——推送前与复审时均须回看全量 `MERGE_BASE..HEAD` 做减法自检，确保整体实现像「第一天按最终方案一次写成」一样简洁直白：
     - **源头替换优于 N 处外挂**：能通过修改初始 DDL 列类型（如直接改 `VARBINARY(N)` 一步消除 `PAD SPACE` 与转义）或静态声明 `{ repos }` 解决的，严禁保留脆弱列类型/动态裁剪后再在 N 处查询外挂双谓词或跨文件重试包装；
     - **严禁新旧双路径与多套 helper 并存**：升级绑定/解析/事务写法后必须彻底替换并删净旧实现，严禁留着旧 `.where('col', '=', v)` 再叠加一层 `sqlOceanBaseBinary`、按 `chunks.length > 1` 分叉新旧逻辑，或在域内/`base.ts` 同时保留多套等价包装；
     - **同步清理前轮残骸**：回退或收窄前轮过渡方案（如过渡封装、多余钩子、布尔标志位）时，同步删净死分支、未消费参数及仅服务废弃方案的冗余测试。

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
2. **字符集、主键、命名与列宽红线**
   - 每张表强制以 `DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;` 结尾，严禁使用 `_ci` 排序规则。
   - 表名与物理列名统一 `snake_case`（在 `mapRow` 内收口 `snake_case ↔ camelCase` 映射）。
   - 实体主表及带独立 `_id` 的子表主键固定 `\`_id\` VARCHAR(24) NOT NULL`（存 24 位小写 Hex `EntityId`，严禁改用 `BIGINT AUTO_INCREMENT`）；纯关联 ER 子表（如 `openapi_key_tags`）允许使用复合自然主键（如 `PRIMARY KEY (\`key_id\`, \`tag_id\`)`）；纯 24-hex 外键用 `VARCHAR(24)`，历史上允许写入非 24-hex 业务标识的列（如 `'root'`、内置模型/插件 key、外部渠道 ID）按业务真实上界定宽（`VARCHAR(64)` / `VARCHAR(128)`）。
   - 时间列统一 `DATETIME(3)`（毫秒精度，配合连接池 `timezone: 'Z'`），严禁无精度的 `DATETIME` 或 `TIMESTAMP`。
   - 业务 Schema 未设长度上限的通用消息、日志、堆栈或正文列，初始 DDL 直接选用 `MEDIUMTEXT`（16MB），严禁使用 `TEXT`（64KB UTF-8 仅约 21K 汉字）。
3. **索引命名、最左前缀、可空列哨兵与 `NO-PAD` 精确键**
   - 除 `PRIMARY KEY` 外，托管索引统一显式命名为 `fg_<table_short>_<purpose>[_vN]` 且 **≤ 63 ASCII 字节**。
   - 围绕真实读写与分页查询设计复合索引前缀（多租户表优先以 `team_id` 为前导列，列表分页覆盖过滤列 + 排序列 + `_id` 副键）；公网未鉴权入口或按业务 key 点查（如 `domain_key`）即使表行数少也必须建对应 `fg_` 索引，严禁以「小表」豁免 `TABLE FULL SCAN`；ER 拆表 `EXISTS` / 关联子查询须将外层时间/租户过滤同步下推进子查询；全文检索按需使用 `FULLTEXT KEY ... WITH PARSER ik`（中文/混合）或 `space`；不堆砌已被复合索引最左前缀覆盖的冗余单列索引；直接写命中复合索引的标准 `ORDER BY`，严禁破坏索引的 `CASE WHEN` 排序体操。
   - **唯一索引可空列哨兵**：SQL 中 `UNIQUE KEY` 对 `NULL` 判定 `NULL != NULL`。凡参与唯一约束的可空业务列或软删列，严禁直接放入 `UNIQUE KEY`——必须用非空哨兵值（如 `NOT NULL DEFAULT ''`、未删除标记 `0` 或 `GENERATED ALWAYS AS (IFNULL(...)) STORED`）承载，并在 `mapRow` 无损还原 `undefined`。
   - **`NO-PAD` 精确键列**：`utf8mb4_bin` 遵循 `PAD SPACE`（`'id ' = 'id'`）。对**未 trim 且参与唯一约束或精确等值/安全过滤的业务字符串键**（如 `order_id`、`link_id`、`domain_key`、`request_id`、`resource_id`、`unified_credit_code`），严禁直接建 `VARCHAR utf8mb4_bin` 唯一键——应采用 `VARBINARY(N)`（配合 `Buffer.from(v, 'utf8')` 绑定；超长无界串用 `SHA2(col, 256)` 哈希索引 + `sqlOceanBaseBinary` 二次复验），一次性同时解决尾空格冲突与 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍。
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

- **单条 SQL 总绑定参数预算**：涉及多分支 `OR` + `IN`（尤其含 `CAST(... AS BINARY)` 双倍占位符）时，按单条 SQL 累计绑定参数预算（建议 ≤ 1,000–2,000，复用 `chunkOceanBaseByParamBudget`）动态切批，严禁仅按外层分支数切批导致突破数万参数触发 SeekDB `errno 4013` 租户 OOM 或 65,535 占位符上限。
- **跨分片内存归并 UTF-8 序**：比较字符串排序键统一用 `compareOceanBaseUtf8`，严禁 JS UTF-16 `<` / `>`（会导致 4 字节 Emoji `'😀'` 与 BMP 高码点 `'\uFFFF'` 序偏离 `utf8mb4_bin`）。

### 4.6 事务、错误分类、运行时拓扑、版本化迁移与物理隔离

1. **显式 `tx?: DbSession`、短事务与并发原语**
   - 统一通过 `this.readDb({ tx, useReadReplica })` 与 `this.db(tx)` 获取执行器（带 `tx` 时自动走主写事务连接并禁用只读副本），严禁 `AsyncLocalStorage` 隐式传事务。
   - **短事务铁律**：SQL 事务内严禁夹带 LLM 流式调用、S3 对象读写/删除或外部 HTTP 请求；事务提交后的缓存失效、队列投递、Redis `SignalPubSubChannel` 通知一律注册在 `tx.afterCommit`。
   - **并发原语不退化**：队列/任务抢占采用 `SELECT ... FOR UPDATE SKIP LOCKED`（经 `this.claimOneWithSkipLocked`）或单条条件 `UPDATE`（CAS），严禁无锁先查后改；Upsert（`ON DUPLICATE KEY UPDATE`）不误改不可变列（`_id`/`team_id`/`created_at`）。
2. **ER 父子拆表：同一快照防撕裂**
   - 非事务读取 ER 聚合根严禁 `Promise.all` / `runReadPair` 并行读父子表；对支持并发父子联动更新（如改名 + 换标）的聚合**首选单条 `LEFT JOIN` 快照 SQL**（参考标杆 `packages/dal/db/repos/openApi/oceanbase/repo.ts`），仅对无联动更新语义的子表允许「先父后子」两步顺序读。
3. **事务错误分类与只读 `4012` 隔离**
   - 仅对确定已回滚的瞬态冲突/死锁/锁超时（`1213`/`1205`/`6002`/`6004`/`6210`/`6223`）允许 `runInTransaction` 自动重跑；
   - 写入提交结果未知错误（`6225`/`4012`，或 `COMMIT`/自动提交 DML 断连 `PROTOCOL_CONNECTION_LOST`/`PROTOCOL_SEQUENCE_TIMEOUT`/`ECONNRESET`/`ETIMEDOUT`）**必须抛 `DbTransactionOutcomeUnknownError` 保留 `cause`，严禁自动重放或静默吞错**；
   - **非事务只读 `SELECT` 触发 `errno 4012` 是确定性超时，严禁误判为 `DbTransactionOutcomeUnknownError`** 而中断整轮多表清理或饿死后续数据源。
4. **连接池拓扑、停机闭环、脱敏、版本化迁移与物理隔离**
   - `datasource: 'log'` 严格遵循 `logMode`（`shared` 复用主池，`separate` 路由独立 `logWriteUrl` 且禁与 `main` 混用同一 `tx`）；维持 `ob_query_timeout`/`ob_trx_timeout`；观测日志仅上报 `table`/`operation`/`durationMs`，**严禁打印 `query.parameters` 明文**。
   - **后台调度器停机闭环（DAL I5）**：清理/巡检调度器在 `trigger()` 入口检查 `runtime.getState() !== 'open'`（`'closing'` 态静默短路），并将 `stop()` 注册至 `dalRuntime.ts` 的 `beforeShutdownHooks`。
   - **版本化 DDL 迁移**：已合入 OB 表改结构须在 `packages/dal/db/oceanbase/migrations/` 提供向前兼容（Expand-Contract）版本化迁移脚本（Redis 租约锁 + `_fg_migrations` 账本，二次幂等，滚动升级期禁删列或破坏性缩窄列宽）。
   - **向量库物理隔离与范围外**：业务 DAL Repository 与 `VectorController`（`packages/service/common/vectorDB/oceanbase`）在连接池、表定义与事务边界上 100% 隔离；`dataset_image`（GridFS 只读空降级）与 `projects/marketplace/**` 不纳入主仓 OceanBase 建表。
   - **事务方言收尾**：同事务涉及的全部仓储均已支持 OceanBase 后，同步清理上层 `{ dialect: 'mongo' }` 临时方言及静态 `*_TX_REPOS` 脏项；低频/管理写路径**优先静态声明 `{ repos: [...] }`**，严禁自造泛化动态扩容重试封装；动态裁剪 `{ repos }` 须在事务内复验防 TOCTOU；接收可选 `tx?: DbSession` 的导出函数须保证外传 `tx` 与自开事务写入结果等价。

### 4.7 慎用 `INSERT IGNORE`、TTL 语义与动态分段保护

- **慎用 `INSERT IGNORE`**：对含可变长业务列的表禁止直接用 `INSERT IGNORE`（含 `this.insertChunked({ ..., ignore: true })`，会把 `1406 Data too long` 降级为静默截断），改用 `ON DUPLICATE KEY UPDATE <immutable_col> = <immutable_col>` 仅吸收唯一冲突。
- **TTL 过期表（Mongo 用原生 TTL 索引，OceanBase 走集中声明式 TTL 框架）**：
  - **MongoDB 一律使用数据库原生 TTL 索引**（`expireAfterSeconds`）自动回收，无需业务或仓储手动清理，严禁反向在 Mongo 侧叠加内联过期过滤或过期占位回收逻辑。
  - **OceanBase 统一走集中声明式 TTL 定时清理框架**（主仓 `packages/dal/db/oceanbase/ttl/registry.ts`、Pro `pro/admin/src/dal/db/oceanbase/ttl/registry.ts`）做有界分批删除，过期列建支撑 `ORDER BY <time_col> ASC LIMIT N` 的 `fg_` 索引；**无需**在单个 `oceanbase/repo.ts` 各自暴露清理方法或污染 `repo.type.ts`。
  - **区分两类 TTL 业务语义**：① **常规生命周期表**（日志、运维事件、监控统计桶、长周期站内信等）在 OceanBase 侧由集中 TTL 定时任务定期回收即可，不强制复杂内联占位重试；② **强时效/并发控制表**（租约锁、验证码、短期幂等令牌等）读与抢占 SQL 须内联未过期条件（优先服务端时间 `UTC_TIMESTAMP(3)` / `NOW(3)`），写路径命中 `1062` 且碰撞行瞬间过期时清理过期占位并做有限次（2–3 次）重试，不得裸抛 `DbUniqueConflictError`；
  - **写后回查禁重附过期条件**：`UPDATE`/`INSERT` 写入唯一凭据（`owner_token` / `_id`）后回读本行时，**严禁**再叠加 `expired_time > UTC_TIMESTAMP(3)`（防短 TTL 跨界导致已持锁却返回 `null`）。
- **动态分段 SQL（如 IANA DST）**：探测跨度须设安全年份上限与粗粒度步长（7–14 天），禁止 12h 密步长无界循环阻塞事件循环；无上界查询的偏移表至少覆盖 `max(maxTime, now + 1d)`。

---

## 5. 测试门禁、审查流程与定级标准

### 5.1 测试门禁与提交前自查

1. **双引擎契约结果对拍**：目标域 `repo.contract.test.ts` 调用 `createContractBackends` 必须**同时传入非空 `oceanBaseTables` 与 `oceanBaseDdls`**，并在 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 下实库全绿。双引擎共用断言围绕统一接口协议与最终业务结果设计，允许两边内部实现过程不同（如平局顺序、内联 TTL 实现或时区分段策略仅在对应方言专属断言中校验，不反向倒逼修改 MongoDB）。
2. **SeekDB `EXPLAIN` 四条硬门槛（逐域必过）**：
   - 多域 PR 中**每个**新适配 OB 的域都必须在各自 `repo.contract.test.ts` 补齐 SeekDB `EXPLAIN`（复用 `@fastgpt/dal/testing` 的 `createOceanBaseExplainCapture`），严禁仅留 Mongo `explain` 或漏域；
   - `ANALYZE TABLE` 前必须向**主表与所有 ER 子表**写入足量多租户噪声行（禁子表 0 行噪声）；
   - 用**真实已写入数据**覆盖全部核心读写删及第 2 页 keyset `OR` 游标 / 跨双唯一索引 `OR` / `EXISTS` 子查询 / 管理分页分支（禁查 0 行空跑）；
   - 断言**显式拒绝 `TABLE FULL SCAN`**（禁宽松正则放行）并核对命中预期 `fg_*` / `PRIMARY` 索引。
   - **固化窄例外（仅以下两类，且须经 `@fastgpt/dal/testing` 的 `allowedUnfilteredFullScans` 显式声明目标表启用）**：
     1. **无筛选精确 `COUNT(*)` 覆盖索引下推**：无 `WHERE`/`GROUP BY`/`JOIN` 单表 `SELECT COUNT(*) FROM <table>`，仅允许 `fg_*` 二级索引的 `TABLE FULL SCAN` 且详情同时含 `is_index_back=false` 与 `pushdown_aggregation([T_FUN_COUNT(*)])`、无 `SORT`；
     2. **无筛选稳定逆序分页**：无 `WHERE` 单表 `ORDER BY <col1> DESC [, ...], _id DESC LIMIT n [OFFSET m]`，仅允许 `fg_*` 二级索引的 `TABLE FULL SCAN table(index,Reverse)` 且详情含 `limit(N)`、无 `SORT`。
     - 任何带 `WHERE` 过滤查询、裸基表全扫、`PRIMARY` 全扫、未登记索引、无 `LIMIT` 倒扫或含 `SORT` 的扫描仍一律拒绝 `TABLE FULL SCAN`。
3. **混合模式测试夹具解耦**：使用 `createHybridOceanBaseMongoTestHarness`（不注入 `oceanBaseExecutorResolver`）测试 API/Service 时，须 mock 无关上游鉴权/读服务（如 `authApp`/`assertAuthModels`），防止并行 PR 适配权限域后引发假红。
4. **提交前必跑检查**：
   - **MongoDB 改动复核**：用 `git diff --name-status "$MERGE_BASE"..HEAD` 检查主仓差异，涉及 Pro 时另查对应 gitlink 间的差异，按 §0.1 核对 `**/mongo/**`、`mongoCollectionNames.ts` 及其他 MongoDB 变更。
   - **对抗用例自检**：按 [OceanBase 对抗性验收用例库](../skills/system/pr-review/references/oceanbase-verify-cases.md) 自检命中项（`NO_BACKSLASH_ESCAPES`、`PAD SPACE`、参数预算、极值日期/非 BMP/64KB 容量、TTL 碰撞与写后回查、父子快照与全量 `EXPLAIN`）。
   - **静态与守卫门禁**：`pnpm --filter @fastgpt/dal typecheck`（涉 App/Pro 加跑对应 `typecheck`）、`pnpm typecheck:test --diff upstream/main`、变更文件 `eslint --max-warnings=0`、`packages/dal/test/db/package-exports.test.ts`、`packages/dal/test/db/schema-drift-guard.test.ts`（涉 Pro 加跑 `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1` 下的 Pro 守卫）。

### 5.2 审查触发条件、一审输出与二审分工

- **触发条件**：PR 命中以下任意一项（不含历史向量库 `packages/service/common/vectorDB/oceanbase/**`）即执行本规范的专项审查，MongoDB 改动范围单独按 §0.1 判断：
  - 新增或修改 `packages/dal/**/oceanbase/**`、`pro/admin/src/dal/**/oceanbase/**` 或 `scripts/db/*oceanbase*`；
  - 修改 `packages/dal/**` 或 `pro/admin/src/dal/**` 中涉及 OceanBase / SeekDB / Kysely 的代码（含 `coreOceanBaseDdls`/`proOceanBaseDdls`、`defineRepoToken({ mongo, oceanbase })`、OceanBase 运行时/事务/迁移器、双引擎契约测试或移除临时 `{ dialect: 'mongo' }` 收尾；不含纯 Phase 1A 注释与 fail-closed 守卫单测）；
  - PR 显式带有 `oceanbase` 标签。
- **一审强制输出要求**：命中本规范的 PR，一审须在报告 `## 验证与摘要` 中**单列 `- **OceanBase 接入专项审核**：` 子项**（不自造新的顶层 `##` 标题），逐项给出五部分核验结论：
  - ⓪ **架构整洁与防发散**（说明 §0.1 的标签依据和 MongoDB 改动结论，核对目录纯净、`base.ts` `rg` 查重、反过度抽象与多轮收敛）；
  - ① **统一接口协议与最终结果一致**（`repo.type.ts` 纯净度及最终可观测 DTO/空值/ID/时间/筛选计数/错误映射一致；允许实现与数据过程差异，不要求强行过程对拍）；
  - ② **表结构与 DDL 设计原则**（四信号拆表、`utf8mb4_bin`/`VARCHAR(24)`/`DATETIME(3)`/`MEDIUMTEXT`、`fg_` 索引与可空哨兵/`NO-PAD` 精确键、DDL 注册与二次幂等）；
  - ③ **事务、运行时、TTL、迁移与物理隔离**（显式 `tx`、错误分类与只读 `4012` 隔离、TTL 内联过滤与写后回查、停机闭环、方言收尾与向量库隔离）；
  - ④ **双引擎契约、对抗用例与实库验证门禁**（`FASTGPT_TEST_REQUIRED_OCEANBASE=1` 契约、逐域 SeekDB `EXPLAIN` 四红线、`schema-drift-guard` 与对抗用例命中项）。
- **一审与二审分工**：一审完成全量静态深审（沙箱无 SeekDB 且 CI 未跑完时，确认静态无阻塞缺陷后如实注明「SeekDB 实库待二审/CI 验证」；纯人工离线调用且无同提交实库证据时判 `blocked`）；自动二审在独占 SeekDB + MongoDB 上实跑 `T0`、契约、DDL 幂等、`SHOW CREATE TABLE`、最终结果对拍、`T4b` 对抗用例与全量 `EXPLAIN`。**二审通过后不自动合入**，最终合入由维护者确认。

### 5.3 审查定级速查表

| 发现情形 | 默认定级 |
| --- | --- |
| **带 `refactor-dal` 标签的 PR 违反 §0.1 的 MongoDB 零改动要求** | `必须修复`（规范） |
| 违反架构整洁与多轮防发散红线（新建平行 `helpers.ts`/`utils.ts`、对照最新 `upstream/main` 重复造 `base.ts` 轮子或调已删 API、`base.ts` 缺边界/安全整数/`undefined` 透传校验、加 `resolveConstraint` 抹除驱动证据、自造 mini-ORM 或泛化动态扩容重试封装、多轮叠补丁/双路径/残骸未清、暴露零调用预测方法、泄露驱动/SQL 到 `repo.type.ts`、`pro` 指针未同步） | `必须修复`（规范 / 方案 / 收敛） |
| **对外最终结果或边界行为错误**：最终返回 DTO、`null`/`undefined`、非法 ID 早退、毫秒时间、业务筛选/分页/计数结果、跨分片 UTF-8 字符序或唯一冲突归因（含 ER 子表漏传 `{ table }`）偏离接口契约；未在首行调 `readDb`/`db`；`NO_BACKSLASH_ESCAPES` 下写 JSON 报 `3140`/翻倍 `\`/`CAST(${str} AS BINARY)`/混用明文 `=` 与 `Buffer`/`LIKE` 缺 `ESCAPE '!'`；`PAD SPACE` 致尾空格冲突、`col > ''` 漏纯空格、单片 `IN` 绕过黑名单；空数组 `IN ()` 未短路、多分支 `OR×IN` 参数超预算、动态 DST 扫描无上限；ER 父子无事务并行读撕裂 | `必须修复`（BUG / 兼容 / 性能） |
| **违反表与 DDL 设计原则**：机械拆表或无界数组塞单行 `JSON`；漏 `COLLATE=utf8mb4_bin`；主键非 `VARCHAR(24)` 或非 24-hex 列盲设 `VARCHAR(24)`；时间列非 `DATETIME(3)`；无上限正文/日志列用 `TEXT(64KB)`；`UNIQUE KEY` 含可 `NULL` 列或未 trim 精确业务键用 `VARCHAR utf8mb4_bin`；索引命名违规、公网/key 点查缺索引、`EXISTS` 漏下推过滤、`CASE WHEN` 排序；漏登记 `coreOceanBaseDdls`/`proOceanBaseDdls` 或 DDL 二次不幂等 | `必须修复`（方案 / 规范 / BUG） |
| **事务、TTL、运维与测试门禁违规**：强时效/并发 TTL 表读/抢占漏内联过期过滤、写后回查冗余附带过期条件或 `1062` 过期碰撞未自愈；长事务跨 LLM/S3/HTTP、副作用未挂 `tx.afterCommit`；重放/吞掉写入 `DbTransactionOutcomeUnknownError` 或误判只读 `4012`；后台调度器缺 `'closing'` 短路或 `beforeShutdownHooks`；日志打参数明文；与 `VectorController` 混池/混事务；已合入 OB 表改结构缺版本化迁移；同事务全适配后遗留 `{ dialect: 'mongo' }` 或 `*_TX_REPOS` 脏项；`repo.contract.test.ts` 漏传 `oceanBaseTables`/`oceanBaseDdls` 或违反 SeekDB `EXPLAIN` 四红线 | `必须修复`（规范 / BUG / 测试） |
| **仅因双引擎实现方式或数据过程不同**（如物理拆表 vs `JSON`、查询/分批步骤、无序平局顺序、Mongo 后台 TTL vs OB 内联 TTL），但对外最终业务结果与契约一致且无上述缺陷 | **不判问题（放行）** |
| 迁移受引擎能力差异限制，需维护者裁决领域接口契约或业务语义 | `讨论项` → `needs_human`（交维护者拍板） |
| 无自动二审宿主且缺少同一 `HEAD_SHA` 的真实 SeekDB / OceanBase 契约与 DDL 实测证据 | `blocked` |
