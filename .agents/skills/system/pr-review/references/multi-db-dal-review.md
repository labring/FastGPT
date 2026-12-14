# Mongo / OceanBase 双架构与 DAL 仓储迁移专项审查

本清单作为 [PR 审查](../SKILL.md) 的专项扩展，面向 FastGPT MongoDB + OceanBase（4.3+ / SeekDB，MySQL 兼容模式）双架构改造与存量 MongoDB 领域仓储迁移 PR，与[多库仓储架构设计](../../../../design/common/dal/multi-db-repository-architecture.md)、[Mongo 索引同步策略](../../../../design/common/mongo-index-sync-strategy.md)及[领域仓储重构 SOP](../../multi-db-repo-refactor/SKILL.md)保持一致。

## 触发条件与审查红线

PR 命中以下任意一项即必须执行本清单（与主 skill 入口条件保持一致）：

- 新增或修改 `packages/dal/db/**`、`pro/admin/src/dal/db/**`、`packages/dal/package.json` 的 `./db/*` 导出，或 DAL 私有边界规则（如 `packages/dal/privateBoundary.*`、`packages/dal/vitestBoundary.ts`）。
- 将存量 `packages/service/**`、`projects/**` 或 `pro/admin/**` 的裸 `Mongo*` Model / 旧 `schema.ts` / `entity.ts` 迁入领域仓储（含 Phase 1A Mongo 先行收口与 Phase 1B OceanBase 补齐）。
- 修改双引擎运行时、`DB_DIALECT` / `logMode` 拓扑路由、`DbSession` / `mongoSessionRun` / `runInTransaction` 事务桥接、Mongo 索引同步/清理或 `EntityId` 持久化层。

**核心红线（六条底线）**：按实际受影响链路同时守住六条底线——**① 纯架构迁移、零业务逻辑改动（禁止新增业务表/字段/枚举/异步流程，也禁止顺手修复 `$MERGE_BASE` 既有旧业务缺陷，无论是否在 PR 正文声明） ② 受影响 Mongo Schema 与索引零漂移 ③ 原有 MongoDB 行为 1:1 等价、零迁移引入回归（含窄投影不膨胀与错误/空结果/分页/顺序/导出零漂移） ④ 受影响链路具备真实数据库与测试环境验证证据 ⑤ 整体设计自底向上、零交叉引用且代码高度收敛（防冗余重复） ⑥ 双引擎物理隔离与分期边界零越界**。L0 Mock 单测、纯内存执行器比对、无实库 URI 静默跳过的测试套件或纯静态阅读**不得**替代受影响链路的实库与集成验证。

### 审查范围硬边界：只关注 DAL 结构迁移正确性，严禁找业务逻辑问题

- **只审什么（结构迁移正确性 + 1:1 等价 + 防越界）**：Schema/索引定义与启动期同步、DAL 分层/依赖/包隔离/导入无副作用、公共基座复用与代码收敛、事务/会话桥接与执行计划、全仓与 `pro` 调用点迁净及指针同步、相对 `$MERGE_BASE` 的 1:1 行为等价与实库验证证据，以及是否夹带任何业务变更。
- **严禁审什么（不找既有业务逻辑问题）**：**严禁去挖掘、挑刺被迁移域在 `$MERGE_BASE` 基线原本就存在的业务逻辑缺陷**（例如旧代码缺少 `teamId`/软删过滤、旧代码并发软删后仍提交 ACL、旧代码 `root` 跨团队删/移有 Bug、旧代码未做重试/补偿表、旧代码树遍历无去环、旧代码错误码或权限规则不合理、旧代码非事务读等）。上述问题均不属于 DAL 迁移 PR 的审查范围，**严禁列为 `必须修复`，也严禁放入 `讨论项` 阻断或诱导作者顺手修业务**——默认直接忽略（仅遇重大安全越权/资金损失隐患确需提醒时，最多在 `非阻塞建议` 用一句话标注“基线既有遗留，切勿在本 PR 修改，另开独立 PR”）。
- **业务越界一律拦截（双向守红线）**：凡 PR 新增业务集合/表、新增持久化字段、新增业务枚举值、新增异步补偿/恢复链路、新增权限/校验/错误码规则，或顺手修复了 `$MERGE_BASE` 既有旧业务缺陷——**无论作者是否在 PR 正文或评论中显式声明**——一律判 `必须修复`（类别：`规范` / `收敛`），要求剥离回 1:1 旧行为；仅当某行为变动确属存储架构底层硬阻塞、客观无法保持 1:1 时，判 `needs_human` 交由维护者拍板。

### 按受影响链路匹配必验范围

旧 Mongo 库升级、索引前后比对、Mongo 业务回归、Phase 1B 双引擎/DDL 验证与 OceanBase 运行时实库验证**仅对各自受影响的链路强制执行**；未受影响的链路在报告「验证与缺口」中如实记为「不适用」，不得因缺少无关链路证据判 `blocked`：

| PR 改动面 | 强制核验章节与实库证据 | 可记为「不适用」的项 |
| --- | --- | --- |
| 存量 Mongo 表迁入仓储、修改 Mongo Schema/索引/索引同步、或调整 Mongo 读写/事务行为 | 第一（涉 Schema/索引/迁移时）、二、三（1/2/4/5）、四（1–4/6）节；须有真实 Mongo 副本集验证（涉 Schema/索引/迁移时含旧库升级索引比对）+ 受影响业务链路前后对照 | Phase 1B / SeekDB 实库验证（未含 `oceanbase/` 时）；未改 Schema/索引时的旧库索引比对 |
| Phase 1B（新增/修改 `oceanbase/` 仓储或 DDL，未改动 Mongo 物理集合与读写路径） | 第四（1–3/5/6）节 + 第三（1/3/5）节；须有**同一 `HEAD_SHA`** 的真实 SeekDB / OceanBase 双引擎契约测试与对应归属注册表（`coreOceanBaseDdls` / `proOceanBaseDdls`）的实际 DDL 幂等建表证据（涉及共同契约或切回主方言事务时同步核验受影响 Mongo 回归） | 未改动的 Mongo 旧库升级、索引前后比对及无关 Mongo 业务链路 |
| 纯 OceanBase 运行时/连接池/事务机制改动（未改动 Mongo 物理集合，也未补仓储/DDL） | 第四（1–3/6）节 + 第三（1/3/5）节；须有**同一 `HEAD_SHA`** 下受影响路由、连接拓扑（主写/只读/独立日志池）或事务行为在**真实 SeekDB / OceanBase 实际执行查询**的验证证据（不以纯内存执行器实例比对替代） | Phase 1B 建模/DDL 门槛、未改动的 Mongo 旧库升级与索引前后比对 |
| 仅修改 `packages/dal/package.json` `./db/*` 导出或静态包边界规则（不改变运行时读写/索引行为） | 第四（1–3）节 + `package-exports.test.ts` 与受影响应用 `typecheck` | 真库升级、索引比对与业务链路前后回归 |
| 同时改动 Mongo 与 OceanBase（含共享运行时、`DbSession` 事务桥接、双引擎同步迁移） | 第一至五节全量核验；双边均须提供对应受影响链路的实库/测试环境证据 | 仅限确未触及的外围子项（须说明依据） |

---

## 一、Schema 定义与索引零漂移核对

> 适用范围：涉及 MongoDB 集合迁移、`mongo/schema.ts`、索引同步或 `registry.ts` 改动。

基于 `git show $MERGE_BASE:<旧 schema.ts>` 与新版 `mongo/schema.ts`、`packages/dal/db/repos/registry.ts`（及 Pro 对应注册表）逐项静态比对，再在真库实测复核：

1. **物理集合名与数据源归属不变**
   - `defineMongoCollection({ name, datasource })` 的 `name` 必须与旧表在 MongoDB 中实际落库的 `collectionName` 逐字符一致。重点核对：旧 `getMongoModel(name, schema)` 若依赖 Mongoose 自动小写复数化，而 DAL `createMongoRuntimeDeps` 显式传入第三参数 `client.model(def.name, def.schema, def.name)` 禁止复数化——必须确认无集合名偏移。
   - `datasource`（`'main'` vs `'log'`）与旧 `getMongoModel` / `getMongoLogModel` 完全一致，不得把日志集合误归主库或反之。
2. **字段结构、BSON 类型与 Schema 选项不变**
   - 逐字段比对字段名、嵌套结构、BSON 存储类型（尤其 `Schema.Types.ObjectId` vs `String`、`Date` vs `String`/`Number`、`Buffer`、`Mixed`、`enum`、`default`、`required`）以及影响业务读写语义的 Schema 选项（`timestamps`、`strict`、`minimize` 等）。对于 Mongoose 默认版本键 `versionKey`（`__v`），除非旧集合启用了 `optimisticConcurrency` 或业务代码实际读写 `__v`，否则允许并推荐迁入后的 DAL Mongo Schema 统一设置 `{ versionKey: false }`（与既有已迁 DAL 仓储一致，且新旧版本双向读写兼容，不视为物理字段漂移）。
   - **禁止暗改物理存储类型**（如 `ObjectId` 改存 `String`、或 `Date` 与 ISO 字符串混存导致查询/TTL 语义分裂）。若旧 `schema.ts` 含 `.pre()` / `.post()` / `.virtual()`，核对是否等价保留或在仓储边界无损承载。
   - **零新增业务集合/字段/枚举**：严禁借 DAL 迁移新增业务集合/表、新增持久化字段或新增业务枚举值；若确因存储架构底层硬阻塞必须新增可选字段，不得直接放行，须判 `needs_human` 由维护者拍板，获批后再核对读写路径完全兼容缺失该字段的历史记录与滚动升级期旧进程。
3. **存量索引四要素 100% 原位冻结**
   - 逐条核对旧 `schema.ts` 的全部现行索引均原样迁入 `defineMongoCollection({ indexes })`（及必要的 `resolveDynamicIndexes`），四个要素必须完全一致：
     1. `key` 字段集合、顺序与方向（`1` / `-1` / `'text'` 等）；
     2. 索引名：存量未带 `fg_` 前缀的索引**原位冻结、严禁改名**（防止大表重建重复索引或报冲突）；
     3. 完整 `options`：`unique`、`sparse`、`expireAfterSeconds`（TTL）、`partialFilterExpression`（含 `Date`/`RegExp`/BSON 值等价性）、`collation`、`weights`、`default_language`、`language_override`；
     4. 严禁字段级内联 `index` / `unique` / `sparse` / `text` / `expires`、嵌套子 Schema 内联索引、手工调用 `schema.index()` 及新增 `deprecated: true` 墓碑；同名 `modelName` 绑定须强校 `schema` 与物理集合名一致；淘汰旧索引清理必须经 `dropManagedMongoIndexIfExists` 校验 `requiredIndexes` 替代索引就绪。
   - **禁止借重构擅自增删或修改存量索引**：修改既有索引选项会导致启动只增同步产生 `optionDriftWarnings` 或建索引冲突，必须走两版本 Expand-Contract 流程；若确因修复明确查询退化/缺失需要**新增**托管索引，必须同时满足：① PR 说明中显式论证依据与影响 ② 所有存量旧索引 100% 原位保留 ③ 新索引命名符合 `fg_<table_short>_<purpose>[_vN]`（≤63 ASCII 字节）且不与旧索引冲突 ④ 通过 `explain` 与真库同步验证；否则一律列 `必须修复`。
4. **注册表、生产启动同步与守卫完整**
   - **开源集合**：已注册进 `packages/dal/db/repos/registry.ts` 的 `coreMongoCollections`，并通过 `packages/dal/test/db/schema-drift-guard.test.ts` 验证只增同步与零漂移。
   - **Pro 专属集合（必须沿真实 Pro 启动入口与 Pro 守卫双核验）**：`deprecated: true` 墓碑由根 ESLint 统一拦截，Pro 侧由 `pro/admin/test/dal/db/schema-drift-guard.test.ts` 实测 `proMongoCollections` 索引同步、`proOceanBaseDdls` 二次幂等建表与注册完整性；同时由于共享 `connectMongo` 默认只消费 `coreMongoCollections`，仍须沿真实 Pro 启动入口（`pro/admin/src/instrumentation-node.ts` 的 `scheduleProDalMongoIndexSync` → `syncDalMongoIndexesWithDdl`）核对主库及适用的独立日志库（`logMode: 'separate'`）确实消费 `proMongoCollections`，未接通直接列 `必须修复`。

---

## 二、确保原有 MongoDB 行为 1:1 等价（防迁移回归、拦业务越界）

> 适用范围：涉及存量 Mongo 迁入仓储、修改 Mongo 仓储/运行时/事务桥接，或调整共享领域契约/Service 行为。本节仅对照 `$MERGE_BASE` 核验**行为是否发生变动**（既拦截迁移引入的回归，也拦截顺手修复既有旧业务缺陷）；**严禁以本节任何条款为由挖掘或要求修复 `$MERGE_BASE` 基线原本已存在的业务逻辑问题**。

从旧 `getMongoModel` / 裸 `MongoXxx` 迁至 `MongoRepositoryBase` + `XxxService`，必须沿完整调用链逐项核查以下高发漂移与回归面：

1. **全量调用面闭环与 `pro` 同步**
   - 在 `packages/`、`projects/`、`pro/` 全仓检索被替换的旧 `MongoXxx`、`schema.ts`、`entity.ts` 与关联类型，确认所有生产入口（API / Worker / Cron / SDK / `pro`）均已迁移且无残留引用（历史 `migration/` 脚本如需独立保留须显式核对），删旧文件后无孤立死代码或重复契约定义。
   - 只要 `pro` 存在消费方或受契约/行为变化影响（如主动释放租约、字段/返回值变更），必须同步修改并更新 `pro` submodule 指针；同时评估滚动升级窗口内旧进程与新进程共写同一集合的互操作性。
2. **读写返回形态等价与出口 Zod 边界**
   - 旧 `getMongoModel` 通过全局 `find` post hook（`convertObjectIds`）将顶层 `ObjectId` 转为 `string`；DAL 仓储不经该 hook，全靠 `.lean()` + `parseRow` / `parseList`（`ReadSchema`）转换。核对返回对象的 `_id`、外键（`teamId`/`tmbId`/`appId` 等）、`Date`、`Buffer`、空数组、`0`/`false`/`''` 及 `null` vs `undefined` 与原调用方预期一致。
   - **只读窄投影不膨胀、写后窄视图隔离与权威读取防丢行**：`parseRepoRow` 走 Fail-Fast（抛 `DbRecordCorruptedError`），`parseRepoRows` 走单遍逐行 Warn & Skip（静默丢弃坏行）。严禁 `ReadSchema`（含关联 Service / SDK 读路径契约）比历史存量数据更严导致单查 500 或列表静默少数据：
     - **只读窄投影不膨胀（高频必查）**：对照 `git show $MERGE_BASE:<path>` 核对所有读路径原投影字段——旧查询仅投影 2–5 个字段（如 `_id`/`name`/`deleteTime`/`parentId`/`inheritPermission`）的树遍历、全团队读、审计回表等路径，迁入 DAL 后必须保持同等窄投影与窄 `ReadSchema`，**严禁统一扩为宽 `NodeReadSchema`/`DomainReadSchema`**，防止未消费字段的历史脏值在 Fail-Fast 下阻断整棵树/全团队操作，或在 Warn & Skip 下静默丢行；
     - **写后/抢占窄视图隔离**：`findOneAndUpdate` / `findOneAndDelete` / 队列抢占（`claim*`）在数据库变更已生效后解析返回值，必须投影并解析调用方实际消费的 `.pick()` 窄视图（或对抢占坏行返回带 `_id/claimToken` 的隔离结果），严禁绑定完整 `DomainReadSchema` 让无关历史脏字段阻断 K8s/S3 清理或悬挂租约；
     - **权威读取与“查无即标已删”路径防丢行**：系统配置快照、头像/文件引用保护、冷归档以及将“查无结果”解释为 `deleted: true` 的审计回表路径，严禁因非关键字段历史脏值经 `parseList` 静默丢行（冷归档须保留原始枚举/结构及显式 `null` 与缺省区分）；对历史可能存有 `null` 的数组字段执行 `$pull` 时必须加 `{ $type: 'array' }` 守卫防服务端报错。
   - **查询谓词、分页、顺序与 `ReadSchema` 空值归约 1:1 对齐（高频必查）**：Mongo 查询条件、计数、排序 `$switch` 与原子算子在 `parseRow` / `parseList` **之前**由服务端按原始 BSON 执行。**须严格以 `$MERGE_BASE` 原有行为为基线双向核对**：
     - 对原逻辑本就将缺失/`null` 归约为默认态的字段，核对所有关联 `find`/`countDocuments`/聚合 `$match` 及原子更新（`$inc`、`$bit`/`$bitsAllClear`、CAS 条件）等价覆盖缺失与 `null`（如 `{ $in: [false, null] }` / `{ $ne: true }`、管道 `$ifNull: ['$field', 0]`），防止迁移后出现“列表显示默认态、计数/更新漏匹配或报错”；
     - **反向防越界扩召回与静默漂移**：严禁为追求抽象对称把旧代码精确相等查询（如 `{ type }`、`{ creationStatus }`）擅自扩写成 `{ $in: [val, null] }`；严禁借 `clampQueryLimit` 把原本无上限或 `0` 表示不限的分页强行截断；严禁擅改遍历顺序（如 DFS 改 BFS）、擅改未知排序兜底、擅将缺失可选字段从 `undefined` 改写为 `''`，或擅加 `strict: false` 让旧逻辑下原不生效的 `$unset` 突然生效。持久化日期与二进制统一复用 `PersistedDateSchema` / `PersistedBinarySchema`，严禁 `z.coerce.date()` 或混用 HTTP 层 `DateSchema`。
3. **事务、会话桥接与并发原语等价**
   - **首行会话解析透传与单复数交集**：所有仓储方法无论是否触发空数组 / 非法 ID 早退分支，均必须在方法首行以局部变量接收 `this.txOpts(tx)` / `this.readOpts({ tx, useReadReplica, forcePrimary })`（同步校验运行时未关闭及方言/数据源一致）并透传给后续查询与基类原语；方法同时接收单复数作用域参数（如 `datasetId` + `datasetIds`、`collectionId` + `collectionIds`）时必须复用 `resolveEntityIdScope` / `buildEntityScopeFilter` 取交集，禁止互相覆盖。
   - **区分普通 `ClientSession` 与活跃事务**：调用 `startSession()` 得到的普通会话不在事务内；仓储不得仅以 `session !== undefined` 走事务分支，必须按驱动 `session.inTransaction()` 判定，普通会话走原子操作并透传 `session`。
   - **活跃事务内防中止复用与同会话并发**：在 MongoDB 副本集活跃事务内，插入命中唯一键冲突（`11000`）会直接中止服务端事务，捕获后继续用同一 `tx` 回查会触发 `251 NoSuchTransaction`（事务内复用/幂等逻辑须在冲突前完成或交由事务外重试）；同一活跃事务 `session` 下亦禁止并发执行多条查询（如 `findPage` 的 `countDocuments` 与 `find`、或业务层多表双读在 `tx` 内必须经 `runTransactionalReadPair` / `this.runReadPair` 串行）。
   - **新旧混跑事务与持久性级别保真（禁顺手改造既有业务事务边界）**：存量 `mongoSessionRun` 与新 `runInTransaction` 互调时，同一入口若同时接受 `session` 与 `tx` 须在业务特性开关早退**之前**强校验一致性并双向桥接；原链路显式指定 `w: 'majority'` 或 `readConcern: 'snapshot'` 时须在事务边界完整保留；仅当原链路本身已具备提交后队列补偿、缓存失效或鉴权边界时核对其 1:1 保留（提交后副作用挂在 `tx.afterCommit` 并在冲突重试前清空且自动释放桥接映射；公开写方法严禁新暴露可跳过鉴权的可选 `auth?` 参数）；严禁重试或吞掉 `DbTransactionOutcomeUnknownError`；“静默/降级”异步写入仅允许吞掉**非事务场景（`tx === undefined`）**下的普通持久化异常，命中 `tx !== undefined` 或 `DbTransactionOutcomeUnknownError` 必须记录并重抛；**严禁借重构擅自把原非事务读强拉入事务，或为原链路新造补偿/回滚逻辑**。
   - **批量写入、E11000 精确分类与既有并发原语不退化**：
     - 批量唯一冲突判定须复用 `isPureMongoDuplicateKeyBulkError` / `this.isPureBulkUniqueConflictOnFields`，显式拒绝 `writeConcernError(s)`、Mongoose `error.mongoose.validationErrors` 与 `error.results` 以及有界 `Error.cause` 链中的非 11000 错误；目标唯一索引须 fail-closed（`matchesUniqueConflictTarget`：优先比对结构化 `keyPattern` 字段集，缺失时回退按声明索引名匹配服务端前缀 `index: <name> dup key:`，缺少可识别证据时拒绝认定目标冲突），严禁解析 `dup key: { ... }` 中的用户键值文本；活跃事务内批量写强制 `ordered: true` 并区分目标键可重试冲突（`DbTransactionConflictError`）与其他唯一键冲突（`DbUniqueConflictError`）；大批量写入与 `$in` 删除须走分片（调用方不消费 DTO 的万级批量直写用 `insertChunkedCount` 零水合）。
     - **仅核验 `$MERGE_BASE` 原有并发原语未在迁移中退化**（如原原子更新/限流/租约/CAS 不得在迁入仓储时退化为“先查后写”竞态、聚合更新管道写入外部字符串须用 `$literal` 防 `$` 路径注入、优雅关停与纯 OceanBase 禁回退默认 `MONGO_URL`）；**严禁以本条为由要求作者为 `$MERGE_BASE` 本就不具备 CAS/锁/时钟/补偿机制的旧业务新增业务逻辑**。
4. **查询性能、投影、排序与只读路由不退化**
   - 业务列表、检索与批量回表必须**显式指定字段投影**（禁止向 `find`/`findOne` 传 `undefined` 拉整行再靠 Zod 裁切，尤其严禁误拉 `content`/`vectorData`/`fileContent`/大二进制字段）。
   - 分页总数 `count` 与列表 `find` 使用同一组过滤条件与异常渠道归类口径；排序附带唯一副键（如 `_id`）防同值记录跨页重复或遗漏；游标扫描/导出的 `nextCursor` 必须按**本批实际扫描的最后一条原始文档**推进（禁按 `parseList` 过滤后的尾项推进导致整批坏行截断后续正常数据）；大窗口统计报表须下推数据库聚合或有界流式归约，禁止在 Node 堆内缓存无界明细行或执行大数组 `push(...docs)`。
   - 核对核心查询的 `explain`（覆盖 classic 与 SBE plan）仍命中原有索引前缀，不因查询重写引入 `COLLSCAN` 或内存排序；核对原有 `readFromSecondary` / `useReadReplica` 语义未丢失，且活跃事务内强制走主库保证读己之写。
5. **错误契约、非法 ID、空结果语义、公开导出与日志双态拓扑不变**
   - 核对向上层暴露的业务错误、错误码、静默降级、返回值语义（如 `deletedCount`、upsert 返回值、`null` vs 抛错）以及公开 Service 导出/常量/过渡期 `session` 签名与 `$MERGE_BASE` 完全一致；底层 `MongoServerError`、`CastError`、`DbConfigurationError` 不得意外穿透既有 API 契约，也不得擅自改变已有错误码或错误优先级。Mongo 与 OceanBase 的写入路径（含 `create` 主键 `_id` 冲突与业务唯一键冲突）须统一经 `isDbUniqueConflictError` 映射为 `DbUniqueConflictError`，需要区分业务唯一键竞争与主键 `_id` 冲突时复用 `isMongoUniqueConflictOnFields`。
   - **非法 ID 与空结果语义耦合（高频必查）**：逐调用方核对非法 ID 输入行为（新仓储 `tryOid` 返回 `null`/`[]` vs 旧 Mongoose 抛 `CastError`）——严禁因仓储把报错改为返回 `[]` 导致上层把查无结果误判为“已删除”（例如审计回表 `Promise.allSettled` 走 `fulfilled` 将存活资源误标 `deleted: true`），也严禁在 `allowSystem: true` 等作用域查询中对非法 `teamId` 静默降级为放行系统资源。
   - 日志表（`datasource: 'log'`）在 `shared`（未配置或同主库 URI，复用主连接池）与 `separate`（独立 `MONGODB_LOG_URI`）双态下均路由正确、不重复建池、不与 `main` 混事务；`installDalMongoObservabilityMiddleware` 慢查询/Profiling 上报链路畅通。

---

## 三、受影响链路的实库与测试环境集成验证

按「受影响链路匹配必验范围」对本次改动实际触及的持久化引擎与业务链路执行真实数据库及测试环境验证：Mongo 改动必须证明**修改前基线 vs 修改后实现**功能与索引不变；Phase 1B / OceanBase 改动必须具备**同一 `HEAD_SHA`** 的真实 SeekDB / OceanBase 实库证据。

### 1. 隔离原则与验证基线

- **隔离测试库**：Mongo 优先复用专用隔离测试副本集（如 `FASTGPT_TEST_MONGODB_URI`），无专用库时在允许环境下使用隔离临时副本集；OceanBase / SeekDB 使用隔离测试实例（`FASTGPT_TEST_OCEANBASE_URI` + `FASTGPT_TEST_REQUIRED_OCEANBASE=1`）或复用同一 `HEAD_SHA` 已核验的 CI 实库 job。**严禁向共享 dev 库写入未清理脏数据或修改共享集群索引**。涉及测试环境业务联调时沿用隔离账号与独立资源，并在验证后回收（参考 [用例执行规范](../../fastgpt-integration-test-runner/SKILL.md)）。
- **明确对比基线**：涉及 Mongo 迁移或行为改动时，以 `$MERGE_BASE`（修改前行为与既有 Mongo 文档/索引快照）为对照基线，以 PR 合入 `$BASE_SHA` 后的审查 worktree 为待测版本，列出受影响集合的验证矩阵：**① 正常 CRUD 主流程 ② 存量/历史文档兼容样本（缺省可选字段、旧格式值）③ 事务/并发/冲突/回滚 ④ 异常与降级边界**。

### 2. 真实 MongoDB 副本集专项验证（受影响 Mongo 链路必做）

在审查 worktree 内连接真实 MongoDB 副本集执行：

1. **自动化契约、边界与回归测试**：
   - 运行目标域 `repo.contract.test.ts`、`packages/dal/test/db/package-exports.test.ts`、`packages/dal/test/db/schema-drift-guard.test.ts`（Pro 改动同步跑 `pro/admin/test/dal/db/schema-drift-guard.test.ts`）、目标 `service.unit.test.ts` 以及所有受影响业务/API（含 `pro` 相关）回归测试。
   - 核对契约测试对全量注册表同步结果的索引断言**已按当前 `CollectionName` 过滤**且使用 `buildWorkerIsolatedDatabaseName`（拦截硬编码全注册表索引总数或共享库名污染其他套件）；涉及分片查询/写入时核对 `CHUNK_SIZE + 1` 跨片用例；若新增测试以 `{} as ClientSession` 等假对象替代真实会话/事务，视为无效测试覆盖，须列 `必须修复`。
2. **旧库就地升级与索引实测比对**（仅限涉及 Mongo 集合迁移/Schema/索引/索引同步改动）：
   - 统一复用 `assertLegacyMongoIndexUpgradeInPlace`（或在隔离测试库按 `$MERGE_BASE` 旧版 Schema 建立集合与索引并写入代表性存量文档，再执行新版 `syncMongoCollectionIndexes` 与 `inspectMongoIndexes`；Pro 集合须沿真实 Pro 启动入口同步路径实测新库与旧库两态，覆盖主库及适用的独立日志库），抓取同步前后 `listIndexes()` 快照逐项对比：**零错误、零 `optionDriftWarnings`、零 `missingIndexes`、旧索引名/key/options 100% 未变更、未创建非预期重复索引、未删除任何已有索引**。
3. **执行计划与真实并发/批量错误核验**：
   - 对受影响 Mongo 仓储的核心读写/分页/抢占查询在真实 MongoDB 上执行 `explain`（普通 `find`/更新优先复用 `captureAndExplainMongoQuery` + `inspectMongoExplainResult`；聚合管道必须直接对真实 `model.aggregate(pipeline).explain('executionStats')` 调用 `inspectMongoExplainResult`，确认覆盖 `$cursor` 与管道 `$sort` 阶段并命中目标索引、无内存排序）；
   - 涉及事务、唯一键、批量混合错误（如无序 `bulkWrite` 混入 E11000 与 `CastError`）、锁或限流时，在真实副本集上实测普通 `ClientSession`、活跃事务提交/回滚与并发竞争，复核无 `251 NoSuchTransaction` 或误判（不以堆砌大量手工假错对象替代实库证据）。

### 3. SeekDB / OceanBase 实库专项验证（Phase 1B 与 OceanBase 改动必做）

未配置 `FASTGPT_TEST_OCEANBASE_URI` 且未开启 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 时，`createContractBackends` 只注册 Mongo 后端，`schema-drift-guard.test.ts` 的 DDL 守卫也会直接返回，测试绿灯**并未执行任何 OceanBase SQL**；此外，`packages/dal/test/db/oceanbase-runtime.test.ts` 中的池路由单测仅比较内存中的执行器对象实例，并不连接读库或日志库。必须按改动类型核验**当前固定 `HEAD_SHA`** 的真实实库证据：

1. **Phase 1B（新增/修改 `oceanbase/` 仓储或 DDL）**：
   - 须带 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 与真实 `FASTGPT_TEST_OCEANBASE_URI` 跑通目标域 `repo.contract.test.ts`（双引擎等价验证）与对应归属注册表的 DDL 幂等建表测试；
   - **按归属区分 DDL 证据来源**：开源 `coreOceanBaseDdls` 由 `packages/dal/test/db/schema-drift-guard.test.ts` 实库执行二次幂等建表校验；涉及 Pro 专属 `proOceanBaseDdls` 时，必须核验 `pro/admin/test/dal/db/schema-drift-guard.test.ts`（或等价真实 SeekDB / OceanBase harness）传入 `proOceanBaseDdls` 执行二次幂等建表的同提交实测证据，不得以共享开源守卫通过冒充 Pro DDL 已验证。
2. **纯 OceanBase 运行时/连接池/事务改动（未改仓储与 DDL）**：
   - 不强制要求无关的 Phase 1B 建模或 DDL 证据，但必须核验本次改动的实际路由、连接拓扑（如主写池 / 只读副本池 / 独立日志池）或事务行为在**真实 SeekDB / OceanBase 上执行真实 SQL 并命中目标池或事务路径**，不能以仅比对执行器实例引用的内存单测替代。
3. **允许复用已核验 CI 证据**：若本地审查环境无 SeekDB / OceanBase 实例，可复用**同一 `HEAD_SHA`** 下 GitHub/Forgejo CI 真实 SeekDB / OceanBase job 的通过记录与日志（须核对 commit SHA 一致、对应测试与实际 SQL 执行未被 skip）；禁止复用旧提交结果或未启 OB 门禁的绿灯。

### 4. 测试环境业务链路前后对照验证（受影响业务链路必做）

针对本次改动实际受影响的业务入口（API 路由 / Worker / Cron / UI；仅改 OceanBase 内部运行时或静态导出边界且未改 Mongo 业务行为时按受影响范围裁剪或记不适用），在具备真实依赖服务的测试环境中（涉及 `pro` 时加载对应提交的 `pro`；优先复用 `.agents/test/` 已有集成用例，无现成用例则构造隔离验证场景）执行一轮集成回归：

1. **功能前后一致性**：在相同输入与存量数据前置下，对比修改前基线与修改后的响应码、响应体业务字段、状态流转与持久化副作用完全一致；
2. **落库文档与双向滚动兼容**（涉及 Mongo 持久化写入/读结构改动时）：
   - **旧写新读**：以旧版格式写入的文档，经新版接口/服务读取、更新、删除全部正常；
   - **新写旧读**：抽检新版业务入口写入 MongoDB 的真实文档（脱敏核对字段名、嵌套结构、BSON 类型如 `ObjectId`/`Date`/`Buffer`；若旧集合未依赖 `optimisticConcurrency` 或 `__v`，忽略 `{ versionKey: false }` 引起的 `__v` 差异），确认与旧 Schema 定义兼容、滚动升级期旧版本进程可无损读取；
3. **启动与日志检查**：核对服务（含适用 Pro 启动入口）启动及首次访问迁移集合时 `configureDalRuntime`、`connectMongo` 与后台 DDL 索引同步无报错、无 `OverwriteModelError` 或慢查询异常，且确认目标集合索引已自动就绪；验证结束后清理本轮隔离数据。

### 5. 环境受限与验证证据口径

- **绝不造假或降级冒充**：若因环境缺少真实 MongoDB 副本集、真实 SeekDB / OceanBase 实例（且无同一 `HEAD_SHA` 已核验 CI 实库证据）或测试业务运行环境，导致本次改动**实际受影响链路**的必验实测无法完成，**严禁**以 L0 Mock 单测、纯内存实例比对、未设 URI 跳过的套件或代码静态推演冒充通过。
- **按受影响链路如实阻断或记不适用**：在审查报告「验证与缺口」中逐项写明已执行项、不适用项（附依据）及未执行项的环境限制；凡本次改动**受影响的核心持久化链路**（如受影响 Mongo 集合的旧库升级索引比对/落库/事务并发/主流程回归，Phase 1B 的同提交 SeekDB 契约与对应归属注册表 DDL 实测，或纯 OceanBase 运行时改动的受影响路由/事务实库查询验证）缺少实库/测试环境证据，一律判 `blocked`（仅次要外围链路无法联调时可入 `讨论项` 注明合入前补测）。

---

## 四、架构拓扑、代码收敛与双引擎工程红线

除上述三项核心要求外，双架构迁移 PR 必须同时通过以下架构、收敛与工程红线检查：

1. **整体设计自底向上、严禁交叉引用与物理包越界**
   - **自底向上与单向分层**：严格遵守单向依赖拓扑 `@fastgpt/global` → `@fastgpt/dal` → `@fastgpt/service`（实例 `service.ts` → 跨实例 `orchestration.ts`）→ `projects/*/pages/api` 与 `pro/admin`。迁移按**先底层（叶子表/被依赖仓储）、后上层（聚合表/跨实例编排/API）**推进；同一事务链路自底向上切入 `runInTransaction`，严禁上层抢先切 `DbSession` 导致大面积反向桥接未迁存量模型，或出现 `mongoSessionRun` 与 `runInTransaction` 双向往返嵌套。
   - **严禁同层交叉引用**：`packages/dal/db/repos/<domainA>` 严禁直接导入 `<domainB>` 的 `mongo/*`、`oceanbase/*`、`repo.ts` 或 Model（Pro 仓储同理），跨集合协作由上层编排层组合完成；同层实例业务层（`service.ts`）之间严禁互相 import，所需其他实例能力按[跨实例依赖通过函数注入](../../../../code/syntax.md#跨实例依赖通过函数注入)由上层以最小函数契约注入，杜绝循环依赖与隐式强耦合。
   - **物理包硬隔离、依赖纯净与窄视图冻结**：`@fastgpt/global` 仅放 24-hex `EntityId`、业务枚举与 OpenAPI DTO，严禁声明物理集合/表名或引入 `mongoose`/`kysely`/`mysql2`；`packages/dal/package.json` 仅显式暴露公开子路径（目标域 `./db/repos/<domain>/repo` 与 `repo.type` 等），由 `packages/dal/privateBoundary.mjs`（Vitest + ESLint + AST）统一阻断 `mongo/*`、`oceanbase/*`、`_catalog/*` 以及业务/App 直连 `@fastgpt/dal/db/{mongo,oceanbase}/*`；`@fastgpt/dal` 严禁引入 `@fastgpt-sdk/otel` 等上层可观测 SDK 或调用 `i18nT`（日志经最小接口注入，业务提示输出结构化字段交 Service 映射）；严禁新增存量表的部分窄视图仓储（由 `schema-drift-guard.test.ts` 冻结白名单单调收缩），跨集合只读查询须独立建 CQRS 仓储目录且不挂靠写仓储；共享物理集合名仅入私有 `repos/_catalog/`；底层包严禁（含 `import type`）反向依赖上层包；Pro 专属表落 `pro/admin/src/dal/db/repos/<domain>/`，开源 `@fastgpt/dal` 严禁反向依赖 `pro`；同步运行 `pnpm --filter @fastgpt/dal typecheck` 及受影响上层（如 `@fastgpt/app`）`typecheck`，拦截 Composite 声明泄露传递依赖类型（`TS2883` / `TS7056`）。
   - `@fastgpt/service` 封装为 `XxxService` 类 + 构造函数对象注入（默认 `injectRepo(Token)`），除过渡兼容桥接层外严禁引入驱动类型。
2. **代码质量、基座克制与收敛（严防膨胀、过度防御与重复）**
   - **契约与公共基座单一事实源，禁止复制粘贴已有工具**：`repo.type.ts` 优先复用或派生自 `@fastgpt/global` 已有共享 Zod Schema、枚举与校验器（写输入统一用 `z.input<typeof ...WriteSchema>`，读写选项统一用 `DbReadOptions` / `DbWriteOptions`），持久化日期与二进制统一复用 `PersistedDateSchema` / `PersistedBinarySchema`（禁复制私有 `Required*DateSchema` 或散写裸 `z.date()`），空值默认、分页与作用域去重复用 `nullishToDefault` / `optionalNullToUndefined` / `clampQueryLimit` / `clampQueryOffset` / `dedupeNonEmptyStrings` / `resolveEntityIdScope` / `toUniqueEntityIds`；仓储实现统一复用 `RepositoryBase` 与 `MongoRepositoryBase` / `OceanBaseRepositoryBase` 公共原语（`createOne`、`findOffsetPage`、`findManyByInChunks`、`findAllByIdCursor`、`findKeysetPage`、`deleteOneCount`/`deleteManyCount`/`deleteManyByInChunks`、`deleteExpiredBatch`、`chunkBatch`、`buildEntityScopeFilter`、`applyKeysetCursor`、`insertChunked`/`insertChunkedCount`、`bulkUpsertChunked`、`upsertRow`、`withUniqueConflict`、`runMongoReadPair`/`runReadPair`、`tryOid`/`validUniqueOids`、`normalizeMongoBinaryField`、`readMongoServerTime`/`this.getServerTime()`、`isMongoUniqueConflictOnFields`、`isPureMongoDuplicateKeyBulkError`、`isPureBulkUniqueConflictOnFields`、`extractMongoProjectedNow`）；契约测试统一从 `@fastgpt/dal/testing`（及 `@fastgpt/dal/testing/schemaGuard`）导入 `createContractBackends`、`inspectMongoExplainResult`、`captureAndExplainMongoQuery`、`assertLegacyMongoIndexUpgradeInPlace`、`assertPhase1APureOceanBaseFailClosed`、`runPhase1AHybridVerification`、`getMongoServerTime`、`getCurrentMongoServerTime`，严禁在 `repo.contract.test.ts` 手写混合模式 `createHybridOceanBaseMongoTestHarness` 样板或 `fs.readFileSync` 正则扫源码。
   - **严审基座膨胀、无调用方接口与审查诱导的业务越界**：`MongoRepositoryBase`、`OceanBaseRepositoryBase` 与 `@fastgpt/dal/testing` 仅沉淀高频复用（≥ 2–3 个仓储）或具复杂状态机的原语；领域仓储严禁暴露零生产调用方的预测性方法（如仅测试调用的 `countBy*`、`findById`、`deleteExpiredBefore`）或拆分重叠的中间窄 `ReadSchema`（单一 `.pick()` 即可覆盖时不做多层派生）；**同时严格约束审查自身不越界、不做过度防御挑刺**——严禁去找 `$MERGE_BASE` 既有业务逻辑缺陷并倒逼作者在 DAL PR 内顺手修 Bug，禁止对非租期普通审计时间要求跨节点数据库时钟往返、禁止要求无真实调用方的防御参数/分支，仅在本次迁移确实破坏了既有状态机/并发原语或事务桥接时才在首轮一次性指明根因不变量。
   - **边界类型最小收窄与零测试专用参数**：DAL 公共/底层 helper 处理驱动异常、投影文档等 `unknown` 值时，须严格遵循[类型守卫与 `unknown` 收窄](../../../../code/syntax.md#类型守卫与-unknown-收窄)，以 `typeof` + `in` 收窄到最小所需类型（如返回 `object | undefined` 即可调用 `Object.hasOwn`、直接 `'__dbNow' in doc` 收窄），严禁 `as Record<string, unknown>` 扩大已验证对象形状；严禁仅为单测向生产公共 helper 添加未使用的动态参数（如动态字段名参数）。
   - **拒绝无意义抽象、纯透传 Service 壳与死代码残留**：不为单一调用方或假想扩展增加纯透传 wrapper、冗余配置开关或通用 CRUD / 查询翻译层；若某 Service 仅对单一仓储做 1:1 透传而无领域逻辑/编排，必须取消该壳层改为由适配层直接注入 `RepoToken`，同域拆碎的 `entity.ts` + `service.ts` 收口至单一 `service.ts`；迁入完成后必须清理失去调用方的旧 `schema.ts`、`entity.ts`、旧类型别名、过渡 re-export 壳及只测死代码的旧测试。
   - **源头收敛、不堆防御性补丁与零业务越界**：入参/出参校验收口在 `WriteSchema` / `ReadSchema` 单一边界，不在 API、Service、兼容包装层与仓储层重复校验或层层叠特判与 `try/catch`；迁移 PR 聚焦纯架构替换，**严禁夹带任何业务行为改动、新增业务表/字段/枚举/异步流程或顺手修复旧业务缺陷（无论是否在 PR 正文声明）**，也严禁混入无关依赖升级或大范围格式化。
3. **零模块加载副作用**
   - `defineMongoCollection`、`defineRepoToken` 与新 `service.ts` 在模块导入期不得触发数据库连接、注册全局 Model 或执行建索引命令；Model 必须由 `MongoRepositoryBase` 在构造期按当前 `DbRuntime` 幂等绑定（防 HMR `OverwriteModelError` 与测试间连接泄漏）。
4. **Phase 1A（Mongo 先行收口）专项核对**
   - `repo.type.ts` 必须 100% 数据库无关：统一使用 24-hex `EntityId` 与显式 `tx?: DbSession`（严禁 `AsyncLocalStorage` 隐式传事务），禁止泄漏 `ObjectId`、`ClientSession`、`FilterQuery`、Mongo 操作符或空格投影字符串，不自研通用 Mongo Query → SQL 翻译器。
   - `defineRepoToken({ mongo })` 在**未挂载伴生 `fallbackMongo` 的纯 OceanBase 运行时**下必须 fail-closed 抛 `DbConfigurationError`，并由契约测试覆盖。
   - 若迁移域存在事务写路径，在**混合模式（主 OceanBase + 伴生 `fallbackMongo`）**下，仅操作 Mongo-only 仓储的事务编排优先使用 `runInTransaction(fn, { repos: [XxxRepoToken] })` 自动推导方言（无 Token 上下文时显式传 `{ dialect: 'mongo' }`），避免传入 OceanBase `DbSession` 触发方言不匹配，并有相应测试覆盖。
   - `repo.contract.test.ts` 调用 `createContractBackends` 时同时省略 `oceanBaseTables` 与 `oceanBaseDdls`。
5. **Phase 1B（OceanBase 补齐，仅在新增/修改 `oceanbase/` 仓储或 DDL 时适用）专项核对**
   - **建模合规**：遵循四信号拆表法则（仅因 `WHERE/ORDER BY` 反查、高频局部更新/CAS、数组无上限增长、跨行 `SUM/COUNT` 拆列或子表，其余直接存 OceanBase 原生 `JSON`），禁止按嵌套深度机械拆表。
   - **DDL 规范**：统一 `CREATE TABLE IF NOT EXISTS ... DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`；主键 `VARCHAR(24)` 存 24 位小写 Hex `EntityId`；进入唯一索引的可空/软删除列使用哨兵值（`''` / `0`）规避 `NULL != NULL`；托管索引命名 `fg_<table_short>_<purpose>[_vN]`（≤63 ASCII 字节）；已注册进 `coreOceanBaseDdls` / `proOceanBaseDdls`。
   - **双引擎语义等价**：对齐大小写敏感（`utf8mb4_bin`）、`null` 归一 `undefined`（`optionalNullToUndefined`）、毫秒时间精度（`DATETIME(3)`）、`EntityId` 小写归一化；TTL 集合在 OceanBase 读/抢占路径必须内联过期时间条件过滤（不依赖后台清理时效）；使用标准索引排序，不写破坏索引的 `CASE WHEN` 排序体操；严禁业务仓储与 `VectorController` 共享连接池或事务。
   - **收尾与双引擎实测**：补齐 `oceanbase/` 后，将编排层 Phase 1A 临时的 `{ dialect: 'mongo' }` 切回默认主方言事务；`repo.contract.test.ts` 同时传入非空 `oceanBaseTables` 与 `oceanBaseDdls`，并按「三.3」核验**同一 `HEAD_SHA`** 在 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 下的 SeekDB / OceanBase 双引擎契约测试与对应归属注册表（`coreOceanBaseDdls` / `proOceanBaseDdls`）的实际 DDL 幂等建表证据（本地实跑或已核验的同提交 CI 证据），缺失核心实库证据判 `blocked`。
6. **范围外与架构禁区**
   - 严禁将范围外对象纳入主仓多库改造（`dataset_image` GridFS 历史遗留走只读空降级、`projects/marketplace/**` 独立范围外）。
   - 严禁新增 Mongo Change Streams；变更通知统一走 Redis `SignalPubSubChannel`（事务 `afterCommit` 发布）+ 周期任务兜底。

---

## 五、定级映射与报告补充

按主 skill 三档结论与 `blocked` 规则定级，并在审查报告的「验证与摘要 → 验证与缺口」中按实际受影响链路显式列出 **Schema/索引逐项核对结果**、**Mongo / OceanBase 实库与测试环境验证证据（测试库版本、同提交 CI/本地实测记录、前后对照与落库核对，以及不适用项或未执行缺口）**：

| 发现情形 | 默认定级 |
| --- | --- |
| 夹带任何业务逻辑改动、新增业务集合/表/字段/枚举/异步流程，或顺手修复 `$MERGE_BASE` 既有旧业务缺陷（无论是否在 PR 正文声明） | `必须修复`（规范 / 收敛，要求剥离回 1:1 旧行为；确属存储架构硬阻塞必须变动行为的判 `needs_human`） |
| 物理集合名/数据源/BSON 存储类型漂移；未声明或改变存量索引定义/选项/改名/内联索引/`deprecated: true` 墓碑；漏注册 `coreMongoCollections` 或 Pro 集合未沿真实 Pro 生产启动入口接入 DDL 索引同步（含适用独立日志库） | `必须修复`（兼容 / 规范） |
| 任一由本次 DAL 迁移引入的 MongoDB 行为回归或静默漂移（含 `pro` 漏迁/未同步指针、只读窄投影膨胀导致历史脏行阻断或静默丢行、非法 ID/空结果语义漂移致上层误标已删或越权放行系统资源、擅改查询谓词/分页边界/遍历顺序/字段形态或擅删公开导出、对可空数组 `$pull` 缺 `$type: 'array'` 守卫、普通 session 与事务混淆、特性开关绕过 `(tx, session)` 校验、事务提交前清缓存、事务内 E11000 后复用 `tx`、批量混合错误漏拒 `mongoose.validationErrors`/`results` 或解析 `dup key` 用户值、原并发原语退化、公开写入口新暴露绕过鉴权参数、缺失投影/副键导致翻页错乱或 `COLLSCAN`/内存 `$sort`、`$literal` 注入缺陷） | `必须修复`（BUG / 兼容） |
| 违反自底向上单向架构（同层仓储或实例 `service.ts` 交叉引用、循环/反向依赖、上层抢先切事务引发双向往返桥接）；违反 DAL 物理包隔离、泄露驱动类型、模块导入期副作用；重复拷贝已有 DAL 公共基座/去重/测试工具、写入唯一冲突漏映 `DbUniqueConflictError`、DAL 边界 helper 违规 `as` 类型扩大或新增仅测试参数；基类/测试夹具新增零调用预测封装、单调用方薄壳或未经证实的假想驱动分支；新增重复等价契约、纯 1:1 透传 Service 壳、过渡 re-export 死代码或补丁式膨胀；未按分期处理纯 OB fail-closed 或混合事务方言；Phase 1B DDL/语义违背规范 | `必须修复`（方案 / 规范 / 收敛） |
| 缺失本次改动**实际受影响核心链路**的实库/测试环境验证证据（如受影响 Mongo 迁移缺旧库升级索引比对或核心链路前后对照；Phase 1B 缺同一 `HEAD_SHA` 的 SeekDB 双引擎契约与对应归属注册表 `coreOceanBaseDdls`/`proOceanBaseDdls` 实库 DDL 证据；纯 OceanBase 运行时改动缺受影响路由/事务实库查询验证） | `blocked`（缺核心验证证据；未受影响链路记「不适用」不触发 `blocked`；仅次要外围链路缺联调可入 `讨论项` 注明合入前补测） |
| `$MERGE_BASE` 基线原本已存在的业务逻辑缺陷（旧竞态、旧漏过滤、旧错误码/权限瑕疵、未回滚等，非本次 DAL 迁移新引入或实质加重） | 忽略（不在 DAL 审查范围内，严禁判 `必须修复` 或 `讨论项` 倒逼作者改业务；仅重大安全/资金隐患可在 `非阻塞建议` 一句话提示另开独立 PR） |
| 经维护者明确声明的合理架构取舍、单域偶现局部测试 helper 是否抽取公共或去除等价冗余校验（如 Zod 4 `z.date().refine`）等低影响收敛建议、无行为影响的命名/文案微调 | `讨论项` 或 `非阻塞建议` |
