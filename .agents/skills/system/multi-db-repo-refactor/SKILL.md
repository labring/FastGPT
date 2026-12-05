---
name: multi-db-repo-refactor
description: >-
  Guides refactoring FastGPT MongoDB models into dual-engine Domain Repositories supporting
  MongoDB and OceanBase (4.3+ / SeekDB, MySQL mode) with Kysely, Zod read normalization,
  DI tokens, constructor-injected Services, and clean contract/unit tests.
---

# FastGPT MongoDB + OceanBase 领域仓储重构 SOP

本技能用于将存量裸 `Mongo*` 模型收敛为 **MongoDB + OceanBase（4.3+ / SeekDB，MySQL 兼容模式）** 领域仓储，不兼容 PostgreSQL 或标准 MySQL，不做异构迁移或运行期双写。编码与审查细则配套 [多库仓储架构设计](../../../design/common/dal/multi-db-repository-architecture.md)、[代码规范](../../../code/syntax.md) 与 [DAL 专项审查清单](../pr-review/references/multi-db-dal-review.md)。

## 1. 分期策略与范围边界

- **Phase 1A（当前默认 · Mongo 先行收口）**：将业务表重构为 **DB 无关领域契约（`repo.type.ts`）+ `mongo/` 实现 + `XxxService` 注入**，物理删除旧 `schema.ts`；暂不写 `oceanbase/`。`defineRepoToken({ mongo })` 在无 `fallbackMongo` 的纯 OceanBase 下 fail-closed 抛 `DbConfigurationError`，在混合模式（主 OceanBase + 伴生 `fallbackMongo`）下自动路由伴生 Mongo；仅操作 Mongo-only 仓储的事务编排优先调用 `runInTransaction(fn, { repos: [XxxRepoToken] })` 自动推导方言（无 Token 上下文时再显式传 `{ dialect: 'mongo' }`）。
- **Phase 1B（集中补齐 OceanBase）**：基于已定型 `repo.type.ts` 补齐 `oceanbase/{table.ts,repo.ts}`、`coreOceanBaseDdls`/`proOceanBaseDdls` 与真实 SeekDB 双引擎契约验证，并将编排层显式 `{ dialect: 'mongo' }` 切回默认主方言事务。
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
   - `WriteSchema` 从 `@fastgpt/global` 派生单一来源；`packages/dal/db/parse.ts` 保持 L0 零运行时单例依赖，出口校验 `parseRepoRow` 走 Fail-Fast（抛 `DbRecordCorruptedError`）、`parseRepoRows` 走 Warn & Skip（由 `RepositoryBase` 注入 `this.runtime.getLogger()`），因此 `ReadSchema` 须在 DAL / Service / SDK 全链路保持“读宽写严”兼容历史存量（如浮点/可空/缺省值；空值归约复用 `@fastgpt/dal/db/parse` 的 `nullishToDefault` 与 `@fastgpt/global/common/zod` 的 `optionalNullToUndefined`，分页与去重作用域复用 `clampQueryLimit` / `clampQueryOffset` / `dedupeNonEmptyStrings` / `resolveEntityIdScope`，24-hex ID 归一与去重复用 `@fastgpt/global/common/string/entityId` 的 `normalizeEntityId` / `toUniqueEntityIds`，严禁各域复制去重 helper），且字段类型与 Mongo 查询/TTL/排序保持一致。
   - **持久化日期统一复用 `@fastgpt/dal/db/parse` 的 `PersistedDateSchema`**（可空列包 `optionalNullToUndefined(PersistedDateSchema)`；Zod 4 `z.date()` 已原生拒绝非 `Date` 与 `Invalid Date`，勿叠冗余 `.refine()`），严禁各域复制私有 `Required*DateSchema`、散写裸 `z.date()` 或与面向 HTTP/OpenAPI 字符串入参的 `@fastgpt/global/common/zod` `DateSchema` 混用。
2. **基座克制原则、批量写入、事务与并发（仓储与 Service 实现）**：
   - **基座抽象门槛（防基座膨胀与过度防御）**：`RepositoryBase`、`MongoRepositoryBase`、`OceanBaseRepositoryBase` 与 `@fastgpt/dal/testing` 仅抽象**高频复用（≥ 2–3 个仓储）或具复杂事务/索引/并发状态机**的原语；严禁新增零调用的预测性封装、单调用方薄壳或未经锁定版本 `mongodb`/`mongoose` 源码或实库验证的假想驱动兼容分支。仓储按分层直接从源模块引入（`mongo/errors`、`mongo/session`、`mongo/query`、`mongo/base`，禁重导出）：
     - **ID/会话/时钟**：`tryOid`、`validUniqueOids`、`buildEntityScopeFilter`、`buildEqOrInFilter`（`mongo/query`）、`txOpts`、`readOpts({ tx, useReadReplica, forcePrimary })`、`this.runReadPair(...)` / `runTransactionalReadPair(...)`、`extractMongoProjectedNow(doc)`（`mongo/query`）、`normalizeMongoBinaryField`（`mongo/query`）、`this.getServerTime()` / `readMongoServerTime(connection)`（`mongo/session`）；
     - **高频 CRUD/分片/清理/冲突**：`createOne`、`findOffsetPage`（仅收 `readOpts` 自动判定事务串行/非事务并发，支持 `allowDiskUse`）、`findManyByInChunks`、`findAllByIdCursor`、`findKeysetPage`（声明式 `cursorSchema` 替代手写 `unknown` 守卫）、`deleteOneCount`、`deleteManyCount`、`deleteManyByInChunks`、`deleteExpiredBatch`、`chunkBatch`、`insertChunked`、`insertChunkedCount`、`bulkUpsertChunked`（统一重试状态机，支持 `retryMode: 'all' | 'collidingOnly'`、`canRetryOperation` 与 `uniqueConflictConstraint`）、`upsertRow`、`this.withUniqueConflict(...)`、`isMongoUniqueConflictOnFields` / `isPureMongoDuplicateKeyBulkError` / `extractCollidingBulkIndices`（`mongo/errors`）、`this.isUniqueConflictOnFields(...)` / `this.isPureBulkUniqueConflictOnFields(...)`。
   - **首行会话解析单次透传与单复数过滤交集**：所有仓储方法无论是否触发空数组 / 非法 ID 早退分支，均必须在方法首行先用局部变量接收 `const txOpts = this.txOpts(tx)` / `const readOpts = this.readOpts(...)`（同步校验运行时未关闭与方言/数据源一致），并将该对象透传给后续 `this.model.*` 及 `createOne` / `findOffsetPage` / `insertChunked` / `insertChunkedCount` / `bulkUpsertChunked` / `upsertRow` 等基类原语；当方法同时接收单复数作用域参数（如 `datasetId` + `datasetIds`、`collectionId` + `collectionIds`）时，统一复用 `resolveEntityIdScope` / `buildEntityScopeFilter` 计算**交集**并在交集为空时短路返回，严禁后者静默覆盖前者。
   - **批量写入、E11000 精确分类与零水合**：
     - 批量重复键判定一律复用 `isPureMongoDuplicateKeyBulkError` / `this.isPureBulkUniqueConflictOnFields`：显式拒绝 `writeConcernError(s)`、Mongoose `error.mongoose.validationErrors`（`bulkWrite({ ordered: false })` 真实混入结构）与 `error.results`（`insertMany({ ordered: false })` 真实混入结构），以及有界 `Error.cause` 链中的任意非 11000 错误。
     - 目标唯一索引匹配必须 **fail-closed**：只按集合声明唯一索引名比对服务端前缀 `index: <name> dup key:`，严禁解析 `dup key: { ... }` 中的用户键值文本。
     - 活跃事务内批量写强制 `ordered: true`（命中目标业务唯一键冲突转抛可重试 `DbTransactionConflictError`，主键 `_id_` 或其他唯一索引冲突仍映射 `DbUniqueConflictError`）；大批量写入与 `$in` 删除一律走 `chunkBatch` / `deleteManyByInChunks` 分片；调用方不消费 DTO 的万级直写走 `insertChunkedCount`（跳过 Mongoose 文档水合），需要返回 DTO 时走 `insertChunked`（写后 Fail-Fast `parseRow`）。
   - **事务方言推导、双会话一致、聚合根顺序与 CAS 接管**：编排层优先使用 `runInTransaction(fn, { repos: [...] })` 自动推导单一方言（混用双引擎仓储立即 fail-closed）；按 `session.inTransaction()` 区分普通会话与活跃事务；严禁活跃事务内 `11000` 后复用已中止 `tx`；活跃事务内禁止同 `session` 并发查询（一律经 `runTransactionalReadPair` / `this.runReadPair` 串行化）；同一入口同时接收历史 `session?: ClientSession` 与新 `tx?: DbSession` 时，必须在业务特性开关早退**之前**统一校验一致性并双向桥接，严禁半边脱出事务；事务内必须先抢占/切换聚合根版本再插入子表行（防并发首次写入在子表唯一索引相撞）；原地 stale-running 接管必须采用原子 CAS 条件（如 `(status, updatedAt)` + 单调 `claimUpdatedAt`，并兼容历史 `null`/缺省状态），不得依赖不拦截原地更新的部分唯一索引；提交后副作用（含缓存失效）统一挂 `tx.afterCommit`（`DbSession` 终态禁止追加注册，24-hex 缓存键须经 `normalizeEntityId` 归一化）；所谓“静默/降级”异步写入仅允许吞掉**非事务场景（`tx === undefined`）**下的普通持久化异常，命中 `tx !== undefined` 或 `DbTransactionOutcomeUnknownError` 必须记录并重抛，fire-and-forget 调用方统一用 `void Promise.resolve(fn()).catch(() => undefined)` 兜底（同时兼容单测 Mock 返回 `undefined`）。
   - **Service 边界收敛与安全护栏**：禁止编写仅对单一仓储做 1:1 透传、无领域逻辑或编排的纯透传 Service 壳（直接由适配层或消费方注入 `RepoToken`）；同域 `entity.ts` 与 `service.ts` 收口到单一 `service.ts`；公开写入口禁止暴露可绕过鉴权的可选 `auth?` 参数。
   - **运行时生命周期、时钟、注入、投影、数组守卫与 TTL 清理**：优雅关停等待宿主排空与资源释放均须设有界超时预算防止非退出监听器导致死锁，并在生产态一并断开主/日志连接；纯 OceanBase 模式严禁回退开发默认 `MONGO_URL` 隐式挂载 `fallbackMongo`。过期/租期计算统一使用数据库服务端时钟 `$$NOW`；聚合更新管道写入外部字符串一律包 `{ $literal: value }` 防 `$` 路径注入；损坏行原子过滤用 `$expr` 内 `$type`，对历史可能为 `null` 的数组字段执行 `$pull` 必须加 `{ $type: 'array' }` 守卫；列表/回表显式指定对象投影（禁拉大字段）、排序附带 `_id` 副键、只读副本经 `this.readOpts({ tx, useReadReplica })`；TTL 集合需要显式清理接口时统一经 `deleteExpiredBatch` 暴露 `deleteExpiredBefore({ before?, limit?, tx? })`（有界分批上限、`sort: { dateField: 1 }` 与二次 `dateField <= cutoff` 守卫）。
3. **Mongo Schema 与索引零漂移（`mongo/schema.ts`）**：
   - `defineMongoCollection({ name, datasource })` 的 `name` 必须与旧表物理 `collectionName` 逐字符一致（警惕旧 `getMongoModel` 依赖 Mongoose 自动复数化而 DAL 显式禁复数化），`datasource`（`'main'` / `'log'`）与旧定义完全一致；同名 `modelName` 复用由 `mongoModelBinder` 强校验 `schema` 与物理集合名一致，禁止静默劫持既有模型。
   - 存量 `defineIndex` 的 `key`、名称（未带 `fg_` 者原位冻结禁改名）、完整 `options` 100% 原位迁入 `indexes`；严禁字段内联索引、嵌套子 Schema 内联索引、手工 `schema.index()` 与新增 `deprecated: true` 墓碑；淘汰旧索引清理必须经 `dropManagedMongoIndexIfExists` 校验 `requiredIndexes` 替代索引就绪（允许旧索引处于 DBA `hidden: true` 状态）；若旧集合未启用 `optimisticConcurrency` 且业务不读写 `__v`，推荐统一 `{ versionKey: false }`。
   - 开源集合登记 `packages/dal/db/repos/registry.ts` 的 `coreMongoCollections`；Pro 集合除登记 `proMongoCollections` 外，须确认真实 Pro 启动入口（含适用独立日志库）消费并触发 `syncDalMongoIndexesWithDdl`。
4. **OceanBase 建模约定（Phase 1B 适用）**：
   - 仅按**四信号拆表法则**（需进 `WHERE/ORDER BY` 反查、高频局部更新/CAS、数组无上限增长、跨行 `SUM/COUNT`）拆列或子表，其余直接存 OceanBase 原生 `JSON`。
   - 建表统一 `CREATE TABLE IF NOT EXISTS ... DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`；主键 `VARCHAR(24)` 存 24 位小写 Hex `EntityId`；进入唯一索引的可空/软删除列用哨兵值（`''`/`0`）规避 `NULL != NULL`；托管索引命名 `fg_<table_short>_<purpose>[_vN]`（≤63 ASCII 字节）；按 `team_id` 前导列/分区建索引，利用 `FOR UPDATE SKIP LOCKED` 与 `FULLTEXT ... WITH PARSER ik/space`，直接写标准 `ORDER BY`（禁 `CASE WHEN` 排序体操）；TTL 表在读/抢占路径内联过期过滤；登记 `coreOceanBaseDdls` / `proOceanBaseDdls`。

## 4. 5 步落地与验证流程

1. **盘点调用面**：检索目标 `MongoXxx` 在 `packages/`、`projects/`、`pro/admin/` 中的全部生产与测试引用，按自底向上顺序优先切调用点 `<= 15` 的叶子表。
2. **编写领域仓储并登记边界**：按第 2–3 节落地 `repo.type.ts`、`mongo/{schema,repo}.ts`、`repo.ts`（Phase 1B 补 `oceanbase/{table,repo}.ts`），登记 `registry.ts` 与 `packages/dal/package.json` `exports`。
3. **迁调用方并清退旧代码**：封装 `XxxService`，迁移全部生产与测试调用方（涉及 `pro` 同步修改并更新 `pro` submodule 指针），物理删除旧 `schema.ts` / 失效类型并确认非 `migration/` 零残留。
4. **运行最小验证集（复用 `@fastgpt/dal/testing`）**：
   - **契约测试公共工具与真实错误验证**：统一复用 `@fastgpt/dal/testing` 提供的 `createContractBackends`、`inspectMongoExplainResult`（配合真实 Query `clone().explain('executionStats')` 或 `captureAndExplainMongoQuery`，兼容 classic/SBE/`EXPRESS_IXSCAN` 以及 `aggregate` `$cursor` 与管道 `$sort`）、`assertLegacyMongoIndexUpgradeInPlace`（涉索引新增/迁移必用）、`assertPhase1APureOceanBaseFailClosed`、`runPhase1AHybridVerification`（内置 `assertRejectsOceanBaseTx` 校验真实 OB 事务被 fail-closed 拒绝并自动核对预期 OB 事务计数且在 `finally` 释放会话）、`getMongoServerTime` 与 `getCurrentMongoServerTime`；`repo.type.ts` 与 `_shared/*.ts` 纯净度由根 ESLint 规则 `fastgpt/dal-contract-purity`（`contractPurity.mjs` 单一 AST 引擎）统一保障，`schema-drift-guard.test.ts`（复用 `@fastgpt/dal/testing/schemaGuard`）专注动态实库索引同步、OceanBase DDL 幂等与注册完整性，单域契约测试严禁手写 `fs.readFileSync` 正则扫文件；批量写入混合错误（如无序 `bulkWrite` 混入 E11000 与 `CastError`）优先在真实 MongoDB 实测而非构造大量手工假错对象；严禁跨文件拷贝样板、手搓混合 `configureDbRuntime` 或绕开 ESLint 测试红线；导出边界与 Schema 守卫统一走动态目录发现 + AST 扫描，严禁手工维护百行静态清单。
   - **类型与边界守卫**：`pnpm --filter @fastgpt/dal typecheck` 及受影响上层（如 `@fastgpt/app`）`typecheck`（防 Composite `TS2883`/`TS7056`）；运行 `packages/dal/test/db/package-exports.test.ts` 与 `schema-drift-guard.test.ts`（涉 Schema/索引迁移时在隔离副本集做旧库就地升级索引比对，零 `optionDriftWarnings` / `missingIndexes`）。
   - **实库契约与业务回归**：优先复用隔离测试副本集 `FASTGPT_TEST_MONGODB_URI`。Phase 1A 调用 `createContractBackends({ mongoCollections })`（同时省略 `oceanBaseTables`/`oceanBaseDdls`），覆盖纯 OB fail-closed 与混合模式事务；Phase 1B 传入非空 `oceanBaseTables`/`oceanBaseDdls`，带 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 与真实 `FASTGPT_TEST_OCEANBASE_URI` 验证**同一 `HEAD_SHA`** 的双引擎契约与归属 DDL 注册表幂等建表；最后运行 `service.unit.test.ts` 与受影响业务/API 回归测试。
5. **推前本地预审**：推送或由 Draft 转 Ready 前，在独立隔离 worktree 内对相对基线的改动执行只读 [`$pr-review`](../pr-review/SKILL.md)（本地推前预审模式，结合 [DAL 专项审查清单](../pr-review/references/multi-db-dal-review.md)）直至 `pass`。
