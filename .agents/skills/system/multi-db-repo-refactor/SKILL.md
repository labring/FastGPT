---
name: multi-db-repo-refactor
description: >-
  Guides refactoring FastGPT MongoDB models into dual-engine Domain Repositories supporting
  MongoDB and OceanBase (4.3+ / SeekDB, MySQL mode) with Kysely, Zod read normalization,
  DI tokens, constructor-injected Services, and clean contract/unit tests, while enforcing
  pure-architecture migration with zero business logic changes.
---

# FastGPT MongoDB + OceanBase 领域仓储重构 SOP

本技能用于将领域持久化实现收敛为 **MongoDB + OceanBase（4.3+ / SeekDB，MySQL 兼容模式）** 双引擎领域仓储，不兼容 PostgreSQL 或标准 MySQL，不做异构迁移或运行期双写。仓储契约、实现、事务并发与测试的通用规范以 [DAL 设计规范](../../../code/dal.md) 为准；本技能补充存量迁移专属的 1:1 行为等价红线与落地流程。OceanBase 接入与审查共用 [OceanBase 接入与审查统一规范](../../../code/oceanbase.md)（严禁修改 MongoDB，允许内部实现与数据过程存在差异、只要最终结果一致），架构设计见 [多库仓储架构设计](../../../design/common/dal/multi-db-repository-architecture.md) 与 [代码规范](../../../code/syntax.md)。

## 0. 第一红线：纯架构迁移 · 零业务逻辑改动

DAL 迁移 PR 的**唯一目标**是将既有裸 `Mongo*` 读写平稳迁入领域仓储与 `DbSession` 体系，**严禁改动任何业务逻辑或对外可观测行为**——即使既有代码存在已知缺陷也不例外：

- **禁止顺手修旧业务缺陷**：对 `$MERGE_BASE` 基线原本已存在的竞态、漏 `teamId`/软删过滤、ACL 未回滚、跨团队边界 Bug、错误码/权限瑕疵、缺去环保护或无界分页等，**一律 1:1 保持旧行为**，严禁在 DAL PR 中顺手修复、加固或顺带重构业务流；需要修复旧缺陷时，必须另开独立 PR。
- **禁止新增任何业务概念与持久化外延**：严禁借 DAL 迁移新增业务集合/表、新增持久化字段、新增业务枚举值、新增异步任务/补偿恢复链路、新增权限校验或错误码规则（即使在 PR 正文声明也不允许）；仅当存储架构本身存在无法绕过的硬阻塞时，停止自决并标注待维护者拍板（`needs_human`）。
- **1:1 行为等价五条改造标准（防 DAL 封装引入静默漂移）**：
  1. **物理结构与索引零漂移**：集合名、数据源、字段 BSON 类型、存量索引四要素（`key`/名称/`options`/无内联与墓碑）100% 原位不变（旧表不依赖 `optimisticConcurrency`/`__v` 时允许 `{ versionKey: false }`）。
  2. **只读窄投影不膨胀**：旧查询仅投影 2–5 字段（如 `_id`/`name`/`deleteTime`/`parentId`/`inheritPermission`）的树遍历、全团队读、审计回表等路径，迁入 DAL 后必须保持同等窄投影与窄 `ReadSchema`，严禁统一扩为宽 `ReadSchema`（防止无关历史脏字段在 `parseRow` Fail-Fast 阻断主流程，或在 `parseList` 静默丢行）。
  3. **错误、非法 ID 与空结果语义一致**：逐调用方核对非法 ID（旧 Mongoose 抛 `CastError` vs 仓储 `tryOid` 返回 `null`/`[]`）、`allowSystem` 作用域降级与异常传播；严禁因仓储把抛错改为返回 `[]` 或降级过滤，导致上层误判“记录已删除”（如审计回表将存活资源误标 `deleted: true`）或放行越权命中系统资源。
  4. **查询谓词、分页与遍历顺序零漂移**：服务端查询过滤、排序兜底、分页边界、可选字段 `undefined` vs `''` 形态及遍历顺序（如 DFS vs BFS）须与 `$MERGE_BASE` 保持一致；不得因 `ReadSchema` 默认值擅自把旧代码精确相等查询（如 `{ type }`、`{ creationStatus }`）扩写成 `{ $in: [val, null] }`，不得借 `clampQueryLimit` 把旧无界或 `0` 表示不限的分页强行截断，不得擅自把原本不生效的 `$unset` 改成生效或更改原有事务/非事务读边界。
  5. **公开导出与兼容签名不擅删**：不借重构擅自删除仍有上层/`pro`/外部兼容意义的公开 Service 导出、集合名常量或过渡期 `session` 参数（确证全仓含 `pro` 零引用且非对外契约后再清理）。

## 1. 分期策略与范围边界

- **Phase 1A（当前默认 · Mongo 先行收口）**：将业务表重构为 **DB 无关领域契约（`repo.type.ts`）+ `mongo/` 实现 + `XxxService` 注入**，物理删除旧 `schema.ts`；暂不写 `oceanbase/`。`defineRepoToken({ mongo })` 在无 `fallbackMongo` 的纯 OceanBase 下 fail-closed 抛 `DbConfigurationError`，在混合模式（主 OceanBase + 伴生 `fallbackMongo`）下自动路由伴生 Mongo；仅操作 Mongo-only 仓储的事务编排优先调用 `runInTransaction(fn, { repos: [XxxRepoToken] })` 自动推导方言（无 Token 上下文时再显式传 `{ dialect: 'mongo' }`）。
- **Phase 1B（集中补齐 OceanBase）**：严格遵循 [OceanBase 接入与审查统一规范](../../../code/oceanbase.md)——**严禁修改任何 MongoDB 集合、Schema/索引或 `mongo/repo.ts`**；基于已定型 `repo.type.ts` 补齐 `oceanbase/{table.ts,repo.ts}`、`coreOceanBaseDdls`/`proOceanBaseDdls` 与真实 SeekDB 双引擎结果对拍验证（允许双引擎数据过程与实现方式存在差异，保证对外最终结果一致即可），并将编排层显式 `{ dialect: 'mongo' }` 切回默认主方言事务。
- **范围外与架构禁区**：
  - `packages/service/core/dataset/image/schema.ts`（Mongo GridFS 历史遗留）：OceanBase 模式下不建表，走只读空降级；
  - `projects/marketplace/**`：独立应用，不在主仓多库改造范围内；
  - 严禁新增 Mongo Change Streams（变更通知统一走 Redis `SignalPubSubChannel` + `tx.afterCommit` + 周期任务兜底）；
  - 严禁业务仓储与 `VectorController` 共享连接池或事务（即使指向同一实例）。

## 2. 目录结构与物理包边界

```text
packages/dal/db/repos/<domain>/          # Pro 专属表落 pro/admin/src/dal/db/repos/<domain>/
├── repo.type.ts                         # 【公开】DB 无关领域接口、Write/Read Zod Schema、.pick() 窄 DTO
├── repo.ts                              # 【公开】defineRepoToken({ mongo, oceanbase? })
├── mongo/                               # 【私有】Phase 1A 必写
│   ├── schema.ts                        # 原生 new Schema + defineMongoCollection（零导入副作用）
│   └── repo.ts                          # extends MongoRepositoryBase
└── oceanbase/                           # 【私有】Phase 1B 补齐（Pilot 0 AppRegistration 已完成）
    ├── table.ts                         # 行类型、表名常量与原生 OceanBase CREATE TABLE DDL
    └── repo.ts                          # extends OceanBaseRepositoryBase（Kysely + mysql2）

packages/dal/test/db/repos/<domain>/repo.contract.test.ts
packages/service/<domain>/service.ts
packages/service/test/<domain>/service.unit.test.ts
```

- **单向分层、包隔离与依赖纯净（`exports` + `tsc` + `privateBoundary.mjs` 门禁）**：严格遵守 `@fastgpt/global`（仅 24-hex `EntityId`、业务枚举、OpenAPI DTO，不放表/集合名）→ `@fastgpt/dal`（`packages/dal/package.json` 仅显式暴露目标域 `repo` 与 `repo.type`，禁止访问 `mongo/*`、`oceanbase/*`、`_catalog/*`、`_shared/*`；业务层与 `projects/app/` 禁止直接导入 `@fastgpt/dal/db/{mongo,oceanbase}/*`；生产代码禁止以静态或动态导入访问 `@fastgpt/dal/testing/*`；`@fastgpt/dal` 严禁引入 `@fastgpt-sdk/otel` 等上层可观测 SDK 或调用 `i18nT`，日志经最小 `Logger` 接口注入，业务提示由 DAL 输出结构化字段交 Service 映射文案；DAL 内部严格维持 L0 `types/errors/parse` → L1 `runtime/transaction` → L2 `container/base/mongo/{collection,errors,session,runtime}` → L3 `mongo/{query,base}` → L4 `repos/` 零成环分层）→ `@fastgpt/service`（`XxxService` 类 + 构造函数对象注入，默认 `injectRepo(Token)`，不引入驱动类型）。
- **冻结部分窄视图仓储 & 独立 CQRS 只读视图**：严禁新增面向已存量旧集合的“部分窄视图仓储”（`schema-drift-guard.test.ts` 以冻结白名单强门禁，仅允许既有 6 个过渡窄视图随完整迁移单调收缩）；跨集合只读聚合查询（如 `datasetTrainingError`）必须作为独立 CQRS 只读仓储落独立目录，不得挂靠在其他写仓储目录下，且不持有物理索引定义、不依赖业务层 i18n 文案。
- **零交叉引用与零导入副作用**：严禁同层仓储或实例 `service.ts` 互相 import（跨实例能力由上层以最小函数契约注入；跨仓储共享物理集合名统一放 `packages/dal/db/repos/_catalog/mongoCollectionNames.ts`）；`defineMongoCollection`、`defineRepoToken` 与 `service.ts` 导入期严禁连库、注册全局 Model 或建索引；事务统一显式传 `tx?: DbSession`，严禁 `AsyncLocalStorage` 隐式传播。

## 3. 公共基座与编码红线（单一事实源）

> 语法与静态导入边界红线（含 `z.coerce.date()`、重导出与间接 `export { ... }`、字符串投影、`{ new: true }`、无序 `insertMany` 缺 `throwOnValidationError: true`、悬空丢弃 `this.txOpts`/`this.readOpts`/`this.db`/`this.readDb`、仓储内 `as Record<...>` 与隐式索引）已沉淀在 [eslint.config.mjs](../../../../eslint.config.mjs)（`fastgpt/dal-db-kernel-redlines` 与 `fastgpt/dal-db-repo-redlines`），此处聚焦架构、并发与契约语义约束。

1. **契约、Schema 宽出与工具复用（`repo.type.ts`）**：
   - 100% 数据库无关（由单一 AST 引擎 `packages/dal/contractPurity.mjs` 驱动根 ESLint 规则 `fastgpt/dal-contract-purity` 统一覆盖主仓与 Pro 全部 `repo.type.ts` 与 `_shared/*.ts`，`z.coerce.date()` 由共享 `no-restricted-syntax` 单次拦截；禁止在单个契约测试重复手写 `fs.readFileSync` 正则扫源码；仅 24-hex `EntityId` 与显式 `tx?: DbSession`，禁 `ObjectId` / `ClientSession` / `FilterQuery` / `pg` / Mongo `$` 操作符 / `z.coerce.date()`）。
   - **单一规范模板**：新域统一采用 `*ReadSchema` / `*DTO`、`Create*WriteSchema` / `Update*WriteSchema`（写输入类型一律用 `z.input<typeof ...WriteSchema>`，避免与含默认值/预处理的 `z.infer` 分叉），只读与写入选项统一复用 `@fastgpt/dal/db/types` 的跨库纯净 `DbReadOptions`（`{ tx?, useReadReplica? }`）与 `DbWriteOptions`（`{ tx? }`），创建与更新方法统一采用 `{ data, tx }` 对象参数风格。
   - `WriteSchema` 从 `@fastgpt/global` 派生单一来源（业务枚举统一从共享 `Enum` 动态派生，禁手列字面量；需要消费解析后类型时显式声明 `type Create*WriteOutput = z.output<typeof ...>`）；`packages/dal/db/parse.ts` 保持 L0 零运行时单例依赖，出口校验 `parseRepoRow` 走 Fail-Fast（抛 `DbRecordCorruptedError`）、`parseRepoRows` 走单遍逐行 Warn & Skip（由 `RepositoryBase` 注入 `this.runtime.getLogger()`）。因此必须遵守两条核心契约不变量：
     - **读归约与服务端 BSON 谓词/算子对称不变量（以 `$MERGE_BASE` 原有行为为准）**：Mongo 查询、计数、排序 `$switch` 与原子更新在 `ReadSchema` 之前按原始 BSON 执行。**前提是严守第 0 节 1:1 行为等价**：仅对 `$MERGE_BASE` 原逻辑本就将缺失/`null` 视为默认态或已做空值兼容的字段，确保 `ReadSchema`（`nullishToDefault` / `optionalNullToUndefined`）与服务端过滤、原子写算子（如 `{ $in: [false, null] }` / `{ $ne: true }`、管道 `$ifNull: ['$field', 0]` 替代裸 `$inc`/`$bit`/`$bitsAllClear`）语义一致，防止迁移后出现“列表读出为默认态、计数/抢占/更新却漏匹配或报错”；**严禁**为了抽象对称而擅自把旧代码原本精确相等查询（如 `{ type }`、`{ creationStatus }`）扩写为 `{ $in: [val, null] }` 改变命中集合。
     - **读写窄视图隔离与权威读取防静默丢行**：`findOneAndUpdate`、`findOneAndDelete` 与队列抢占（`claim*`）先提交数据库变更再解析返回值——其投影与出口 Schema 必须收窄为调用方实际消费的最小 `.pick()` 窄视图（无需字段时直接返回 `boolean` / `number`，队列抢占遇单行损坏返回 `{ status: 'corrupted', itemId, claimToken }` 供逐项隔离），严禁绑定完整 `DomainReadSchema` 导致无关历史坏字段在变更落库后抛 `DbRecordCorruptedError` 阻断后续资源清理或悬挂租约；同理，**既有只读窄投影路径（如树节点/审计回表）不得借通用 `NodeReadSchema` 膨胀到原查询未消费字段**；反之，系统配置快照、S3/GC 引用保护、冷归档以及“查无即标 `deleted: true`”的审计回表等路径严禁因无关历史脏字段经 `parseList` 静默丢行或因非法 ID 返回 `[]` 造成存活记录误判，冷归档须保留原始字段与 `null`/缺省区分。
   - **持久化日期与二进制统一复用 `@fastgpt/dal/db/parse` 的 `PersistedDateSchema` / `PersistedBinarySchema`**（可空列包 `optionalNullToUndefined(PersistedDateSchema)`；Zod 4 `z.date()` 已原生拒绝非 `Date` 与 `Invalid Date`，勿叠冗余 `.refine()`），严禁各域复制私有 `Required*DateSchema`、散写裸 `z.date()` 或与面向 HTTP/OpenAPI 字符串入参的 `@fastgpt/global/common/zod` `DateSchema` 混用。
2. **基座克制原则、批量写入、事务与并发（仓储与 Service 实现）**：
   - **基座抽象门槛（防基座膨胀与过度防御）**：`RepositoryBase`、`MongoRepositoryBase`、`OceanBaseRepositoryBase` 与 `@fastgpt/dal/testing` 仅抽象**高频复用（≥ 2–3 个仓储）或具复杂事务/索引/并发状态机**的原语；严禁新增零调用的预测性封装、单调用方薄壳或未经锁定版本 `mongodb`/`mongoose` 源码或实库验证的假想驱动兼容分支。仓储按分层直接从源模块引入（`mongo/errors`、`mongo/session`、`mongo/query`、`mongo/base`，禁重导出）：
     - **ID/会话/时钟/分页辅助**：`nullishToDefault`、`clampQueryLimit`、`clampQueryOffset`、`dedupeNonEmptyStrings`、`resolveEntityIdScope`（`db/parse`）、`normalizeEntityId`、`toUniqueEntityIds`（`@fastgpt/global/common/string/entityId`）、`tryOid`、`validUniqueOids`、`buildEntityScopeFilter`、`buildEqOrInFilter`、`applyKeysetCursor`、`extractMongoProjectedNow(doc)`、`normalizeMongoBinaryField`（`mongo/query`）、`txOpts`、`readOpts({ tx, useReadReplica, forcePrimary })`、`this.runMongoReadPair({ readOpts, ... })` / `this.runReadPair(...)` / `runTransactionalReadPair(...)`、`this.getServerTime()` / `readMongoServerTime(connection)`（`mongo/session`）；
     - **高频 CRUD/分片/清理/冲突**：`createOne`、`findOffsetPage`（仅收 `readOpts` 自动判定事务串行/非事务并发，支持 `allowDiskUse`）、`findManyByInChunks`、`findAllByIdCursor`、`findKeysetPage`（声明式 `cursorSchema` 替代手写 `unknown` 守卫）、`deleteOneCount`、`deleteManyCount`、`deleteManyByInChunks`、`deleteExpiredBatch`、`chunkBatch`、`insertChunked`、`insertChunkedCount`、`bulkUpsertChunked`（统一重试状态机，支持 `retryMode: 'all' | 'collidingOnly'`、`canRetryOperation` 与 `uniqueConflictConstraint`）、`upsertRow`、`this.withUniqueConflict(...)`、`isMongoUniqueConflictOnFields` / `isPureMongoDuplicateKeyBulkError` / `extractCollidingBulkIndices`（`mongo/errors`）、`this.isUniqueConflictOnFields(...)` / `this.isPureBulkUniqueConflictOnFields(...)`。
   - **首行会话解析单次透传与单复数过滤交集**：所有仓储方法无论是否触发空数组 / 非法 ID 早退分支，均必须在方法首行先用局部变量接收 `const txOpts = this.txOpts(tx)` / `const readOpts = this.readOpts(...)`（同步校验运行时未关闭与方言/数据源一致），并将该对象透传给后续 `this.model.*` 及 `createOne` / `findOffsetPage` / `insertChunked` / `insertChunkedCount` / `bulkUpsertChunked` / `upsertRow` 等基类原语；当方法同时接收单复数作用域参数（如 `datasetId` + `datasetIds`、`collectionId` + `collectionIds`）时，统一复用 `resolveEntityIdScope` / `buildEntityScopeFilter` 计算**交集**并在交集为空时短路返回，严禁后者静默覆盖前者。
   - **批量写入、E11000 精确分类与零水合**：
     - 批量重复键判定一律复用 `isPureMongoDuplicateKeyBulkError` / `this.isPureBulkUniqueConflictOnFields`：显式拒绝 `writeConcernError(s)`、Mongoose `error.mongoose.validationErrors`（`bulkWrite({ ordered: false })` 真实混入结构）与 `error.results`（`insertMany({ ordered: false })` 真实混入结构），以及有界 `Error.cause` 链中的任意非 11000 错误。
     - 目标唯一索引匹配必须 **fail-closed**（`matchesUniqueConflictTarget`）：优先精确比对结构化 `keyPattern` 字段集，缺失时回退按集合声明唯一索引名比对服务端前缀 `index: <name> dup key:`，缺少可识别结构化证据时拒绝认定目标冲突，严禁解析 `dup key: { ... }` 中的用户键值文本。
     - 活跃事务内批量写强制 `ordered: true`（命中目标业务唯一键冲突转抛可重试 `DbTransactionConflictError`，主键 `_id_` 或其他唯一索引冲突仍映射 `DbUniqueConflictError`）；大批量写入与 `$in` 删除一律走 `chunkBatch` / `deleteManyByInChunks` 分片；调用方不消费 DTO 的万级直写走 `insertChunkedCount`（跳过 Mongoose 文档水合），需要返回 DTO 时走 `insertChunked`（写后 Fail-Fast `parseRow`）。
   - **事务方言推导、持久性选项、既有并发语义保真与桥接规范**：编排层优先使用 `runInTransaction(fn, { repos: [...] })` 自动推导单一方言（混用双引擎仓储立即 fail-closed）；迁移原显式指定 `w: 'majority'` 或 `readConcern: 'snapshot'` 的关键配置/账务链路时，必须在事务边界完整保留对应一致性级别；按 `session.inTransaction()` 区分普通会话与活跃事务；**严禁活跃事务内 `11000` 后复用已中止 `tx` 回查**（活跃事务命中唯一键冲突后服务端已中止事务，继续用同一 `tx` 查询必抛 `251 NoSuchTransaction`，回查仅限非事务路径或外层新会话）；活跃事务内禁止同 `session` 并发查询（一律经 `this.runMongoReadPair` / `this.runReadPair` / `runTransactionalReadPair` 串行化）；同一入口同时接收历史 `session?: ClientSession` 与新 `tx?: DbSession` 时，必须在业务特性开关早退**之前**统一校验一致性并双向桥接；**仅当被迁移链路在 `$MERGE_BASE` 原本已具备** Outbox/TTL 租约、多来源别名优先级或提交后队列补偿时，编码前先梳理其原有状态转移与不变量并 1:1 无损迁移（严禁借此条款为原本无该机制的旧业务新造补偿表/恢复流程、新枚举或顺手修复既有业务竞态）；所谓“静默/降级”异步写入仅允许吞掉**非事务场景（`tx === undefined`）**下的普通持久化异常，命中 `tx !== undefined` 或 `DbTransactionOutcomeUnknownError` 必须记录并重抛，fire-and-forget 调用方统一用 `void Promise.resolve(fn()).catch(() => undefined)` 兜底。
   - **Service 边界、游标/分片收敛与防过度保护**：禁止编写 1:1 纯透传 Service 壳（直接注入 `RepoToken`），同域 `entity.ts` 与 `service.ts` 收口至单一 `service.ts`，公开写入口禁暴露可绕过鉴权的可选 `auth?` 参数；**严禁暴露无生产调用方的预测性仓储方法**（如仅测试消费的 `countBy*`、`findById`、`deleteExpiredBefore`）或拆分多个功能重叠的中间窄 `ReadSchema`（优先收敛为单一 `.pick()` 目标窄视图）；游标全扫/导出的 `nextCursor` 必须取自**本批实际扫描的最后一条原始文档**而非过滤后的最后一条合法 DTO（防止整批坏行提前截断导出）；大时间窗口报表优先下推数据库聚合（禁把无界明细行全量缓存在 Node 堆或执行 `rawDocs.push(...docs)` 触发栈溢出）；上层重试分片写入时必须按确定性主键或单分片边界保证幂等，防止重放已提交的前序分片。
   - **运行时生命周期、时钟、注入、投影、数组守卫与 TTL 清理**：优雅关停等待宿主排空与资源释放均须设有界超时预算防止非退出监听器导致死锁，并在生产态一并断开主/日志连接；纯 OceanBase 模式严禁回退开发默认 `MONGO_URL` 隐式挂载 `fallbackMongo`。过期/租期计算统一使用数据库服务端时钟 `$$NOW`；聚合更新管道写入外部字符串一律包 `{ $literal: value }` 防 `$` 路径注入；损坏行原子过滤用 `$expr` 内 `$type`，对历史可能为 `null` 的数组字段执行 `$pull` 必须加 `{ $type: 'array' }` 守卫；列表/回表显式指定对象投影（禁拉大字段）、排序附带 `_id` 副键、只读副本经 `this.readOpts({ tx, useReadReplica })`；TTL 集合需要显式清理接口时统一经 `deleteExpiredBatch` 暴露 `deleteExpiredBefore({ before?, limit?, tx? })`（有界分批上限、`sort: { dateField: 1 }` 与二次 `dateField <= cutoff` 守卫）。
3. **Mongo Schema 与索引零漂移（`mongo/schema.ts`）**：
   - `defineMongoCollection({ name, datasource })` 的 `name` 必须与旧表物理 `collectionName` 逐字符一致（警惕旧 `getMongoModel` 依赖 Mongoose 自动复数化而 DAL 显式禁复数化），`datasource`（`'main'` / `'log'`）与旧定义完全一致；同名 `modelName` 复用由 `mongoModelBinder` 强校验 `schema` 与物理集合名一致，禁止静默劫持既有模型。
   - 存量 `defineIndex` 的 `key`、名称（未带 `fg_` 者原位冻结禁改名）、完整 `options` 100% 原位迁入 `indexes`；严禁字段内联索引、嵌套子 Schema 内联索引、手工 `schema.index()` 与新增 `deprecated: true` 墓碑；淘汰旧索引清理必须经 `dropManagedMongoIndexIfExists` 校验 `requiredIndexes` 替代索引就绪（允许旧索引处于 DBA `hidden: true` 状态）；若旧集合未启用 `optimisticConcurrency` 且业务不读写 `__v`，推荐统一 `{ versionKey: false }`。
   - 开源集合登记 `packages/dal/db/repos/registry.ts` 的 `coreMongoCollections`；Pro 集合除登记 `proMongoCollections` 外，须确认真实 Pro 启动入口（`scheduleProDalMongoIndexSync` → `syncDalMongoIndexesWithDdl`，含适用独立日志库）已闭环消费。
4. **OceanBase 建模约定（Phase 1B 适用）**：
   - 仅按**四信号拆表法则**（需进 `WHERE/ORDER BY` 反查、高频局部更新/CAS、数组无上限增长、跨行 `SUM/COUNT`）拆列或子表，其余直接存 OceanBase 原生 `JSON`。
   - 建表统一 `CREATE TABLE IF NOT EXISTS ... DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`；主键 `VARCHAR(24)` 存 24 位小写 Hex `EntityId`；进入唯一索引的可空/软删除列用哨兵值（`''`/`0`）规避 `NULL != NULL`；托管索引命名 `fg_<table_short>_<purpose>[_vN]`（≤63 ASCII 字节）；按 `team_id` 前导列/分区建索引，利用 `FOR UPDATE SKIP LOCKED` 与 `FULLTEXT ... WITH PARSER ik/space`，直接写标准 `ORDER BY`（禁 `CASE WHEN` 排序体操）；TTL 表在读/抢占路径内联过期过滤；登记 `coreOceanBaseDdls` / `proOceanBaseDdls`。

## 4. 5 步落地与验证流程

1. **盘点调用面与旧行为基线**：检索目标 `MongoXxx` 在 `packages/`、`projects/`、`pro/admin/` 中的全部生产与测试引用，按自底向上顺序优先切调用点 `<= 15` 的叶子表。迁移前逐调用方记录 `$MERGE_BASE` 的精确基线——包括实际投影字段集、过滤谓词、分页边界、遍历顺序、非法 ID/错误处理、事务边界、字段缺省与显式 `null`、资源所属团队与当前操作团队及既有公开导出，确保迁移只做架构替换、1:1 还原旧行为；把代表性样本用于双引擎最终结果对拍，见[测试门禁与提交前自查](../../../code/oceanbase.md#51-测试门禁与提交前自查)。
2. **编写领域仓储并登记边界**：按第 2–3 节落地 `repo.type.ts`、`mongo/{schema,repo}.ts`、`repo.ts`（Phase 1B 补 `oceanbase/{table,repo}.ts`），登记 `registry.ts` 与 `packages/dal/package.json` `exports`。
3. **迁调用方并清退旧代码**：封装 `XxxService`，迁移全部生产与测试调用方（涉及 `pro` 同步修改并更新 `pro` submodule 指针），物理删除旧 `schema.ts` / 失效类型并确认非 `migration/` 零残留。
4. **运行最小验证集（复用 `@fastgpt/dal/testing`）**：
   - **契约测试公共工具与真实错误验证**：统一复用 `@fastgpt/dal/testing` 提供的 `createContractBackends`、`inspectMongoExplainResult`（普通查询/更新配合 `captureAndExplainMongoQuery` 或真实 Query `clone().explain('executionStats')`；聚合管道必须直接对真实 `model.aggregate(pipeline).explain('executionStats')` 结果调用 `inspectMongoExplainResult`，兼容 classic/SBE/`EXPRESS_IXSCAN` 以及 `$cursor` 与管道 `$sort`）、`assertLegacyMongoIndexUpgradeInPlace`（涉索引新增/迁移必用）、`assertPhase1APureOceanBaseFailClosed`、`runPhase1AHybridVerification`（内置 `assertRejectsOceanBaseTx` 校验真实 OB 事务被 fail-closed 拒绝并自动核对预期 OB 事务计数且在 `finally` 释放会话）、`getMongoServerTime` 与 `getCurrentMongoServerTime`；`repo.type.ts` 与 `_shared/*.ts` 纯净度由根 ESLint 规则 `fastgpt/dal-contract-purity`（`contractPurity.mjs` 单一 AST 引擎）统一保障，`schema-drift-guard.test.ts`（复用 `@fastgpt/dal/testing/schemaGuard`）专注动态实库索引同步、OceanBase DDL 幂等与注册完整性，单域契约测试严禁手写 `fs.readFileSync` 正则扫文件；批量写入混合错误（如无序 `bulkWrite` 混入 E11000 与 `CastError`）优先在真实 MongoDB 实测而非构造大量手工假错对象；严禁跨文件拷贝样板、手搓混合 `configureDbRuntime` 或绕开 ESLint 测试红线；导出边界与 Schema 守卫统一走动态目录发现 + AST 扫描，严禁手工维护百行静态清单。
   - **类型、测试编译与边界守卫**：`pnpm --filter @fastgpt/dal typecheck` 及受影响上层（如 `@fastgpt/app`、`@fastgpt/admin`）`typecheck`（防 Composite `TS2883`/`TS7056`；当修改的测试位于 `tsconfig.json` 排除 `test/` 的包时，须显式对改动测试文件执行 `tsc` 检查，防止 Vitest 仅转译执行掩盖 `TS2300` 重复导入或 `TS2322`/`TS2554` 替身类型错误）；运行主仓 `packages/dal/test/db/package-exports.test.ts`、`packages/dal/test/db/schema-drift-guard.test.ts`（Pro 改动同步跑 `pro/admin/test/dal/db/schema-drift-guard.test.ts`）；单域契约测试调用 `syncDalMongoIndexesWithDdl` 验证完整注册表时，**断言创建列表必须按当前 `CollectionName` 过滤**且测试库名一律走 `buildWorkerIsolatedDatabaseName`（严禁硬编码全量注册表索引条数或固定库名耦合其他仓储测试）；涉及分片读写时必须构造 `CHUNK_SIZE + 1` 跨分片样本。
   - **实库契约、业务回归与 Rebase 复核**：优先复用隔离测试副本集 `FASTGPT_TEST_MONGODB_URI`（涉及 failpoint 套件时配 `--setParameter enableTestCommands=1` 与 `FASTGPT_TEST_FAILPOINT_MONGODB_URI`）。Phase 1A 调用 `createContractBackends({ mongoCollections })`（省略 `oceanBaseTables`/`oceanBaseDdls`），复用 `runPhase1AHybridVerification` 覆盖混合模式与跨方言拒绝；Phase 1B 传入非空 `oceanBaseTables`/`oceanBaseDdls`，带 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 与真实 `FASTGPT_TEST_OCEANBASE_URI` 验证**同一 `HEAD_SHA`** 的双引擎契约与归属 DDL 注册表二次幂等建表；每次 rebase 主干（含解决 `registry.ts` / `package.json` 冲突或继承新合入基类原语）后，必须重跑受影响契约套件、清理合并残骸/兼容 re-export 并对齐最新基类原语后再推送。
5. **推前本地预审（含纯架构越界自检）**：推送或由 Draft 转 Ready 前，在独立隔离 worktree 内对照 `git diff upstream/main..HEAD` 先自查是否存在任何新增业务表/字段/枚举/异步流程、顺手修复既有旧业务缺陷、投影膨胀或语义漂移并彻底剥离，再执行只读 [`$pr-review`](../pr-review/SKILL.md)（本地推前预审模式，结合 [OceanBase 接入与审查统一规范](../../../code/oceanbase.md)）直至 `pass`。
