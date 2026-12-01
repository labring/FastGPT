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

- **Phase 1A（当前默认 · Mongo 先行收口）**：将业务表重构为 **DB 无关领域契约（`repo.type.ts`）+ `mongo/` 实现 + `XxxService` 注入**，物理删除旧 `schema.ts`；暂不写 `oceanbase/`。`defineRepoToken({ mongo })` 在无 `fallbackMongo` 的纯 OceanBase 下 fail-closed 抛 `DbConfigurationError`，在混合模式（主 OceanBase + 伴生 `fallbackMongo`）下自动路由伴生 Mongo；仅操作 Mongo-only 仓储的事务编排须显式调用 `runInTransaction(fn, { dialect: 'mongo' })`。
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

- **单向分层与包隔离（`exports` + `tsc` 门禁）**：严格遵守 `@fastgpt/global`（仅 24-hex `EntityId`、业务枚举、OpenAPI DTO，不放表/集合名）→ `@fastgpt/dal`（`packages/dal/package.json` 仅暴露目标域 `repo` 与 `repo.type`，`mongo/*` 与 `oceanbase/*` 显式设为 `null`）→ `@fastgpt/service`（`XxxService` 类 + 构造函数对象注入，默认 `injectRepo(Token)`，不引入驱动类型）。
- **零交叉引用与零导入副作用**：严禁同层仓储或实例 `service.ts` 互相 import（跨实例能力由上层以最小函数契约注入）；`defineMongoCollection`、`defineRepoToken` 与 `service.ts` 导入期严禁连库、注册全局 Model 或建索引；事务统一显式传 `tx?: DbSession`，严禁 `AsyncLocalStorage` 隐式传播。

## 3. 公共基座与编码红线（单一事实源）

1. **契约与日期（`repo.type.ts`）**：
   - 100% 数据库无关（仅 24-hex `EntityId` 与显式 `tx?: DbSession`，禁 `ObjectId` / `ClientSession` / `FilterQuery` / Mongo 操作符）。
   - `WriteSchema` 从 `@fastgpt/global` 派生单一来源；出口校验 `parseRepoRow` 走 Fail-Fast（抛 `DbRecordCorruptedError`）、`parseRepoRows` 走 Warn & Skip，因此 `ReadSchema` 须宽出兼容历史存量（可空/缺省/历史值），且字段类型与 Mongo 查询/TTL/排序保持一致。
   - **持久化日期统一复用 `@fastgpt/dal/db/parse` 的 `PersistedDateSchema`**（可空列包 `optionalNullToUndefined(PersistedDateSchema)`；Zod 4 `z.date()` 已原生拒绝非 `Date` 与 `Invalid Date`，勿叠冗余 `.refine()`）。严禁 `z.coerce.date()`（会静默把 `null`/`0`/`false`/字符串转日期并掩盖破坏 TTL 的脏行），严禁各域复制私有 `Required*DateSchema` 或散写裸 `z.date()`，勿与面向 HTTP/OpenAPI 字符串入参的 `@fastgpt/global/common/zod` `DateSchema` 混用。
2. **公共基座、事务与并发（仓储实现）**：
   - **复用 `@fastgpt/dal/db/mongo/base` 公共原语**：唯一键判定用 `isMongoUniqueConflictOnFields({ error, fields })`（区分业务键竞争与 `_id` 冲突），`$$NOW` 投影提取用 `extractMongoProjectedNow(doc)`，权威时钟读取用 `this.getServerTime()` / `readMongoServerTime(connection)`；严禁在各域仓储或测试夹具重复写 `hello: 1`、`hasKeyPatternField`、`extractDbNow`。
   - **统一错误语义**：Mongo 与 OceanBase 写入路径（含 `create` 主键 `_id` 与业务唯一键冲突）统一经 `isDbUniqueConflictError` 映射为 `DbUniqueConflictError`，不透传底层驱动错误。
   - **边界类型最小收窄**：解析驱动异常/投影等 `unknown` 值统一用 `typeof` + `in` 收窄到最小所需类型（如返回 `object | undefined` 供 `Object.hasOwn`），严禁 `as Record<string, unknown>` 扩大对象形状，不为单测给生产 helper 塞入未使用的动态参数。
   - **会话、事务与并发安全**：按 `session.inTransaction()` 区分普通会话与活跃事务；严禁活跃事务内 `11000` 后复用已中止 `tx`；活跃事务内禁止同 `session` 并发查询（如 `findPage` 须先 `countDocuments` 再 `find`）；新旧事务过渡混跑经 `bridgeClientSessionToDbSession` / `bridgeDbSessionToClientSession` 桥接，提交后副作用挂 `tx.afterCommit`，严禁重试或吞掉 `DbTransactionOutcomeUnknownError`。
   - **时钟、注入、投影与清理**：过期/租期计算统一使用数据库服务端时钟 `$$NOW`；聚合更新管道写入外部字符串一律包 `{ $literal: value }` 防 `$` 路径注入；损坏行原子过滤用 `$expr` 内 `$type`；列表/回表显式指定投影（禁拉大字段）、排序附带 `_id` 副键、只读副本经 `this.readOpts({ tx, useReadReplica })`、周期清理方法默认带**有界分批上限**与二次条件守卫。
3. **Mongo Schema 与索引零漂移（`mongo/schema.ts`）**：
   - `defineMongoCollection({ name, datasource })` 的 `name` 必须与旧表物理 `collectionName` 逐字符一致（警惕旧 `getMongoModel` 依赖 Mongoose 自动复数化而 DAL 显式禁复数化），`datasource`（`'main'` / `'log'`）与旧定义完全一致。
   - 存量 `defineIndex` 的 `key`、名称（未带 `fg_` 者原位冻结禁改名）、完整 `options` 100% 原位迁入 `indexes`；严禁内联索引与新增 `deprecated: true` 墓碑；若旧集合未启用 `optimisticConcurrency` 且业务不读写 `__v`，推荐统一 `{ versionKey: false }`。
   - 开源集合登记 `packages/dal/db/repos/registry.ts` 的 `coreMongoCollections`；Pro 集合除登记 `proMongoCollections` 外，须确认真实 Pro 启动入口（含适用独立日志库）消费并触发 `syncDalMongoIndexesWithDdl`。
4. **OceanBase 建模约定（Phase 1B 适用）**：
   - 仅按**四信号拆表法则**（需进 `WHERE/ORDER BY` 反查、高频局部更新/CAS、数组无上限增长、跨行 `SUM/COUNT`）拆列或子表，其余直接存 OceanBase 原生 `JSON`。
   - 建表统一 `CREATE TABLE IF NOT EXISTS ... DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`；主键 `VARCHAR(24)` 存 24 位小写 Hex `EntityId`；进入唯一索引的可空/软删除列用哨兵值（`''`/`0`）规避 `NULL != NULL`；托管索引命名 `fg_<table_short>_<purpose>[_vN]`（≤63 ASCII 字节）；按 `team_id` 前导列/分区建索引，利用 `FOR UPDATE SKIP LOCKED` 与 `FULLTEXT ... WITH PARSER ik/space`，直接写标准 `ORDER BY`（禁 `CASE WHEN` 排序体操）；TTL 表在读/抢占路径内联过期过滤；登记 `coreOceanBaseDdls` / `proOceanBaseDdls`。

## 4. 5 步落地与验证流程

1. **盘点调用面**：检索目标 `MongoXxx` 在 `packages/`、`projects/`、`pro/admin/` 中的全部生产与测试引用，按自底向上顺序优先切调用点 `<= 15` 的叶子表。
2. **编写领域仓储并登记边界**：按第 2–3 节落地 `repo.type.ts`、`mongo/{schema,repo}.ts`、`repo.ts`（Phase 1B 补 `oceanbase/{table,repo}.ts`），登记 `registry.ts` 与 `packages/dal/package.json` `exports`。
3. **迁调用方并清退旧代码**：封装 `XxxService`，迁移全部生产与测试调用方（涉及 `pro` 同步修改并更新 `pro` submodule 指针），物理删除旧 `schema.ts` / 失效类型并确认非 `migration/` 零残留。
4. **运行最小验证集（复用 `@fastgpt/dal/db/testing`）**：
   - **契约测试公共工具**：统一复用 `createContractBackends`、`MongoExplainStatsSchema`、`collectMongoWinningPlanStages`、`isMongoIndexScanStage`（配合真实 Query `clone().explain('executionStats')` 兼容 classic/SBE/`EXPRESS_IXSCAN`）、`getMongoServerTime`、`getCurrentMongoServerTime` 与 `createHybridOceanBaseMongoTestHarness({ collections, oceanBaseTransactionRunner })`；严禁跨文件拷贝样板或手搓混合 `configureDbRuntime`，禁用 `as any`/`as Record` 与 `{} as ClientSession` 假会话。
   - **类型与边界守卫**：`pnpm --filter @fastgpt/dal typecheck` 及受影响上层（如 `@fastgpt/app`）`typecheck`（防 Composite `TS2883`/`TS7056`）；运行 `packages/dal/test/db/package-exports.test.ts` 与 `schema-drift-guard.test.ts`（涉 Schema/索引迁移时在隔离副本集做旧库就地升级索引比对，零 `optionDriftWarnings` / `missingIndexes`）。
   - **实库契约与业务回归**：优先复用隔离测试副本集 `FASTGPT_TEST_MONGODB_URI`。Phase 1A 调用 `createContractBackends({ mongoCollections })`（同时省略 `oceanBaseTables`/`oceanBaseDdls`），覆盖纯 OB fail-closed 与混合模式事务；Phase 1B 传入非空 `oceanBaseTables`/`oceanBaseDdls`，带 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 与真实 `FASTGPT_TEST_OCEANBASE_URI` 验证**同一 `HEAD_SHA`** 的双引擎契约与归属 DDL 注册表幂等建表；最后运行 `service.unit.test.ts` 与受影响业务/API 回归测试。
5. **推前本地预审**：推送或由 Draft 转 Ready 前，在独立隔离 worktree 内对相对基线的改动执行只读 [`$pr-review`](../pr-review/SKILL.md)（本地推前预审模式，结合 [DAL 专项审查清单](../pr-review/references/multi-db-dal-review.md)）直至 `pass`。
