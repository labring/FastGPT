# 知识库文档级训练存量迁移

升级后由管理员启动一次性迁移。任务在后台准备旧任务和分块，全量核对通过后将文档训练状态和续跑账单一并发布。新版队列和训练对账在迁移期间继续运行。对账只领取已有训练状态的文档，迁入文档从发布后开始续跑。[迁移入口](../../../../projects/app/src/migration/tasks/4180/20261125_migrate_dataset_document_training/index.ts) · [训练对账](../../../../projects/app/src/service/core/dataset/training/documentReconcile.ts)

脚本通过原生 Mongo 集合读取旧 `dataset_trainings` 和 `dataset_datas` 的历史状态。目标包括 `dataset_collections.training`、`dataset_qa_trainings`、`dataset_datas` 和续跑账单。现有正式索引继续使用。仍存在的旧任务会记录 `documentTrainingMigrationId`，原字段和 TTL 继续保留。旧表和迁移快照留待运维复核。[Training Schema](../../../../packages/global/core/dataset/type.ts)

## 注册与执行

任务 `20261125_migrate_dataset_document_training` 属于 4.18.0 迁移系列，在 `systemMigrations` 中登记为 `manual: true`。管理员在「版本升级」点击「执行迁移」后，任务进入普通后台队列。失败后重试沿用同一次迁移的断点，`succeeded` 是终态。系统配置由 App 启动链准备，向量物理索引初始化与训练状态转换各自执行。[注册表](../../../../projects/app/src/migration/registry.ts) · [手动启动与重试](../../../../projects/app/src/migration/service.ts#L146)

`index.ts` 编排五个阶段，`service.ts` 准备训练数据、记录迁移回执、核对准备结果并发布文档训练状态。进度、失败明细与执行状态由 `SystemMigrationContext` 管理。任务按 App 进程语言生成错误正文，记录 ID 和字段名以原值展示。[任务错误文案](../../../../projects/app/src/migration/tasks/4180/20261125_migrate_dataset_document_training/errors.ts) · [系统升级任务约定](../../../../projects/app/src/migration/tasks/README.md)

## 切换顺序

1. 冻结待迁知识库的训练写入，包括同步、导入、追加、重建、重试、删除和充值触发的训练恢复。停止旧版 App 和 Pro，确认旧消费者及其唤醒入口退出。备份 `dataset_trainings`、受影响的目标集合、账单和图片 TTL 记录。
2. 启动新版服务，在「版本升级」点击「执行迁移」。快照保存待迁旧任务和候选分块状态，解析状态暂存在迁移元数据。新版队列继续处理现有文档。
3. 旧任务和候选分块准备完成后，任务先全量核对迁移数据，再按文档发布训练状态和账单并触发现有对账。管理员看到「已完成」后核对计数，抽查迁入文档续跑和历史分块检索，再恢复待迁知识库的训练写入。

## 批次与完成条件

| 阶段 | 处理及出口 |
| --- | --- |
| `preflight` | 在同一个 Mongo 快照读中固定源的 `_id` 上界和预期总量。分批复制源记录，封存前核对源覆盖范围，校验旧记录格式与文档归属。首次执行时没有待迁旧任务或分块，则返回零统计。 |
| `legacyTasks` | 按旧任务 `_id` 处理解析、QA、首次索引和增强任务。解析状态保存在待发布的文档记录。其他工作先写入目标集合。每条源的业务结果、旧表迁移标记和快照回执同事务提交。 |
| `remainingData` | 按分块 `_id` 处理没有对应旧任务的 `indexing` 分块及两类重建状态。使用分块的当前状态确定处理方式，已完成的正式索引沿用。 |
| `verifyPrepared` | 每次发布前分批扫完两份封存快照，核对回执和未发布文档的目标字段及跳过依据。轮次以封存回执为准，核对通过后保存统计和轮次集合摘要。 |
| 发布文档训练状态 | 依照同一份封存回执按文档发布。事务内复核轮次和完整解析对象，根据团队余额创建续跑账单，并写入 `collection.training` 和发布标记。已发布的文档可以立即由 Worker 处理。 |

采用分批断点续跑，复用 `SYSTEM_MIGRATION_BATCH_SIZE`（默认 100）。checkpoint 保存两份来源的上界、计数、复制和处理游标、封存状态、准备结果及校验结果。回执与目标写入原子提交，游标保存前断开时可重放已提交批次。旧表仍按原 TTL 过期。若未复制的源在快照封存前过期，任务会报告快照缺口，可从切换前的备份补入后重试。[迁移运行约定](../../../../.agents/skills/system/system-migration-development/SKILL.md)

旧任务快照保留原始字段，捕获到快照后仍存在的旧记录会随写入事务记录 `documentTrainingMigrationId`。新扫描排除已标记记录。分块按 `indexStatus` 和 `rebuilding: true` 分别统计上界和复制游标，同时命中的分块归入旧布尔标记一侧。[源读取](../../../../projects/app/src/migration/tasks/4180/20261125_migrate_dataset_document_training/snapshot.ts)

同一分块已有旧任务提交 `data` 回执时，后续指向该分块的旧任务记为 `coveredData`，并在旧表写入迁移标记。分块沿用首次写入的状态和失败原因。重试按同一份快照回执继续处理。

准备工作时，用写前预期值为写入和清除的字段生成摘要。更新已有分块时，摘要也覆盖原 `indexes` 引用。校验从主库读回应核对的字段，并按文档汇总回执，核对完整解析对象和可执行标记。每份快照的扫描数必须匹配封存总量。已索引分块须仍处于完成态，或由本次封存范围内同归属的分块回执承接。[发布前校验](../../../../projects/app/src/migration/tasks/4180/20261125_migrate_dataset_document_training/service.ts)

训练状态只在发布阶段写入，事务同时记录确定性的账单 ID 和快照发布标记。发布时以 `training: null` 为条件写入文档，避免覆盖已有轮次。重试根据已发布标记识别完成的文档，即使 Worker 已继续训练，也可以继续发布其他文档。[文档发布](../../../../projects/app/src/migration/tasks/4180/20261125_migrate_dataset_document_training/service.ts)

任务自有错误通过 `system_migration` 按 App 进程语言渲染。Runner 保存最终文案，记录 ID、阶段和字段名保留原值。

## 历史状态映射

| 源记录 | 写入结果 |
| --- | --- |
| `parse` | 同一文档只取目标归属一致的单条旧记录，以冻结快照中 `_id` 最大的一条为准。写入 `collection.training.parse`，可执行项为 `active`，最终失败为 `error` 并保留原错误。同归属的较早记录只计为跳过，重试仍使用同一条记录。 |
| `qa` | 用旧任务 `_id` 写入 `dataset_qa_trainings`，保留原文、`chunkIndex`、元数据和最终错误。 |
| `imageParse / image / auto / index`，关联待首次索引的分块 | 沿用原 `dataId`，按任务的实际阶段写入 `indexStatus`。从旧任务恢复 `q / a / imageDescMap`，其中 `q / a` 的显式空串也以任务值为准。外部索引草稿写入 `draftIndexes`，`indexSize` 写入 `trainingIndexSize`，保留分块正式 `indexes`。最终失败另写 `indexError` 和 `indexErrorMsg`。 |
| `index`，关联已完成且索引引用有效的分块 | 计为已完成的残留任务。切换后由新版直接检索该分块。 |
| 旧 `chunk`、无 `dataId` 的历史增强任务 | 归属和输入能证明是首次索引时，用旧任务 `_id` 建立分块，保留阶段、元数据和草稿。含知识库临时图片时，在同一事务中按现有规则移除其 TTL。已有 `dataId` 时复用分块。能证明是重建时迁入对应重建阶段。缺失关联、ID 碰撞或无法判断来源时列入待核对项。 |
| 旧 `indexing`，找不到旧任务 | 保留原分块及其现有索引引用。能确认正文可用于重新索引的，标为 `index` 阶段的可重试错误，保留原错误或补充缺少源任务的原因。用户重试时用现存内容，过期前仅存在于任务里的草稿需从快照或备份恢复。无法确认分块完整性的列入待核对项。无对应旧任务的存量 `error` 分块属于已取消/终态分块，迁移时保持原终态不扫描、不重新纳入活跃工作阶段。 |
| `rebuildIndex* / rebuildSynonym*` | 分块状态为准，包括只有 `Pending` 且从未生成旧任务的分块。`Running` 回到对应 `Pending`。因欠费锁定被标成 `rebuildIndexFailed / rebuildSynonymFailed`（错误原因为旧版 `common:code_error.team_error.ai_points_not_enough`）的分块还原为对应 `Pending` 并清空 `indexErrorMsg`；非欠费导致的真正重建失败统一迁为对应 `Pending` 并写入 `indexError: true` 与原 `indexErrorMsg`。在每个有剩余工作或异常的文档上建立轮次，保留正式索引、全文及词表版本。 |

暂时失败仍有旧重试次数的项迁为可执行，由新版 Worker 使用自己的重试策略。旧租约、退避时间和重试计数只用于辨别源状态。更早的 `mode=rebuild`、`waitingRebuild / rebuilding / rebuildError` 和旧词表版本字段若仍存在，通过原生 Mongo 读取并按历史迁移的归属规则核对后再映射。此前的两支 4.17.1 脚本可在 `1a9668cb1` 查到，已于 `bffeaeb82` 从 PR 基线移除。

### 欠费和账单

- 旧 `BLOCKED_LOCK_TIME` 同时用于积分不足和知识库容量不足。按原错误原因区分，积分不足导致的失败恢复为相应待训练阶段，容量不足和其他最终失败保留原业务错误。
- 发布时按团队读取当前余额。有可执行工作且余额不足时，文档发布为 `paused_unpaid`（待处理 QA 随集合/知识库清理，不单独按 30 天过期）。余额满足检查的文档发布为 `active`。[充值恢复](../../../../packages/service/core/dataset/training/runtime.ts#L211) · [暂停对账恢复](../../../../projects/app/src/service/core/dataset/training/documentReconcile.ts#L12)
- 每篇待续跑或待处理异常的文档在发布时新建训练账单，按 `(migrationId, collectionId)` 派生确定性 `ObjectId` 并绑定到 `collection.training.usageId`。历史账单保留原用量，新账单从零开始承接后续工作。

## 已有索引如何处理

- 已完成分块沿用原 `_id`、`indexes[].dataId`、向量和全文记录。`indexStatus: 'indexed'` 与字段缺失均为完成态。普通分块无需为本次升级重算 Embedding 或回填状态。新版向量召回仍按 `indexes.dataId` 反查分块，全文沿用现有存储路径。[完成态判断](../../../../packages/global/core/dataset/data/utils.ts#L64) · [向量召回](../../../../packages/service/core/dataset/search/defaultRecall/embeddingRecall.ts#L237) · [全文入口](../../../../packages/service/core/dataset/data/textStore.ts#L148)
- 真正待重建的分块保留旧索引至新版 Worker 提交。Worker 先生成新向量，再提交 Mongo 索引引用和全文写入，成功后回收被替换的向量。已有数据库物理索引继续按现行策略维护。[重建提交](../../../../projects/app/src/service/core/dataset/data/data.ts#L630)
- 孤儿向量沿用 `checkInvalidVector`。它按 `teamId + datasetId + indexes.dataId` 查引用，当前 Cron 只扫距执行时 2 到 6 小时的记录。窗口之外如有历史孤儿，单独做只读盘点，再按归属和引用校验决定是否清理。Milvus 全文随向量行维护，其他后端的孤儿全文记录可按 `dataset_data_texts.dataId` 回查分块。[孤儿向量判定](../../../../projects/app/src/service/common/system/cronTask.ts#L101) · [Cron 扫描窗口](../../../../projects/app/src/service/common/system/cron.ts#L45)

## 冲突与回退

迁移以 `teamId / datasetId / collectionId` 和已知 `dataId` 确认归属。已删除文档的任务单独计数。遇到已有新版训练轮次时，保留该轮次并报告冲突。

准备阶段失败时，后续重试沿用已提交的快照回执。发布前核对失败时，按来源或文档 ID 复核并修正对应数据。首次发布前中断，重试会重新核对全部目标。部分发布后，重试核对轮次集合摘要及尚未发布的目标，已发布文档继续保留 Worker 进度。已写入但缺少摘要的试运行回执需要从切换前备份恢复后重新准备。

源字段有误时，从管理页的错误明细读取 `sourceStage` 和 `id`，对照切换备份确认正确值。`legacyTasks` 对应任务快照，`remainingData` 对应分块快照。对尚无 `receipt` 的对应记录写入 `repair`，保留原始 `source` 供核对。以下示例补回分块的旧错误原因。

```js
db.getCollection('migration_20261125_dataset_training_data').updateOne(
  { _id: ObjectId('000000000000000000000001'), receipt: { $exists: false } },
  { $set: { repair: { indexErrorMsg: '原始错误原因' } } }
)
```

将示例中的 `_id` 和错误原因换成复核后的实际值，确认 `matchedCount` 为 `1` 后在管理页重试。任务快照可修正 `q`、`a`、`imageId`、`indexes`、`imageDescMap`、`dataMetadata`、`chunkIndex`、`indexSize` 和 `errorMsg`。分块快照只接受 `indexErrorMsg`。迁移用冻结值核对归属、关联 ID 和分块状态。同一个事务写入修正后的 `source`、工作项和回执，并移除 `repair`。发布阶段的错误按失败明细定位到对应文档，解决写入冲突后继续发布。[修复字段](../../../../projects/app/src/migration/tasks/4180/20261125_migrate_dataset_document_training/records.ts)

若发布前中止切换，从切换前的同一备份恢复旧任务及其迁移标记、受影响的目标数据、图片 TTL 和迁移执行状态，再清理本次快照。确认需要续跑的旧任务仍可读取后再启用旧链路。文档开始续跑后按前向修复处理，保留旧表与迁移快照供复核。

## 迁移验收

- [ ] 用升级库副本核对普通任务、重建阶段、欠费和已完成索引的迁移结果。确认重复的 `parse` 只发布最后一条，首次空库完成全部阶段。
- [ ] 中断快照复制后验证可继续。模拟 TTL 清理尚未复制的旧记录，确认快照缺口可以从备份补齐。
- [ ] 在写入业务数据和旧表标记后、保存游标前中断。重试应复用回执。清理已完成迁移的快照后再次扫描，确认按旧表标记跳过已迁任务。
- [ ] 使用真实 Redis 运行训练 Worker 和对账。准备阶段确认待迁文档仍无训练状态，其他文档的训练与欠费清理继续运行。发布后确认迁入文档接续训练。
- [ ] 在核对阶段模拟 QA 正文、分块正式索引引用或回执不一致，确认失败明细定位到相应记录，并且待迁文档的训练状态和续跑账单均未发布。
- [ ] 在首次发布前和部分发布后分别中断。确认修改待发布内容或插入额外轮次会阻断重试，已发布轮次保留 Worker 已推进的状态和用量。
- [ ] 抽查历史分块检索、失败与欠费状态，并在恢复待迁知识库写入前复核迁移计数。
