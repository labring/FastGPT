---
name: multi-db-repo-refactor
description: >-
  Guides refactoring FastGPT MongoDB models into dual-engine Domain Repositories supporting
  MongoDB and OceanBase (4.3+ / SeekDB, MySQL mode) with Kysely, Zod read normalization,
  DI tokens, constructor-injected Services, and clean contract/unit tests, while enforcing
  pure-architecture migration with zero business logic changes.
---

# FastGPT MongoDB + OceanBase 领域仓储重构 SOP

本技能只用于存量领域仓储的纯架构迁移。普通功能按 [DAL 设计规范](../../../code/dal.md) 开发，缺陷修复直接执行其 §6、§7。涉及 OceanBase 时另查 [OceanBase 规范](../../../code/oceanbase.md) §0 的 MongoDB 改动范围与双引擎契约。支持范围与分层见[多库仓储架构](../../../design/common/dal/multi-db-repository-architecture.md)，不做 PostgreSQL / 标准 MySQL 适配、异构迁移或运行期双写。

## 0. 第一红线：纯架构迁移 · 零业务逻辑改动

纯架构迁移以 `$MERGE_BASE` 为基线。Phase 1A 将裸 `Mongo*` 读写迁入领域仓储和 `DbSession`，Phase 1B 为已定型契约接入 OceanBase。两阶段都不得改动业务逻辑或对外可观测行为。

- **禁止顺手修旧业务缺陷**：对 `$MERGE_BASE` 基线原本已存在的竞态、漏 `teamId`/软删过滤、ACL 未回滚、跨团队边界 Bug、错误码/权限瑕疵、缺去环保护或无界分页等，**一律 1:1 保持旧行为**，严禁在 DAL PR 中顺手修复、加固或顺带重构业务流；需要修复旧缺陷时，必须另开独立 PR。
- **禁止新增任何业务概念与持久化外延**：严禁借 DAL 迁移新增业务集合/表、新增持久化字段、新增业务枚举值、新增异步任务/补偿恢复链路、新增权限校验或错误码规则（即使在 PR 正文声明也不允许）；仅当存储架构本身存在无法绕过的硬阻塞时，停止自决并标注待维护者拍板（`needs_human`）。
- **1:1 行为等价五条改造标准（防 DAL 封装引入静默漂移）**：
  1. **物理结构与索引零漂移**：集合名、数据源、字段 BSON 类型、存量索引四要素（`key`/名称/`options`/无内联与墓碑）100% 原位不变（旧表不依赖 `optimisticConcurrency`/`__v` 时允许 `{ versionKey: false }`）。
  2. **只读窄投影不膨胀**：旧查询仅投影 2–5 字段（如 `_id`/`name`/`deleteTime`/`parentId`/`inheritPermission`）的树遍历、全团队读、审计回表等路径，迁入 DAL 后必须保持同等窄投影与窄 `ReadSchema`，严禁统一扩为宽 `ReadSchema`（防止无关历史脏字段在 `parseRow` Fail-Fast 阻断主流程，或在 `parseList` 静默丢行）。
  3. **错误、非法 ID 与空结果语义一致**：逐调用方核对非法 ID（旧 Mongoose 抛 `CastError` vs 仓储 `tryOid` 返回 `null`/`[]`）、`allowSystem` 作用域降级与异常传播；严禁因仓储把抛错改为返回 `[]` 或降级过滤，导致上层误判“记录已删除”（如审计回表将存活资源误标 `deleted: true`）或放行越权命中系统资源。
  4. **查询谓词、分页与遍历顺序零漂移**：服务端查询过滤、排序兜底、分页边界、可选字段 `undefined` vs `''` 形态及遍历顺序（如 DFS vs BFS）须与 `$MERGE_BASE` 保持一致；不得因 `ReadSchema` 默认值擅自把旧代码精确相等查询（如 `{ type }`、`{ creationStatus }`）扩写成 `{ $in: [val, null] }`，不得借 `clampQueryLimit` 把旧无界或 `0` 表示不限的分页强行截断，不得擅自把原本不生效的 `$unset` 改成生效或更改原有事务/非事务读边界。
  5. **公开导出与兼容签名不擅删**：不借重构擅自删除仍有上层/`pro`/外部兼容意义的公开 Service 导出、集合名常量或过渡期 `session` 参数（确证全仓含 `pro` 零引用且非对外契约后再清理）。

## 1. 分期策略与范围边界

- **Phase 1A（Mongo 先行收口）**：将业务表重构为 **DB 无关领域契约（`repo.type.ts`）+ `mongo/` 实现 + `XxxService` 注入**，物理删除旧 `schema.ts`；暂不写 `oceanbase/`。`defineRepoToken({ mongo })` 在无 `fallbackMongo` 的纯 OceanBase 下 fail-closed 抛 `DbConfigurationError`，在混合模式（主 OceanBase + 伴生 `fallbackMongo`）下自动路由伴生 Mongo；仅操作 Mongo-only 仓储的事务编排优先调用 `runInTransaction(fn, { repos: [XxxRepoToken] })` 自动推导方言（无 Token 上下文时再显式传 `{ dialect: 'mongo' }`）。
- **Phase 1B（已完成 1A）**。只做 [OceanBase 规范](../../../code/oceanbase.md) §1 所列接入增量。沿用现有契约与调用方，不重复 1A 的 Mongo 搬迁和业务层改造。
- **范围外**。`dataset_image`（GridFS）、`projects/marketplace/**` 与向量库隔离见 OceanBase §4.6。禁止新增 Mongo Change Streams，通知用 Redis `SignalPubSubChannel`、`tx.afterCommit` 和周期任务兜底。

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

目录及包边界按 [DAL §1–3](../../../code/dal.md#1-分层与职责边界) 执行。存量部分窄视图白名单只能随完整迁移收缩，不能新增。跨集合 CQRS 只读聚合（如 `datasetTrainingError`）独立建域，不持有物理索引，不依附写仓储。

## 3. 迁移时保留的旧行为

- **物理映射**。核对旧 `getMongoModel` 实际复数化后的集合名、`main` / `log` 数据源以及所有 `defineIndex` 声明。同名 `modelName` 复用时由 `mongoModelBinder` 校验 Schema 与物理集合名。淘汰索引遵守 [DAL §3.8](../../../code/dal.md#38-schema-与索引)。
- **事务桥接**。保留原有 `w: 'majority'`、`readConcern: 'snapshot'` 等一致性级别。用 `session.inTransaction()` 区分普通会话和活跃事务。同时接收旧 `session` 与新 `tx` 的入口，须在特性开关早退前完成一致性校验和双向桥接。
- **存量状态机**。只对原有 Outbox、TTL 租约、多来源优先级与提交后补偿梳理状态转移。原有降级写只允许在无 `tx` 时吞普通持久化异常，有 `tx` 或结果未知时记录并重抛，异步调用方显式处理拒绝。保留既有的显式清理契约时，用 `deleteExpiredBatch` 有界按时间排序并二次校验 `dateField <= cutoff`，不为常规 TTL 新增清理入口。

## 4. 五步落地与验证

1. **盘点**。在 `packages/`、`projects/`、`pro/admin/` 检索全部生产与测试引用。1A 优先调用点 ≤ 15 的叶子表。逐调用方按 §0 五项记录基线，区分资源所属团队与当前操作团队，选出能检出行为漂移的样本。
2. **实现与登记**。1A 编写契约、Mongo 仓储和 Token，登记 `exports` 与 `coreMongoCollections` / `proMongoCollections`。Pro 核对 `scheduleProDalMongoIndexSync` 到 `syncDalMongoIndexesWithDdl` 覆盖实际数据源（含独立日志库）。1B 只补 `oceanbase/{table,repo}.ts`（只读视图仅 `repo.ts`）、Token 挂载、DDL 与迁移登记，移出待适配清单。
3. **切换调用方**。1A 迁移全部生产与测试引用，清理旧 `schema.ts` 与失效类型，确认 `migration/` 外零残留。1B 核对同一事务的所有仓储，全适配后才清退临时方言。涉及 Pro 时同步代码与指针。
4. **实测**。按 [DAL §7](../../../code/dal.md#7-测试要求) 验证契约、业务回归与守卫。优先复用隔离副本集 `FASTGPT_TEST_MONGODB_URI`，failpoint 使用启用 `enableTestCommands=1` 的 `FASTGPT_TEST_FAILPOINT_MONGODB_URI`。
   - 1A 用 `createContractBackends({ mongoCollections })`、`assertPhase1APureOceanBaseFailClosed`、`runPhase1AHybridVerification` 覆盖纯 OB 拒绝、混合模式与跨方言事务拒绝。新增或迁移索引使用 `assertLegacyMongoIndexUpgradeInPlace`。
   - 1B 按 [OceanBase §5.1](../../../code/oceanbase.md#51-测试门禁与提交前自查) 实跑双库对拍、DDL 幂等与逐域执行计划。
5. **推前复核**。每次 rebase 后清理冲突残骸与无效重导出，对齐最新基类并重跑受影响契约。推送或转 Ready 前在独立隔离 worktree 对照 `git diff upstream/main..HEAD` 复核 §0 五项与越界风险，按[本地推前预审流程](../pr-review/SKILL.md) 只读核对至通过。
