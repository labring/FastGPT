# FastGPT 多数据库适配（MongoDB + OceanBase）与领域仓储重构设计

> 状态：收敛定稿（仅面向 MongoDB 与 OceanBase 4.3+ / SeekDB）
>
> 关联文档：[FastGPT Data Access Layer 设计](./data-access-layer.md)、[Mongo 索引同步策略](../mongo-index-sync-strategy.md)、[DAL 设计规范（编码与评审约束）](../../../code/dal.md)

## 1. 背景、定位与边界

1. **目标引擎（二选一运行）**：**`DbDialect = 'mongo' | 'oceanbase'`**（OceanBase 4.3+ / SeekDB MySQL 兼容模式，经 `mysql2` + `Kysely` 访问）。不额外兼顾 PostgreSQL 或标准 MySQL 差异，不做异构数据库间数据迁移，也不做运行期双写。
2. **主库与向量库物理隔离红线**：即便部署时业务库与 OceanBase / SeekDB 向量库指向同一实例，代码层面仍保持 100% 连接池、Schema 与事务边界隔离，严禁业务 Repository 与 `VectorController` 共享事务。
3. **范围外边界**：
   - `dataset_image`（Mongo GridFS 历史遗留）：OceanBase 模式下不建表，走只读空降级；
   - `projects/marketplace`：独立应用，不在主仓多库改造范围内。

## 2. 总体架构与物理包边界

- **拒绝两条死胡同**：① 不自研通用 Mongo Query → SQL 翻译器；② 不按 JSON 嵌套层数机械拆表，仅遵循**四信号拆表法则**（需进 `WHERE/ORDER BY` 反查、高频局部更新/CAS、数组无上限增长、跨行 `SUM/COUNT` 之一才拆关系列或子表，其余直接存 OceanBase 原生 `JSON`）。
- **优先利用各数据库原生能力，减少业务与仓储手动处理**：MongoDB 与 OceanBase 是同一统一接口协议（`repo.type.ts`）下的两种存储引擎实现，各引擎应尽可能直接使用自身原生能力——例如 **MongoDB TTL 直接使用数据库原生 TTL 索引（`expireAfterSeconds`）自动清理**，并优先复用原生 `$dateToString` 时区聚合与原生文档嵌套；OceanBase 优先复用原生 `JSON` 列、`FOR UPDATE SKIP LOCKED`、`FULLTEXT ... WITH PARSER ik/space`、关系复合索引，并在缺失原生 TTL 索引时由 OceanBase 侧统一通过集中声明式 TTL 定时清理框架（`oceanbase/ttl/registry.ts`）后台分批回收（强时效租约/验证码另做内联过期校验，无需在每个 `oceanbase/repo.ts` 各自暴露清理方法）。允许双引擎在实现方式与数据过程上存在合理差异，只要正常业务的对外最终结果一致即可；**严禁**为消弭底层原生机制窗口（如 Mongo 原生 TTL 约 60 秒后台异步回收窗口）而在业务或 Mongo 仓储侧叠写手动过滤、聚合管道重写或占位回收逻辑。MongoDB 的改动范围按 [OceanBase 接入与审查统一规范](../../../code/oceanbase.md) §0.1 判定。
- **物理包硬隔离（与 Redis DAL 对称）**：
  - `@fastgpt/global`（browser-safe）：仅放 24 位 Hex `EntityId`、业务枚举与 OpenAPI DTO，不放物理表/集合名；
  - `@fastgpt/dal`（纯服务端，零 `@fastgpt-sdk/otel` 反向依赖）：收口持久化基础设施与领域仓储 `packages/dal/db/repos/<domain>/`（Pro 专属表落 `pro/admin/src/dal/db/repos/`），`packages/dal/package.json` 仅显式暴露目标域 `repo` 与 `repo.type`，并由 `privateBoundary.mjs`（Vitest + ESLint + AST 门禁）阻断 `mongo/*`、`oceanbase/*`、`_catalog/*`、`_shared/*`、业务层直连 `@fastgpt/dal/db/{mongo,oceanbase}/*` 以及生产代码导入 `@fastgpt/dal/testing/*`；单引擎 `contractPurity.mjs` 驱动根 ESLint 规则 `fastgpt/dal-contract-purity` 统一校验主仓与 Pro 全部 `repo.type.ts` 与 `_shared/*.ts` 的 DB 无关纯净度，Main/Pro 独立 `schema-drift-guard.test.ts` 基于 `@fastgpt/dal/testing/schemaGuard` 校验实库索引同步、OceanBase DDL 二次幂等与注册完整性；DAL 内部按 L0 `types/errors/parse` → L1 `runtime/transaction` → L2 `container/base/mongo/{collection,errors,session,runtime}` → L3 `mongo/{query,base}` → L4 `repos/` 严格单向零环分层；
  - **过渡期窄视图冻结与 CQRS 只读视图**：严禁新增面向未迁移旧集合的部分窄视图仓储（现有 6 个过渡窄视图由 `schema-drift-guard.test.ts` 冻结并随完整迁移单调收缩）；跨集合只读查询（如 `datasetTrainingError`）须独立落目录且不持有写契约与物理索引；
  - `@fastgpt/service`：领域编排封装为 `XxxService` 类 + 构造函数对象注入（默认 `injectRepo(Token)`），单测零 DB 隔离运行。

```text
packages/dal/db/repos/<domain>/
├── repo.type.ts           # 【公开】契约 type、Write/Read Zod Schema、.pick() 窄 DTO
├── repo.ts                # 【公开】defineRepoToken({ mongo, oceanbase? })
├── mongo/                 # 【私有】defineMongoCollection + MongoRepositoryBase
│   ├── schema.ts
│   └── repo.ts
└── oceanbase/             # 【私有】行类型、原生 utf8mb4_bin DDL + OceanBaseRepositoryBase
    ├── table.ts
    └── repo.ts
```

## 3. `@fastgpt/dal/db` 底座核心设计

1. **Runtime 与日志双态拓扑（`runtime.ts`）**：
   - 启动入口显式调用 `configureDbRuntime(...)`，内部不隐式读环境变量；
   - `logMode` 双态：配置 `logWriteUrl` 进入 `separate`（独立日志连接池），未配置默认 `shared`（透明回退复用主池，零重复建池）。
2. **显式事务模型 `DbSession` 与 `afterCommit`（`transaction.ts`、`errors.ts`）**：
   - 坚持显式传 `tx?: DbSession`，严禁 `AsyncLocalStorage` 隐式传播（防止 LLM 流式请求/S3 卷入 SQL 长事务耗尽连接池）；
   - `WeakMap` 封装原生会话句柄，校验逻辑 `dialect` 与 `datasource` 隔离；
   - 自动重跑确定已回滚的并发冲突（Mongo `112` / `TransientTransactionError`，OceanBase `1213/1205/6002/6004/6210/6223`）并在重跑前清空 `afterCommit`；
   - **严禁重放提交结果未知错误**：命中 OceanBase `6225`/`4012` 或 Mongo `UnknownTransactionCommitResult` 时一律抛出 `DbTransactionOutcomeUnknownError` 保留 `cause`。
3. **24 位 Hex `EntityId`（`@fastgpt/global/common/string/entityId`）**：
   - 零驱动依赖的 12B 时间序生成器（`4B 秒时间戳 + 5B 进程熵 + 3B 单调计数器`），100% 兼容现有 94 处 24-hex OpenAPI 契约、S3 路径与 `_id > cursor` 字典序游标，OceanBase 中存为 `VARCHAR(24)`。
4. **出口 Zod 分级校验（`parse.ts`）**：
   - 单行读取 `parseRepoRow` 走 **Fail-Fast**（失败抛 `DbRecordCorruptedError`；写后/删后/抢占返回路径须配合 `.pick()` 窄视图隔离无关历史脏字段）；
   - 列表批量读取 `parseRepoRows` 走单遍逐行 **Warn & Skip**（记录结构化告警并跳过坏行，避免整批二次重复解析；系统配置快照、引用保护与冷归档等权威读取须避免误走静默跳行）。
5. **消除 Mongo Change Streams（Redis Pub/Sub + Cron 兜底）**：
   - 删除 `watch.ts` 与 `volumnMongoWatch.ts`；`@fastgpt/dal/redis` 增加 `subscriber` 角色与 `SignalPubSubChannel`，写操作通过 `tx.afterCommit` 发布轻量信号，丢消息由周期 Cron 对账兜底。
6. **生产生效 vs OceanBase 预置能力解耦（三步演进）**：
   - **当前基线（Phase 0 — Mongo 生产 + OceanBase 底座与 Pilot 0 验通）**：Mongo 侧禁用 `autoIndex` + 独立无超时 DDL 连接后台只增补建 + 清零 `deprecated: true` 墓碑；OceanBase 侧建立极简 `mysql2 + Kysely` 运行时与 Pilot 0（`AppRegistration`），并在 CI 保持 SeekDB 真库回归门禁；
   - **Phase 1A（MongoDB 先行收口重构）**：逐域将 81 张存量业务表收敛至 **DB 无关领域契约 `repo.type.ts`（复用 `DbReadOptions`/`DbWriteOptions`）+ `mongo/{schema.ts,repo.ts}`（复用 `MongoRepositoryBase` 的 `findOffsetPage` / `findManyByInChunks` / `findAllByIdCursor` / `findKeysetPage` / `bulkUpsertChunked` 等高频原语）+ `XxxService` 构造函数注入**，删旧 `schema.ts` 并清退 `packages/service/common/mongo/`（过渡期历史直连判断统一走 `hasLegacyMongoSource()`）。此阶段 `defineRepoToken` 允许暂缺 `oceanbase`：在**未挂载伴生 `fallbackMongo` 的纯 OceanBase** 运行时下拒绝访问并 fail-closed 抛 `DbConfigurationError`；在**已挂载 `fallbackMongo` 的混合模式**下，Mongo-only 仓储自动路由至伴生 Mongo，编排层优先通过 `runInTransaction(fn, { repos: [XxxRepoToken] })` 自动推导单一方言（无 Token 上下文时再显式传 `{ dialect: 'mongo' }`）以防 `DbSession` 方言不匹配。`createContractBackends` 支持同时省略 `oceanBaseTables` 与 `oceanBaseDdls` 仅跑 Mongo 套件，仅对同时显式提供非空 `oceanBaseTables` 与 `oceanBaseDdls` 的仓储运行 SeekDB 套件，避免提前堆砌或误报错，同时保证 `AppRegistration` 与 `schema-drift-guard` 持续绿灯；
   - **Phase 1B（OceanBase 集中补齐）**：在 MongoDB 仓储全部收敛验证后，基于已定型的 DB 无关契约按 Wave 拓扑逐域补齐 `oceanbase/{table.ts,repo.ts}`、接入 `repo.ts` 与 `coreOceanBaseDdls`/`proOceanBaseDdls`、在 `repo.contract.test.ts` 同时传入非空 `oceanBaseTables` 与 `oceanBaseDdls` 跑通 SeekDB 双引擎等价验证，并将编排层显式 `{ dialect: 'mongo' }` 事务切回默认主方言事务（领域契约与上层业务零返工）；
   - **Phase 2（OceanBase 上生产前置阶段）**：补齐版本化 OceanBase DDL 迁移器（Redis 租约锁 + `_fg_migrations` 账本 + 向前兼容回滚）、OceanBase 读写分离/事务超时/慢查询观测，以及带过期时间表的后台分批 TTL 清理。

## 4. 测试体系与演进路线

- **L0 纯内存单测**：Service 构造函数注入 Fake Repo（零 DB）；OceanBase Repo 使用 `createMockOceanBaseKysely` 验证 SQL 与归一化边界；
- **L1/L2 契约测试**：`MongoMemoryReplSet` + 按需/Phase 1B 挂载真实 **SeekDB / OceanBase**（配置 `FASTGPT_TEST_OCEANBASE_URI` 自动运行，`FASTGPT_TEST_REQUIRED_OCEANBASE=1` 对同时显式声明非空 `oceanBaseTables` 与 `oceanBaseDdls` 的仓储与 DDL 守卫强门禁）。

### TODO 路线
- [x] **Phase 0（已合入 — 生产生效 + 测试态 OB 试点）**：极简 DAL 双引擎核心（`mongo` + `oceanbase`）、24-hex `EntityId`、去 Change Streams 切 Redis Pub/Sub、Mongo 异步只增同步与 18 条墓碑清理迁移、Pilot 0（`AppRegistration`）与双轨 `test-dal` CI。
- [ ] **Phase 1A（MongoDB 先行收口重构）**：按 Wave 0→8 将存量业务表迁入 `@fastgpt/dal/db/repos/`（Pro 10 表入 `pro/admin/src/dal/db/repos/`），先写齐 DB 无关 `repo.type.ts` + `mongo/` 实现 + `XxxService` 切口与 Mongo 契约/回归测试，逐域删除旧 `schema.ts` 并最终移除 `packages/service/common/mongo/`。
- [ ] **Phase 1B（OceanBase 仓储与 DDL 集中补齐）**：基于 Phase 1A 收敛后的领域契约逐域补齐 `oceanbase/{table.ts,repo.ts}`、按需补充 `OceanBaseRepositoryBase` 公共 Helper 并通过真实 SeekDB 双引擎契约测试（`PR 8.0-POC` 等难表提前验证）。
- [ ] **Phase 2（OceanBase 上生产独立 PR）**：补齐版本化 OceanBase 迁移器、读写分离/超时/观测、启动入口装配与 TTL 后台物理清理任务。
- [ ] **Phase 3**：挂载真实 OceanBase 4.3+ / SeekDB 与 MongoDB 副本集完成全量业务回归与并发压测验收。
