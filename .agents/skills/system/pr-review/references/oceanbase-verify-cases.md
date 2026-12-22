# OceanBase 对抗性验收用例库（SSOT）

本用例库作为 [OceanBase 接入与审查统一规范](../../../../code/oceanbase.md) 的配套对抗性实库探测明细，由开发提交前自检、Codex 一审与 Mac mini AGY 实库二审（`ob_verify.py`）共同遵守。

> 设计原则：常规 Happy-Path 轻测无法暴露 OceanBase / SeekDB 的隐蔽方言差异、参数爆炸与架构发散。本库按「**触发信号 → 实库探测做法 → 通过红线**」组织 13 项高信噪比对抗用例；**命中触发信号的 PR 必须实跑对应 Case，未命中可标 `N/A` 并说明依据**。所有双引擎对拍仅校验**对外最终业务结果一致**，允许两端内部实现方式与数据过程存在差异，**严禁为对拍过程细节而修改任何 MongoDB 文件**。

---

## 0. 架构整洁与防发散门禁（T0 · 所有 OB PR 常驻必查）

| 编号 | 用例名称 | 触发信号（Diff 扫描） | 历史漏审根因 | 审核 / 实测做法与通过红线 |
| --- | --- | --- | --- | --- |
| **T0-1** | 平行 `helpers.ts`、跨 PR 原语重复与 `base.ts` 准入红线 | 新增 `**/oceanbase/**` 中除 `table.ts`、`repo.ts`、`migrations/*`、`ttl/*` 外的源码文件；或在单域/`pro/` 局部定义等价 helper；或修改 `packages/dal/db/oceanbase/base.ts` | ① 商业版在 `pro/.../oceanbase/helpers.ts` 复制平行助手并覆盖 `constraint`；② 多 PR 落后 `upstream/main` 重复拷贝 300+ 行 `sqlCaseInsensitiveContains` / `readOceanBaseUtcServerTime` / 旧 `this.runWithTx`；③ 往 `base.ts` 新加原语时漏校 `batchSize`/`Number.isSafeInteger`、把 `undefined` 强转 `null`，或新增 `resolveConstraint` 钩子抹除驱动索引证据 | 必须以**最新 `upstream/main`（非旧 `MERGE_BASE`）**的 `packages/dal/db/oceanbase/base.ts` 做 `rg` 对照：① 拦截任何单域/`pro/` 平行 helper 与重复原语；② 核验 PR 未调用已被 `main` 删除的基类 API（如 `this.runWithTx`）；③ 凡改动 `base.ts` 须逐项检查数值边界 fail-closed（`Number.isInteger` / `Number.isSafeInteger`）、`undefined`/`null` 透传一致，且严禁新增抹除驱动物理索引证据的钩子（如 `resolveConstraint`）。违反任一项判 `FAIL`。 |
| **T0-2** | 架构收敛、严禁修改 MongoDB 与多轮防发散 | 所有 OB PR 常驻必查（≥ 2 轮修复必回看全量 `MERGE_BASE..HEAD`；含任何 `**/mongo/**` 或 `mongoCollectionNames.ts` 改动必拦截） | ① 并行 OB PR 自造 mini-ORM 或夹带无关业务重构；② 为规避 OceanBase 限制或为强求双引擎数据过程/实现细节一致（如追加同毫秒 `_id` 副键排序、补内联 TTL 过滤、改写时区分片、重写分页/`bulkWrite`）反向新建 MongoDB 集合、修改既有 `mongo/schema.ts` 或修改既有 `mongo/repo.ts`；③ 为规避动态 `{ repos }` TOCTOU 自造通用 `runInTransactionWithRepoExpansion` 重试封装导致纯 Mongo/OB 产生额外预读与无关域扩散；④ 多轮打回修复后每轮局部「只增不减」叠补丁，累计演变为双路径分叉、新旧两套等价 helper 并存、在旧列/旧谓词上层层外挂补丁与前轮过渡残骸未清 | 通读全量 `MERGE_BASE..HEAD` 净 diff 核对：① 无自造查询 DSL / 通用 Filter 翻译器 / 多余抽象基类，无向无关域扩散的动态扩容重试封装（低频/管理写路径优先静态 `{ repos }`）；② **严禁修改 MongoDB 红线**：核查主仓与 Pro 的 `git diff --name-status` 中所有 `**/mongo/**` 与 `mongoCollectionNames.ts`——开发与审查均严禁新建 MongoDB 集合、严禁修改既有 `mongo/schema.ts`（字段或索引）、严禁修改既有 `mongo/repo.ts`（独立业务或存量缺陷须拆独立非 OB PR，命中直接判 `FAIL`）；双引擎允许内部数据过程与实现方式差异，只要求对外最终结果一致；③ 无多轮叠加形成的补丁膨胀（禁新旧两套绑定/解析/事务 helper 并存、禁按分片数或标志位分叉新旧逻辑、禁可由 DDL 列类型或源头统一收口却在 N 处外挂双谓词、禁改方案后残留死分支与废弃过渡层）；④ 无零生产调用方的预测性仓储方法，未顺带改动无关业务规则或未涉及的 `repo.type.ts`；⑤ 写事务统一走 `prepareWriteTx(tx)` / `writeTx.run(fn)` 且不绕过 `this.db(tx)` 校验。违反任一项判 `FAIL`（`architecture_clean_verified=false`），并给出做减法的源头改法。 |

---

## A. SQL 模式、转义与字符序 `PAD SPACE` 对抗

| 编号 | 用例名称 | 触发信号（Diff 扫描） | 历史漏审根因 | SeekDB 实库探测做法与通过红线 |
| --- | --- | --- | --- | --- |
| **Case A1** | `NO_BACKSLASH_ESCAPES` 全链路（写入含 JSON/`\` → 读取 → 更新 → 释放、`LIKE` 与 `Buffer` 绑定） | 所有含字符串/JSON 读写或 `LIKE` 的 OB PR（尤其含 `JSON.stringify`、`sqlLikeWithEscape`、`CAST(... AS BINARY)`、`sqlOceanBaseBinary`） | ① 仅在默认会话写入后再开 `NO_BACKSLASH_ESCAPES` 查询，漏掉**写路径** `mysql2` 文本协议把 `JSON.stringify` 转义为 `'{\"k\":\"v\"}'` 直接爆 **`ERROR 3140` 非法 JSON** 及 `\` 翻倍污染 `SHA2` 哈希；② 谓词用 `CAST(${str} AS BINARY)` 绑定 JS 字符串仍翻倍 `\`；③ 同一查询混用明文 `=`（`'a\\b'`）与 `Buffer` 绑定（`X'615c62'`）导致含 `\` 记录**恒不匹配**；④ 裸 `LIKE` 或反斜杠 `ESCAPE` 报 `errno 1210` | **在已执行 `SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')` 的同一会话内完成完整闭环**：① **写入**含 `\"` 的 JSON 载荷及含 `%`、`_`、`!`、单反斜杠 `\` 的字符串记录（确认零 `ERROR 3140`、落库原值与 `SHA2` 无翻倍 `\\`）；② 执行精确等值、`IN`、模糊/前缀 `LIKE`（须 `ESCAPE '!'`）、更新与释放/删除，验证 100% 命中且与 Mongo 一致；③ 静态扫描拦截 `CAST(${str} AS BINARY)` 字符串绑定及同谓词混用明文 `=` 与 `Buffer` 绑定。 |
| **Case A2** | `utf8mb4_bin` `PAD SPACE` 尾部空格、纯空格与安全过滤绕过 | DDL 含业务字符串唯一键/精确点查列（未 trim 的 `VARCHAR`/`TEXT`）；或仓储含 `>` `''` / `!= ''`、`IN (...)` 安全过滤、按分片数分支或跨分片 `ORDER BY` 归并 | MySQL/OB `utf8mb4_bin` 按 `PAD SPACE` 判 `'id ' = 'id'`、`' ' = ''`，与 Mongo `NO-PAD` 分叉：① `order_id`/`link_id`/`unified_credit_code`/`resource_id` 走 `VARCHAR` 唯一键时，写入 `'k '` 撞 `'k'` 报 `1062` 甚至**误删过期 `'k'` 及其成员**；② `user_id > ''` 漏掉合法纯空格 `' '`；③ 仅多片走 `sqlBinaryIn` 导致单片 `['ADMIN_LOGIN ']` 绕过 JS 黑名单泄露管理员审计日志；④ SQL `ORDER BY col` 与内存 `compareOceanBaseUtf8` 冲突破坏单调性且分片 `IN` 重复计数 `'u1'`/`'u1 '` | 实库写入并对比 `'key'`、`'key '` 与纯空格 `' '` 样本：① 唯一键/精确业务键列确认 `'key'` 与 `'key '` 共存且互不误命中/误回收（DDL 须用 `VARBINARY(N)` + `Buffer` 或 `SHA2` + `sqlOceanBaseBinary`）；② 非空过滤验证 `' '` 命中（代码须用 `OCTET_LENGTH(col) > 0`）；③ 单片与多片 `IN`/权限黑名单查询喂入 `['ADMIN_LOGIN ']` / `['u1', 'u1 ']` 验证零越权泄露、零重复计数；④ 跨分片排序确认 SQL `ORDER BY` 与 `compareOceanBaseUtf8` 序一致。 |

---

## B. 绑定参数预算与批量分片压力

| 编号 | 用例名称 | 触发信号（Diff 扫描） | 历史漏审根因 | SeekDB 实库探测做法与通过红线 |
| --- | --- | --- | --- | --- |
| **Case B1** | 多分支 `OR × IN` 单条 SQL 参数爆炸与租户 OOM | diff 含 `eb.or` / `.or(` 且伴随 `'in'` 或 `CAST(... AS BINARY)` | 仅按外层分支数切批（70 分支 × 500 ID × CAST 双倍占位符）导致单条 SQL 突破数万参数，在 SeekDB 实库 12s 内触发 **`errno 4013` 租户内存耗尽** | 构造大规模多分支组合输入（如 70 分支 × 500 元素或总参数 > 5,000），通过 Kysely 查询日志拦截统计**单条 SQL 最大绑定参数数**并实库执行：单条 SQL 绑定参数须稳定 ≤ 2,000、无 `errno 4013` / 65,535 占位符报错、结果与 Mongo 一致。 |
| **Case B2** | 空数组契约与 `IN` 短路、`CHUNK_SIZE + 1` 跨片读写 | 所有 OB PR 常驻必查 | 批量集合空数组生成非法 `IN ()`、在首行 `readDb`/`db` 之前早退绕过外方言事务拒绝、误将「空数组表示不筛选」的可选过滤参数（如 `openApi.listForManage({ tags: [] })`）判为空结果，或跨片切分丢行/重复 | ① 区分参数契约并同时验证合法 `tx` 与外方言 `tx`：**空集合必然无匹配的批量参数（如 `ids: []`）**须不发 `IN ()` 直接短路返回空；**表示「不筛选」的可选过滤数组（如 `tags: []`）**须与同域 `mongo/repo.ts` 对拍返回一致的非空结果；两类均须在首行先拒绝外方言 `tx`（抛 `DbConfigurationError`）；② 对批量读/写/删喂入 `CHUNK_SIZE + 1`（如 501 / 1001）样本断言无丢行、无重复、计数一致。 |

---

## C. 时间/时区、字符序、容量与严格模式边界

| 编号 | 用例名称 | 触发信号（Diff 扫描） | 历史漏审根因 | SeekDB 实库探测做法与通过红线 |
| --- | --- | --- | --- | --- |
| **Case C1** | 极端年份跨度与 IANA DST 并发窗口 | diff 含 `timezone`、`Intl.DateTimeFormat`、`CONVERT_TZ` 或动态偏移 `CASE WHEN` | 基于 `MIN..MAX` 以 12h 步长无年份上限扫描 IANA DST，写入 `1970..2500` 极值日期时同步循环卡死事件循环 **938ms** 并膨胀 SQL，且两次查询间跨 DST 边界新写入落入旧偏移 | 写入 `1970-01-01T00:00:00.000Z` 与 `2500-01-01T00:00:00.000Z` 极值样本 + `America/New_York` 夏令时切换日（含 `now + 12h` 无上界查询）：单次查询耗时可控（无秒级事件循环阻塞）、SQL 分段有界、无上界偏移覆盖 `max(maxTime, now + 1d)` 且聚合结果与 Mongo 一致。 |
| **Case C2** | 跨分片归并排序的非 BMP UTF-8 字节序 | diff 含跨分片内存 `.sort(` 或自定义字符串比较 | JS UTF-16 `<`/`>` 判定 `'\uFFFF' > '😀'`（U+1F600 代理对首码元 `0xD83D`），与 SeekDB `utf8mb4_bin` UTF-8 字节序（`0xF0... > 0xEF...`）相反 | 构造同时包含 BMP 高码点 `'\uFFFF'` 与 4 字节 Emoji `'😀'` 的跨分片样本，执行分页/排序并与 SeekDB 单片 `ORDER BY ...` 及 Mongo 结果逐项比对：**排序完全一致**（代码须使用 `Buffer.compare` 或等效 UTF-8 字节序比较）。 |
| **Case C3** | 无上限业务文本 64KB 容量与非 24-hex 历史列宽 | DDL 含 `TEXT`（非 `MEDIUMTEXT`/`LONGTEXT`）或业务外键列宽 `VARCHAR(24)` | 通用事件/消息/正文列在业务 Schema 无长度上限却用 `TEXT`（64KB UTF-8 仅约 21K 汉字）；或历史非 24-hex 标识（`'root'`、模型 key）盲设 `VARCHAR(24)` 报 `1406` | ① 对 Schema 无上限的通用消息/日志/正文列写入 80KB UTF-8 文本，确认不因 `TEXT` 截断报错（须为 `MEDIUMTEXT` 及以上）；② 对历史允许非 24-hex 值的列写入真实非 24-hex 样本，确认无 `1406 Data too long`。 |
| **Case C4** | `INSERT IGNORE` 静默数据截断陷阱 | diff 含 `.ignore()`、`INSERT IGNORE` 或 `insertChunked({ ..., ignore: true })`（任意 `ignore: true` 批量写入口） | `INSERT IGNORE`（含经 `OceanBaseRepositoryBase.insertChunked({ ignore: true })` 生成的语句）除跳过 `1062` 唯一冲突外，还会把 `1406 Data too long` 等严格模式错误降级为 warning 并静默截断脏写入 | 按实际生成的写入语句核查：对含可变长业务文本列的 `INSERT IGNORE` 路径喂入超长字段，若被静默截断写入而非报错，判 `FAIL`（要求改用 `ON DUPLICATE KEY UPDATE <immutable_col> = <immutable_col>` 仅吸收唯一键冲突）。 |

---

## D. TTL、并发撕裂与事务边界

| 编号 | 用例名称 | 触发信号（Diff 扫描） | 历史漏审根因 | SeekDB 实库探测做法与通过红线 |
| --- | --- | --- | --- | --- |
| **Case D1** | OceanBase 侧 TTL 过期处理、写后回查语义、`1062` 碰撞自愈与集中清理隔离（仅测 OB，禁倒逼 Mongo） | DDL 或代码含 `expires_at` / `expire` / `ttl` / 后台清理 runner | ① 强时效/并发 TTL 表已过期行未清理时读/抢占路径漏过滤；② 写/upsert 撞过期唯一键报 `1062` 后重试未命中外抛 `DbUniqueConflictError`；③ 抢锁/写后按 `owner_token` 回查冗余附带 `expired_time > UTC_TIMESTAMP(3)`，短 TTL 或抖动跨界导致**已持锁却返回 `null`**；④ 后台清理只读 `SELECT` 触发 `errno 4012` 被误判为 `DbTransactionOutcomeUnknownError` 饿死后续表与 `log` 源，或未接入停机前钩子/`'closing'` 态短路 | **仅校验 OceanBase 侧（MongoDB 直接使用原生 TTL 索引，严禁以本用例要求修改 Mongo）**：① 对强时效/并发或已声明内联过期过滤的 OB 表，预插一条 `expires_at < NOW(3)` 唯一键行：验证读/抢占不可见，且同键再写可清理过期占位并重试成功不外抛 `1062`；常规生命周期 TTL 表确认过期列建有 `fg_` 索引可接入集中声明式 TTL 框架（`oceanbase/ttl/registry.ts`），不强求在单域 repo 暴露多余清理方法；② 核查写后模拟 `returnDocument: 'after'` 的回查 SQL **严禁**再附带 `expired_time > UTC_TIMESTAMP(3)`；③ 涉后台 TTL/清理调度器时验证只读 `4012` 仅记单表失败不中断后续表/数据源，且 `runtime.getState() !== 'open'` 短路并接入 `beforeShutdownHooks`。 |
| **Case D2** | ER 父子同一快照读防撕裂 + 动态 `repos` TOCTOU / 混合测试隔离 / 外传 `tx` 等价 | diff 含 ER 子表；或修改上层 `runInTransaction` / `tx?: DbSession` / `createHybridOceanBaseMongoTestHarness` | ① 无事务 `Promise.all`/`runReadPair` 并行读父子表撕裂；② 两条无事务「先父后子」读在并发「改名 + 换标」时拼出跨版本旧名+新标；③ 动态裁剪 `repos` 发生 TOCTOU 撞方言错误，或全适配后遗留 `*_TX_REPOS` 静态列表；④ 导出服务外传 `tx` 分支漏加载上下文少写字段；⑤ 混合测试未 mock 无关上游鉴权（如 `assertAuthModels`）致并行 PR 适配权限域后 CI 误红 | ① 非事务 ER 父子读严禁 `Promise.all`/`runReadPair`，对支持并发父子更新的聚合首选单条 `LEFT JOIN` 快照并做并发「改名 + 换标」交错验证；② 核查动态裁剪 `repos` 事务内复验防 TOCTOU（低频写路径优先静态 `repos`，拒绝过度泛化的回滚重试封装）；③ 导出服务同时实测传与不传 `tx` 落库等价；④ 混合模式测试确认无关上游鉴权已隔离 mock。 |

---

## E / F. 全量 SQL 执行计划、子表冲突归因与方言收尾

| 编号 | 用例名称 | 触发信号（Diff 扫描） | 历史漏审根因 | SeekDB 实库探测做法与通过红线 |
| --- | --- | --- | --- | --- |
| **Case E/F** | 全量 SQL `EXPLAIN`（四红线防弱断言/零噪声/漏域）+ ER 子表 `1062` 归因 + 方言收尾 | 所有 OB PR 常驻必查 | ① 多域 PR 中部分域只有 Mongo `explain` 漏写 SeekDB `EXPLAIN`；② `EXPLAIN` 正则写宽放行 `TABLE FULL SCAN`，或以「小表」豁免公网/key 点查；③ ER 子表 `ANALYZE TABLE` 前写入 0 行噪声导致计划失真；④ 查询 0 行状态导致第 2 页 keyset `OR` 游标分支从未编译验证；⑤ `EXISTS` 子查询漏下推外层时间过滤；⑥ ER 子表冲突漏传 `{ table }` 或覆写驱动证据；⑦ 同事务全适配后遗留 `{ dialect: 'mongo' }` 或静态 `*_TX_REPOS` 脏项 | ① **四条 `EXPLAIN` 红线（逐域全覆盖）**：PR 内**每个** OB 域的 `repo.contract.test.ts` 均须复用 `createOceanBaseExplainCapture` 实跑 SeekDB `EXPLAIN`；向**主表与所有 ER 子表**灌多租户噪声行并 `ANALYZE TABLE`；用**真实命中数据**覆盖全部 `SELECT`/`UPDATE`/`DELETE` 及第 2 页游标 `OR`/跨唯一索引 `OR`/后台分页分支；显式断言**零 `TABLE FULL SCAN`**（禁宽松正则与公网/key 小表豁免；仅允许 [OceanBase 接入与审查统一规范](../../../../code/oceanbase.md) §5.1 固化、经 `@fastgpt/dal/testing` 的 `allowedUnfilteredFullScans` 显式声明目标表/索引的两类无筛选窄例外：无 `WHERE` 精确 `COUNT(*)` 覆盖索引下推 `is_index_back=false` + `pushdown_aggregation([T_FUN_COUNT(*)])`，以及无 `WHERE` 的 `ORDER BY <col1> DESC [, <col2> DESC ...], _id DESC LIMIT n [OFFSET m]` 走 `fg_*` 索引 `Reverse` 扫描带 `limit(N)` 且无 `SORT`，其余全扫一律拒绝）且命中预期 `fg_*`/`PRIMARY` 索引及子查询谓词下推；② 每个含唯一约束的 ER 子表实测冲突，断言 `error.table === SubTableName` 且 `error.constraint` 精确匹配实际 DDL 约束（复合主键断言 `'PRIMARY'`，命名唯一键断言 `fg_*`，严禁抹除驱动证据）；③ 核验同事务全适配后无遗留 `{ dialect: 'mongo' }` 及过时 `*_TX_REPOS`，且 `table.ts` 与 `migrations/registry.ts` 建表一致。 |

---

## 漏审反哺维护约定

每次人工复审或线上排查发现新的 OceanBase / SeekDB 通用陷阱（如新的驱动协议差异、CBO 退化或架构发散反模式），按以下三步闭环沉淀，**避免同类缺陷二次漏审**：

1. 在本文件对应分类下追加 1 行 Case（写清触发信号、根因与可执行探测红线）；
2. 同步补充至 [OceanBase 接入与审查统一规范](../../../../code/oceanbase.md) 及 `packages/dal/db/oceanbase/base.ts`；
3. 如可通过低误报关键词触发，顺手补进 Mac mini `ob_verify.py` 的 `precheck_ob_diff` 规则映射表（未加映射时 AGY 仍会从 `upstream/main` 读取本文件全量核对）。
