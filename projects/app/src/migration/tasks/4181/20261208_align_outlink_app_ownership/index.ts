import { z } from 'zod';
import { IntSchema } from '@fastgpt/global/common/zod';
import type { SystemMigrationResultData } from '@fastgpt/global/migration/schema';
import type { SystemMigrationContext } from '@/migration/registry';
import { runOutLinkOwnershipCursorMigration } from '../outlink_ownership_shared/runner';
import { alignOutLinkAppOwnershipBatch, validateOutLinkAppOwnershipBatch } from './service';

const AlignCountersSchema = z.object({
  alignedCount: IntSchema,
  deduplicatedCount: IntSchema,
  orphanCount: IntSchema
});

/**
 * v4.18.1 启动阻塞迁移：在启用应用团队租户作用域查询前，将历史（如 v4.18.0 `root` 跨团队代管）写入到
 * 登录团队下的 `outlinks`（Playground 与各发布渠道）统一对齐至关联 `apps.teamId` / `apps.tmbId`。
 *
 * 恢复策略：采用「分批断点续跑（`_id` 升序游标 + checkpoint + 完整错误快照）」。
 * 原因：大型 SaaS 实例 `outlinks` 规模可达数万至数十万条，不能假设在单一事务内全量完成；
 * 固定 `_id` 上界按批扫描，跨团队可恢复发布渠道在改写 `teamId` 前先分两遍对齐关联历史 `chats`：
 * Pass 1 为尚未回填会话绑定 `publishSource.id` 并同步迁入目标团队（避免后续 `20261104_backfill_chat_publish_source` 匹配失败，亦不将全量会话回填提升为启动阻塞），
 * Pass 2 为已回填及 v4.18.0（无 `shareId`）会话对齐 `teamId`（确保存量分享续聊及第三方渠道固定 `chatId` 对话不触发 `unAuthChat`），
 * 再在事务内以 CAS 原地对齐并处理已有目标记录（Playground 保留既有目标并去重、非 Playground 多渠道并存并拦截同 `shareId` 冲突），
 * 已对齐记录零写入跳过；滚动升级期间若旧节点在途回答在迁移完成后将 `chats.teamId` 写回旧团队，由旧节点退出后执行的
 * `20261208_reconcile_outlink_chat_ownership` 手动收尾任务按已绑定渠道 ID 最终收敛。
 */
export const alignOutLinkAppOwnership = (
  context: SystemMigrationContext
): Promise<SystemMigrationResultData> =>
  runOutLinkOwnershipCursorMigration({
    context,
    primaryStageKey: 'align',
    countersSchema: AlignCountersSchema,
    initialCounters: () => ({
      alignedCount: 0,
      deduplicatedCount: 0,
      orphanCount: 0
    }),
    mergeCounters: (previous, batch) => ({
      alignedCount: previous.alignedCount + batch.alignedCount,
      deduplicatedCount: previous.deduplicatedCount + batch.deduplicatedCount,
      orphanCount: previous.orphanCount + batch.orphanCount
    }),
    processBatch: alignOutLinkAppOwnershipBatch,
    validateBatch: ({ endId, lastId, limit }) =>
      validateOutLinkAppOwnershipBatch({ endId, lastId, limit }),
    buildResult: ({ scanned, counters }) => ({
      scannedCount: scanned,
      alignedCount: counters.alignedCount,
      deduplicatedCount: counters.deduplicatedCount,
      orphanCount: counters.orphanCount
    }),
    messages: {
      tooManyFailures:
        'Too many outlink ownership alignment failures; inspect records before retrying',
      stageFailed:
        'Some outlink records failed ownership alignment; repair conflicts before retrying',
      validationFailed: 'OutLink app ownership alignment validation failed'
    }
  });
