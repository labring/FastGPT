import { z } from 'zod';
import { IntSchema } from '@fastgpt/global/common/zod';
import type { SystemMigrationResultData } from '@fastgpt/global/migration/schema';
import type { SystemMigrationContext } from '@/migration/registry';
import { runOutLinkOwnershipCursorMigration } from '../outlink_ownership_shared/runner';
import { reconcileOutLinkChatOwnershipBatch, validateOutLinkChatOwnershipBatch } from './service';

const ReconcileCountersSchema = z.object({
  alignedOutLinkCount: IntSchema,
  reconciledChatCount: IntSchema,
  deduplicatedCount: IntSchema,
  orphanCount: IntSchema
});

/**
 * v4.18.1 升级后手动收尾迁移（依赖 `20261208_align_outlink_app_ownership`）：
 * 在集群所有旧版（v4.18.0 / v4.17.7）App/Pro 节点退出并排空在途对话写入后由管理员触发，
 * 针对全部存活应用的可恢复发布渠道（含已由启动迁移对齐至目标团队的渠道），按已绑定 `publishSource.id`
 * 及唯一可归属的未回填 `shareId` 复核并修复滚动升级期间被旧节点 `finalizeChatRound` 写回旧团队的会话归属，
 * 同时对齐窗口期内旧节点新增的跨团队渠道，并在 `validation` 阶段确认无残留未对齐渠道或会话后收敛为成功。
 *
 * 恢复策略：采用「分批断点续跑（`_id` 升序游标 + checkpoint + 完整错误快照）」。
 * 原因：需按局部索引逐渠道检查已绑定关联会话，总耗时随渠道与会话规模增长，支持任意中断续跑、校验失配自愈与重复幂等执行。
 */
export const reconcileOutLinkChatOwnership = (
  context: SystemMigrationContext
): Promise<SystemMigrationResultData> =>
  runOutLinkOwnershipCursorMigration({
    context,
    primaryStageKey: 'reconcile',
    countersSchema: ReconcileCountersSchema,
    initialCounters: () => ({
      alignedOutLinkCount: 0,
      reconciledChatCount: 0,
      deduplicatedCount: 0,
      orphanCount: 0
    }),
    mergeCounters: (previous, batch) => ({
      alignedOutLinkCount: previous.alignedOutLinkCount + batch.alignedOutLinkCount,
      reconciledChatCount: previous.reconciledChatCount + batch.reconciledChatCount,
      deduplicatedCount: previous.deduplicatedCount + batch.deduplicatedCount,
      orphanCount: previous.orphanCount + batch.orphanCount
    }),
    processBatch: reconcileOutLinkChatOwnershipBatch,
    validateBatch: validateOutLinkChatOwnershipBatch,
    buildResult: ({ scanned, counters }) => ({
      scannedCount: scanned,
      alignedOutLinkCount: counters.alignedOutLinkCount,
      reconciledChatCount: counters.reconciledChatCount,
      deduplicatedCount: counters.deduplicatedCount,
      orphanCount: counters.orphanCount
    }),
    messages: {
      tooManyFailures:
        'Too many outlink chat ownership reconciliation failures; inspect records before retrying',
      stageFailed:
        'Some outlink chat ownership records failed reconciliation; repair conflicts before retrying',
      validationFailed: 'OutLink bound chat ownership reconciliation validation failed'
    }
  });
