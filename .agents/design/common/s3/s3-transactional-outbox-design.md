# S3 跨库一致性：统一 Transactional Outbox 设计方案

- **基线**：PR `#8704` 合入后（`baa20766af`），头像与知识库上传/Skill 创建异常分支已闭环。
- **目标**：彻底消灭业务层的 S3 物理直删与事务外队列直投，将 `s3_ttls` 升级为与主数据库同库、同事务的唯一 S3 生命周期 Outbox，并由 ESLint 静态规则锁死回退路径。

---

## 1. 第一性原理与核心不变量

数据库（MongoDB / 未来 OceanBase）与对象存储（S3）无分布式事务（2PC），所有跨库操作严格收敛为两条铁律：

1. **写入侧（Write-Ahead TTL）**：任何上传/拷贝必须先写 `s3_ttls(minioKey, 临时 TTL)` 再写 S3；仅在业务 DB 事务提交时原子 `removeS3TTL` 转正。异常/回滚 `catch` 严禁物理删 S3，全权交由 TTL 回收。
2. **删除侧（Transactional Outbox — 正交目标 × 时机模型）**：业务层严禁直接删 S3 或直接投递 BullMQ `s3FileDelete`。一切删除统一通过 `scheduleS3Deletion` 写入 `s3_ttls`：
   - **目标（四选一互斥）**：`key`（单 `minioKey`）| `keys`（批量数组，DAL 自动按 500 分片）| `prefix`（单个作用域前缀，强制末尾 `/`）| `prefixes`（批量作用域前缀，DAL 去重并单次 `insertChunked` 写入）
   - **时机（二选一）**：
     - `delayMs > 0`：纯写延迟 TTL，等 Cron 到期回收（所有头像统一 60s，移除 24h 特例；Sandbox 旧代次 60s）。
     - `delayMs === 0`：事务内写 `expiredTime = now`，拿到本次精确落库的 `records[]` 后，在 `tx.afterCommit`（无 `tx` 则当下）调用 `flushS3TtlRecords(records)` **仅针对当前记录**投递 `addS3DelJob`，无需扫表或抢 Cron 锁。
   - **完成条件**：入队后保留登记。Worker 完成对象和派生文件清理，或确认头像仍被引用而无需删除，才按 `ttlId` 清除对应登记。投递失败、队列任务丢失、物理删除或 Mongo 确认失败时，**10 分钟 Cron** 仍能扫描到未结清的记录。Multipart 仍由调度器直接中止分片后清理登记。
   - **会话前缀已知边界**：单/批量会话与整源清理统一按前缀批量登记 0s Outbox，明确不处理固定/可复用 `chatId` 删后重建场景下的重放误删问题，避免引入事务前列举快照、本地落盘缓冲与额外删除延迟。
3. **单一出口**：
   - 唯一允许调用 `addS3DelJob` 的模块：`packages/service/common/s3/lifecycle/dispatcher.ts`（`flushS3TtlRecords` 仅限 `common/s3/utils.ts` 与底层基类/调度器调用，`dispatchS3TtlRecord` 仅限 `common/s3/lifecycle/cleanup.ts` 调用）。
   - 唯一允许业务期调用 S3 物理删除的模块：`packages/service/common/s3/queue/delete.ts`（BullMQ Worker）。
   - 例外白名单：基础设施健康检查/探针（`buckets/base.ts`、`probe.ts`）与一次性历史迁移脚本（`migration/tasks/`）。
   - `uploadFileByBody` / `uploadChatFile` 的 `expiredTime` 支持 `Date | null | undefined`：`undefined` 默认写 1h TTL；`Date` 按值写 TTL；显式传 `null` 表示对象不过期（不写 `s3_ttls`，`accessUrl` 签名有效期回退到系统默认 `getStorageFileUrlExpiredDays() * 24`）。`invoke.ts` 改为 `expiredTime: null` 并移除无用的 `removeS3TTL`。

---

## 2. 核心契约与边界约束

### 2.1 `s3_ttls` 三选一模型（零存量迁移）

```ts
type S3TtlDomainDTO = {
  _id: string;
  bucketName: string;
  expiredTime: Date;
  // 三选一严格互斥（Zod 校验）；存量数据均为 minioKey，100% 兼容
  minioKey?: string;
  keys?: string[];     // 单条上限 500（对齐 S3 DeleteObjects 1000 上限并远低于 16MB BSON）
  prefixKey?: string;  // 强制非空、不含 ".."、至少 2 级路径且以 "/" 结尾
  multipart?: S3MultipartTtlDomainDTO; // 仅允许与 minioKey 共存
};
```

- **索引**：保留既有 `{ expiredTime: 1 }`、`fg_s3_ttls_expired_time_id`（`{ expiredTime: 1, _id: 1 }`）、`{ bucketName: 1, minioKey: 1 }`；`keys`/`prefixKey` 仅写不查，无需额外索引。
- **并发去重与转正互斥**：
  - 单文件、批量和前缀任务都以 `ttlId = record._id` 投递，`jobId = s3-ttl-<bucket>|<ttlId>`。同条登记重复投递复用在途任务，失败任务可重新激活。相同目标的不同登记独立结清。
  - 普通 `minioKey` 记录引入可选标记字段 `deleting?: boolean`（无需额外索引）：`dispatcher.ts` 投递 `addS3DelJob` 前先按 `_id` 原子执行 `claimForDeletion`（`$set: { deleting: true }`），而 `removeS3TTL`（`deleteByKey` / `deleteByKeys`）先按 `deleting: { $ne: true }` 删除可转正记录，再核查目标 key 是否存在 `deleting: true` 认领记录——命中则抛出 `S3TtlClaimedForDeletionError` 中止业务事务（覆盖聊天附件保存、知识库集合创建、沙盒归档转正等所有调用方），未命中且无记录则返回 `0` 保持永久文件幂等复用。转正先胜则 `claimForDeletion` 返回 `false` 跳过入队；回收先胜且即便随后 Redis 投递失败，记录仍保留并维持 `deleting: true` 供 Cron 幂等重试。
- **滚动升级与回滚窗口兼容影响**：
  - 向前兼容：新版 `findExpired` 对单条解析异常记错跳过而不阻断整批，存量 `minioKey` 记录 100% 兼容。
  - 新 Worker 兼容缺少 `ttlId` 的旧任务，只执行原有清理。旧 Worker 消费新任务后不会结清登记，新版可幂等重试。旧调度器仍可能在入队后清登记，全部副本升级后才具备完整补偿能力。无需改表或迁移。
  - 滚动升级 / 回滚窗口：
    - 新版写入的 `keys` / `prefixKey` 记录不含 `minioKey`，若集群滚动升级期间旧副本（或回滚至旧版本）的 Cron 扫到此类记录，旧版 `S3TtlDomainSchema`（要求 `minioKey` 必填）会触发 `parseRepoRows` Warn & Skip 并报错日志，不会破坏数据；相关删除意图会安全滞留在 `s3_ttls`，待新版副本接管 Cron 后自动消费完成（不承诺旧版本反向排空新版 `keys`/`prefixKey` 记录）。
    - 归档 `claimForDeletion` 互斥协议要求在 2 小时归档 Write-Ahead TTL 到期前完成滚动替换（常规滚动发布在数分钟内完成；若长周期灰度超过 2 小时，需先下线旧副本 Cron，确保到期归档由新版 Cron 统一按 `claimForDeletion` 认领）。

### 2.2 统一门面 `scheduleS3Deletion`

```ts
type S3DeletionTarget =
  | { key: string; keys?: never; prefix?: never; prefixes?: never }
  | { keys: readonly string[]; key?: never; prefix?: never; prefixes?: never }
  | { prefix: string; key?: never; keys?: never; prefixes?: never }
  | { prefixes: readonly string[]; key?: never; keys?: never; prefix?: never };

scheduleS3Deletion(params: S3DeletionTarget & {
  bucketName: keyof typeof S3Buckets;
  delayMs?: number; // 默认 S3_OBJECT_DELETE_DELAY_MS(60s)；0 = 立即删
  tx?: DbSession;
}): Promise<void>
```

- `key` + `delayMs > 0`：走 `extendExpirationUpsert`（`$max` 防缩短上传期 1h TTL）。
- `key` + `delayMs === 0`：走 `expireNowUpsert`（`$min` 原地复用既有非 multipart TTL，防 Temp 等重复派发）拿精确 `_id` 记录，`afterCommit` 立即冲刷。
- `keys` / `prefix` / `prefixes`：走 `createBatchKeys`（500 分片 `insertChunked`）/ `createPrefix` / `createPrefixes`（去重 + `insertChunked`）；`delayMs === 0` 时 `afterCommit` 立即冲刷。

---

## 3. 分阶段改动点清单

### Phase 1 · DAL 与队列去重
- `packages/dal/db/repos/s3Ttl/mongo/schema.ts`：`minioKey` 改为可选，新增 `keys: [String]`、`prefixKey: String`，保留存量索引。
- `packages/dal/db/repos/s3Ttl/repo.type.ts`：三选一互斥 Schema、`prefixKey` 安全路径校验、`multipart` 仅配 `minioKey`；新增 `createBatchKeys`、`createPrefix`、`createPrefixes`。
- `packages/dal/db/repos/s3Ttl/mongo/repo.ts`：实现 `createBatchKeys`（去重 + 500 分片 `insertChunked`）、`createPrefix`、`createPrefixes`（去重 + `insertChunked`）；扩展 `S3_TTL_PROJECTION` 与 `findExpired`。
- `packages/dal/redis/bullmq/services/s3FileDelete.ts`：新任务必须携带 `ttlId`，作为去重和完成确认的依据。

### Phase 2 · 调度器与统一门面
- `packages/service/common/s3/lifecycle/dispatcher.ts` & `packages/service/common/s3/lifecycle/cleanup.ts`：
  - 将纯分发逻辑（`dispatchS3TtlRecord`、`flushS3TtlRecords`）拆入 `dispatcher.ts`（不引入 `system/cron`，避免 S3 公共入口提前加载 `node-cron`），作为唯一 `addS3DelJob` 业务调用出口；
  - `cleanup.ts` 保留 `clearExpiredMinioFiles` 与 Cron（`*/10 * * * *`，`lockMinuted: 9`）。
- `packages/service/common/s3/utils.ts`：升级 `scheduleS3Deletion` 实现正交 `3 × 2` 契约（单 key 0s 走 `expireNowUpsert`），对接 `tx.afterCommit(() => flushS3TtlRecords(records))`。
- `packages/service/common/s3/buckets/base.ts`：`scheduleOwnedMultipartObjectCleanup` 改写 0s Outbox 并即时冲刷，移除 `addDeleteJob`；`uploadStreamWithMultipart` 将 Write-Ahead 对象 TTL 与临时 Multipart Abort TTL 拆分为两条独立记录，防完成合并后清标记失败丢失最后一条清理记录；`uploadFileByBody`（及 `contracts/type.ts`、`sources/chat/`）的 `expiredTime` 支持 `Date | null`（`null` 不写 TTL，`accessUrl` 回退系统默认短链有效期）。
- `packages/service/support/invoke/invoke.ts`：`handleFileUpload` 传 `expiredTime: null` 并删除无用的 `removeS3TTL`。

### Phase 3 · Chat / Dataset / Skill 域迁移
- `packages/service/common/s3/sources/chat/index.ts`：内部封装 `getChatDeletePrefixes`（规范末尾 `/`、过滤 SDK 非法/超长前缀、标识段含 `/` 或 `%` 时仅登记编码前缀防止误伤相邻会话目录、涵盖 `private`/`public` 与 `legacyPrefix`），提供单条与批量 `scheduleChatFilesDeletionByPrefix(es)`，清理直投队列方法 `deleteChatFilesByPrefix` / `deleteChatFileByKey`。
- `packages/service/core/chat/delete.ts`：单/批量删会话按有界批次（100）包入 `runInTransaction`，同事务批量写 `prefixes(0s)`（明确不处理 `chatId` 复用重放误删）；整源删（App/Skill 删除）先删子表再在最终删 `MongoChat` 同事务写整源 `prefixKey(0s)`，提交后立即冲刷。
- `packages/service/core/dataset/controller.ts` & `packages/service/core/dataset/collection/controller.ts`：`delDatasetRelevantData` 与 `delCollection` 事务内直接 `scheduleS3Deletion(keys/prefix, 0s, tx)`，彻底删除 `cleanupJobs` 返回值与 `dispatchDatasetStorageCleanup`。
- `packages/service/core/dataset/delete/processor.ts` & `projects/app/src/pages/api/core/dataset/collection/delete.ts` & `projects/app/src/pages/api/core/dataset/update.ts`：移除事务外 `dispatchDatasetStorageCleanup`；同步清理 `S3DatasetSource` 直投方法 `deleteDatasetFile*`。
- `packages/service/core/ai/skill/delete/processor.ts` & `packages/service/core/ai/skill/package/storage.ts` & `packages/service/common/s3/sources/skill/index.ts`：删除 Worker 移入最终硬删事务内写 `prefixKey(0s)`；清理 `deleteSkillAllPackages` / `deleteSkillPackagesByPrefix` / `deleteSkillPackage`。
- `packages/service/core/ai/sandbox/application/skillEdit/runtime.ts`：移除 inspect 失败分支的 `deleteSkillPackage`，直接依赖上传自带的 1h TTL 回收。

### Phase 4 · Sandbox / Avatar / Temp 域迁移
- `packages/service/core/ai/sandbox/infrastructure/instance/repository.ts` & `packages/service/core/ai/sandbox/application/lifecycle/runner.ts`：`advanceSandboxOperation` / `deleteClaimedSandboxRecord` 支持可选 `tx`；`runner` 支持 `onAdvanceTx`、`onDeleteTx` 事务钩子以及 `legacyTerminalPhases`（滚动升级兼容 `archiveDeleted`）。
- `packages/service/common/s3/sources/sandbox/index.ts` & `packages/service/core/ai/sandbox/application/archive.ts` & `packages/service/core/ai/sandbox/application/resource.ts`：
  - `uploadArchiveStream` 支持可选 `expiredTime`；运行期归档传 2h Write-Ahead TTL（4.18.0 迁移路径不传以保持迁移归档持久）；`sizeBytes <= 0` 不再调用 `deleteArchiveObject`（有 `expiredTime` 时由 TTL 兜底，无 `expiredTime` 时走 `scheduleS3Deletion(0s)`）。
  - `archiveUploaded` 推进事务内：`removeS3TTL(newKey, tx)` 并校验 `deletedCount >= 1`（防超 2h 慢上传已被 Cron 回收后误删容器与卷）+ 旧代次 `scheduleS3Deletion(oldKey, 60s, tx)`，移除 `deleteSupersededSandboxArchives`。
  - 删除沙盒移除同步 `archiveDeleted` 步骤（通过 `legacyTerminalPhases: ['archiveDeleted']` 兼容升级前在途记录），改为 `onDeleteTx` 同事务仅登记当前被删实例的唯一代次 `storage.archive.objectKey`（0s Outbox，避免可复用 `sandboxId` 前缀在延迟执行时误删重建沙盒的新归档），移除 `deleteSandboxArchives` 与 `deleteArchiveObject`（4.18.0 迁移脚本直调 `removeObject`）。
- `packages/service/common/s3/sources/avatar/index.ts`：删除 `SITE_AVATAR_DELETE_DELAY_MS`（24h），所有头像统一 `S3_OBJECT_DELETE_DELAY_MS`（60s）。
- `packages/service/common/s3/sources/temp/index.ts`：`cleanup(key)` 改为 `scheduleS3Deletion({ bucketName: 'private', key, delayMs: 0 })`，移除物理 `removeObject` 直删。

### Phase 5 · ESLint 静态护栏与测试回归
- `scripts/eslint/noDirectS3Delete.mjs` & `scripts/eslint/fastgptPlugin.mjs` & `eslint.config.mjs` & `scripts/eslint/noS3IoInTransaction.mjs`：新增 `fastgpt/no-direct-s3-delete` 规则锁死业务层直删、队列直投与 `flushS3TtlRecords`/`dispatchS3TtlRecord` 绕过调用（仅白名单放行 `dispatcher.ts`、`queue/delete.ts`、`buckets/base.ts`、`probe.ts`、`migration/tasks/`）；`noS3IoInTransaction.mjs` 同时拦截事务回调内调用 S3 Outbox/TTL 写方法时漏传 `tx`/`session`。
- 回归单测与端到端集成测试（`packages/service/test/integrations/s3/outbox.integration.test.ts`）：覆盖 DAL 四目标/500 分片/前缀校验、`dispatcher.ts` 零扫表冲刷与失败保留、Chat/Dataset/Skill/Sandbox 事务提交与回滚、Redis 宕机后 Cron 补发恢复、ESLint 规则正反向用例。

---

## 4. 待办清单（TODO）

- [x] 基于最新 `upstream/main` 创建新分支 `feat/s3-transactional-outbox`
- [x] Phase 1：完成 `s3_ttls` DAL 扩展与 `s3FileDelete` 队列 `ttlId` + DAL 单测
- [x] Phase 2：完成 `dispatcher.ts` 统一分发 / `flushS3TtlRecords` / 10 分钟 Cron 与 `scheduleS3Deletion` 门面 + 单测
- [x] Phase 3：迁移 Chat / Dataset / Skill 三个业务域，删除事务外队列直投与旧方法 + 回归测试
- [x] Phase 4：迁移 Sandbox（归档 TTL + 旧代次延迟删 + 删除前缀进事务）、统一头像 60s 与 Temp 清理 + 回归测试
- [x] Phase 5：新增 `fastgpt/no-direct-s3-delete` ESLint 规则、补齐端到端集成测试，通过全套回归、`lint:diff` 与 `@fastgpt/app typecheck`
