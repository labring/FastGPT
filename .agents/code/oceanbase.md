# OceanBase 接入编码与架构规范

本文面向编写或修改 **OceanBase（4.3+ / SeekDB，MySQL 兼容模式，`mysql2` + `Kysely`）** 领域仓储的研发，与 [DAL 设计规范](./dal.md)（核心五不变量与 Mongo 实现）互补，并与 [OceanBase 接入专项审查](../skills/system/pr-review/references/oceanbase-adaptation-review.md) 及 [OceanBase 对抗性验收用例库](../skills/system/pr-review/references/oceanbase-verify-cases.md) 保持单一事实源一致。

- 架构背景与边界见 [多数据库适配与领域仓储设计](../design/common/dal/multi-db-repository-architecture.md)；
- 静态包边界与契约纯净度由 `fastgpt/dal-contract-purity`、`packages/dal/privateBoundary.mjs` 与 `schema-drift-guard.test.ts` 机械守卫，本文不重复罗列其已拦截项。

---

## 1. 目录与架构整洁铁律（防发散红线）

Phase 1B 并行接入几十个领域仓储，**架构一致性优先于局部个人风格**。每个 OceanBase PR 必须遵守以下 4 条硬约束：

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
3. **单 PR 改动面严格收敛**
   - OceanBase 适配 PR 的改动面限定为：目标域 `oceanbase/{table.ts,repo.ts}`、`repo.ts` 双引擎挂载、`registry.ts` 与版本化 `migrations/registry.ts` 登记、目标域 `repo.contract.test.ts` 启用 SeekDB 后端、从 `PENDING_OCEANBASE_REPOS` 移除该域，以及同事务全量适配后的 `{ dialect: 'mongo' }` 方言收尾。
   - 严禁在 OB 适配 PR 中顺带改造无关业务逻辑、放宽或收紧未涉及的 `repo.type.ts` 契约或顺手重构 `mongo/` 既有实现；发现存量 Mongo 业务缺陷应记录并另开独立修复 PR。
4. **方法与契约 1:1 对称，零预测性方法**
   - `oceanbase/repo.ts` 实现 `repo.type.ts` 声明的全部公开方法，入参默认值、返回 DTO 字段集合、`null`/`undefined` 形态、非法 ID 早退、排序/分页边界与唯一冲突类型必须与同域 `mongo/repo.ts` 100% 一致；严禁为 SQL 方便新增无生产调用方的预测性方法。

---

## 2. 共享基类原语唯一入口（禁止自造轮子）

编码前先查 `packages/dal/db/oceanbase/base.ts`，下表原语**必须直接复用**，不得在域内重写等价函数：

| 能力分类 | 唯一基类/模块原语（`packages/dal/db/oceanbase/base.ts`） | 典型误区（禁止） |
| --- | --- | --- |
| 执行器与会话校验 | `this.readDb({ tx, useReadReplica })` / `this.db(tx)` | 延迟到 ID 校验或空数组早退之后才调 `readDb`/`db` |
| 隐式/显式写事务 | `const writeTx = this.prepareWriteTx(tx)` + `writeTx.executor` / `writeTx.run(fn)`（回调接收 `(exec, activeTx)` 透传子表） | 在 `pro/` 或单域另写 `runWithOceanBaseTx` 且漏透传 `activeTx`，或外传独立 `executor` 绕过 `this.db(tx)` |
| 非反斜杠 `LIKE` 转义 | `escapeOceanBaseLikePattern(v)` / `sqlLikeWithEscape(col, pattern)` | 裸 `LIKE`、反斜杠 `ESCAPE` 或在域仓储手写 `sql\`... LIKE ...\`` |
| 数据库服务端时钟 | `this.getServerTime(tx)` | 用 `new Date()` 或本地时钟做跨节点租约/TTL 判定 |
| UTF-8 序与参数预算分批 | `compareOceanBaseUtf8(a, b)` / `chunkOceanBaseByParamBudget({ items, estimateParams })` | 跨分片归并用 JS `<`/`>` 排序或仅按外层分支数切批导致参数爆炸 |
| ID 规范化 | `this.tryNormalizeId(id)` / `this.normalizeId(id)` / `this.normalizeIds(ids)` | 手写正则或未转小写直接拼 SQL |
| JSON 列双态解析 | `parseOceanBaseJsonColumn(raw)` | 各域重复手写 `typeof raw === 'string' ? JSON.parse(...)` |
| 唯一冲突归因 | `this.withUniqueConflict(fn, { table, constraint })` / `this.isUniqueConflictOnKey(...)` | 另写 `withXxxUniqueConflict` 覆盖驱动证据，或解析用户键值文本 |
| 分片与批量写 | `this.chunkBatch(items, size)` / `this.insertChunked(...)` / `this.upsertRow(...)` | 无分片直接把无界数组塞入单条 `VALUES` 或 `IN` |
| 悲观行锁与队列抢占 | `this.selectForUpdate(...)` / `this.claimOneWithSkipLocked(...)` | 直接 `SELECT ... LIMIT 1 FOR UPDATE SKIP LOCKED`（触发 OB LIMIT 下推空读） |
| 权限位掩码 | `sqlBitmaskHasAll` / `sqlBitmaskHasAny` / `sqlBitmaskHasNone` / `sqlBitmaskOr` / `sqlBitmaskClear` | 各域手写原始位运算 SQL 漏 `UNSIGNED` 转换 |

**原语扩展原则**：当多个仓储需要尚在 `base.ts` 中缺失的底层能力（如非反斜杠 `LIKE` 转义、数据库服务端时钟 `UTC_TIMESTAMP(3)`、UTF-8 字节序比较、按绑定参数预算切批等），应先在 `packages/dal/db/oceanbase/base.ts` 统一补齐并配单测，严禁先在各域或 `pro/` 复制局部 helper。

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
   - **唯一索引可空列哨兵**：SQL 中 `UNIQUE KEY` 对 `NULL` 判定 `NULL != NULL`。凡参与唯一约束的可空业务列或软删列，必须用非空哨兵值（如 `NOT NULL DEFAULT ''`、未删除标记 `0` 或 `GENERATED ALWAYS AS (IFNULL(...)) STORED`）承载，并在 `mapRow` 无损还原 `undefined`。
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

### 4.2 `LIKE` 查询必须区分模式转义（`ESCAPE '!'`）与参数传输

OceanBase / MySQL 开启 `NO_BACKSLASH_ESCAPES` 时存在两层独立问题：
1. **模式转义层**：默认反斜杠转义失效，且 `mysql2` 文本协议下连 `ESCAPE '\\'` / `ESCAPE ${'\\'}` 都会触发 **`errno 1210 Invalid argument`**——必须使用非反斜杠单字符静态字面量 `ESCAPE '!'` 并转义 `!`、`%`、`_`。
2. **文本协议参数传输层**：当前执行器（`packages/dal/db/oceanbase/runtime.ts`）经 `mysql2` 文本协议（`connection.query`）绑定字符串参数时会把 `\` 序列化为 `'\\'`；一旦服务端会话开启 `NO_BACKSLASH_ESCAPES`，这两个反斜杠会被原样保留，导致查询单反斜杠原值（如 `a\b`）漏匹配。将模式以 `Buffer` 绑定为 `CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin`（`mysql2` 输出十六进制字面量 `X'...'`，零反斜杠且被 SeekDB 常量折叠命中前缀索引 `TABLE RANGE SCAN`）可在任意 `sql_mode` 下无损保留原值。

```typescript
// ❌ 错误：裸 LIKE 或反斜杠 ESCAPE，在 NO_BACKSLASH_ESCAPES 会话中漏转义或报 errno 1210；
//    直接绑定含 `\` 的字符串在 NO_BACKSLASH_ESCAPES 下也会因文本协议翻倍 `\\` 而漏匹配单反斜杠记录
sql`${sql.ref('path')} LIKE ${`${escapeWithBackslash(prefix)}%`} ESCAPE '\\'`

// ✅ 正确：统一复用 base.ts 的 escapeOceanBaseLikePattern + sqlLikeWithEscape（内部采用 Buffer + CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin ESCAPE '!'）
sqlLikeWithEscape('path', `${escapeOceanBaseLikePattern(prefix)}%`)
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

### 4.5 慎用 `INSERT IGNORE`、UTF-8 归并序、TTL 自愈与有界动态 SQL

- **幂等去重**：对含可变长业务列的表禁止直接用 `INSERT IGNORE`（含调用基类 `this.insertChunked({ ..., ignore: true })`，会把 `1406 Data too long` 降级为静默截断），改用 `ON DUPLICATE KEY UPDATE <immutable_col> = <immutable_col>` 仅吸收唯一键冲突。
- **跨分片内存归并**：比较字符串排序键统一用 UTF-8 字节序（`Buffer.compare(Buffer.from(a), Buffer.from(b))`），严禁 JS UTF-16 `<` / `>`（会导致 4 字节 Emoji `😀` 与 BMP 高码点 `\uFFFF` 顺序偏离 `utf8mb4_bin`）。
- **TTL 过期表**：所有读与抢占 SQL 内联过期过滤（优先服务端时间 `UTC_TIMESTAMP(3)` / `NOW(3)`）；写路径命中 `1062` 后若因碰撞行瞬间过期未查到活跃行，须清理过期占位行并做有限次（2–3 次）重试，不得裸抛 `DbUniqueConflictError`。
- **动态分段 SQL（如 IANA DST）**：探测跨度须设安全年份上限与粗粒度步长（如 7–14 天），禁止 12h 密步长无界循环阻塞事件循环；无上界查询的偏移表至少覆盖 `max(maxTime, now + 1d)`。
- **事务收尾**：同事务涉及的所有仓储均已支持 OceanBase 后，必须清理上层 `{ dialect: 'mongo' }` 临时方言；动态按事务外预读裁剪 `{ repos }` 须在事务内复验防 TOCTOU；接收可选 `tx?: DbSession` 的导出函数须保证外传 `tx` 与自开事务写入字段完全等价。

---

## 5. 测试与提交前自查

1. 目标域 `repo.contract.test.ts` 调用 `createContractBackends` 必须**同时传入非空 `oceanBaseTables` 与 `oceanBaseDdls`**，并在 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 下实库全绿。
2. SeekDB `EXPLAIN` 测试在写入多租户噪声行并执行 `ANALYZE TABLE` 后，优先捕获仓储实际编译出的 SQL 执行，避免手写 SQL 与实现漂移。
3. 提交前按 [OceanBase 对抗性验收用例库](../skills/system/pr-review/references/oceanbase-verify-cases.md) 自检命中的全部对抗场景（`NO_BACKSLASH_ESCAPES`、参数预算、极值日期/非 BMP/64KB 容量、TTL 碰撞、父子顺序与全量 `EXPLAIN`）。
4. 门禁必跑：`pnpm --filter @fastgpt/dal typecheck`（涉 App/Pro 加跑对应 `typecheck`）、`pnpm typecheck:test --diff upstream/main`、变更文件 `eslint --max-warnings=0`、`packages/dal/test/db/package-exports.test.ts`、`packages/dal/test/db/schema-drift-guard.test.ts`（涉 Pro 加跑 `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1` 下的 Pro 守卫）。
