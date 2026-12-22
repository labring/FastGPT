# 知识库大文件分块写入与恢复方案（方案 A：独立暂存表隔离）

## 1. 背景与问题

在文档级训练架构下，`documentWorker.processParse`（含普通分块、增强、QA）、旧版同步导入接口（`/template`、`/backup`）、`syncCollection` 以及 Pro 的 `externalFileUrl` / `websiteProcessor` 均在单次 MongoDB 事务中把整份文档的全部分块一次性写入 `dataset_datas` 或 `dataset_qa_trainings`。当大文件（数十万至百万级分块，或 >16 MB 的 QA 原文块）落库时，会触发：

1. **单事务触顶**：超出 MongoDB 默认 60 秒 `transactionLifetimeLimitSeconds` 或 16 MB 单事务 Oplog/BSON 上限，导致提交失败并不断重试死循环。
2. **同步 HTTP 阻塞与内存膨胀**：旧版 `template`/`backup` 在 HTTP 请求内同步解析落库；同时 Worker 侧 CSV 一次性展开百万行二维数组与分块数组导致近 500 MiB 堆内存峰值。
3. **热查询回归风险**：如果在正式表 `dataset_datas` 原地增加暂存标记并在 45+ 个查询方法补过滤，会破坏现有 5 条覆盖索引（退化为全表 `FETCH`）并引入漏过滤风险。

## 2. 核心设计（方案 A：全路径统一分批暂存）

### 2.1 物理隔离暂存表 `dataset_parse_chunks`

- 新增独立暂存集合 `dataset_parse_chunks`（DAL 仓储 `DatasetParseChunkRepoToken`），物理隔离未转正分块，统一承接 **`target: 'data'`**（转入 `dataset_datas`）与 **`target: 'qa'`**（转入 `dataset_qa_trainings`）。
- 正式表 `dataset_datas` 的结构、45+ 个读写方法及 5 条静态覆盖索引**零改动**，所有列表、统计、搜索、导出、引用、异常列表与商业版代码天然只见已转正数据。
- 暂存表维护 2 条索引（严格遵循 `fg_<table_short>_<purpose>` 规范）：
  - `fg_dpc_scope_run_seq`: `{ teamId: 1, datasetId: 1, collectionId: 1, parseRunId: 1, seq: 1 }`（按批次有序分页搬运与清理）。
  - `fg_dpc_created_at`: `{ createdAt: 1, _id: 1 }`（非 TTL 复合索引；配合定时孤儿巡检按 `(createdAt, _id)` 键集游标推进，逐批核对保护状态，不建自动 TTL 避免长期停机误删）。
  - 搬运删除 `deleteByIds` 与分页清理 `deleteBatchByParseRun` 显式指定 `hint({ _id: 1 })`，避免百万分块下优化器误选作用域索引退化为 O(N²)。
  - 暂存与转正统一采用 **条数（500）+ UTF-8 字节预算（4 MiB）双控分页**，即使 QA 单个分块体积很大也不会单页撑爆 MongoDB 16 MB 事务上限。

### 2.2 极简状态机与完整性不变量（零新枚举、零 `phase` 字段）

- 冻结 `dataset_collections.training.parse.status` 为 `'active' | 'error'`，仅在 `training.parse` 下新增可选字段：`parseRunId?: string`、`stagedCount?: number`、`nextPromoteSeq?: number`、`pendingHashRawText?: string`、`rawTextS3Key?: string`、`pendingName?: string`、`clearBeforePromote?: boolean`、`retrainSettings?`；在集合顶层新增可选标记 `parseIncomplete?: boolean`（仅正式表已被部分清旧或部分转正尚未完结时为 `true`）。
- **所有异步解析（含普通分块 / 增强 / 图片 / 模板 / 备份 / QA / `syncCollection` / Pro `websiteProcessor`）统一走「先有集合 → Worker 分批暂存 → （可选）分批清理旧数据 → Worker 分批转正」单一路径**（已彻底移除 `DATASET_CHUNK_STAGING_ENABLED` 与 `preparePreStagedCollection` 等先分块后建集合路径）：
  - **未提交暂存态（`parse.status === 'active'` 且无 `parseRunId`）**：Worker 本地生成 `parseRunId = randomUUID()`，在每条暂存记录上绑定当前执行权 `trainingRunId = ownership.runId`，按 500 条 / 4 MiB 分页写入 `dataset_parse_chunks`。若 `rawTextS3Key` 存在则直接从临时 S3 对象读取原文（无需重抓源站/重爬网页），`clearBeforePromote: true` 时按净增量 `estimatedNewLen - existingCollectionDataCount` 校验容量，并在失败时保留旧集合与正式分块。
    - **结构化 CSV 流式解析**：通过 `streamDatasetBackupCsvBatches`（受控 `Papa.parse` `pause/resume`）直接每 500 条原地转分块并落暂存，避免 Worker 构造百万行数组与全量分块对象（百万行 CSV 内存由 ~490 MiB 降至 <50 MiB）。
    - **受管内联图片归属预校验**：每页写入暂存前调用 `persistChunkImageReferences`（无受管图片时零 DB 查询），提前拦截旧集合备份中的非法图片引用并标记 `failTrainingParse`，避免污染正式表或在索引阶段死循环消耗向量模型调用。
  - **原子提交点**：全部分页落入暂存表后，在 **1 个短事务** 内锁住 `training.runId`，原子写入 `parseRunId`、`stagedCount`（仅 `clearBeforePromote: true` 时允许为 `0`）、`nextPromoteSeq = 0`、待发布哈希 `training.parse.pendingHashRawText`（不提前覆写顶层 `hashRawText`）、集合元信息（含 `pendingName`、`rawTextLength`、`updateTime`），unset `rawTextS3Key` / `pendingName` 并 `scheduleS3Deletion(delayMs: 0, tx)` 释放临时 S3 原文，在同一事务 `tx` 内调用平台统一的 `pushLLMTrainingUsage(prepared.paragraphUsage, { event, tx })` 登记 `usage_tasks` 持久化用量事件。
  - **同步与手动重训清理旧数据态与全窗口写保护（`clearBeforePromote === true`）**：
    1. 只要集合挂载了 `clearBeforePromote: true`（覆盖排队、暂存、失败待重试与清旧全窗口），对并发 `pushData`、`insertData`、`insertImages`、分块/索引增删改及异常列表单条编辑（`updateTrainingData` 带 `edit`）均返回 **HTTP 409**（接口层 `assertDatasetCollectionWritableDuringSync` + 事务内 `bumpOrInitializeTraining` / `lockForChunkWrite` / `lockTrainingForRetry` 双保护），直到同步取消或清旧完成，避免已确认的写入被后续清旧静默删除；普通新建解析及无编辑的失败 parse 重试不受拦截。
    2. 提交 `parseRunId` 后进入清旧：每次 500 条短事务分批清空旧集合的 `dataset_qa_trainings` 与 `dataset_datas`，同步通过 `publishVectorChange` 投递向量删除事件（崩溃后天然幂等续跑）；首次实际删旧时同事务调用 `markTrainingParseFormalMutated` 清除旧 `hashRawText` 并置 `parseIncomplete: true`。期间同样跳过团队配额暂停并拦截不同正文的重复 `syncCollection`（HTTP 409）。
    3. 全部旧数据清空后调用 `finishTrainingParseClearing`（`stagedCount === 0` 时直接 `completeParse: true` 结束解析、原子发布 `pendingHashRawText` 到顶层 `hashRawText` 并清除 `parseIncomplete`；否则清除 `clearBeforePromote` 与旧 `hashRawText`、置 `parseIncomplete: true` 解锁写入并进入转正）。
  - **同 Worker 搬运转正态（`parse.status === 'active'`、`parseRunId` 存在且 `clearBeforePromote !== true`）**：
    1. 主库读取 `listBatchForPromotion({ limit: 500, maxBytes: 4 MiB })`（多探 1 条精确判定 `hasMore`，逐行严格校验）。
    2. **严格连续性与总数校验**：校验本页 `seq` 从 `nextPromoteSeq` 连续递增；末页（`!hasMore`）必须严格满足 `nextPromoteSeq + items.length === stagedCount`，任何头部/中部/尾部缺行立即抛错拒收并落 `error` 终态，杜绝静默丢块。
    3. 在 **1 个短事务** 内：锁住 `training.runId` → 按 `target` 分别写入 `dataset_datas`（`createPendingDatasetData`）或 `dataset_qa_trainings`（`createQaTrainingData`），均保留预生成 `_id` 保证幂等 → `deleteByIds` 精确删除本页暂存行 → 若 `hasMore` 调用 `advanceTrainingParsePromotion` 原子推进 `nextPromoteSeq`（同事务置 `parseIncomplete: true` 并清旧 `hashRawText`），否则调用 `completeTrainingParse({ expectedParseRunId: parseRunId, update: { hashRawText: pendingHashRawText } })` 原子关闭 `training.parse`、发布顶层 `hashRawText` 并清除 `parseIncomplete`。

### 2.3 全知识库写入路径统一

| 路径 | 改造后处理方式 |
|---|---|
| `fileId`、`localFile`、`text`、`link`、`apiCollection`/`V2`、`createWithFiles`、`templateV2`/`backupV2` | 统一走 `documentWorker.processParse` → 分批暂存（含 QA、流式 CSV、图片校验）→ 逐页转正。 |
| `reTrainingCollection`（手动重训） | 保留原集合 ID、权限、标签、源文件和图片目录。将新配置暂存于 `training.parse.retrainSettings`，设置 `clearBeforePromote: true`，即使正文相同也重切。暂存完成前失败，旧配置和分块继续可用，同步返回 409。暂存整批提交时应用新配置并移除临时配置，再复用分批清旧和转正流程。 |
| `syncCollection`（主仓单文档/API 文件同步） | 原地保留现有集合 `_id`、权限、标签与 `chunkImagePrefixId`：将首次读取的 `rawText` 写入临时 S3（事务内原子移除 3h TTL），以单条短事务激活 `training.parse = { status: 'active', rawTextS3Key, pendingName, clearBeforePromote: true }` 并入队，由 Worker 读取临时 S3 分批暂存 → 提交并释放临时 S3 → 500 条分批清理旧数据与向量 → 分批转正（失败不伤旧数据、不重抓源站）。 |
| Pro `externalFileUrl`（外部文件链接创建） | 鉴权后校验必填非空 `externalFileId`（缺失或纯空白返 HTTP 400 且不建集合），移除 HTTP 内同步 `readDatasetSourceRawText`，入口容量预检后直接投递解析队列。 |
| Pro `websiteProcessor`（整站爬虫同步） | 按 URL 区分「新页面 / 内容变化或未落地重试 / 已消失 URL」：新页面走 `createCollectionAndInsertData({ asyncStaging: true })` 先建集合并挂载临时 S3（不提前落盘 `hashRawText`，待 Worker 完整转正后发布）；已有 URL 内容变化或上次异步解析失败时直接复用 `syncCollection(..., { prefetchedSource })` 原地更新（已有落地版本或残缺态才清旧，首次导入未转正即失败保留手工分块、不重复爬取）；仅对确实消失的 URL 执行过期删除。 |
| V1 `template`/`backup`（已弃用）、`pushData`（限 200 条）、`images`/`insertImages`、`insertData` | 小规模有界同步路径，V1 硬限 5 万条，保持原接口契约。 |

### 2.4 关键边界与容错不变量

| 场景 | 设计与保证 |
|---|---|
| 超长在途写入（>24h）与孤儿清理竞争 | 双防线闭环：① 暂存行记录 `trainingRunId`，孤儿巡检调用 `isTrainingParseRunProtected` 同时保护「已提交 `parseRunId`」与「仍被集合当前活跃 `training.runId` 持有的在途写入」；② 提交记录 `stagedCount`、转正按 `nextPromoteSeq` 校验严格连续 `seq`，缺任意 1 行拒绝完成。 |
| 原子提交 / 单页转正 `DbTransactionOutcomeUnknownError` | 提交未知时回查主库：确认命中 `parseRunId` 则补调 `enqueueUsageSettlement(teamId)` 后继续搬运；回查也失败则保留暂存交 BullMQ 接管。搬运单页未知时回查主库同步最新 `nextPromoteSeq` 幂等续跑（无进展超 3 次退避重试）。 |
| 取消任务与配额暂停 | 提交前（无 `parseRunId`）可瞬时取消且不误伤并发 `pushData`；提交后拒绝取消且团队配额暂停跳过已提交批次，搬运完毕后在 QA/索引阶段再暂停。 |
| 删除集合 / 删库 / 取消 / 孤儿巡检 | 主事务仅删正式表与集合文档，在事务内 `scheduleS3Deletion(delayMs: 0, tx)` 释放 `training.parse.rawTextS3Key`（含手动重训或新同步接管未提交的同步任务），在 `tx.afterCommit` 分页清理暂存表，并由定时孤儿巡检按 `(createdAt, _id)` 键集游标兜底回收。 |

## 3. 模板与备份导入接口演进

1. **V1 同步接口（标记弃用 + 5 万上限）**：`POST /core/dataset/collection/create/template` 与 `/backup` 标记 `deprecated: true`，硬限 `LEGACY_SYNC_IMPORT_MAX_CHUNKS = 50_000`。
2. **V2 异步接口（精确容量 100% 对齐 + 异步提示文案）**：
   - `POST /core/dataset/collection/create/templateV2` 与 `/backupV2` 仅做有界流式 CSV / 稀疏 XLSX 校验与精确计数，按 **100%** 与 V1 对齐校验容量，短事务建集合入队并仅返回 `{ collectionId }`。
   - 全链路 `getFormatText: false` 跳过 CSV Markdown 表格构造，统一 `detectDatasetCsvDelimiter`（覆盖 BOM/空行/`;`/`\t`/`|`/>16 KiB 引号单元格）。
   - 前端 `TemplateImportModal` / `BackupImportModal` 切换 V2 并更新提示为异步处理文案 `common:core.dataset.import.import_success`。

## 4. 升级与兼容

- `dataset_collections.training.parse` 仅增可选字段（`parseRunId`、`stagedCount`、`nextPromoteSeq`、`rawTextS3Key`、`pendingName`、`clearBeforePromote`、`retrainSettings`），不改枚举。
- 待执行的重训参数原样读取，写入和 Worker 开始解析前严格校验。参数不兼容时保留旧分块与配置，标记解析失败，允许取消后重新提交。
- `dataset_parse_chunks` 启动期异步补建 `fg_dpc_scope_run_seq` 与 `fg_dpc_created_at`，无需停服迁移存量业务表。
- **严禁新旧 `datasetTraining` 消费端混跑**：本版本全面启用独立暂存表与临时 S3 `rawTextS3Key` / 原地同步 `clearBeforePromote` 清理阶段；而 v4.18.3 及更早版本的 Worker 仅按 `training.parse.status === 'active'` 领取任务且不识别 `rawTextS3Key`/`clearBeforePromote`/`parseRunId`，若混跑可能导致误抓源站、漏删旧数据或重复写入部分转正的批次。
  - 手动重训入口启用前也要停掉不识别 `retrainSettings` 的旧 Worker，否则会按旧配置重切。
  - **升级切换顺序**：先停止全部旧版 `datasetTraining` 消费端实例并确认退出，再启动新版 App / Worker 与配套 Pro PR；AI 分段计费直接复用主干 `usage_tasks` 事务外盒。
  - **回滚切换顺序**：先停止新版任务写入入口，保留新版 Worker 继续消费直至全部在途与已提交 `training.parse`（含 `rawTextS3Key`/`clearBeforePromote`/`parseRunId`/`retrainSettings`）批次排空（确认库中无残留且 `dataset_parse_chunks` 已清空），再启动旧版镜像。

## 5. 验收与压测清单

- [x] DAL 契约测试：`DatasetParseChunkRepository`（含 `target: 'qa' | 'data'`、`trainingRunId`、`maxBytes` 小批量游标有界读取与实际读量校验、OceanBase fail-closed、`DbUniqueConflictError`、损坏行严格报错、`fg_dpc_created_at` 键集游标）、`DatasetCollectionRepository`（`parsePayload`/`listParseRawTextKeysByIds`/`failTrainingParse` 保留字段/`commitTrainingParseStaging` 支持 `stagedCount >= 0`/`finishTrainingParseClearing`/`lockForChunkWrite`/`advanceTrainingParsePromotion`/`isTrainingParseRunProtected`）、`DatasetDataRepository`（`listBatchForClearing`/`deleteByIds`）与 `DatasetQaTrainingRepository`（复用 `deleteMany({ batchSize })`）。
- [x] 集成测试：流式 CSV 500 条分页暂存、跨集合图片引用暂存前拦截（零正式行/零向量调用）、QA 统一分批暂存与转正、`websiteProcessor` 先建集合 + 临时 S3 无重抓转正、`syncCollection` 原地保留 `_id` / 失败保留旧数据 / 失误后重试不重抓 / 0 分块清空旧数据 / 多批 `clearing`（>500 条 + 向量 + QA）+ 409 并发写锁 + 崩溃续跑 / AI 分段改写后同源连续同步返回 `sameRaw`、取消/删集合临时 S3 回收、旧版 v4.18.3 领取条件交接排空验证、24h 在途写入防孤儿误删与失权后回收、头部/尾部缺页 `seq` 连续性与总数拦截、双故障提交/搬运恢复、`usage_tasks` 原子精确一次计费、V1 5 万限制与 V2 100% 容量口径、Pro `externalFileUrl`（含缺参/空串拒绝）与 `websiteProcessor` 单测。
- [x] 性能与压测验证：100 万分块真实 MongoDB 8 全链路压测 + 100 万行 4MB CSV Worker 流式解析内存实测。
