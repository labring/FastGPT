# DAL 设计规范

本文约束主仓和 Pro 的数据访问层及其调用方。纯重构须保持存量数据、索引、投影、查询顺序、事务边界、错误及返回值语义，旧缺陷另行修复。涉及 OceanBase 时按 [OceanBase 规范](./oceanbase.md) §0 核对改动范围与双引擎契约，按 §5 验证。

- 架构决策与演进路线见 [多数据库适配与领域仓储设计](../design/common/dal/multi-db-repository-architecture.md)、Redis/BullMQ 合同见 [Data Access Layer 设计](../design/common/dal/data-access-layer.md)；本文只写「必须怎么做」。
- `fastgpt/dal-db-kernel-redlines`、`fastgpt/dal-db-repo-redlines`、`fastgpt/dal-contract-purity` 与 `privateBoundary.mjs` 已强制的语法和导入红线不在此重复。
- 跨层通用约束（`tx` 透传、S3 事务一致性、投影与分页）见 [代码规范 · 数据库与持久化访问](./syntax.md#数据库与持久化访问)。

按改动查阅：[核心不变量](#0-核心不变量) · [分层](#1-分层与职责边界) · [契约](#2-仓储契约repotypets) · [Mongo 实现](#3-mongo-仓储实现) · [事务与并发](#4-事务并发与副作用) · [历史数据](#5-历史数据兼容) · [修复类 PR](#6-修复类-dal-pr) · [测试](#7-测试要求) · [速查清单](#8-评审速查清单)。

## PR 分工

主仓与 Pro 的普通 PR 优先实现 MongoDB、不改 OceanBase；首次接入与后续增量适配均由独立 OceanBase 适配流水线提交 PR。

### 普通 PR（MongoDB 优先）分类与留口红线

改动触及 `packages/dal/db/repos/**` 或 `pro/admin/src/dal/db/repos/**` 时，先按实际行为归类：

| 类型 | 改动特征 | 普通 PR 做法与硬红线 | 触发提醒 |
| --- | --- | --- | --- |
| **Type 0** 零结构变化 | 仅调用既有仓储方法，不改契约、Schema 或仓储行为 | 正常开发，无需适配 OceanBase | 否 |
| **Type 1** 新增仓储 / 视图 | 新增物理集合或 CQRS 只读视图 | 仅建 `repo.type.ts`、`mongo/*`、`repo.ts`（仅注册 `mongo`），禁建 `oceanbase/`。物理表登记 `coreMongoCollections`/`proMongoCollections`（开源同步 `packages/dal/package.json` `exports`；含 Mongo TTL 时仅 Type 1 新表可暂缓登记 OB TTL，Pro 新增带 TTL 的纯 Mongo 表须同步在 `pro/admin/test/dal/db/oceanbase-ttl.test.ts` 按 `proOceanBaseDdls` 过滤）；CQRS 视图登记 `CQRS_READ_VIEW_REPOS`（严禁进 `mongoCollections`）。**红线**：纯 OB 无 `fallbackMongo`，所有非事务读写与级联删除/注销入口必须用 `Token.supportsDialect(tx?.dialect ?? getDbRuntime().dialect)` 门控，且禁止与已切 OB 仓储混入同一 `tx` | 是 |
| **Type 2** 已有仓储加新方法 | 在已有双库仓储 `repo.type.ts` 新增方法 | 方法临时标为可选 `method?: (...)`，仅实现 `mongo/repo.ts`。调用方必须显式做能力探测（安全降级或 fail-closed 报错），严禁裸调在 OB 模式下崩溃 | 是 |
| **Type 3** 已有方法扩展字段/参数/语义/索引 | 向已有双库仓储 Schema 或必选方法增加可选字段、可选入参、读投影或非 TTL 索引 | 仅允许向后兼容扩展，并在 `repo.type.ts`（或共享 `_shared/*.ts`）对应字段/方法 JSDoc 写极简一行 `/** @ob-pending [方法.字段] <未适配项说明> */`（供 `pnpm db:ob:inspect -- --gaps` 检出，不写 PR 号/域名）。存量双库表 TTL 变更按下方专门流程处理。**安全红线**：**严禁用 Type 3 承载权限/身份判定、CAS 并发栅栏、计费/配额限流或必生效筛选/分页参数**——凡 OB 忽略会导致越权、扣费错算或并发覆盖的改动，必须升级为 Type 2 独立可选方法强制显式门控 | 是 |
| **Type 4** 契约删减 / 方法替换 | 删除旧方法或用新可选方法替换旧方法 | 需为 OB 保留过渡回退的旧方法在 `repo.type.ts` 降级为可选（Mongo 删实现、OB 暂留）；彻底删除的方法无需顺手改 OB，由 `pnpm db:ob:inspect -- --gaps` 检出 OB 死方法并在适配 PR 统一清理 | 是 |

- **测试写法红线**：双库仓储的新增/变更测试统一写在 `repo.contract.test.ts` 的 `describe.each(createContractBackends(...))` 中。未适配 OceanBase 时须使用显式 `describe.skipIf(backend.dialect !== 'mongo')` 或 `(backend.dialect === 'mongo' ? it : it.skip)`，**禁止**写 `if (ctx.dialect !== 'mongo') return;` 制造虚假通过，也禁止为双库仓储另建 `*.mongo.test.ts`。纯 Mongo 物理特性（BSON 脏形态、`ClientSession`、Mongo `explain`）独立成块。
- **收尾与 PR 提醒（AI / Agent / 人工）**：只要改动命中 **Type 1–4**，完成开发后必须在最终回复末尾输出简明「OceanBase 适配提醒」（列出涉及域、Type 1–4 未适配项、OB 当前运行期行为与建议优先级 `P0` 主链路/安全/计费、`P1` 新特性安全降级、`P2` 边缘能力），并在提交 PR 时于正文「明确不考虑（Out of Scope）」写明 `OceanBase 适配待办` 及建议打上 `needs-oceanbase-adapt` 标签以便合批排期（不逐 PR 自动建碎片 Issue）。`Type 0` 不提醒。无法在不碰 OB 前提下保持编译或已有功能可用时，先拆兼容前置步骤并说明合入顺序。

- **Type 3 声明**。每个待办使用域内唯一、稳定的英文键，如 `/** @ob-pending [list.includeOwner] 补齐所有者投影 */`。共享文件的键加域名前缀。重写说明时保留键，同键多处引用合并为一个待办。审核时按实际差异逐项核对标记和 PR 正文的 `OceanBase 适配待办`，缺项、键冲突或说明不符列为 `必须修复`，不以扫描无结果放行。仅改注释不能证明已适配。
- **存量双库表 TTL**。新增、变更或移除 TTL 时，先核对过期时间字段、保留期和清理范围。可拆分的兼容准备按各自方言单独提交，保持现行策略。若单改任一端都会破坏 1:1 校验，暂停该项并提交维护者明确裁决，写明两端生效顺序、存量数据影响和回滚边界。未经单独授权不得混改、跳过守卫或以待办标记豁免。未适配的新表沿用 Type 1。

### OceanBase 流水线 PR

运行 `pnpm --silent db:ob:inspect -- --gaps` 发现缺口并按业务域合批领单，按 [OceanBase 规范](./oceanbase.md) 补齐实现、收紧契约与清理过渡降级，双库验证通过后独立提 PR，不修改 MongoDB。例如给已有双库仓储增加游标分页，普通 PR 验证 MongoDB 结果与首页/续页执行计划，独立适配 PR 再对拍双库并验证 SeekDB 首页/续页执行计划。两者均须遵守 DAL 边界与批量操作规范。

## 0. 核心不变量

本文全部规则服务于以下五条不变量。新增或修复 DAL 代码时，先判断改动触及哪几条，再按对应章节落实；修复类 PR 描述与审查意见用编号归因。2026-12 合入的 35 个 DAL 修复均可归入其中，案例见 [DAL 修复复盘](../issue/dal-fix-retrospective-2026-12.md)。

| 编号 | 不变量 | 失守时的典型表现 | 展开 |
| --- | --- | --- | --- |
| I1 边界归一 | 数据只在跨越边界时转换一次：请求入参严、读出口宽、写入口严；库内过滤、计数与聚合按读出口的同一语义执行；外部调用结果区分成功、确定失败与未知 | 单条历史记录拖垮整页；计数有数但列表为空；缺失字段漏算金额；查单超时被当成未支付 | [§2](#2-仓储契约repotypets)、[§3.4–3.5](#34-读出口归一化)、[§5](#5-历史数据兼容) |
| I2 决策原子 | 「读 → 判断 → 写」落在同一个一致性单元：同一 `tx` 内读取、条件更新（CAS）或租约串行；决定不可逆动作的读取走主库 | 并发双倍兑换积分；主表与权限表负责人不一致；按从库结果删除付费团队数据 | [§4.1](#41-决策原子i2) |
| I3 事务体可重放 | `runInTransaction` 的回调可能重跑或整体回滚：回调内只读写已声明的仓储，不可重放的效果在提交后执行，异常原样上抛 | 冲突重试重复扣费或重复通知；回滚后缓存、内存集合、审计已被改变；多表半写 | [§4.2](#42-事务体可重放i3) |
| I4 存储语义显式 | 不依赖驱动与 ODM 的隐式行为：软删中间件、`strict` 剥离、强时效租约/验证码的过期校验、从库延迟、应用时钟与查询计划，都在代码和测试中显式声明；常规生命周期数据则优先复用数据库原生能力（如原生 TTL 索引）减少手动处理 | `$unset` 被静默丢弃；租约/验证码未用服务端时钟判过期；高频查询全表扫描 | [§3.3](#33-隐式查询中间件与软删除)、[§3.6–3.8](#36-复用基类原语保持有界)、[§5](#5-历史数据兼容) |
| I5 生命周期闭环 | 每类资源在创建、换主、删除、团队注销、迁移与纯 OceanBase 运行时都有归宿；身份比较使用规范化 `EntityId`；持久化树和图的遍历有界 | 团队注销残留新资源；纯 OceanBase 模式调用旧 Mongo 服务报错；大写 ID 绕过拦截；`parentId` 成环拖死查询 | [§4.3](#43-运行时与生命周期i5) |

## 1. 分层与职责边界

```text
@fastgpt/global      browser-safe：EntityId、业务枚举、业务 Zod Schema、OpenAPI DTO（不放表名/集合名）
      ^
@fastgpt/dal         纯服务端：运行时、事务、领域仓储（L0 types/errors/parse → L1 runtime/transaction
      ^              → L2 container/base/mongo 基础 → L3 mongo/{query,base} → L4 repos/，单向零环）
@fastgpt/service     XxxService（构造函数注入仓储）、编排层（开启事务、组合多个实例）
      ^
projects/app、pro/admin   API 鉴权、入参校验、出参组装
```

| 放进 DAL 仓储 | 留在 Service / 编排层 |
| --- | --- |
| 集合/表结构、索引、读归一化与写校验 | 权限、团队归属判定、业务规则与错误文案（`i18nT`） |
| 原子条件更新、幂等写、分页与游标、分片批处理 | 跨仓储协调、事务边界选择、补偿与重试策略 |
| 软删除过滤、TTL 过期过滤、租户过滤 | 外部 HTTP/SMTP/Webhook、S3 物理 I/O、模型调用、审计 |
| 唯一冲突分类、损坏行处理、服务端时钟 | 缓存失效、消息唤醒等提交后副作用的注册 |

- **公开面只有 `repo.ts` 与 `repo.type.ts`**：`mongo/`、`oceanbase/`、`_catalog/`、`_shared/` 为包内私有；业务与 API 代码不得引用驱动类型（`ObjectId`、`ClientSession`、`FilterQuery`）或裸 `MongoXxx` Model。
- **Service 注入仓储**：`XxxService` 通过构造函数对象注入仓储（默认 `injectRepo(XxxRepoToken)`），单测注入假仓储。不写 1:1 透传 Service 壳，调用方可直接注入 `RepoToken`。同域 `entity.ts` 与 `service.ts` 收口到一个 Service。公开写入口不得用可选 `auth?` 绕过鉴权。
- **仓储之间零引用**：同层仓储、实例 `service.ts` 互不 import；跨实例能力由上层以最小函数契约注入，共享集合名放 `packages/dal/db/repos/_catalog/mongoCollectionNames.ts`。
- **导入零副作用**：`defineMongoCollection`、`defineRepoToken` 与 `service.ts` 在模块加载期不得连库、注册全局 Model 或建索引。日志经最小 `Logger` 接口注入，DAL 不引入上层观测 SDK，不调用 `i18nT`。生产代码不得导入 `@fastgpt/dal/testing`。

## 2. 仓储契约（`repo.type.ts`）

契约描述「调用方能依赖什么」，必须与数据库无关，并能同时被 Mongo 与 OceanBase 实现满足。

- **签名统一**：ID 一律用 24 位小写 Hex `EntityId`；读选项复用 `DbReadOptions`（`{ tx?, useReadReplica? }`），写选项复用 `DbWriteOptions`（`{ tx? }`）；创建与更新使用 `{ data, tx }` 对象参数，写输入类型用 `z.input<typeof XxxWriteSchema>`。
- **读宽写严**：`Create*WriteSchema` / `Update*WriteSchema` 从 `@fastgpt/global` 的业务 Schema 派生，严格校验新写入；`*ReadSchema` 单独派生宽松 Schema，容忍历史缺省、`null` 与未知枚举（`optionalNullToUndefined`、`nullishToDefault`、`fallbackEnum`），持久化日期与二进制复用 `db/parse` 的 `PersistedDateSchema` / `PersistedBinarySchema`，不混用 HTTP 字符串日期 Schema。枚举从共享 Enum 派生，写入解析结果用 `z.output`。不得把写入约束直接复用为读取 Schema。
- **按消费面收窄返回值**：热路径、树遍历、审计回表与写后返回（`findOneAndUpdate`、`findOneAndDelete`、抢占 `claim*`）使用 `.pick()` 窄视图；调用方不消费文档时返回 `boolean` / `number`。窄视图避免无关历史脏字段在写入已提交后抛错，阻断后续清理。队列抢占遇损坏行返回 `{ status: 'corrupted', itemId, claimToken }` 以便隔离。
- **写清方法语义**：公开方法用 `/** ... */` 说明非法 ID 的处理（返回空 / `null` 还是抛错）、空结果、排序与分页边界、**是否包含已软删除记录**，以及是否必须在事务内调用。调用方据此判断「查不到」是否等于「已删除」。
- **只暴露有生产调用方的方法**：不新增仅测试使用的预测性方法（如 `countBy*`、`findById`），功能重叠的窄 Schema 收敛为一个。每个新增或修改语义的公开方法都要有契约测试（见[第 7 节](#7-测试要求)）。
- **同源视图同一宽容度**：多个仓储或窄视图读取同一集合时（如 `DatasetTrainingError` 与 `DatasetData` 共用 `dataset_datas`），同一字段的读归一化复用同一个宽松 Schema。只读摘要投影的计数路径与解析完整字段的列表路径宽容度不同时，会出现「计数有数、列表为空」。

## 3. Mongo 仓储实现

### 3.1 首行解析会话

所有仓储方法在**第一行**用局部变量取得会话选项，再做 ID 解析、空数组或非法 ID 早退，并把同一对象透传给后续查询与基类原语。

`this.readOpts(...)` / `this.txOpts(tx)` 会同步校验运行时未关闭、事务方言与数据源一致。放在 `this.oid(...)` 之后时，非法 ID 会先抛 `BSONError`，外方言事务也不会被 `DbConfigurationError` fail-closed 拒绝。

```typescript
// ❌ 不好的实践：先解析 ID，非法 ID + OceanBase 事务抛 BSONError；声明 DbReadOptions 却忽略 useReadReplica
async listDeletionBatch({ teamId, datasetId, tx }: { teamId: string; datasetId: string } & DbReadOptions) {
  const filter = { teamId: this.oid(teamId), datasetId: this.oid(datasetId) };
  return this.model.find(filter, PROJECTION, this.readOpts({ tx, forcePrimary: true })).lean();
}

// ✅ 好的实践：首行解析会话；入参只声明真实支持的选项；非法 ID 按契约早退
async listDeletionBatch({ teamId, datasetId, tx }: { teamId: string; datasetId: string } & DbWriteOptions) {
  const readOpts = this.readOpts({ tx, forcePrimary: true });
  const teamOid = this.tryOid(teamId);
  const datasetOid = this.tryOid(datasetId);
  if (!teamOid || !datasetOid) return [];
  ...
}
```

### 3.2 ID、租户与作用域

- ID 解析统一用基类 `tryOid` / `validUniqueOids` / `buildEntityScopeFilter`，非法 ID 的处理与契约声明一致，并逐个核对调用方：不得把旧逻辑的抛错改成返回 `[]`，让上层误判「记录已删除」或放行越权。
- 团队数据的读写过滤必须带 `teamId`；同时接收单复数作用域（如 `collectionId` + `collectionIds`）时取**交集**，交集为空直接短路，不得让后者静默覆盖前者。
- 聚合管道写入外部字符串一律包 `{ $literal: value }`，不透传不可信的 Mongo 操作符。

### 3.3 隐式查询中间件与软删除

部分集合在 Schema 上挂了查询中间件。例如 `DatasetCollectionMongoSchema.pre(['find', 'countDocuments', 'updateMany', 'deleteMany', ...])` 在未传 `includeDeleting: true` 且过滤条件不含 `deleteTime` 时，会自动追加 `deleteTime: null`。

- **新增查询前先读 Schema 中间件**：确认目标集合的 `pre` 钩子会对哪些操作注入什么条件；`aggregate`、`bulkWrite` 与原生 `collection.*` 不经过这些钩子，必须显式写过滤条件。
- **删除、清理、恢复与对账路径必须显式声明作用域**：要覆盖已标记删除的记录时，传 `includeDeleting: true` 或在过滤中显式写 `deleteTime` 条件；契约 JSDoc 写明是否包含软删记录。
- **下游放行条件与清理范围一致**：以「剩余数量为 0」放行后续破坏性步骤（如团队删除检查剩余知识库、技能）时，计数口径必须覆盖清理任务实际负责的全部记录，包括已标记删除的记录，避免主记录先删除、子记录残留后再也无法定位。
- **契约测试必须包含已软删样本**：清理类方法的测试同时写入活跃记录与已标记删除记录，断言两者都按预期处理。

### 3.4 读出口归一化

- 单行读取走 `parseRow`（Fail-Fast，损坏抛 `DbRecordCorruptedError`），列表走 `parseList`（逐行 Warn & Skip）。
- 系统配置快照、S3/向量引用保护、冷归档、「查无即标记已删除」的审计回表等权威读取，不得因无关脏字段被 `parseList` 静默丢行，必要时使用覆盖实际消费字段的窄 Schema 或显式报错。冷归档保留原始字段并区分 `null` 与缺省。
- 游标全扫的 `nextCursor` 取本批**实际扫描的最后一条原始文档**，不取过滤后的最后一条 DTO，避免整批坏行提前结束遍历。

### 3.5 服务端谓词与读归一化对称

Mongo 的过滤、计数、排序与原子更新在 `ReadSchema` 之前按原始 BSON 执行。读出口把缺省或 `null` 归一为默认值的字段，服务端谓词与聚合也必须按同一语义处理，否则会出现「列表显示为默认态，计数、抢占或汇总却漏掉」：

- 求和、比较使用 `$ifNull: ['$field', fallback]`，不用 `{ $ne: ['$field', null] }`（缺失字段在聚合表达式中与 `null` 判等结果不同）；
- 布尔默认值使用 `{ $in: [false, null] }` 或 `{ $ne: true }`；数组字段在 `$filter`、`$map`、`$size` 前用 `$isArray` 兜底为 `[]`，对可能为 `null` 的数组执行 `$pull` 前加 `{ $type: 'array' }` 守卫；
- 标量枚举过滤警惕 Mongo 数组展开：`{ field: { $in: [...] } }` 与查询谓词 `{ field: { $type: 'string' } }` 都会命中历史数组脏值（如 `['valid']`），凡需与 `ReadSchema` 标量语义保持严格一致的过滤（如白名单枚举聚合/筛选），应在 `$expr` 中使用标量 `{ $in: ['$field', [...]] }`（需判型时用聚合表达式 `{ $eq: [{ $type: '$field' }, 'string'] }`）；
- 迁移类 PR 只对旧逻辑本就按默认态处理的字段做对称，不得借此把精确相等查询扩写为 `{ $in: [value, null] }`。

### 3.6 复用基类原语，保持有界

- **公共原语单一收口，禁止平行造轮子**：跨多个仓储或跨主仓/`pro` 复用的底层能力（隐式写事务封装、列/文档双态解析、服务端时钟读取、模式转义、唯一冲突映射）必须沉淀到 `@fastgpt/dal` 对应方言基类（`MongoRepositoryBase` / `OceanBaseRepositoryBase`）；严禁在单个业务域或 `pro/admin/src/dal/` 内复制平行 `helpers.ts`，更不得覆写唯一冲突的 `constraint` / `table` 归因语义导致同一仓储内不同写方法行为分裂。
- 分片读写、分页与批量写入优先复用基类：`findManyByInChunks`、`deleteManyByInChunks`、`chunkBatch`、`insertChunked` / `insertChunkedCount`、`findOffsetPage`、`findKeysetPage`、`findAllByIdCursor`、`bulkUpsertChunked`、`upsertRow`、`deleteExpiredBatch`。基类和测试工具只抽象跨仓储复用或具备复杂事务、索引或并发状态机的原语，不新增单调用方薄壳。驱动兼容分支须有锁定版本源码或实库依据。
- 数据规模由用户决定的读写必须分批（游标或固定批大小），排序附带 `_id` 副键；多分支 `OR` / 复合 `IN` 批处理必须按**单条查询累计参数或总条目预算**切批，严禁仅按外层分支数切批导致乘积突破数据库占位符上限或租户内存上限；列表与回表显式投影，不拉取 `content`、`vectorData`、`fileContent` 等大字段。
- 大窗口报表优先下推聚合，禁止在进程内累积无界明细。按[批量操作选型](./design-principles.md#批量操作选型)分别核算单条查询、每批行数与最外层事务的总工作量，说明中断后由谁从何处接管。共用一个 `tx` 的多批操作仍计为一次事务。
- **TTL 回收与业务失效分开判定**。MongoDB 用原生 TTL 索引（`expireAfterSeconds`）异步回收，OceanBase 用[集中清理](./oceanbase.md#47-慎用-insert-ignorettl-语义与动态分段保护)。
  - 日志、统计桶等常规生命周期数据接受后台回收窗口（MongoDB 通常约 60 秒），禁止为对齐清理时点在 Mongo 侧额外过滤、重写聚合或回收占位。
  - 租约、验证码、短期幂等令牌等强时效数据在使用和抢占时必须按数据库时钟显式判定有效性（Mongo 用 `$$NOW` / `this.getServerTime()`）。不能等物理删除或使用应用进程时钟。
- 活跃事务内不得在同一会话上并发查询，需要两次读取时使用 `this.runMongoReadPair` 串行。
- 沿 `parentId`、`path` 等持久化引用遍历树或图时，按层迭代并记录已访问节点、设置深度上限；历史成环数据只能终止遍历，不得引发无限查询。

### 3.7 唯一冲突与批量写

- 唯一冲突通过 `this.withUniqueConflict(...)`、`isUniqueConflictOnFields`、`isPureBulkUniqueConflictOnFields` 分类，先精确比对结构化 `keyPattern`，缺失时仅按服务端前缀中的声明索引名匹配，证据不足则拒绝归类，禁止解析 `dup key: { ... }` 中的用户键值文本。无序批写须排除混入的写关注错误、Mongoose 校验错误（`mongoose.validationErrors` / `results`）和有界 `cause` 链内的非 11000 错误。
- 活跃事务内批量写使用 `ordered: true`；命中唯一键冲突后服务端已中止事务，不得继续用同一 `tx` 回查。`bulkUpsertChunked` 的目标业务键冲突转抛 `DbTransactionConflictError`，主键或其他唯一索引冲突仍为 `DbUniqueConflictError`。大批量直写无需 DTO 时用 `insertChunkedCount` 避免水合，需要 DTO 时用 `insertChunked` 并校验返回行。

### 3.8 Schema 与索引

- 新建或迁移的集合通过 `@fastgpt/dal/db/mongo/collection` 导出的 `defineMongoCollection({ name, datasource, schema, indexes })` 声明，传入原生 `Schema` 和显式 `indexes`。存量未迁移 Schema 用 `defineIndex`。集合名与数据源和历史物理集合逐字符一致，并登记 `packages/dal/db/repos/registry.ts`（Pro 登记 `proMongoCollections`）。
- 索引只写在 `indexes` 数组，新增索引命名 `fg_<table_short>_<purpose>[_vN]`（≤63 ASCII 字节）；存量无前缀索引冻结。禁止字段内联索引、`schema.index()` 和新增 `deprecated: true` 永久标记。
- Mongo 启动时仅异步补建索引，不自动删除。删除或变更索引属性分两版完成。N 版移除旧声明及查询依赖，N+1 版在 `projects/app/src/migration/tasks/<version>/<YYYYMMDD>_cleanup_mongo_indexes/` 添加统一清理迁移。
- 复用 `createMongoIndexCleanupMigration` 与 `dropManagedMongoIndexIfExists`，精确匹配名称、键和选项。遵守 `MONGO_DEPRECATE_INDEX`，确认 `requiredIndexes` 替代索引已就绪，兼容 DBA 已隐藏的旧索引，保留客户自建及来源不明的索引。见[多库仓储架构](../design/common/dal/multi-db-repository-architecture.md)和[索引同步设计](../design/common/mongo-index-sync-strategy.md)。
- 新增或改动查询条件、排序时，用真实 Mongo 的 `explain('executionStats')` 确认命中预期索引、无 `COLLSCAN` 与阻塞排序；小表例外须写明理由。

## 4. 事务、并发与副作用

事务由组合方开启：编排层或发起组合的 Service 通过 `runInTransaction(fn, { repos: [XxxRepoToken] })` 开启事务，并把 `tx` 逐层显式传给所有参与的读写；禁止 `AsyncLocalStorage` 隐式传播。外部已传入 `tx` 时直接复用，不嵌套开启。

### 4.1 决策原子（I2）

- **决定写入的读取必须在同一事务或原子条件内**：「先查状态再写」的判断（存在性、余额、所有者、路径、版本）要么在同一 `tx` 内读取，要么把预期状态写进更新过滤条件（compare-and-set），并以 `matchedCount` / 返回值判断是否抢占成功。不得在事务外读取后在事务内无条件写入；仓储不为资金、所有权、状态流转提供无条件覆写方法。
- **事务内的辅助校验同样透传 `tx`**：限额、注销状态、套餐、根节点等校验函数在事务内被调用时接收 `tx?: DbSession` 并用它读取，不走事务外连接或 Redis 缓存捷径；同一事务内需要多次读取时串行执行。
- **决定不可逆动作的读取走主库**：删除数据、关单退券、发放权益前的判断读取不得使用 `useReadReplica`，事务内读取不得绕开 `tx` 读从库。从库只服务展示、导出等可容忍滞后的读取。
- **父子拆表读取同一已提交版本**。支持联动更新（如改名同时换标签）时，优先用单条 `LEFT JOIN` 或能保证同一已提交快照的等价方案。仅当无联动更新语义时，才可在事务外先查父、命中再查子。无事务时禁止用 `Promise.all` / `runReadPair` 并行读父子表。并发创建不能读到缺子行的新父记录，并发更新不能读到旧名配新标签。
- **跨请求互斥使用租约锁**：同一团队或资源的并发结构性写入（组织树移动、退款与开票等）使用既有租约（如 `withTeamLock`、`with*Lease`），未持锁的入口在需要补建或修复时也必须获取同一把锁再复查；租约到期可自动释放，不使用需要人工清理的永久锁标记。

```typescript
// ❌ 不好的实践：事务外读余额，事务内无条件清零。两个并发请求都读到 15 元，各发一次积分，期间入账的余额也被清掉
const team = await teamRepo.findById({ id: teamId });
await runInTransaction(async (tx) => {
  await teamRepo.setBalanceById({ id: teamId, balance: 0, tx });
  await grantPoints({ teamId, points: toPoints(team.balance), tx });
});

// ✅ 好的实践：条件更新一次性领取并清零，返回值决定是否发放
await runInTransaction(async (tx) => {
  const claimed = await teamRepo.claimPositiveBalanceToZero({ id: teamId, tx });
  if (!claimed) return;
  await grantPoints({ teamId, points: toPoints(claimed), tx });
}, { repos: [TeamRepoToken, TeamSubscriptionRepoToken] });
```

### 4.2 事务体可重放（I3）

`runInTransaction` 会在写冲突时重跑回调，也可能在回调执行完后整体回滚。回调必须满足「执行多次或被丢弃，世界状态不变」：

- **只访问已声明的仓储（含动态裁剪防 TOCTOU 与反过渡封装）**：`{ repos }` 列表须覆盖回调内（含被调函数）实际注入的全部 `RepoToken`。`runInTransaction` 只根据 `repos` 推导事务方言（回调执行期不会校验实际访问的仓储是否全部列出）：同方言下漏声明可能静默通过，混合模式下则会选错事务方言、延迟到具体方法因方言不匹配或缺少实现报错。**低频/管理写路径优先静态声明完整 `{ repos }`，严禁自造泛化的动态扩容回滚重试封装向纯 Mongo/OB 注入额外预读与无关域扩散**；确需按事务外预读快照动态裁剪 `repos` 时，在事务内重读最新状态后一旦可能访问未声明仓储，必须在事务内校验并中止/重试，不得带着过期预读结果在事务中途撞方言错误；同事务涉及仓储全量适配 OceanBase 后须同步清理静态 `*_TX_REPOS` 与 `{ dialect: 'mongo' }`。审查与测试须沿回调及被调函数核对 Token 或直接断言 `options.repos`。
- **导出服务外传 `tx` 与自开事务行为等价**：接收可选 `tx?: DbSession` 的公开服务函数在调整事务边界或预读位置时，外传 `tx` 分支与自开事务分支写入的业务字段、版本标记与状态必须保持等价，不得仅在 `!tx` 分支加载依赖上下文（如版本快照、开关配置）导致外传 `tx` 调用方静默漏写字段。
- **不产生回调外可见的效果**：不修改闭包或模块级的内存状态（`Set`、`Map`、计数器、进度对象），不嵌套 `retryFn` 或自建重试，不执行 HTTP、SMTP、Webhook、模型调用与 S3 物理操作（租约保护区内同理，外部 I/O 在释放租约后执行）。需要随提交生效的效果（缓存失效、审计、入队、内存登记）挂入 `tx.afterCommit(...)`，或由回调返回结果、提交后在外层处理；S3 走 `s3_ttls`、向量删除走 `vector_tasks` Outbox。
- **外部 `tx` 下的异常原样上抛**：函数接收调用方传入的 `tx` 时，写入失败不得吞掉，也不得在事务外回查补救，由外层统一回滚与重试；只有函数自行开启事务时才能按批兜底。
- **同一业务变更的多表写入同属一个事务**：例如标签定义与引用它的集合字段，不得只在部分路由包事务；长流程按 [3.6](#36-复用基类原语保持有界) 分片提交时，每批自身完整且可重放。
- **结果未知不重放**：`runInTransaction` 只自动重跑确定已回滚的冲突；`DbTransactionOutcomeUnknownError` 必须原样上抛，不得吞掉或改判失败。分片提交的长流程按确定性主键或批次边界保证重放幂等，失败后从剩余数据继续，不重复处理已提交批次。
- **外部通知失败不改写已提交结果**：提交后的通知失败只记录与提示，错误日志复用 `getSafeHttpErrorLog` 等脱敏函数。

```typescript
// ❌ 不好的实践：回调内登记内存集合，冲突重跑或回滚后 Set 里留下未提交的 ID；
//    下游吞掉外部 tx 的异常并在事务外回查；回调访问了 UserAccountRepoToken 却未声明（以下为简化示意，仅演示所列两个仓储）
await runInTransaction(async (tx) => {
  const result = await bulkInsertFolders({ docs, tx }); // 示意函数；内部 catch 后返回部分成功
  result.successIds.forEach((id) => createdIdsInRound.add(id));
  await userAccountRepo.bind({ data, tx });
}, { repos: [DatasetCollectionRepoToken] });

// ✅ 好的实践：回调只做数据库读写并返回结果；外部 tx 下异常直接上抛；提交成功后再改内存状态
const { committedIds } = await runInTransaction(
  async (tx) => {
    const result = await bulkInsertFolders({ docs, tx }); // 示意函数；传入 tx 时失败即抛出
    await userAccountRepo.bind({ data, tx });
    return { committedIds: result.successIds };
  },
  { repos: [DatasetCollectionRepoToken, UserAccountRepoToken] }
);
committedIds.forEach((id) => createdIdsInRound.add(id));
```

### 4.3 运行时与生命周期（I5）

- **按运行时能力短路**：只存在于历史 Mongo 的仓储与服务（如 v1 标签集合）调用前用 `hasLegacyMongoSource()` 判断；纯 OceanBase 运行时直接返回空结果，不把外方言 `tx` 传进去。纯 OceanBase 模式不得从开发默认 `MONGO_URL` 隐式挂载 `fallbackMongo`。关停时宿主排空与资源释放分别设超时，生产环境断开主库及日志库连接。
- **新资源接入全生命周期**：新增资源集合时同步登记团队注销、资源删除与迁移清单；删除按有界批次软删加游标投递，团队注销的「剩余为 0」放行检查覆盖该资源（口径见 [3.3](#33-隐式查询中间件与软删除)）。
- **身份按规范化 `EntityId` 比较**：权限拦截、去重、`Map` key 与缓存键使用仓储返回的 `_id` 或经 `EntityIdStringSchema` 规范化的小写值，不使用原始入参。仓储会把大写 hex 归一为小写，Redis 键与字符串比较不会。

```typescript
// ❌ 不好的实践：用原始入参清缓存与判权限。管理员传入大写 teamId 时，写库命中但清错缓存键，越权判断也被绕过
await teamPlanRepo.create({ data: { teamId: body.teamId, ...plan }, tx });
tx.afterCommit(() => clearTeamPointsCache(body.teamId));
if (body.toTmbId === rootTmbId) throw new UserError(...);

// ✅ 好的实践：以仓储返回或规范化后的 ID 作为唯一身份
const team = await teamRepo.findById({ id: body.teamId, tx });
await teamPlanRepo.create({ data: { teamId: team._id, ...plan }, tx });
tx.afterCommit(() => clearTeamPointsCache(team._id));
if (EntityIdStringSchema.parse(body.toTmbId) === rootTmbId) throw new UserError(...);
```

## 5. 历史数据兼容

已发布版本写入的数据可能出现以下形态，DAL 读写路径必须显式处理，不得依赖「Schema 声明了类型」：

| 形态 | 读路径 | 写路径与聚合 |
| --- | --- | --- |
| 字段缺失 / 显式 `null` | `optionalNullToUndefined`、`nullishToDefault` 归一 | 谓词与汇总按 [3.5](#35-服务端谓词与读归一化对称) 对称处理 |
| `Decimal128` / `Long` 数值 | 归一为 `number`（含 `transformRaw` 等原始行路径） | 比较与 `$inc` 前确认类型，必要时用管道表达式 |
| 应为数组却是标量或单个对象 | 读出口兜底，单对象不得被当成空数组静默丢弃 | `$isArray` 兜底；可能含用户数据的单对象不得被 CAS 或部分更新静默覆盖，应拒绝写入或显式报错 |
| 字符串形式的 ObjectId / 缺少新增的判别字段 | 查询同时匹配两种存储形态 | 清理、迁移与列表使用同一匹配条件 |
| 未知枚举值 | `fallbackEnum` 降级 | 写路径保持 `strictEnum`，业务侧按 [Zod 枚举规范](./syntax.md#zod-枚举变更与历史兼容) fail-closed |
| 已从 Schema 移除的退役字段 | 不在 `ReadSchema` 声明，由默认 `z.object` 剔除 | Mongoose 默认 `strict` 会静默剥离对未声明字段的 `$unset` / `$set`；清理退役字段须传 `{ strict: false }` 或使用原生 `collection`，测试用原生驱动写入后断言字段已删除 |

修复某一形态时，同一字段的**全部对称入口**（仓储读、写、计数、聚合、清理、导出、4.x 迁移任务、Pro 调用方）必须一起对齐，不能只修报错的那一个方法。

## 6. 修复类 DAL PR

- **在归属层修根因**：按 [根因修复规范](./root-cause-fix.md) 写清不变量，在仓储或其 Schema 修正，不在上层补换算或特判。PR 描述标明违反的[核心不变量](#0-核心不变量)编号，并区分「DAL 迁移引入」与「迁移前已存在」；后者不得混入纯迁移 PR。
- **对称入口清单**：提交前用 `rg` 在 `packages/`、`projects/`（含 `projects/app/src/migration/`）、`pro/` 检索被修复的集合名、Schema、仓储方法与字段，在 PR 描述列出已核对的读、写、清理、聚合、迁移与 Pro 入口。
- **回归测试必须能检出回退**：用原生驱动（`collection.insertOne`）写入真实历史形态，经仓储或服务路径断言修复生效；撤回修复后该用例必须失败。驱动会自动转换的形态（如 `Long` 被读成 `number`）不能单独作为回归证据。
- **负例断言具体原因**：写入拒绝、校验失败断言具体 Zod `path` / `code` 或错误类型，不使用无参 `toThrow()`。
- **范围克制**：修复 PR 只修目标根因，不夹带需求外的业务逻辑或公开契约变更；纯架构迁移 PR 不得修复旧业务缺陷（另开 PR）。

## 7. 测试要求

- **契约测试**：每个仓储在 `packages/dal/test/db/repos/<domain>/repo.contract.test.ts`（Pro 在 `pro/admin/test/dal/db/repos/`）使用 `createContractBackends` 与真实 Mongo 副本集运行，新增或修改语义的公开方法至少覆盖：正常路径、空输入与非法 ID、历史脏形态、软删样本（如适用）、外方言事务被拒绝（`runPhase1AHybridVerification`）、新查询的 `explain` 索引命中，以及分片读写的 `CHUNK_SIZE + 1` 跨片样本。
- **断言限定在目标资源**：注册表、索引同步等全局断言按当前集合名过滤，测试库名使用 `buildWorkerIsolatedDatabaseName`，不硬编码全局条数。
- **Service 单测与混合模式测试隔离**：注入假仓储验证业务分支，不连接数据库；涉及事务提交顺序、`afterCommit` 与外部通知的断言，在通知桩内用独立读取确认数据已提交。使用 `createHybridOceanBaseMongoTestHarness`（无 `oceanBaseExecutorResolver`）测试 API/Service 预检或降级时，须 mock 无关上游鉴权/读服务（如 `assertAuthModels`），避免并行 PR 将权限域适配 OceanBase 后触发未注册执行器报错。
- **实库与守卫**。复用 `@fastgpt/dal/testing`，Mongo 查询用 `captureAndExplainMongoQuery` 或实际 Query 的 `explain('executionStats')`，聚合用真实 `model.aggregate(pipeline).explain('executionStats')`，用 `inspectMongoExplainResult` 检查。批写混合错误优先用真实驱动复现。静态纯净度交给 ESLint，注册完整性由动态发现的守卫验证，禁止另写正则扫源码或维护平行清单。
- **提交门禁**。变更文件 lint（`--max-warnings=0`）、`pnpm --filter @fastgpt/dal typecheck`、受影响应用 `typecheck`、`pnpm typecheck:test --diff <基线>`（确认被项目排除的测试亦已检查），运行 `packages/dal/test/db/` 下的 `package-exports.test.ts` 与 `schema-drift-guard.test.ts`。涉 Pro 加跑 `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1` 下的 Pro 守卫。命令见 [开发命令](./commands.md#测试)。

### 审查时复用验证证据

作者推前与 CI 的门禁不变。一审、二审仅可引用可追溯的 CI 或本轮独立一审回执中**完全等价**的 lint、类型检查、固定契约套件及结构守卫结果。

1. 核对主仓 HEAD、Pro 指针、有效基线（base、merge-base）及实际验证的合并内容、依赖、命令与参数、选中的文件或用例。实库项还要核对引擎版本、模式和相关配置（不记录连接凭据）。记录来源、实际通过与跳过数，静态检查记录选中范围和退出状态。CI 绿灯、作者自报、未选中或跳过均不能证明覆盖。
2. 仅复用已证实覆盖的部分。缺证据、换提交、基线或环境不等价时补跑相应项，写明原因。受环境限制时列明缺口，不能按通过处理。
3. 新输入的独立实库对拍、高风险并发交错、撤回修复的变异验证、执行计划及业务 QA 仍各自实测。同一轮相同场景的证据只记录一次，关联检查项可引用。

## 8. 评审速查清单

作者自查与 PR 审查对 DAL 改动逐条核对，违反任一条且无规范允许的例外即列 `必须修复`，并在意见中注明对应的不变量编号。

| # | 不变量 | 检查项 | 典型失败 |
| --- | --- | --- | --- |
| 1 | I1 / I2 | 仓储方法首行解析 `readOpts` / `txOpts`，入参只声明真实支持的选项 | 非法 ID 先抛 `BSONError`，外方言事务未被拒绝 |
| 2 | 全部 | 新增或修改语义的公开方法有契约测试，覆盖脏形态、非法 ID、外方言事务与 `explain` | 新增批量删除方法无契约测试 |
| 3 | I4 | 新查询已核对集合 `pre` 钩子，删除、清理、恢复路径显式声明是否包含软删记录 | 整库删除漏掉已标记删除的集合，团队删除被提前放行 |
| 4 | I5 | 下游「剩余为 0」放行条件与清理范围口径一致，新资源已接入团队注销与删除清单 | 主记录硬删后子记录、权限、图片残留；注销残留新资源 |
| 5 | I1 | 服务端谓词、汇总与读归一化对称，同源视图宽容度一致 | `$ne: null` 漏算缺失字段；计数有数、列表为空 |
| 6 | I1 / I4 | 历史形态在全部对称入口一致处理，单对象等非标结构不被静默覆盖，退役字段清理绕开 `strict` | 只修仓储读，迁移任务仍被阻断；CAS 覆盖手工索引；`$unset` 被剥离，注销后敏感字段残留 |
| 7 | I2 | 决定写入的读取在同一事务内（含辅助校验透传 `tx`）或写成条件更新，不可逆决策读主库，父子联动读同一快照，仅无联动时可无事务顺序读（§4.1），跨请求结构写使用租约 | 并发双倍兑换；并发移动产生环路；父子表并行读出空子集撕裂态；从库判断无付费套餐后删库 |
| 8 | I3 | 沿回调及被调函数核对 `repos` 完整覆盖（动态裁剪须防 TOCTOU 越界），导出函数外传 `tx` 与自开事务写语义等价，无内存状态修改、嵌套重试与外部 I/O，副作用走 `afterCommit` / Outbox，外部 `tx` 下异常原样上抛，日志脱敏 | 事务重试重复扣费或通知；事务外预读漏声明导致中途方言报错；外传 `tx` 静默漏写版本字段；日志泄露 Webhook |
| 9 | I4 | 有界分批（含单条多分支查询总参数预算）、公共原语单一收口不平行造轮子、显式投影、`_id` 副键、服务端时钟，树和图遍历有环保护 | 多 OR×IN 乘积触发租户 OOM；平行 `helpers.ts` 导致唯一冲突语义分裂；无界 `$in`、应用时钟判断过期、`parentId` 成环无限递归 |
| 10 | I5 | 旧 Mongo 专属服务按 `hasLegacyMongoSource()` 短路，身份比较与缓存键使用规范化 `EntityId` | 纯 OceanBase 拒绝事务；大写 ID 清错缓存或绕过权限拦截 |
| 11 | 全部 | 修复 PR 的回归测试能检出回退，负例断言具体原因 | 撤回修复后测试仍通过 |
