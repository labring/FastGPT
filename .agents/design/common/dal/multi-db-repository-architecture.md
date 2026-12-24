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
- **利用引擎原生能力**。两端实现同一 `repo.type.ts`，MongoDB 可用文档嵌套、`$dateToString` 和原生 TTL，OceanBase 可用 `JSON`、关系索引、`FOR UPDATE SKIP LOCKED` 和集中清理。物理回收和业务失效分开处理，见 [DAL §3.6](../../../code/dal.md#36-复用基类原语保持有界)。MongoDB 改动范围与最终结果的验收以 [OceanBase 规范 §0](../../../code/oceanbase.md#0-mongodb-改动范围与双引擎契约) 为准。
- **物理包硬隔离（与 Redis DAL 对称）**：
  - `@fastgpt/global`（browser-safe）：仅放 24 位 Hex `EntityId`、业务枚举与 OpenAPI DTO，不放物理表/集合名；
  - `@fastgpt/dal`（纯服务端，零 `@fastgpt-sdk/otel` 反向依赖）：收口持久化基础设施与领域仓储 `packages/dal/db/repos/<domain>/`（Pro 专属表落 `pro/admin/src/dal/db/repos/`），`packages/dal/package.json` 仅显式暴露目标域 `repo` 与 `repo.type`，并由 `privateBoundary.mjs`（Vitest + ESLint + AST 门禁）阻断 `mongo/*`、`oceanbase/*`、`_catalog/*`、`_shared/*`、业务层直连 `@fastgpt/dal/db/{mongo,oceanbase}/*` 以及生产代码导入 `@fastgpt/dal/testing/*`；单引擎 `contractPurity.mjs` 驱动根 ESLint 规则 `fastgpt/dal-contract-purity` 统一校验主仓与 Pro 全部 `repo.type.ts` 与 `_shared/*.ts` 的 DB 无关纯净度，Main/Pro 独立 `schema-drift-guard.test.ts` 基于 `@fastgpt/dal/testing/schemaGuard` 校验实库索引同步、OceanBase DDL 二次幂等与注册完整性；DAL 内部按 L0 `types/errors/parse` → L1 `runtime/transaction` → L2 `container/base/mongo/{collection,errors,session,runtime}` → L3 `mongo/{query,base}` → L4 `repos/` 严格单向零环分层；
  - **CQRS 只读视图**：禁止为旧集合新增部分仓储。跨集合只读查询（如 `datasetTrainingError`）独立落目录，不持有写契约与物理索引；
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
6. **双库维护**。存量业务仓储已完成双库接入，历史 `datasetCollectionTag` 仅用于兼容旧数据。普通开发和 OceanBase 适配按 [DAL 提交边界](../../../code/dal.md#pr-分工) 分开提交。仓储支持情况由主仓与 Pro 的注册及结构守卫核对。

## 4. 测试体系与演进路线

- **L0 纯内存单测**：Service 构造函数注入 Fake Repo（零 DB）；OceanBase Repo 使用 `createMockOceanBaseKysely` 验证 SQL 与归一化边界；
- **L1/L2 契约测试**：`MongoMemoryReplSet` + 适配时挂载真实 **SeekDB / OceanBase**（配置 `FASTGPT_TEST_OCEANBASE_URI` 自动运行，`FASTGPT_TEST_REQUIRED_OCEANBASE=1` 对同时显式声明非空 `oceanBaseTables` 与 `oceanBaseDdls` 的仓储与 DDL 守卫强门禁）。

### 纯 OceanBase 部署验收

- [ ] 核对 App、Pro 的启动依赖和历史 Mongo 旁路，验证未配置伴生 MongoDB 时的初始化、版本迁移、定时清理与业务读写。
- [ ] 在真实 OceanBase / SeekDB 与 MongoDB 副本集上完成业务回归和并发压测。
