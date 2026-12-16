# 知识库大文件分块写入与恢复方案（方案 A：独立暂存表隔离）

## 1. 背景与问题

在文档级训练架构下，`documentWorker.processParse` 与旧版同步导入接口（`/core/dataset/collection/create/template`、`/backup`）在单次 MongoDB 事务中把整份文档的全部分块一次性 `insertMany` 写入 `dataset_datas`。当大文件（如几十万至百万级分块）落库时，会触发以下问题：

1. **单事务触顶**：超出 MongoDB 默认 60 秒 `transactionLifetimeLimitSeconds`、单事务 Oplog/WiredTiger 缓存上限，导致提交失败并不断重试死循环。
2. **同步 HTTP 阻塞**：旧版 `template`/`backup` 在 HTTP 请求内同步完成解析与全量事务写入以返回 `results.insertLen`，大文件导入会触发网关超时与事务失败。
3. **热查询回归风险**：如果在正式表 `dataset_datas` 原地增加暂存标记并在 45+ 个查询方法补过滤，会破坏现有 5 条覆盖索引（退化为全表 `FETCH`）并引入漏过滤风险。

## 2. 核心设计（方案 A）

### 2.1 物理隔离暂存表 `dataset_parse_chunks`

- 新增独立暂存集合 `dataset_parse_chunks`（DAL 仓储 `DatasetParseChunkRepoToken`），物理隔离未转正分块。
- 正式表 `dataset_datas` 的结构、45+ 个读写方法及 5 条静态覆盖索引**零改动**，所有列表、统计、搜索、导出、引用、异常列表与商业版 `pro` 代码天然只见已转正数据。
- 暂存表仅维护 2 条索引（严格遵循 `fg_<table_short>_<purpose>` 规范）：
  - `fg_dpc_scope_run_seq`: `{ teamId: 1, datasetId: 1, collectionId: 1, parseRunId: 1, seq: 1 }`（按批次有序分页搬运与清理）。
  - `fg_dpc_created_at`: `{ createdAt: 1, _id: 1 }`（非 TTL 复合索引；配合定时孤儿巡检按 `(createdAt, _id)` 键集游标推进，逐批核对提交状态，既绝不因长期停机误删已提交待转正批次，又避免前序大量受保护批次卡死后续孤儿回收）。
  - 搬运删除 `deleteByIds` 与分页清理 `deleteBatchByParseRun` 在保留全作用域过滤条件的同时显式指定 `hint({ _id: 1 })`，防止 MongoDB 优化器在 500 条 `_id: $in` + 作用域前缀下误选 `fg_dpc_scope_run_seq` 触发每页 O(N) 扫描（百万分块下压测实测单页耗时由 911ms 降至 2ms，消除 O(N²) 退化）；批量写入复用 `MongoRepositoryBase.insertChunkedCount` 统一映射 `DbUniqueConflictError`。

### 2.2 极简状态机（零新枚举、零 `phase` 字段）

- 冻结 `dataset_collections.training.parse.status` 为 `'active' | 'error'`，避免 `strictEnum` 在滚动升级期间导致旧节点 Zod 校验崩溃。
- 仅在 `training.parse` 下新增可选提交指针 `parseRunId?: string`：
  - **未提交暂存态（`parse.status === 'active'` 且无 `parseRunId`）**：Worker 本地生成 `parseRunId = randomUUID()`，以 500 条/页写入 `dataset_parse_chunks`（不修改 `dataset_collections`，每页前校验 `stillOwnsRun` 与队列非暂停）。此时尚未对外生效，可随时瞬时取消。
  - **原子提交点**：全部分页落入暂存表后，在 **1 个短事务** 内锁住 `training.runId`，原子写入 `training.parse.parseRunId = parseRunId`、集合元信息（`name`/`nameSortKey`/`rawTextLength`/`hashRawText`），并在**同一事务 `tx`** 内直接调用平台统一的 `pushLLMTrainingUsage(prepared.paragraphUsage, { event, tx })` 登记 `usage_tasks` 持久化用量事件（`event` 在事务外预生成，事务重试幂等复用同一 `eventId`，提交后经 `tx.afterCommit` 唤醒 Pro 结算；提交或回滚均与 `parseRunId` 严格原子一致）。
  - **同 Worker 搬运转正态（`parse.status === 'active'` 且存在 `parseRunId`）**：在同一个 `documentWorker.processParse` 执行流内（无需新增定时任务或独立队列）循环执行：
    1. 主库读取 `listBatchForPromotion(limit: 500)`（内部 `limit + 1` 精确判定 `hasMore`，并逐行 `parseRow` 严格校验，严禁跳过损坏行；仍持有 `parseRunId` 却读到空页直接报错保留恢复现场）。
    2. 在 **1 个短事务** 内：锁住 `training.runId` → `createPendingDatasetData` 写入 `dataset_datas`（**原样保留暂存行预生成的 `_id`、`chunkIndex`、`draftIndexes`、`metadata`、`indexStatus`、`synonymVersion`、`trainingIndexSize`**，并同步处理 `imageId` 的 `removeS3TTL`）→ `deleteByIds` 删除本页暂存行并校验删除条数与本页一致 → 若 `!hasMore` 则在同一事务内调用 `completeTrainingParse({ expectedParseRunId: parseRunId })` 清除 `training.parse`。
    3. 搬运完成后立即进入同一 Job 的 `processIndexes` 阶段。

### 2.3 关键边界与容错不变量

| 场景 | 设计与保证 |
|---|---|
| 暂存中途崩溃 / 失权 | `parseRunId` 未落盘，未提交暂存行对业务完全不可见；失权/确认未提交异常时触发最佳努力分页清理，超期未提交孤儿由 `checkInvalidDatasetData` 的 `cleanupOrphanDatasetParseChunks` 按提交状态核对后回收；下次重试生成新 `parseRunId` 重新解析。 |
| 原子提交 `DbTransactionOutcomeUnknownError` | **禁止盲目清理或重放**。回查主库 `findActiveTrainingParseState`：若已出现同一 `parseRunId` 则说明该事务（含同事务写入的 `usage_tasks` 用量事件）已原子提交，补投一次幂等的 `enqueueUsageSettlement(teamId)` 唤醒后继续搬运；若回查自身也发生异常，保留暂存批次并传播原提交结果未知错误，交由 BullMQ 重试接管（已提交的 `usage_tasks` 由 Pro 结算巡检兜底），杜绝误删已提交暂存数据或重复计费。 |
| 搬运转正中途崩溃 / 重启 | 新 Worker 领取新 `runId`，读取 `parse.parseRunId` 存在后直接跳过文件解析与重复计费，从剩余 `seq` 继续分页搬运；单页「插正式表 + 全量删暂存表」同事务保证零重复、零丢失。 |
| 搬运单页 `DbTransactionOutcomeUnknownError` | 回查主库：若 `parse` 已关闭则视为完成；若仍在同一 `parseRunId` 则重查 `listBatchForPromotion` 续跑（已提交页已从暂存表删除，天然幂等）；单页无进展连续超过 3 次抛错交 BullMQ 退避重试。 |
| 取消任务（`cancelTrainingTask`） | 提交前（无 `parseRunId`）：1 个短事务直接 `$unset training.parse` 瞬时成功，Worker 失权后自清本地 `parseRunId`；提交后（有 `parseRunId`）：拒绝取消，确保本批分块完整落库。 |
| 团队配额暂停（欠费 / 容量满） | `pauseTeamActiveParseTrainingRuns`、`listActiveTeamTrainingPage`、`pauseTeamTrainingCollections` 均排除已含 `parseRunId` 的文档，搬运循环不做配额拦截，确保已提交批次不会滞留在半生效状态，搬运完毕后在 `processIndexes` 正常暂停。 |
| 并发 `pushData` 共存 | `pushData` 直接写入 `dataset_datas`，与暂存表完全隔离；取消或崩溃未提交的解析不会误伤任何手工追加分块。 |
| 删除集合 / 删库 / 孤儿巡检 | 主事务仅删正式表与集合文档，在 `tx.afterCommit` 通过 `scheduleDatasetParseChunksCleanup` 分页清理暂存表（前 10 批同步清完、超大批次后台异步续清），不阻塞删除主事务；`checkInvalidDatasetData` 按 `fg_dpc_created_at` (`{ createdAt: 1, _id: 1 }`) 与模块级键集游标跨轮推进巡检超期孤儿批次，逐批校验 `isTrainingParseRunCommitted` 保护已提交数据、仅删除未提交或已失效孤儿，扫至末尾归零重来。 |
| 灰度与滚动升级/回滚开关 | 新增环境变量 `DATASET_CHUNK_STAGING_ENABLED`（**默认 `false`**）。混跑旧版本 Worker（如 v4.18.3）期间须保持关闭，待旧消费者全部退出后再开启；回滚至旧版本前须先置为 `false` 停止新写入，并确认所有已提交 `parseRunId` 排空后再降级旧节点。 |

## 3. 模板与备份导入接口演进

1. **V1 同步接口（标记弃用 + 5 万上限）**：
   - `POST /core/dataset/collection/create/template` 与 `/backup` 在 OpenAPI 标记 `deprecated: true`，继续保持单事务同步落库并返回 `{ collectionId, results: { insertLen } }`。
   - 新增分块上限 `LEGACY_SYNC_IMPORT_MAX_CHUNKS = 50_000`，超出 5 万条分块立即拒绝并返回 `dataset:legacy_import_chunk_limit_exceeded` 引导迁移 V2。
2. **V2 异步接口（移除写入长度 + 有界预检 + 统一容量估算）**：
   - 新增 `POST /core/dataset/collection/create/templateV2` 与 `/backupV2`：上传至 S3 后经 `validateDatasetImportFile` 做有界流式 CSV 校验/计数与无分块对象 XLSX 稀疏校验/计数（不在 HTTP 请求内构造全量行数组或 chunk 对象），将有效行数 `estimatedChunkCount` 交给 `createCollectionAndInsertData`，由其复用已解析的 `trainingMode`（含 Pro 开关态）按 `predictDataLimitLength * 0.7` 统一执行 `checkDatasetIndexLimit`，随后短事务创建集合并投递解析队列，**仅返回 `{ collectionId }`**（移除 `results.insertLen`）。
   - `readFileContentBySource` → `readRawContentFromSource` → `readFile` Worker 全链路透传 `getFormatText: false`：当调用方关闭格式化文本时，`readCsvRawText` 直接返回原文，跳过全量 `Papa.parse` 与 Markdown 表格构造（百万行 4MB CSV 预检 RSS 增量从 +343 MiB 降至 +21.5 MiB，耗时由 ~830ms 降至 143ms）。
   - 新增统一表头分隔符探测 `detectDatasetCsvDelimiter`（按引号语义提取首条非空表头记录测试 `,` / `;` / `\t` / `|` 并复核 `parseDatasetCsvHeaders`），统一复用于 V1 `parseAndValidateCsvRows`、V2 `validateAndCountCsvStream` 与 `rawText2Chunks({ backupParse: true })`，确保分号 CSV 含超 16 KiB 引号单元格时 V1/V2/Worker 行为 100% 一致。
   - 前端 `postTemplateDatasetCollection` / `postBackupDatasetCollection` 切换至 V2 端点。
   - 修复 `readDatasetSourceRawText` 在 `backupParse: true` 下读取 `.csv` 的路径：统一走 `getDatasetFileSource` + `readFileContentBySource({ getFormatText: false, forceSystemParse: true })`，绕过外部文档解析与 `rawTextBuffer` 缓存，与 `importFile.ts` 保持 100% 一致。

## 4. 升级与兼容

- `dataset_collections.training.parse` 仅增加可选字段 `parseRunId`，不改既有枚举值；新旧版本混跑期间旧节点 Zod `z.object` 自动忽略未知字段，不会崩溃。
- 滚动升级顺序：先发布新镜像并保持 `DATASET_CHUNK_STAGING_ENABLED=false`（默认），待所有旧版本 `datasetTraining` 消费者下线后再开启 `DATASET_CHUNK_STAGING_ENABLED=true`；回滚顺序相反，先置 `false` 并确认所有已提交 `parseRunId` 排空后再回退旧镜像。
- `dataset_parse_chunks` 为全新物理集合，启动期按现有 Mongo 索引同步机制异步补建 `fg_dpc_scope_run_seq` 与 `fg_dpc_created_at`，无需停服或存量数据迁移。
- 商业版 `pro` 零改造：AI 分段用量直接复用主干已合入的 `usage_tasks` 事务外盒（`pushLLMTrainingUsage(..., { event, tx })`），与 `parseRunId` 在同一 MongoDB 短事务内原子落盘并由既有 Pro `usageSettlement` 队列及定时巡检完成结算。

## 5. 验收与压测清单

- [x] DAL 契约测试：`DatasetParseChunkRepository`（含 OceanBase fail-closed、非 TTL 复合索引 `{ createdAt: 1, _id: 1 }` 断言、重复 `_id` 转换 `DbUniqueConflictError`、损坏行严格抛错、`findExpiredBatchScope` 键集游标推进、500/501 边界、`deleteByIds`/`deleteBatchByParseRun`/`deleteBatchByScope`）与 `DatasetCollectionRepository`（`findActiveTrainingParseState`、`commitTrainingParseStaging`、`isTrainingParseRunCommitted`、`expectedParseRunId`、取消与暂停保护）。
- [x] 集成测试：默认 `false` 滚动升级安全、0 / 500 / 501 / 1,200 分块完整落库、暂存期正式表零污染、`pushData` 共存、暂存中途崩溃、提交 `DbTransactionOutcomeUnknownError` + 主库回查双故障恢复、AI 分段用量同事务写入 `usage_tasks` 跨回滚/提交结果未知/接管/搬运崩溃精确落盘一次及唤醒补投、缺页不误标完成、已提交超期批次防孤儿回收保护与跨轮键集游标防卡死、取消前/后语义、配额暂停不打断搬运、`DATASET_CHUNK_STAGING_ENABLED=false` 排空、CSV `getFormatText: false` 跳过 Markdown 表格、分号 CSV + 超 16 KiB 引号单元格 V1/V2/Worker 一致解析、V1 5 万条边界拒绝与 V2 流式预检及 Pro/非 Pro 容量一致估算、删除集合清理暂存行。
- [x] 100 万分块真实 MongoDB 8 压测（成功全链路 + 暂存中途崩溃恢复 + 搬运中途崩溃与 outcome-unknown 恢复 + 取消/删除延迟 + `explain('executionStats')` 覆盖索引零回归实证 + 1M CSV `getFormatText: false` 预检 RSS 增量实测）。
