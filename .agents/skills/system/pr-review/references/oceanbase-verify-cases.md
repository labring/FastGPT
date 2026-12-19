# OceanBase 对抗性验收用例库（SSOT）

本用例库作为 FastGPT **OceanBase 接入审查与自动化实库二审（Mac mini `ob_verify.py`）的单一事实源**，由 Codex 一审、Mac mini AGY 实库二审与作者提交前自检共同遵守。

> 设计原则：常规 Happy-Path 双引擎对拍（3–5 条小样本、默认 `sql_mode`、近期日期）无法暴露 OceanBase / SeekDB 的隐蔽方言差异、参数爆炸与架构发散。本库按「**触发信号 → 实库探测做法 → 通过红线**」组织 12 项高信噪比对抗用例；**命中触发信号的 PR 必须实跑对应 Case，未命中可标 `N/A` 并说明依据**。

---

## 0. 架构整洁与防发散门禁（T0 · 所有 OB PR 常驻必查）

| 编号 | 用例名称 | 触发信号（Diff 扫描） | 历史漏审根因 | 审核 / 实测做法与通过红线 |
| --- | --- | --- | --- | --- |
| **T0-1** | 平行 `helpers.ts` 与原语重复造轮子禁令 | 新增 `**/oceanbase/**` 中除 `table.ts`、`repo.ts`、`migrations/*` 外的源码文件；或在单域 / `pro/` 内新定义 `parseJson*`、`escapeLike*`、`runWith*Tx`、`with*UniqueConflict` | 商业版 OB PR 在 `pro/admin/src/dal/db/oceanbase/helpers.ts` 复制平行助手并覆盖唯一冲突 `constraint` 语义 | 用 `rg` 对照 `packages/dal/db/oceanbase/base.ts`；凡在单域或 `pro/` 另建平行 helper 文件、重复实现基类已有原语或篡改 `DbUniqueConflictError` 归因语义，**直接 `FAIL`（`needs_changes`）**。 |
| **T0-2** | 架构收敛与改动面纯净度 | 所有 OB PR 常驻必查 | 防止并行 OB PR 各自发明 mini-ORM、夹带业务修改或遗留冗余旁路 | 核对 diff：① 无自造查询 DSL / 通用 Filter 翻译器 / 多余抽象基类；② 无零生产调用方的预测性仓储方法；③ 未在 OB 适配 PR 顺带改动无关业务规则、`mongo/` 行为或未涉及的 `repo.type.ts`；④ 写事务统一走 `prepareWriteTx(tx)` / `writeTx.run(fn)` 且不绕过 `this.db(tx)` 校验。违反任一项判 `FAIL`。 |

---

## A. SQL 模式与转义对抗

| 编号 | 用例名称 | 触发信号（Diff 扫描） | 历史漏审根因 | SeekDB 实库探测做法与通过红线 |
| --- | --- | --- | --- | --- |
| **Case A1** | `NO_BACKSLASH_ESCAPES` 会话下的 `LIKE` 转义崩溃与原值无损匹配 | diff 含 `like` / `LIKE` / `ESCAPE` / `escapeLike` | 默认测试会话未开 `NO_BACKSLASH_ESCAPES`；开启后裸 `LIKE` 失效、`ESCAPE '\\'` 触发 **`errno 1210`**，且 `mysql2` 文本协议会把字符串参数里的 `\` 序列化为 `\\` 导致漏匹配单反斜杠原值 | **先在默认会话写入**含 `%`、`_`、`!` 与单个反斜杠 `\` 的已知原值记录，再在**同一连接**执行 `SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`，对每个模糊/路径前缀查询验证精确命中、零 `errno 1210` 且与 Mongo 100% 一致（代码须使用非反斜杠 `ESCAPE '!'` 且绑定参数不因文本协议翻倍 `\`）。 |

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
| **Case D1** | TTL 过期行内联过滤与 `1062` 碰撞自愈 | DDL 或代码含 `expires_at` / `expire` / `ttl` | 已过期行尚未被后台清理时，读路径漏过滤；或并发写/upsert 撞过期唯一键报 `1062` 后按「未过期条件」重试未命中，直接外抛 `DbUniqueConflictError` | 预插一条 `expires_at < NOW(3)` 但未物理删去的唯一键行：① 验证全部读/抢占方法不可见该行；② 用同一唯一键再次写入/创建/更新，验证可自动清理过期占位并重试成功，**不外抛 `DbUniqueConflictError`**。 |
| **Case D2** | ER 父子同一快照读防撕裂 + 动态 `repos` TOCTOU / 外传 `tx` 等价 | diff 含 ER 子表；或修改上层 `runInTransaction` / `tx?: DbSession` | ① 无事务 `Promise.all`/`runReadPair` 并行读父子表与 `create()` 并发拼出 `{ ...parent, children: [] }`；② 拆成两条无事务「先父后子」读在并发「改名 + 换标」时拼出跨版本旧名+新标（不再满足原筛选）；③ 动态裁剪 `repos` 发生 TOCTOU 撞方言错误；④ 导出服务外传 `tx` 分支漏加载上下文少写字段 | ① 非事务 ER 父子读严禁 `Promise.all`/`runReadPair`，通过条件为**返回同一已提交版本**——允许标杆单条 `LEFT JOIN` 快照查询，并对支持并发父子更新的聚合执行并发「改名 + 换标」交错验证（断言返回记录仍满足原筛选条件）；② 对动态裁剪 `repos` 的编排检查事务内复验防 TOCTOU；③ 对调整事务边界的导出函数同时实测「传外部 `tx`」与「不传 `tx`」，断言落库字段 100% 等价。 |

---

## E / F. 全量 SQL 执行计划、子表冲突归因与方言收尾

| 编号 | 用例名称 | 触发信号（Diff 扫描） | 历史漏审根因 | SeekDB 实库探测做法与通过红线 |
| --- | --- | --- | --- | --- |
| **Case E/F** | 全量 SQL `EXPLAIN`（禁公网/key 点查小表豁免）+ ER 子表 `1062` 归因 + 方言收尾 | 所有 OB PR 常驻必查 | ① `EXPLAIN` 只抽测部分查询，放过公网未鉴权入口 `custom_domains.findByDomainKey` 的 `TABLE FULL SCAN`；② `EXISTS` 子查询漏下推外层时间过滤；③ ER 子表写冲突漏传 `{ table: SubTableName }` 误归因主表；④ 同事务全适配后遗留 `{ dialect: 'mongo' }` | ① 统计 `oceanbase/repo.ts` 内全部 `SELECT`/`UPDATE`/`DELETE` SQL 数量并 **100% 实跑 SeekDB `EXPLAIN`**（灌多租户噪声行 + `ANALYZE TABLE` 后捕获真实编译 SQL）：公网/未鉴权/按业务 key 点查**严禁**以「小表」豁免 `TABLE FULL SCAN`，检查 `EXISTS` 子查询时间/租户谓词下推；② 对每个含唯一约束的 ER 子表实测冲突，断言 `error.table === SubTableName` 且 `error.constraint` 精确匹配实际 DDL 约束（复合主键如 `openapi_key_tags` 断言 `'PRIMARY'`，命名 `UNIQUE KEY` 断言对应 `fg_*` 索引名，严禁覆盖驱动证据）；③ 核验同事务涉及仓储全部适配 OB 后无遗留 `{ dialect: 'mongo' }`，且 `table.ts` DDL 与 `migrations/registry.ts` 建表结构一致。 |

---

## 漏审反哺维护约定

每次人工复审或线上排查发现新的 OceanBase / SeekDB 通用陷阱（如新的驱动协议差异、CBO 退化或架构发散反模式），按以下三步闭环沉淀，**避免同类缺陷二次漏审**：

1. 在本文件对应分类下追加 1 行 Case（写清触发信号、根因与可执行探测红线）；
2. 若属编码范式或公共原语缺失，同步补充至 [OceanBase 编码与架构规范](../../../../code/oceanbase.md) 及 `packages/dal/db/oceanbase/base.ts`；
3. 如可通过低误报关键词触发，顺手补进 Mac mini `ob_verify.py` 的 `precheck_ob_diff` 规则映射表（未加映射时 AGY 仍会从 `upstream/main` 读取本文件全量核对）。
