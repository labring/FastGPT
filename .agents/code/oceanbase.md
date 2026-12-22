# OceanBase 接入编码与架构规范

本文面向编写或修改 **OceanBase（4.3+ / SeekDB，MySQL 兼容模式，`mysql2` + `Kysely`）** 领域仓储的研发，与 [DAL 设计规范](./dal.md)（核心五不变量与 Mongo 实现）互补，并与 [OceanBase 接入专项审查](../skills/system/pr-review/references/oceanbase-adaptation-review.md) 及 [OceanBase 对抗性验收用例库](../skills/system/pr-review/references/oceanbase-verify-cases.md) 保持单一事实源一致。

- 架构背景与边界见 [多数据库适配与领域仓储设计](../design/common/dal/multi-db-repository-architecture.md)；
- 静态包边界与契约纯净度由 `fastgpt/dal-contract-purity`、`packages/dal/privateBoundary.mjs` 与 `schema-drift-guard.test.ts` 机械守卫，本文不重复罗列其已拦截项；
- **非 DAL 任务过渡期放宽**：全量 OceanBase 改造收口前，普通业务 PR 新增集合或只读视图不强制同步实现 OceanBase（`inspectOceanBaseCoverage` 默认 `requireNewReposOceanBase = false`），待全量改造完成后统一切回 `true` 集中补齐；一旦 PR 主动新增/修改 `oceanbase/` 或涉及已适配 OceanBase 的存量仓储，本规范与五位一体守卫仍全量生效。

---

## 1. 目录与架构整洁铁律（防发散红线）

Phase 1B 并行接入几十个领域仓储，**架构一致性优先于局部个人风格**。每个 OceanBase PR 必须遵守以下 5 条硬约束：

1. **标准双文件目录，严禁新建平行 `helpers.ts` / `utils.ts`**
   - 每个物理表仓储域的 `oceanbase/` 目录**只允许包含 `table.ts` 与 `repo.ts`**（CQRS 只读视图只允许包含 `repo.ts`）：
     ```text
     packages/dal/db/repos/<domain>/oceanbase/      # 或 pro/admin/src/dal/db/repos/<domain>/oceanbase/
     ├── table.ts   # 行类型、表名常量、纯静态字面量 DDL 字符串（零运行期副作用）
     └── repo.ts    # 继承 OceanBaseRepositoryBase，实现 ../repo.type.ts 全部公开方法
     ```
   - **严禁**在单个业务域 `oceanbase/` 目录或 `pro/admin/src/dal/db/oceanbase/` 下新建 `helpers.ts`、`utils.ts`、`queryBuilder.ts` 或另起篡改 `constraint` / `table` 归因语义的平行 `with*UniqueConflict` 包装。
   - 跨 2 个及以上仓储（或跨主仓与 `pro/`）复用的 OceanBase 原语，一律沉淀至 `packages/dal/db/oceanbase/base.ts`，由 `pro/admin/src/dal/` 直接导入复用。
2. **反过度抽象，对齐已合入标杆**
   - 严禁在单个 PR 内自研通用「Mongo Filter → SQL 翻译器」、动态字段映射 DSL、装饰器或额外的中间抽象基类。
   - 优先平铺直白的 Kysely 查询，显式维护 `SELECT_COLUMNS` 常量与私有 `mapRow` 映射；新建仓储前先对照已合入标杆 `packages/dal/db/repos/openApi/oceanbase/` 与 `openApiTag/oceanbase/` 保持结构、命名与错误处理风格统一。
3. **单 PR 改动面严格收敛与 MongoDB 零改动红线**
   - OceanBase 适配 PR 的改动面限定为：目标域 `oceanbase/{table.ts,repo.ts}`、`repo.ts` 双引擎挂载、`registry.ts` 与版本化 `migrations/registry.ts` 登记、目标域 `repo.contract.test.ts` 启用 SeekDB 后端、从 `PENDING_OCEANBASE_REPOS` 移除该域，以及同事务全量适配后的 `{ dialect: 'mongo' }` 方言收尾。
   - **严禁因为 OceanBase 去修改 MongoDB，而是通过统一的接口协议进行业务编排（硬红线）**：OceanBase DAL 改造属于存储引擎适配，**必须以既有 MongoDB 冻结索引与生产行为为基准，通过 `repo.type.ts` 统一业务接口协议完成双引擎编排**，**严禁**为规避 OceanBase 事务/批量/索引限制或为追求双引擎实现细节对拍（如追加同毫秒 `_id` 副键排序、补内联 TTL 过滤、改写 IANA 时区分片或大面积重写分页/游标/`bulkWrite`/聚合管道）反过来改动 MongoDB——包括禁止新建 MongoDB 集合（`mongoCollectionNames.ts` / 新 `mongo/schema.ts`）、禁止修改既有 `**/mongo/schema.ts` 的字段结构或索引声明、禁止无充分依据改动既有 `**/mongo/repo.ts` 行为。遇到 OceanBase 侧约束须在 OceanBase 仓储、DDL/索引或上层统一接口编排层解决；双引擎契约测试仅断言业务协议本身（如同毫秒平局顺序、OB 侧内联 TTL 隐藏等引擎内部实现差异不得反向倒逼 Mongo 改造）。确属存量 Mongo 线上缺陷或独立业务需求时，须拆分独立非 OB PR 或先获维护者明确批准，严禁在 OB PR 中静默夹带。
   - 严禁在 OB 适配 PR 中顺带改造无关业务逻辑或放宽/收紧未涉及的 `repo.type.ts` 契约。
4. **方法与契约 1:1 对称，零预测性方法**
   - `oceanbase/repo.ts` 实现 `repo.type.ts` 声明的全部公开方法，入参默认值、返回 DTO 字段集合、`null`/`undefined` 形态、非法 ID 早退、排序/分页边界与唯一冲突类型必须与同域 `mongo/repo.ts` 100% 一致；严禁为 SQL 方便新增无生产调用方的预测性方法。
5. **多轮修复防发散与减法重构铁律（严禁叠补丁）**
   - PR 经历 **≥ 2 轮** review 修复后，严禁按单条评论「只增不减」地往上叠补丁——推送前必须对照全量 `MERGE_BASE..HEAD` 做减法自检，确保整体实现仍像「第一天按最终方案一次写成」一样简洁直白：
     - **源头替换优于 N 处外挂**：能通过修改初始 DDL 列类型（如直接改 `VARBINARY(N)` 一步消除 `PAD SPACE` 与转义）或静态声明 `{ repos }` 解决的，严禁保留脆弱列类型/动态裁剪后再在 10 处查询外挂双谓词或跨文件重试包装；
     - **严禁新旧双路径与多套 helper 并存**：升级绑定/解析/事务写法后必须彻底替换并删净旧实现，严禁留着旧 `.where('col', '=', v)` 再叠加一层 `sqlOceanBaseBinary`、按 `chunks.length > 1` 分叉新旧逻辑，或在域内/`base.ts` 同时保留多套等价字符串/JSON/冲突包装；
     - **同步清理前轮残骸**：回退或收窄前轮过渡方案（如过渡封装、多余钩子、布尔标志位）时，同步删净死分支、未消费参数及仅服务废弃方案的冗余测试。

---

## 2. 共享基类原语唯一入口（禁止自造轮子）

编码前先查 `packages/dal/db/oceanbase/base.ts`，下表原语**必须直接复用**，不得在域内重写等价函数：

| 能力分类 | 唯一基类/模块原语（`packages/dal/db/oceanbase/base.ts`） | 典型误区（禁止） |
| --- | --- | --- |
| 执行器与会话校验 | `this.readDb({ tx, useReadReplica })` / `this.db(tx)` / `getOceanBaseExecutor(...)` | 延迟到 ID 校验或空数组早退之后才调 `readDb`/`db` |
| 隐式/显式写事务 | `const writeTx = this.prepareWriteTx(tx)` + `writeTx.executor` / `writeTx.run(fn)`（回调接收 `(exec, activeTx)` 透传子表） | 在 `pro/` 或单域另写 `runWithOceanBaseTx` 且漏透传 `activeTx`，或外传独立 `executor` 绕过 `this.db(tx)` |
| 字节绑定与 `NO-PAD` 等值 | `sqlOceanBaseUtf8Bin(v)` / `sqlOceanBaseBinary(v)` | 用 `CAST(${str} AS BINARY)` 绑定明文 JS 字符串（`NO_BACKSLASH_ESCAPES` 下翻倍 `\`），或在同一谓词混用明文 `=` 与 `Buffer` 绑定 |
| 非反斜杠 `LIKE` 与大小写不敏感匹配 | `escapeOceanBaseLikePattern(v)` / `sqlLikeWithEscape(col, pattern)` / `sqlCaseInsensitiveContains(col, keyword)` | 裸 `LIKE`、反斜杠 `ESCAPE`、在域仓储手写 `sql\`... LIKE ...\``，或跨 PR 重复粘贴 300+ 行 Unicode 折叠表 |
| 数据库服务端时钟与 UTC 解析 | `this.getServerTime(tx)` / `queryOceanBaseServerTime(db)` / `parseOceanBaseUtcDate(raw)` | 用 `new Date()` 做跨节点租约/TTL 判定，或在域内重复手写 `SELECT UTC_TIMESTAMP(3)` |
| UTF-8 序与参数预算分批 | `compareOceanBaseUtf8(a, b)` / `chunkOceanBaseByParamBudget({ items, estimateParams })` | 跨分片归并用 JS `<`/`>` 排序或仅按外层分支数切批导致参数爆炸 |
| ID 规范化 | `this.tryNormalizeId(id)` / `this.normalizeId(id)` / `this.normalizeIds(ids)` | 手写正则或未转小写直接拼 SQL |
| 列双态/安全解码 | `parseOceanBaseJsonColumn(raw)` / `parseOceanBaseIntegerColumn(raw)` / `parseOceanBaseTinyIntBoolean(raw)` | 各域重复手写解析；对超 `Number.MAX_SAFE_INTEGER` 的 `BIGINT` 盲用 `Number(...)` 静默丢精度；将 `undefined` 强转 `null` |
| 唯一冲突归因 | `this.withUniqueConflict(fn, { table, constraint })` / `this.isUniqueConflictOnKey(...)` / `extractOceanBaseDuplicateKeyName(err)` | 另写 `withXxxUniqueConflict` 或加 `resolveConstraint` 钩子抹除驱动物理索引证据，或解析用户键值文本 |
| 分片与批量写 | `this.chunkBatch(items, size)` / `this.insertChunked(...)` / `this.upsertRow(...)` | 无分片直接把无界数组塞入单条 `VALUES` 或 `IN`，或先构造行数组掩盖首行 `this.db(tx)` 外方言报错 |
| 悲观行锁与队列抢占 | `this.selectForUpdate(...)` / `this.claimOneWithSkipLocked(...)` | 直接 `SELECT ... LIMIT 1 FOR UPDATE SKIP LOCKED`（触发 OB LIMIT 下推空读） |
| 权限位掩码 | `sqlBitmaskHasAll` / `sqlBitmaskHasAny` / `sqlBitmaskHasNone` / `sqlBitmaskOr` / `sqlBitmaskClear` | 各域手写原始位运算 SQL 漏 `UNSIGNED` 转换 |

**原语扩展与准入红线**：
1. **先同步 `upstream/main` 查重**：新增任何 `base.ts` 导出前，先对照最新 `upstream/main:packages/dal/db/oceanbase/base.ts`（非滞后的 `MERGE_BASE`）检索同类原语，严禁重复引入等价实现。
2. **Fail-Closed 入参校验**：所有通用原语须校验数值边界（如 `batchSize`/`chunkSize` 须为正有限整数 `Number.isInteger`，超界抛 `RangeError`；`BIGINT` 转整数校验 `Number.isSafeInteger`，超界原样交由 Zod 报错）。
3. **空值透传一致**：列解码原语统一透传 `undefined -> undefined`、`null -> null`（不得把 `undefined` 强转 `null` 破坏 `optional()` Schema）。
4. **保留驱动证据**：禁止向 `OceanBaseRepositoryBase` 新增可覆写/清空 `DbUniqueConflictError.constraint` 的通用钩子（如 `resolveConstraint`）；确需为特定生产分支转义业务约束名时，仅在调用方用 `this.isUniqueConflictOnKey` 精确映射该键，其余冲突原样保留物理索引名。

---

## 3. 表结构与 DDL 编写规范（`oceanbase/table.ts`）

1. **四信号拆表法则**：仅当字段需进 `WHERE`/`ORDER BY`/`JOIN`、需高频局部原子更新/CAS、数组随运行无上限增长，或需跨行聚合统计时才提炼为独立列/ER 子表；其余静态配置与嵌套元信息一律使用 OceanBase 原生 `JSON` 列，严禁按 JSON 层数机械拆表。
2. **字符集、主键与列宽红线**：
   - 每张表强制以 `DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;` 结尾，严禁使用 `_ci` 排序规则。
   - 实体主表及带独立 `_id` 的子表主键统一 `\`_id\` VARCHAR(24) NOT NULL`（严禁改用 `BIGINT AUTO_INCREMENT`），纯关联 ER 子表（如 `openapi_key_tags`）允许使用复合自然主键（如 `PRIMARY KEY (\`key_id\`, \`tag_id\`)`）；纯 24-hex 外键用 `VARCHAR(24)`，历史上允许写入非 24-hex 标识的列（如 `'root'`、模型/插件 key、外部 ID）按业务真实上界定宽（`VARCHAR(64)` / `VARCHAR(128)`）。
   - 时间列统一 `DATETIME(3)`（毫秒精度，配合连接池 `timezone: 'Z'`），严禁无精度的 `DATETIME` 或 `TIMESTAMP`。
   - 业务 Schema 未设长度上限的通用消息、日志、堆栈或正文列，初始 DDL 直接选用 `MEDIUMTEXT`（16MB），严禁使用 `TEXT`（64KB UTF-8 仅约 21K 汉字）。
3. **索引与唯一键哨兵**：
   - 托管索引统一命名为 `fg_<table_short>_<purpose>[_vN]` 且 **≤ 63 ASCII 字节**；列表分页复合索引覆盖 `过滤列 + 排序列 + _id` 副键。
   - 公网未鉴权入口或按业务 key 点查（如 `domain_key`）即使表行数少也必须建对应 `fg_` 索引，严禁以「小表」豁免 `TABLE FULL SCAN`。
   - **唯一索引可空列哨兵与 `NO-PAD` 精确键列**：
     - SQL 中 `UNIQUE KEY` 对 `NULL` 判定 `NULL != NULL`。凡参与唯一约束的可空业务列或软删列，必须用非空哨兵值（如 `NOT NULL DEFAULT ''`、未删除标记 `0` 或 `GENERATED ALWAYS AS (IFNULL(...)) STORED`）承载，并在 `mapRow` 无损还原 `undefined`。
     - `utf8mb4_bin` 遵循 `PAD SPACE`（`'id ' = 'id'`），与 MongoDB `NO-PAD` 语义不同。对**未 trim 且参与唯一约束或精确等值/安全过滤的业务字符串键**（如 `order_id`、`link_id`、`domain_key`、`request_id`、`resource_id`、`unified_credit_code`），严禁直接建 `VARCHAR utf8mb4_bin` 唯一键——应采用 `VARBINARY(N)`（如 `*_key VARBINARY(1024) NOT NULL` 配合 `Buffer.from(v, 'utf8')` 绑定；超长无界串用 `SHA2(col, 256)` 哈希索引 + `sqlOceanBaseBinary` 二次复验），一次性同时解决尾空格冲突与 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍。
4. **静态字面量与迁移登记**：
   - `table.ts` 必须使用静态字符串或无插值模板字面量导出 `CREATE TABLE IF NOT EXISTS` 常量（供 `schemaGuard` 静态解析），模块加载期零连库副作用。
   - 同时登记至 `repos/registry.ts`（`coreOceanBaseDdls` / `proOceanBaseDdls`）与版本化迁移 `oceanbase/migrations/registry.ts` 的目标槽位，并确认 `table.ts` 与迁移 `up` 建表定义结构一致、二次执行 100% 幂等。

---

## 4. 高频实现范式（Good Case / Bad Case）

### 4.1 首行执行器校验与空输入短路

```typescript
// ❌ 错误：先做非法 ID 或空数组早退，绕过运行时关闭检测与外方言 tx 拒绝
if (ids.length === 0) return [];
const executor = this.readDb({ tx, useReadReplica });

// ✅ 正确：首行解析执行器，再按参数契约处理空数组（空集合必无匹配的批量 ID 短路返回空；表示「不筛选」的可选过滤数组如 tags: [] 按 Mongo 契约继续查询）
const executor = this.readDb({ tx, useReadReplica });
const normalizedIds = toUniqueEntityIds(ids);
if (normalizedIds.length === 0) return [];
```

### 4.2 `NO_BACKSLASH_ESCAPES` 全链路防护（写入 JSON / 字符串、等值与 `LIKE`）

当前执行器（`packages/dal/db/oceanbase/runtime.ts`）经 `mysql2` 文本协议（`connection.query`）序列化参数。一旦服务端会话开启 `NO_BACKSLASH_ESCAPES`，**文本协议与模式转义会在写、读两条链路同时触发隐蔽破坏**：

1. **写入路径 — JSON 列必爆 `ERROR 3140` & 字符串翻倍 `\`**：
   - `mysql2.format` 会把 `JSON.stringify({ code: "123456" })` 转义为 `'{\"code\":\"123456\"}'`；在 `NO_BACKSLASH_ESCAPES` 会话下反斜杠不再转义引号，直接触发 **`ERROR 3140 Invalid JSON text`** 导致全部 JSON 写入失败。
   - 含 `\` 的普通字符串按 JS 字符串绑定会被翻倍为 `a\\b` 落库，污染生成列 `SHA2` 哈希并与读侧 `Buffer` 绑定失配。
   - 凡需免疫 `NO_BACKSLASH_ESCAPES` 的字符串/JSON 写入，须走 `Buffer` 十六进制字面量绑定（字符串用 `sqlOceanBaseUtf8Bin(v)` / `VARBINARY` + `Buffer.from(v, 'utf8')`；JSON 用 `CAST(CONVERT(${Buffer.from(jsonText, 'utf8')} USING utf8mb4) AS JSON)`）。
2. **等值 / `IN` 谓词 — 严禁 `CAST(${str} AS BINARY)` 与混用明文 `=` + `Buffer`**：
   - `CAST(${str} AS BINARY)` 绑定的是 JS 字符串而非 `Buffer`，`NO_BACKSLASH_ESCAPES` 下照样翻倍 `\`；必须统一复用 `sqlOceanBaseBinary(v)` / `sqlOceanBaseUtf8Bin(v)`。
   - 严禁在同一 `WHERE` 中同时写 `.where('col', '=', str)`（明文 `'a\\b'`）与 `sqlOceanBaseBinary(str)`（`X'615c62'`），两者在 `NO_BACKSLASH_ESCAPES` 下恒不相等导致永不命中；索引侧也必须用 `sqlOceanBaseUtf8Bin(str)`（可被 SeekDB 常量折叠并命中前缀索引）。
3. **`LIKE` 模式转义**：
   - 默认反斜杠转义失效，且 `mysql2` 文本协议下连 `ESCAPE '\\'` / `ESCAPE ${'\\'}` 都会报 **`errno 1210 Invalid argument`**；必须统一复用 `escapeOceanBaseLikePattern` + `sqlLikeWithEscape`（内部采用 `Buffer` + `CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin ESCAPE '!'`）。

```typescript
// ❌ 错误 1：裸 LIKE 或反斜杠 ESCAPE；或用字符串参数 CAST(${val} AS BINARY)
sql`${sql.ref('path')} LIKE ${`${escapeWithBackslash(prefix)}%`} ESCAPE '\\'`
sql`CAST(${value} AS BINARY)`

// ❌ 错误 2：同一查询混用明文 = 与 Buffer 绑定（NO_BACKSLASH_ESCAPES 下含 \ 恒不命中）
query.where('chat_id', '=', chatId).where(sql`CAST(\`chat_id\` AS BINARY) = ${sqlOceanBaseBinary(chatId)}`)

// ✅ 正确：统一走 base.ts 的 Buffer 十六进制绑定原语（任意 sql_mode 无损且可命中索引）
sqlLikeWithEscape('path', `${escapeOceanBaseLikePattern(prefix)}%`)
query.where('chat_id', '=', sqlOceanBaseUtf8Bin(chatId)).where(sql`CAST(\`chat_id\` AS BINARY) = ${sqlOceanBaseBinary(chatId)}`)
```

### 4.3 多分支 `OR × IN` 按单条 SQL 总绑定参数预算切批

```typescript
// ❌ 错误：仅按外层分支数切批（如 50 个分支 × 500 个 ID × CAST 翻倍 = 50,000 参数），触发 SeekDB errno 4013 租户 OOM
for (const pathChunk of this.chunkBatch(paths, 50)) {
  // 每个分支内含 ids.length = 500 的 IN 列表 → 单条 SQL 参数爆炸
}

// ✅ 正确：按单条 SQL 累计绑定参数预算（建议 ≤ 1,000–2,000）动态切批，或对多维组合做双层预算切分
```

### 4.4 ER 父子拆表：同一快照防撕裂 + 子表冲突传 `{ table }`

非事务读取 ER 聚合根必须返回**同一已提交版本（单一快照）**：
- 严禁无事务 `Promise.all` / `runReadPair` 并行读父子表（与 `create()` 并发会拼出 `{ ...parent, children: [] }`）；
- 即使「先查父表、再查子表」，在 `READ COMMITTED` 下也只能防住并发创建：若按子表条件（如标签 A）选中父行后，并发事务提交「改名 + 换标 B」，第二次读子表仍会拼出「旧名 + 标签 B」跨版本撕裂态（结果甚至不再满足原筛选 A）。对存在并发父子联动更新的聚合，**首选单条 `LEFT JOIN` / 单条快照 SQL**（参考标杆 `packages/dal/db/repos/openApi/oceanbase/repo.ts` 与 `repo.contract.test.ts` 的并发换标用例）；仅对子表只增不改或无联动更新语义的场景，才可使用「先父后子」两步顺序读。

```typescript
// ❌ 错误：无事务并发读父子表，或对支持并发改名+换标的聚合拆成两条无事务查询导致跨版本拼接
const [parent, children] = await Promise.all([queryParent(), queryChildren()]);

// ✅ 正确：单条 LEFT JOIN 在同一 SQL 快照内取齐父子行（标杆写法，见 openApi/oceanbase/repo.ts）
const joinedRows = await executor
  .selectFrom(ParentTableName)
  .leftJoin(ChildTableName, `${ChildTableName}.parent_id`, `${ParentTableName}._id`)
  .select([...PARENT_SELECT_COLUMNS, `${ChildTableName}.tag_id`])
  .where(`${ParentTableName}.team_id`, '=', normalizedTeamId)
  .execute();

// ✅ 写入 ER 子表时显式传 { table: ChildTableName }，确保驱动未带表名时准确归因到子表
await this.withUniqueConflict(() => executor.insertInto(ChildTableName).values(rows).execute(), {
  table: ChildTableName
});
```

### 4.5 慎用 `INSERT IGNORE`、UTF-8 归并序、TTL 语义、只读 `4012` 与事务收尾

- **幂等去重**：对含可变长业务列的表禁止直接用 `INSERT IGNORE`（含调用基类 `this.insertChunked({ ..., ignore: true })`，会把 `1406 Data too long` 降级为静默截断），改用 `ON DUPLICATE KEY UPDATE <immutable_col> = <immutable_col>` 仅吸收唯一键冲突。
- **跨分片内存归并**：比较字符串排序键统一用 UTF-8 字节序（`compareOceanBaseUtf8`），严禁 JS UTF-16 `<` / `>`（会导致 4 字节 Emoji `😀` 与 BMP 高码点 `\uFFFF` 顺序偏离 `utf8mb4_bin`）。
- **TTL 过期表（区分「读/抢占」与「写后回查」）**：
  - 所有读与抢占 SQL 内联过期过滤（优先服务端时间 `UTC_TIMESTAMP(3)` / `NOW(3)`）；写路径命中 `1062` 后若因碰撞行瞬间过期未查到活跃行，须清理过期占位行并做有限次（2–3 次）重试，不得裸抛 `DbUniqueConflictError`；
  - **写后回查禁重附过期条件**：`UPDATE`/`INSERT` 写入唯一凭据（如 `owner_token` 或 `_id`）后模拟 Mongo `findOneAndUpdate({ returnDocument: 'after' })` 回读本行时，**严禁**再叠加 `expired_time > UTC_TIMESTAMP(3)`，否则短 TTL 或网络抖动跨界会导致「行已被当前调用方持锁/写入，函数却返回 `null`」。
- **只读 `errno 4012` 与提交歧义隔离**：`DbTransactionOutcomeUnknownError` 仅适用于写入应答/提交阶段（显式 `COMMIT` 或自动提交 DML）的结果未知；**非事务只读 `SELECT` 触发 `errno: 4012`（`ob_query_timeout`）是确定性超时，严禁误判为 `DbTransactionOutcomeUnknownError`** 而中断整轮多表清理或饿死后续数据源。
- **后台调度器/Cron 停机闭环（DAL I5）**：OceanBase 后台清理/巡检调度器在 `trigger()` 入口须检查 `runtime.getState() !== 'open'`（覆盖 `'closing'` 态静默短路），并将 `task.stop()` / `scheduler.stop()` 接入 `dalRuntime.ts` 的 `beforeShutdownHooks`，防止 `SIGTERM` 截断在途批次并遗留租约。
- **动态分段 SQL（如 IANA DST）**：探测跨度须设安全年份上限与粗粒度步长（如 7–14 天），禁止 12h 密步长无界循环阻塞事件循环；无上界查询的偏移表至少覆盖 `max(maxTime, now + 1d)`。
- **事务收尾与反过渡抽象**：同事务涉及的所有仓储均已支持 OceanBase 后，必须同步清理上层 `{ dialect: 'mongo' }` 临时方言及所有静态 `*_TX_REPOS` 列表中的已迁移仓储；低频/管理写路径**优先静态声明 `{ repos: [...] }`**，严禁自造泛化的动态扩容回滚重试包装（如 `runInTransactionWithRepoExpansion`）向纯 Mongo / 纯 OB 注入额外预读与无关域扩散；动态裁剪 `{ repos }` 须在事务内复验防 TOCTOU；接收可选 `tx?: DbSession` 的导出函数须保证外传 `tx` 与自开事务写入字段完全等价。

### 4.6 `utf8mb4_bin` `PAD SPACE` 与 Mongo `NO-PAD` 语义对齐

MySQL / OceanBase 的 `utf8mb4_bin` 按 `PAD SPACE` 规则忽略尾部空格（`'abc' = 'abc '`、`' ' = ''`），而 MongoDB 严格区分尾部空格（`NO-PAD`）。忽略此差异会直接引发唯一键误删、权限黑名单绕过与分页重复计数，必须遵守 4 条硬规则：

1. **未 trim 的唯一/精确业务键列用 `VARBINARY(N)`（或哈希+二进制复验）**：详见 §3.3；避免 `'k '` 触发 `1062` 误回收 `'k'` 及其子记录，或订单/信用代码跨值命中。
2. **非空字符串判断用 `OCTET_LENGTH(col) > 0`**：严禁用 `col > ''` 或 `col != ''`（`PAD SPACE` 下会漏掉合法纯空格 `' '` / `'\t'`）。
3. **精确等值/`IN`/安全黑名单过滤始终走二进制比较，禁按分片数分支**：凡入参未经 `trim` 的等值或 `IN`（尤其审计/权限隔离过滤如 `events`），无论单片还是多片都必须统一用 `CAST(col AS BINARY)` + `sqlOceanBaseBinary`（或列本身为 `VARBINARY`），**严禁**只在 `chunks.length > 1` 时才启用二进制比较（否则单片 `['ADMIN_LOGIN ']` 会绕过 JS 黑名单并命中 `'ADMIN_LOGIN'`）。
4. **喂给 UTF-8 内存归并的 SQL `ORDER BY` 须走 `NO-PAD`**：当 SQL 侧排序结果进入 `compareOceanBaseUtf8` 跨分片归并时，SQL `ORDER BY` 必须使用 `CAST(col AS BINARY)`（或 `VARBINARY` 列），防止 SQL `PAD SPACE` 与内存 `NO-PAD` 排序冲突破坏单调性，且分片 `IN` 须走二进制比较避免 `'u1'` / `'u1 '` 跨块重复计数。

---

## 5. 测试与提交前自查

1. **双引擎契约全覆盖**：目标域 `repo.contract.test.ts` 调用 `createContractBackends` 必须**同时传入非空 `oceanBaseTables` 与 `oceanBaseDdls`**，并在 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 下实库全绿。
2. **SeekDB `EXPLAIN` 四条硬门槛（逐域必过）**：
   - 多域 PR 中**每个**新适配 OB 的域都必须在各自 `repo.contract.test.ts` 补齐 SeekDB `EXPLAIN`（统一复用 `@fastgpt/dal/testing` 的 `createOceanBaseExplainCapture`），严禁仅留 Mongo `explain` 或只挑部分域验证；
   - `ANALYZE TABLE` 前必须向**主表与所有 ER 子表**写入足量多租户噪声行（禁止子表 0 行噪声）；
   - 必须覆盖全部核心查询/更新/删除分支（含跨双唯一索引 `OR`、`EXISTS` 子查询、管理分页，以及**用真实已写入状态数据**触发第 2 页 keyset `OR` 游标分支，禁止查 0 行状态空跑）；
   - 断言必须**显式拒绝 `TABLE FULL SCAN`**（如 `expect(plan).not.toMatch(/TABLE FULL SCAN/i)`）并核对命中预期 `fg_*` / `PRIMARY` 索引，严禁使用放行 `TABLE FULL SCAN` 的宽松正则。
   - **固化窄例外（仅以下两类，且必须通过 `@fastgpt/dal/testing` 显式声明目标表启用，严禁在单域测试内写宽松正则放行）**：在 OceanBase CE 5.0.1.0 / SeekDB 上，无 `WHERE` 的精确计数与无 `WHERE` 的稳定逆序分页会结构性输出带托管 `fg_*` 索引后缀的 `TABLE FULL SCAN` 算子；除这两类外，本节其余断言仍必须显式拒绝 `TABLE FULL SCAN`：
     1. **无筛选精确 `COUNT(*)` 覆盖索引下推**：SQL 必须为无 `WHERE`/`GROUP BY`/`JOIN` 的单表 `SELECT COUNT(*) [AS alias] FROM <table>`；执行计划仅允许该表 `fg_*` 二级索引的 `TABLE FULL SCAN`，且详情段必须同时包含 `is_index_back=false` 与 `pushdown_aggregation([T_FUN_COUNT(*)])`、计划中无 `SORT`；
     2. **无筛选稳定逆序分页**：SQL 必须为无 `WHERE`（禁止 `IS NULL OR IS NOT NULL` 等伪谓词，保留 `NULL` 行）的单表 `ORDER BY <col1> DESC [, <col2> DESC ...], _id DESC LIMIT n [OFFSET m]`（所有排序列均为 `DESC` 且末列为 `_id DESC`）；执行计划仅允许该表 `fg_*` 二级索引的 `TABLE FULL SCAN table(index,Reverse)`，且详情段含 `limit(N)`、计划中无 `SORT`。
     - 测试中统一通过 `explainQueries(..., { allowedUnfilteredFullScans: { exactCount: [...], reversePagination: [...] } })`、`assertOceanBasePlanNoFullTableScan(..., { allowedUnfilteredFullScans: ... })` 或 `assertOceanBaseExplainEntries({ ..., allowedUnfilteredFullScans })` 显式启用，仅声明目标表（可选 `indexNames` 收紧到具体 `fg_*`，省略时接受该表任意 `fg_*` 二级索引）；任何带 `WHERE` 的过滤查询、裸基表全扫、`PRIMARY` 全扫、未登记索引、无 `LIMIT` 倒扫或含 `SORT` 的扫描仍一律拒绝 `TABLE FULL SCAN`。
3. **混合模式测试夹具解耦**：使用 `createHybridOceanBaseMongoTestHarness`（不注入 `oceanBaseExecutorResolver`）测试 API/Service 预检或降级时，须 mock 与被测链路无关的上游鉴权/读服务（如 `authApp`、`assertAuthModels`），防止并行 PR 将权限域（如 `groupMember`/`orgMember`）适配 OB 后导致测试在到达目标断言前报未注册执行器失败。
4. **对抗自检与静态门禁**：
   - **MongoDB 零改动复核**：提交前检查 `git diff --name-status upstream/main..HEAD`，确认未新建或修改任何 `**/mongo/schema.ts`（字段/索引）、`mongoCollectionNames.ts` 及无必要修改的 `**/mongo/repo.ts`；若确有必需的最小只读/契约对齐改动，须在 PR 正文写明必要性、影响面与未改动 Mongo 表结构/索引的核验依据。
   - 提交前按 [OceanBase 对抗性验收用例库](../skills/system/pr-review/references/oceanbase-verify-cases.md) 自检命中的全部对抗场景（`NO_BACKSLASH_ESCAPES` 全链路写/JSON/读、`PAD SPACE` 尾部空格、参数预算、极值日期/非 BMP/64KB 容量、TTL 碰撞与写后回查、父子快照与全量 `EXPLAIN`）。
   - 门禁必跑：`pnpm --filter @fastgpt/dal typecheck`（涉 App/Pro 加跑对应 `typecheck`）、`pnpm typecheck:test --diff upstream/main`、变更文件 `eslint --max-warnings=0`、`packages/dal/test/db/package-exports.test.ts`、`packages/dal/test/db/schema-drift-guard.test.ts`（涉 Pro 加跑 `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1` 下的 Pro 守卫）。
