# Mongo / OceanBase 双架构与 DAL 仓储迁移专项审查

本清单作为 [PR 审查](../SKILL.md) 的专项扩展，面向 FastGPT MongoDB + OceanBase（4.3+ / SeekDB，MySQL 兼容模式）双架构改造与存量 MongoDB 领域仓储迁移 PR，与[多库仓储架构设计](../../../../design/common/dal/multi-db-repository-architecture.md)、[Mongo 索引同步策略](../../../../design/common/mongo-index-sync-strategy.md)及[领域仓储重构 SOP](../../multi-db-repo-refactor/SKILL.md)保持一致。

## 触发条件与审查红线

PR 命中以下任意一项即必须执行本清单：

- 新增或修改 `packages/dal/db/**`、`pro/admin/src/dal/db/**`（含 `repos/<domain>/**`、`registry.ts`、DAL `package.json` 的 `./db/*` 导出或边界规则）。
- 将存量 `packages/service/**`、`projects/**` 或 `pro/admin/**` 的裸 `Mongo*` Model / 旧 `schema.ts` / `entity.ts` 迁入领域仓储（含 Phase 1A Mongo 先行收口与 Phase 1B OceanBase 补齐）。
- 修改双引擎运行时、`DB_DIALECT` / `logMode` 拓扑路由、`DbSession` / `mongoSessionRun` / `runInTransaction` 事务桥接、Mongo 索引同步/清理或 `EntityId` 持久化层。

**核心红线**：此类重构直面已发布现网 MongoDB 集群与滚动升级窗口，必须同时守住四条底线——**① Schema 与索引零漂移 ② 原有 MongoDB 功能零回归 ③ 测试环境完成修改前后真实集成对比验证 ④ 双引擎物理隔离与分期边界零越界**。L0 Mock 单测与纯静态阅读**不得**替代真库与测试环境集成验证。

---

## 一、Schema 定义与索引零漂移核对

基于 `git show $MERGE_BASE:<旧 schema.ts>` 与新版 `mongo/schema.ts`、`packages/dal/db/repos/registry.ts`（及 Pro 对应注册表）逐项静态比对，再在真库实测复核：

1. **物理集合名与数据源归属不变**
   - `defineMongoCollection({ name, datasource })` 的 `name` 必须与旧表在 MongoDB 中实际落库的 `collectionName` 逐字符一致。重点核对：旧 `getMongoModel(name, schema)` 若依赖 Mongoose 自动小写复数化，而 DAL `createMongoRuntimeDeps` 显式传入第三参数 `client.model(def.name, def.schema, def.name)` 禁止复数化——必须确认无集合名偏移。
   - `datasource`（`'main'` vs `'log'`）与旧 `getMongoModel` / `getMongoLogModel` 完全一致，不得把日志集合误归主库或反之。
2. **字段结构、BSON 类型与 Schema 选项不变**
   - 逐字段比对字段名、嵌套结构、BSON 存储类型（尤其 `Schema.Types.ObjectId` vs `String`、`Date` vs `String`/`Number`、`Buffer`、`Mixed`、`enum`、`default`、`required`）以及 Schema 选项（`versionKey`、`timestamps`、`strict`、`minimize` 等）。
   - **禁止暗改物理存储类型**（如 `ObjectId` 改存 `String`、或 `Date` 与 ISO 字符串混存导致查询/TTL 语义分裂）。若旧 `schema.ts` 含 `.pre()` / `.post()` / `.virtual()`，核对是否等价保留或在仓储边界无损承载。
   - 默认零字段变更；若确为并发/安全根因修复新增可选字段（如租约 `ownerToken`），必须显式声明并在读/写/更新路径完全兼容缺失该字段的历史记录与滚动升级期旧进程。
3. **存量索引四要素 100% 原位冻结**
   - 逐条核对旧 `schema.ts` 的全部现行索引均原样迁入 `defineMongoCollection({ indexes })`（及必要的 `resolveDynamicIndexes`），四个要素必须完全一致：
     1. `key` 字段集合、顺序与方向（`1` / `-1` / `'text'` 等）；
     2. 索引名：存量未带 `fg_` 前缀的索引**原位冻结、严禁改名**（防止大表重建重复索引或报冲突）；
     3. 完整 `options`：`unique`、`sparse`、`expireAfterSeconds`（TTL）、`partialFilterExpression`、`collation`、`weights`、`default_language`、`language_override`；
     4. 严禁字段级内联 `index` / `unique` / `sparse` / `text` / `expires`，严禁新增 `deprecated: true` 墓碑。
   - **禁止借重构擅自增删或修改存量索引**：修改既有索引选项会导致启动只增同步产生 `optionDriftWarnings` 或建索引冲突，必须走两版本 Expand-Contract 流程；若确因修复明确查询退化/缺失需要**新增**托管索引，必须同时满足：① PR 说明中显式论证依据与影响 ② 所有存量旧索引 100% 原位保留 ③ 新索引命名符合 `fg_<table_short>_<purpose>[_vN]`（≤63 ASCII 字节）且不与旧索引冲突 ④ 通过 `explain` 与真库同步验证；否则一律列 `必须修复`。
4. **注册表与守卫完整**
   - 新迁入的开源集合已注册进 `packages/dal/db/repos/registry.ts` 的 `coreMongoCollections`（Pro 专属集合已注册进 Pro 对应集合表），确保启动期 `syncDalMongoIndexesWithDdl` 不会漏建索引，且通过 `packages/dal/test/db/schema-drift-guard.test.ts`（含 Pro 时带 `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1`）。

---

## 二、确保不影响原有 MongoDB 任何功能（行为等价排查）

从旧 `getMongoModel` / 裸 `MongoXxx` 迁至 `MongoRepositoryBase` + `XxxService`，必须沿完整调用链逐项核查以下高发回归面：

1. **全量调用面闭环与 `pro` 同步**
   - 在 `packages/`、`projects/`、`pro/` 全仓检索被替换的旧 `MongoXxx`、`schema.ts`、`entity.ts` 与关联类型，确认所有生产入口（API / Worker / Cron / SDK / `pro`）均已迁移且无残留引用（历史 `migration/` 脚本如需独立保留须显式核对），删旧文件后无孤立死代码或重复契约定义。
   - 只要 `pro` 存在消费方或受契约/行为变化影响（如主动释放租约、字段/返回值变更），必须同步修改并更新 `pro` submodule 指针；同时评估滚动升级窗口内旧进程与新进程共写同一集合的互操作性。
2. **读写返回形态等价与出口 Zod 边界**
   - 旧 `getMongoModel` 通过全局 `find` post hook（`convertObjectIds`）将顶层 `ObjectId` 转为 `string`；DAL 仓储不经该 hook，全靠 `.lean()` + `parseRow` / `parseList`（`ReadSchema`）转换。核对返回对象的 `_id`、外键（`teamId`/`tmbId`/`appId` 等）、`Date`、`Buffer`、空数组、`0`/`false`/`''` 及 `null` vs `undefined` 与原调用方预期一致。
   - **宽出读契约防误伤存量数据**：`parseRepoRow` 走 Fail-Fast（抛 `DbRecordCorruptedError`），`parseRepoRows` 走 Warn & Skip（静默丢弃坏行）。严禁 `ReadSchema` 比历史存量数据更严（例如把历史可空/可缺省/旧枚举/非规范历史值标成严格必填），导致单查 500 或列表静默少数据；同时保持 `WriteSchema` 严格校验，不以宽出放宽新写入。
   - **查询过滤类型与 `ReadSchema` 归一化口径一致**：Mongo 查询条件（范围比较、排序、TTL、原子条件更新）在 `parseRow` / `parseList` **之前**由服务端按 BSON 类型执行。严禁只在 `ReadSchema` 用 `z.coerce.date()` 兜底字符串日期却在 Mongo 查询里只匹配 `BSON Date`，造成“按主键能读、按时间范围查不到或排序错乱”。
3. **事务、会话桥接与并发原语等价**
   - **区分普通 `ClientSession` 与活跃事务**：调用 `startSession()` 得到的普通会话不在事务内；仓储不得仅以 `session !== undefined` 走事务分支，必须按驱动 `session.inTransaction()` 判定，普通会话走原子操作并透传 `session`。
   - **严禁事务内 E11000 后复用已中止事务**：在 MongoDB 副本集活跃事务内，插入命中唯一键冲突（`11000`）会直接中止服务端事务；捕获后继续用同一 `tx` 回查会触发 `251 NoSuchTransaction`。事务内的复用/幂等逻辑必须在冲突前完成或交由事务外重试处理。
   - **新旧混跑事务贯通**：存量 `mongoSessionRun` 与新 `runInTransaction` 互调时，核对 `bridgeClientSessionToDbSession` / `bridgeDbSessionToClientSession` 正确绑定同一连接、逻辑 `datasource` 匹配且不破坏静默写入口的 `try/catch` 错误边界；事务提交后副作用（缓存失效、MQ 入队、Pub/Sub 唤醒）挂在 `tx.afterCommit` 并在冲突重试前清空；严禁重试或吞掉 `DbTransactionOutcomeUnknownError`。
   - **并发原子性、锁与更新管道安全**：限流计数、过期抢占、租约获取/释放、批量签发等操作不得退化为“先查后写”竞态；过期判断与新期限计算统一使用数据库服务端时钟（如 `$$NOW`）；主动释放租约必须原子校验本次持有凭据（`ownerToken`）；聚合更新管道中写入任意外部字符串必须使用 `$literal` 防止 `$` 字段引用注入；批量写入遇到单条冲突不得错误中断同批其他可处理项。
4. **查询性能、投影、排序与只读路由不退化**
   - 业务列表、检索与批量回表必须**显式指定字段投影**（禁止向 `find`/`findOne` 传 `undefined` 拉整行再靠 Zod 裁切，尤其严禁误拉 `content`/`vectorData`/`fileContent`/大二进制字段）。
   - 分页总数 `count` 与列表 `find` 使用同一组过滤条件；排序附带唯一副键（如 `_id`）防同值记录跨页重复或遗漏。
   - 核对核心查询的 `explain`（覆盖 classic 与 SBE plan）仍命中原有索引前缀，不因查询重写引入 `COLLSCAN` 或内存排序；核对原有 `readFromSecondary` / `useReadReplica` 语义未丢失，且活跃事务内强制走主库保证读己之写。
5. **错误契约、非法 ID 与日志双态拓扑不变**
   - 核对向上层暴露的业务错误、错误码、静默降级、返回值语义（如 `deletedCount`、upsert 返回值、`null` vs 抛错）与修改前完全一致；底层 `MongoServerError`、`CastError`、`DbConfigurationError` 不得意外穿透既有 API 契约。
   - 核对非法 ID 输入行为（如新仓储前置 `if (!isValidEntityId(id)) return null` vs 旧 Mongoose 抛 `CastError`）是否与调用方和既有测试预期一致。
   - 日志表（`datasource: 'log'`）在 `shared`（未配置或同主库 URI，复用主连接池）与 `separate`（独立 `MONGODB_LOG_URI`）双态下均路由正确、不重复建池、不与 `main` 混事务；`installDalMongoObservabilityMiddleware` 慢查询/Profiling 上报链路畅通。

---

## 三、测试环境集成验证（确保修改前后 MongoDB 功能不变）

双架构与 Mongo 仓储迁移 PR 必须在测试环境完成一轮**修改前基线 vs 修改后实现**的真实 MongoDB 集成验证，证明原有 MongoDB 功能未发生任何退化。

### 1. 隔离原则与验证基线

- **隔离测试库**：优先复用环境提供的专用隔离测试 MongoDB 副本集（如设置 `FASTGPT_TEST_MONGODB_URI`），无专用测试库时在允许环境下使用隔离临时副本集；**严禁向共享 dev 库写入未清理脏数据或修改共享集群索引**。涉及测试环境业务接口/页面联调时，沿用隔离测试账号与独立资源，并在验证后回收本轮资源（参考 [用例执行规范](../../fastgpt-integration-test-runner/SKILL.md)）。
- **明确对比基线**：以 `$MERGE_BASE`（修改前行为与既有 Mongo 文档/索引快照）为对照基线，以 PR 合入 `$BASE_SHA` 后的审查 worktree 为待测版本，列出本 PR 涉及集合的验证矩阵：**① 正常 CRUD 主流程 ② 存量/历史文档兼容样本（缺省可选字段、旧格式值）③ 事务/并发/冲突/回滚 ④ 异常与降级边界**。

### 2. 真实 MongoDB 副本集专项验证

在审查 worktree 内连接真实 MongoDB 副本集执行：

1. **自动化契约、边界与回归测试**：
   - 运行目标域 `repo.contract.test.ts`、`packages/dal/test/db/package-exports.test.ts`、`packages/dal/test/db/schema-drift-guard.test.ts`、目标 `service.unit.test.ts` 以及所有受影响业务/API（含 `pro` 相关）回归测试。
   - 若新增测试以 `{} as ClientSession` 等假对象替代真实会话/事务，视为无效测试覆盖，须列 `必须修复` 并用真实副本集会话补充复核。
2. **旧库就地升级与索引实测比对**：
   - 在隔离测试库中先按旧版 Schema（`$MERGE_BASE`）建立集合与索引并写入代表性存量文档（含缺省字段/老格式样本）；
   - 再以新版 DAL 集合执行 `syncMongoCollectionIndexes` 与 `inspectMongoIndexes`，抓取同步前后 `listIndexes()` 快照逐项对比：**零错误、零 `optionDriftWarnings`、零 `missingIndexes`、旧索引名/key/options 100% 未变更、未创建非预期重复索引、未删除任何已有索引**。
3. **执行计划与真实并发核验**：
   - 对本 PR 迁移仓储的核心读写/分页/抢占查询在真实 MongoDB 上执行 `explain`（按仓储实际查询与排序条件，而非测试里另写的简化查询），确认命中目标索引；
   - 涉及事务、唯一键、锁或限流时，在真实副本集上实测普通 `ClientSession`、活跃事务提交/回滚与并发竞争，复核无 `251 NoSuchTransaction` 或并发误判。

### 3. 测试环境业务链路前后对照验证

在具备真实 MongoDB、Redis 及必要依赖服务的测试环境中（涉及 `pro` 时加载对应提交的 `pro`），针对迁移集合对应的**真实业务入口**（API 路由 / Worker / Cron / UI，优先复用 `.agents/test/` 已有集成用例，无现成用例则针对受影响入口构造隔离验证脚本或场景）执行一轮集成回归：

1. **功能前后一致性**：在相同输入与存量数据前置下，对比修改前基线与修改后的响应码、响应体业务字段、状态流转与持久化副作用完全一致；
2. **落库文档与双向滚动兼容**：
   - **旧写新读**：以旧版格式写入的文档，经新版接口/服务读取、更新、删除全部正常；
   - **新写旧读**：抽检新版业务入口写入 MongoDB 的真实文档（脱敏核对字段名、嵌套结构、BSON 类型如 `ObjectId`/`Date`/`Buffer`），确认与旧 Schema 定义兼容、滚动升级期旧版本进程可无损读取；
3. **启动与日志检查**：核对服务启动/首次访问迁移集合时 `configureDalRuntime`、`connectMongo` 与后台 DDL 索引同步无报错、无 `OverwriteModelError` 或慢查询异常；验证结束后清理本轮隔离数据。

### 4. 环境受限与验证证据口径

- **绝不造假或降级冒充**：若审查当前宿主机缺少可用测试 MongoDB 副本集或测试业务运行环境，导致第 2 步真库对比或第 3 步测试环境业务链路无法实际执行，**严禁**以 L0 Mock 单测或代码静态推演冒充“集成验证通过”。
- **如实阻断或挂起**：必须在审查报告「验证与缺口」中逐项写明已执行项、未执行项与环境限制；只要核心持久化链路（集合落库、索引同步、事务/并发、主流程接口）缺少真实 MongoDB / 测试环境验证证据，按影响定级为 `blocked`（缺核心验证证据）或在非阻塞场景单列 `讨论项` 明确要求合入前补齐测试环境实测。

---

## 四、双架构与 DAL 工程规范额外检查

除上述三项核心要求外，双架构迁移 PR 必须同时通过以下工程红线检查：

1. **物理包硬隔离与单向依赖**
   - `@fastgpt/global` 仅放 24-hex `EntityId`、业务枚举与 OpenAPI DTO，严禁声明物理集合/表名或引入 `mongoose`/`kysely`/`mysql2`。
   - `packages/dal/package.json` 仅暴露目标域的 `./db/repos/<domain>/repo` 与 `repo.type`，`./db/repos/*/mongo/*` 与 `./db/repos/*/oceanbase/*` 保持 `null`；确认无绕过 `packages/dal/privateBoundary.mjs` / ESLint / Vitest 边界导入私有实现；Pro 专属表落 `pro/admin/src/dal/db/repos/<domain>/`，开源 `@fastgpt/dal` 严禁反向依赖 `pro`。
   - `@fastgpt/service` 封装为 `XxxService` 类 + 构造函数对象注入（默认 `injectRepo(Token)`），除过渡兼容桥接层外严禁引入驱动类型；禁止保留过渡 re-export 壳或维护两份等价 Zod Schema。
   - 运行 `pnpm --filter @fastgpt/dal typecheck` 及受影响上层（如 `@fastgpt/app`）`typecheck`，拦截 Composite 声明泄露传递依赖类型（`TS2883` / `TS7056`）。
2. **零模块加载副作用**
   - `defineMongoCollection`、`defineRepoToken` 与新 `service.ts` 在模块导入期不得触发数据库连接、注册全局 Model 或执行建索引命令；Model 必须由 `MongoRepositoryBase` 在构造期按当前 `DbRuntime` 幂等绑定（防 HMR `OverwriteModelError` 与测试间连接泄漏）。
3. **Phase 1A（Mongo 先行收口）专项核对**
   - `repo.type.ts` 必须 100% 数据库无关：统一使用 24-hex `EntityId` 与显式 `tx?: DbSession`（严禁 `AsyncLocalStorage` 隐式传事务），禁止泄漏 `ObjectId`、`ClientSession`、`FilterQuery`、Mongo 操作符或空格投影字符串，不自研通用 Mongo Query → SQL 翻译器。
   - `defineRepoToken({ mongo })` 在**未挂载伴生 `fallbackMongo` 的纯 OceanBase 运行时**下必须 fail-closed 抛 `DbConfigurationError`，并由契约测试覆盖。
   - 若迁移域存在事务写路径，在**混合模式（主 OceanBase + 伴生 `fallbackMongo`）**下，仅操作 Mongo-only 仓储的事务编排须显式使用 `runInTransaction(fn, { dialect: 'mongo' })`，避免传入 OceanBase `DbSession` 触发方言不匹配，并有相应测试覆盖。
   - `repo.contract.test.ts` 调用 `createContractBackends` 时同时省略 `oceanBaseTables` 与 `oceanBaseDdls`。
4. **Phase 1B（OceanBase 补齐）专项核对**
   - **建模合规**：遵循四信号拆表法则（仅因 `WHERE/ORDER BY` 反查、高频局部更新/CAS、数组无上限增长、跨行 `SUM/COUNT` 拆列或子表，其余直接存 OceanBase 原生 `JSON`），禁止按嵌套深度机械拆表。
   - **DDL 规范**：统一 `CREATE TABLE IF NOT EXISTS ... DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`；主键 `VARCHAR(24)` 存 24 位小写 Hex `EntityId`；进入唯一索引的可空/软删除列使用哨兵值（`''` / `0`）规避 `NULL != NULL`；托管索引命名 `fg_<table_short>_<purpose>[_vN]`（≤63 ASCII 字节）；已注册进 `coreOceanBaseDdls` / `proOceanBaseDdls`。
   - **双引擎语义等价**：对齐大小写敏感（`utf8mb4_bin`）、`null` 归一 `undefined`（`optionalNullToUndefined`）、毫秒时间精度（`DATETIME(3)`）、`EntityId` 小写归一化；TTL 集合在 OceanBase 读/抢占路径必须内联过期时间条件过滤（不依赖后台清理时效）；使用标准索引排序，不写破坏索引的 `CASE WHEN` 排序体操；严禁业务仓储与 `VectorController` 共享连接池或事务。
   - **收尾与双引擎实测**：补齐 `oceanbase/` 后，将编排层 Phase 1A 临时的 `{ dialect: 'mongo' }` 切回默认主方言事务；`repo.contract.test.ts` 同时传入非空 `oceanBaseTables` 与 `oceanBaseDdls`，配置 `FASTGPT_TEST_OCEANBASE_URI` 时实跑 SeekDB / OceanBase 双引擎契约测试与 DDL 幂等守卫。
5. **范围外与架构禁区**
   - 严禁将范围外对象纳入主仓多库改造（`dataset_image` GridFS 历史遗留走只读空降级、`projects/marketplace/**` 独立范围外）。
   - 严禁新增 Mongo Change Streams；变更通知统一走 Redis `SignalPubSubChannel`（事务 `afterCommit` 发布）+ 周期任务兜底。
   - 严禁借 DAL 重构夹带未在 PR 说明中声明的业务行为修改、无关依赖升级或大范围格式化。

---

## 五、定级映射与报告补充

按主 skill 三档结论与 `blocked` 规则定级，并在审查报告的「变更与验证摘要 → 验证与缺口」中显式列出 **Schema/索引逐项核对结果** 与 **测试环境前后集成验证证据（测试库版本、前后对照项、落库核对或未执行缺口）**：

| 发现情形 | 默认定级 |
| --- | --- |
| 物理集合名/数据源/BSON 存储类型漂移；未声明或改变存量索引定义/选项/改名/内联索引/`deprecated: true` 墓碑；漏注册 `coreMongoCollections` | `必须修复`（兼容 / 规范） |
| 任一原 MongoDB 业务功能回归（含 `pro` 漏迁/未同步指针、历史数据读取失败/静默丢失、普通 session 与事务混淆、事务内 E11000 后复用 `tx`、缺失投影/副键导致翻页错乱或 `COLLSCAN`、锁/时钟/注入缺陷） | `必须修复`（BUG / 兼容） |
| 违反 DAL 物理包隔离、泄露驱动类型到 `repo.type.ts`/`service.ts`、模块导入期连库/建索引副作用、未按分期处理纯 OB fail-closed 或混合事务方言、Phase 1B DDL/语义违背规范、夹带未声明业务变更 | `必须修复`（方案 / 规范 / 收敛） |
| 审查环境缺失真实 MongoDB 副本集或测试环境，导致无法核验旧库升级索引同步或核心链路修改前后功能一致性 | `blocked`（缺核心验证证据；仅次要外围链路无法联调时可入 `讨论项` 注明合入前补测） |
| 经维护者明确声明的合理边界取舍、次要测试 helper 复用建议、无行为影响的命名/文案微调 | `讨论项` 或 `非阻塞建议` |
