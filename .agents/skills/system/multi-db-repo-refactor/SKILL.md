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

- **单向分层、包隔离与依赖纯净（`exports` + `tsc` + `privateBoundary.mjs` 门禁）**：严格遵守 `@fastgpt/global`（仅 24-hex `EntityId`、业务枚举、OpenAPI DTO，不放表/集合名）→ `@fastgpt/dal`（`packages/dal/package.json` 仅显式暴露目标域 `repo` 与 `repo.type`，禁止访问 `mongo/*`、`oceanbase/*`、`_catalog/*`；业务层与 `projects/app/` 禁止直接导入 `@fastgpt/dal/db/{mongo,oceanbase}/*`；`@fastgpt/dal` 严禁引入 `@fastgpt-sdk/otel` 等上层可观测 SDK 或调用 `i18nT`，日志经最小 `Logger` 接口注入，业务提示由 DAL 输出结构化字段交 Service 映射文案）→ `@fastgpt/service`（`XxxService` 类 + 构造函数对象注入，默认 `injectRepo(Token)`，不引入驱动类型）。
- **冻结部分窄视图仓储 & 独立 CQRS 只读视图**：严禁新增面向已存量旧集合的“部分窄视图仓储”（`schema-drift-guard.test.ts` 以冻结白名单强门禁，仅允许既有 6 个过渡窄视图随完整迁移单调收缩）；跨集合只读聚合查询（如 `datasetTrainingError`）必须作为独立 CQRS 只读仓储落独立目录，不得挂靠在其他写仓储目录下，且不持有物理索引定义、不依赖业务层 i18n 文案。
- **零交叉引用与零导入副作用**：严禁同层仓储或实例 `service.ts` 互相 import（跨实例能力由上层以最小函数契约注入；跨仓储共享物理集合名统一放 `packages/dal/db/repos/_catalog/mongoCollectionNames.ts`）；`defineMongoCollection`、`defineRepoToken` 与 `service.ts` 导入期严禁连库、注册全局 Model 或建索引；事务统一显式传 `tx?: DbSession`，严禁 `AsyncLocalStorage` 隐式传播。

## 3. 公共基座与编码红线（单一事实源）

1. **契约与日期（`repo.type.ts`）**：
   - 100% 数据库无关（仅 24-hex `EntityId` 与显式 `tx?: DbSession`，禁 `ObjectId` / `ClientSession` / `FilterQuery` / Mongo 操作符）。
   - `WriteSchema` 从 `@fastgpt/global` 派生单一来源；出口校验 `parseRepoRow` 走 Fail-Fast（抛 `DbRecordCorruptedError`）、`parseRepoRows` 走 Warn & Skip，因此 `ReadSchema` 须宽出兼容历史存量（可空/缺省统一复用 `@fastgpt/dal/db/parse` 的 `nullishToDefault` 与 `optionalNullToUndefined`，分页边界复用 `clampQueryLimit` / `clampQueryOffset`），且字段类型与 Mongo 查询/TTL/排序保持一致。
   - **持久化日期统一复用 `@fastgpt/dal/db/parse` 的 `PersistedDateSchema`**（可空列包 `optionalNullToUndefined(PersistedDateSchema)`；Zod 4 `z.date()` 已原生拒绝非 `Date` 与 `Invalid Date`，勿叠冗余 `.refine()`）。严禁 `z.coerce.date()`（由 `schema-drift-guard.test.ts` 全目录拦截），严禁各域复制私有 `Required*DateSchema` 或散写裸 `z.date()`，勿与面向 HTTP/OpenAPI 字符串入参的 `@fastgpt/global/common/zod` `DateSchema` 混用。
2. **公共基座、事务与并发（仓储实现）**：
   - **复用 `RepositoryBase` 与 `MongoRepositoryBase` 公共原语**：唯一键判定用 `isMongoUniqueConflictOnFields({ error, fields })`（精确键集匹配），冲突映射用 `this.withUniqueConflict(...)`，读写配对并发安全用 `this.runReadPair(...)` / `runTransactionalReadPair(...)`，ID 转换用 `tryOid` / `validUniqueOids`，删除计数用 `deleteOneCount` / `deleteManyCount`，二进制字段归一用 `normalizeMongoBinaryField`，`$$NOW` 投影提取用 `extractMongoProjectedNow(doc)`，权威时钟读取用 `this.getServerTime()` / `readMongoServerTime(connection)`；严禁在各域仓储或测试夹具重复写样板。
   - **首行会话校验与单复数过滤交集**：所有仓储方法无论是否触发空数组 / 非法 ID 早退分支，均必须在方法首行先调用 `this.txOpts(tx)` / `this.readOpts({ tx, useReadReplica })`（内部同步校验运行时未关闭与方言/数据源一致），确保跨方言 `tx` 与已关闭运行时一律 fail-closed；当方法同时接收单复数作用域参数（如 `datasetId` + `datasetIds`、`collectionId` + `collectionIds`）时，必须计算**交集**并在交集为空时短路返回，严禁后者静默覆盖前者。
   - **事务方言推导、双会话一致与错误边界**：编排层优先使用 `runInTransaction(fn, { repos: [...] })` 自动推导单一方言（混用双引擎仓储立即 fail-closed）；按 `session.inTransaction()` 区分普通会话与活跃事务；严禁活跃事务内 `11000` 后复用已中止 `tx`；活跃事务内禁止同 `session` 并发查询（一律经 `runTransactionalReadPair` / `this.runReadPair` 串行化）；同一入口同时接收历史 `session?: ClientSession` 与新 `tx?: DbSession` 时，必须在入口统一校验一致性并双向桥接，严禁半边脱出事务；提交后副作用挂 `tx.afterCommit`（`DbSession` 退出后禁止追加注册）；所谓“静默/降级”异步写入仅允许吞掉**非事务场景（`tx === undefined`）**下的普通持久化异常，命中 `tx !== undefined` 或 `DbTransactionOutcomeUnknownError` 必须记录并重抛，fire-and-forget 调用方统一用 `void Promise.resolve(fn()).catch(() => undefined)` 兜底（同时兼容单测 Mock 返回 `undefined`）。
   - **运行时生命周期、时钟、注入、投影与清理**：优雅关停等待宿主排空与资源释放均须设有界超时预算防止非退出监听器导致死锁，并在生产态一并断开主/日志连接；纯 OceanBase 模式严禁回退开发默认 `MONGO_URL` 隐式挂载 `fallbackMongo`。过期/租期计算统一使用数据库服务端时钟 `$$NOW`；聚合更新管道写入外部字符串一律包 `{ $literal: value }` 防 `$` 路径注入；损坏行原子过滤用 `$expr` 内 `$type`；列表/回表显式指定对象投影（禁拉大字段与空格字符串投影）、`findOneAndUpdate` 统一 `returnDocument: 'after'`、排序附带 `_id` 副键、只读副本经 `this.readOpts({ tx, useReadReplica })`、周期清理方法默认带**有界分批上限**与二次条件守卫。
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
4. **运行最小验证集（复用 `@fastgpt/dal/db/testing`）**：
   - **契约测试公共工具与零吞错**：统一复用 `createContractBackends`、`inspectMongoExplainResult`（配合真实 Query `clone().explain('executionStats')` 兼容 classic/SBE/`EXPRESS_IXSCAN` 与 `aggregate` `$cursor`）、`assertPhase1APureOceanBaseFailClosed`、`getMongoServerTime`、`getCurrentMongoServerTime` 与 `createHybridOceanBaseMongoTestHarness({ collections, oceanBaseTransactionRunner })`；测试夹具严禁对 `createIndexes()` 静默 `.catch(() => undefined)`，严禁跨文件拷贝样板或手搓混合 `configureDbRuntime`，禁用 `as any`/`as Record` 与 `{} as ClientSession` 假会话；导出边界与 Schema 守卫统一走动态目录发现 + AST 扫描，严禁手工维护百行静态清单。
   - **类型与边界守卫**：`pnpm --filter @fastgpt/dal typecheck` 及受影响上层（如 `@fastgpt/app`）`typecheck`（防 Composite `TS2883`/`TS7056`）；运行 `packages/dal/test/db/package-exports.test.ts` 与 `schema-drift-guard.test.ts`（涉 Schema/索引迁移时在隔离副本集做旧库就地升级索引比对，零 `optionDriftWarnings` / `missingIndexes`）。
   - **实库契约与业务回归**：优先复用隔离测试副本集 `FASTGPT_TEST_MONGODB_URI`。Phase 1A 调用 `createContractBackends({ mongoCollections })`（同时省略 `oceanBaseTables`/`oceanBaseDdls`），覆盖纯 OB fail-closed 与混合模式事务；Phase 1B 传入非空 `oceanBaseTables`/`oceanBaseDdls`，带 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 与真实 `FASTGPT_TEST_OCEANBASE_URI` 验证**同一 `HEAD_SHA`** 的双引擎契约与归属 DDL 注册表幂等建表；最后运行 `service.unit.test.ts` 与受影响业务/API 回归测试。
5. **推前本地预审**：推送或由 Draft 转 Ready 前，在独立隔离 worktree 内对相对基线的改动执行只读 [`$pr-review`](../pr-review/SKILL.md)（本地推前预审模式，结合 [DAL 专项审查清单](../pr-review/references/multi-db-dal-review.md)）直至 `pass`。
