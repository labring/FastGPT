import { z } from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  alignOutLinkAppOwnershipBatch,
  readOutLinkOwnershipAlignBounds,
  readOutLinkOwnershipBatchIds,
  validateOutLinkAppOwnershipBatch
} from './service';

const AlignCursorSchema = z.object({
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema,
  alignedCount: IntSchema,
  deduplicatedCount: IntSchema,
  orphanCount: IntSchema,
  total: IntSchema,
  completed: z.boolean()
});

const ValidationCursorSchema = z.object({
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema,
  completed: z.boolean()
});

const CheckpointSchema = z.object({
  align: AlignCursorSchema,
  validation: ValidationCursorSchema.optional()
});

type AlignOutLinkOwnershipCheckpoint = z.infer<typeof CheckpointSchema>;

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
 * 已对齐记录零写入跳过，支持任意中断恢复与安全重复执行。
 */
export const alignOutLinkAppOwnership = async (
  context: SystemMigrationContext
): Promise<SystemMigrationResultData> => {
  // 1. 初始化或恢复断点，固定 outlinks 的 _id 上界与初始总量。
  let checkpoint: AlignOutLinkOwnershipCheckpoint | undefined =
    await context.getCheckpoint(CheckpointSchema);
  if (!checkpoint) {
    await context.reportProgress({ key: 'align', status: SystemMigrationStatusEnum.running });
    context.signal.throwIfAborted();
    await context.assertActive();
    const { endId, total } = await readOutLinkOwnershipAlignBounds();
    checkpoint = {
      align: {
        endId,
        lastId: null,
        scanned: 0,
        alignedCount: 0,
        deduplicatedCount: 0,
        orphanCount: 0,
        total,
        completed: false
      }
    };
    await context.saveCheckpoint(checkpoint);
  }

  const alignFailures = new Map<string, SystemMigrationFailedRecord>();
  let validationFailures: SystemMigrationFailedRecord[] = [];
  for (const failure of await context.getFailedRecords()) {
    if (failure.stageKey === 'validation') {
      validationFailures.push(failure);
    } else if (failure.stageKey === 'align') {
      alignFailures.set(String(failure.data.id), failure);
    }
  }

  const allFailures = (): SystemMigrationFailedRecord[] => [
    ...alignFailures.values(),
    ...validationFailures
  ];

  let stage = checkpoint.align;
  await context.reportProgress({
    key: 'align',
    status: SystemMigrationStatusEnum.running,
    current: stage.scanned,
    total: stage.total
  });

  const processBatch = async (ids: string[]) => {
    context.signal.throwIfAborted();
    await context.assertActive();
    const result = await alignOutLinkAppOwnershipBatch({
      ids,
      batchSize: systemMigrationBatchSize,
      assertActive: context.assertActive,
      signal: context.signal
    });
    for (const id of ids) {
      alignFailures.delete(id);
    }
    for (const [id, message] of result.failures) {
      alignFailures.set(id, {
        stageKey: 'align',
        data: { id },
        reason: { message: message.slice(0, 500) }
      });
    }
    return result;
  };

  // 2. 先重试上次遗留的对齐失败项与校验阶段发现的未对齐记录，确保已被游标越过的记录可自愈。
  const retryIds = Array.from(
    new Set([
      ...alignFailures.keys(),
      ...validationFailures.map((failure) => String(failure.data.id))
    ])
  );
  for (let offset = 0; offset < retryIds.length; offset += systemMigrationBatchSize) {
    const batchIds = retryIds.slice(offset, offset + systemMigrationBatchSize);
    const result = await processBatch(batchIds);
    const batchIdSet = new Set(batchIds);
    // 已转由本阶段重试的记录移出旧 validation 快照：成功项由后续校验复核，失败项归属 align 快照防重复。
    validationFailures = validationFailures.filter(
      (failure) => !batchIdSet.has(String(failure.data.id))
    );
    stage = {
      ...stage,
      alignedCount: stage.alignedCount + result.alignedCount,
      deduplicatedCount: stage.deduplicatedCount + result.deduplicatedCount,
      orphanCount: stage.orphanCount + result.orphanCount
    };
    checkpoint = { ...checkpoint, align: stage };
    await context.reportFailedRecords(allFailures());
    await context.saveCheckpoint(checkpoint);
  }

  // 3. 按 _id 升序分批推进至固定上界；错误快照始终先于 checkpoint 持久化。
  while (!stage.completed && stage.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batchIds = await readOutLinkOwnershipBatchIds({
      endId: stage.endId,
      lastId: stage.lastId,
      limit: systemMigrationBatchSize
    });
    if (batchIds.length === 0) break;

    const result = await processBatch(batchIds);
    if (alignFailures.size >= systemMigrationBatchSize * 10) {
      await context.fail({
        message: 'Too many outlink ownership alignment failures; inspect records before retrying',
        failedRecords: allFailures()
      });
    }

    await context.reportFailedRecords(allFailures());
    const nextScanned = stage.scanned + batchIds.length;
    stage = {
      ...stage,
      lastId: batchIds.at(-1)!,
      scanned: nextScanned,
      alignedCount: stage.alignedCount + result.alignedCount,
      deduplicatedCount: stage.deduplicatedCount + result.deduplicatedCount,
      orphanCount: stage.orphanCount + result.orphanCount,
      total: Math.max(stage.total, nextScanned)
    };
    checkpoint = { ...checkpoint, align: stage };
    await context.saveCheckpoint(checkpoint);
    await context.reportProgress({
      key: 'align',
      status: SystemMigrationStatusEnum.running,
      current: stage.scanned,
      total: stage.total
    });
  }

  if (alignFailures.size > 0) {
    await context.fail({
      message: 'Some outlink records failed ownership alignment; repair conflicts before retrying',
      failedRecords: allFailures()
    });
  }

  if (!stage.completed || stage.total !== stage.scanned) {
    stage = { ...stage, total: stage.scanned, completed: true };
    checkpoint = { ...checkpoint, align: stage };
    await context.saveCheckpoint(checkpoint);
  }

  await context.reportProgress({
    key: 'align',
    status: SystemMigrationStatusEnum.succeeded,
    current: stage.scanned,
    total: stage.total
  });

  // 4. 完成校验：按 _id 升序独立分批核验固定上界内所有存活应用的外链归属均与 apps.teamId 一致。
  const validation = (checkpoint.validation ??= {
    lastId: null,
    scanned: 0,
    completed: false
  });
  await context.reportProgress({
    key: 'validation',
    status: SystemMigrationStatusEnum.running,
    current: validation.scanned,
    total: Math.max(stage.total, validation.scanned)
  });

  while (!validation.completed && stage.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batch = await validateOutLinkAppOwnershipBatch({
      endId: stage.endId,
      lastId: validation.lastId,
      limit: systemMigrationBatchSize
    });
    if (batch.scanned === 0) break;

    if (batch.invalidRecords.length > 0) {
      const invalidFailedRecords: SystemMigrationFailedRecord[] = batch.invalidRecords.map(
        ({ id, message }) => ({
          stageKey: 'validation',
          data: { id },
          reason: { message: message.slice(0, 500) }
        })
      );
      // 整批通过后才推进校验游标，失败重试会先在 align 阶段重新处理这些记录再复检该批。
      await context.fail({
        message: 'OutLink app ownership alignment validation failed',
        failedRecords: invalidFailedRecords
      });
    }

    validation.lastId = batch.lastId;
    validation.scanned += batch.scanned;
    checkpoint = {
      ...checkpoint,
      validation: { ...validation }
    };
    await context.saveCheckpoint(checkpoint);
    await context.reportProgress({
      key: 'validation',
      status: SystemMigrationStatusEnum.running,
      current: validation.scanned,
      total: Math.max(stage.total, validation.scanned)
    });
  }

  if (!validation.completed) {
    validation.completed = true;
    checkpoint = {
      ...checkpoint,
      validation: { ...validation }
    };
    await context.saveCheckpoint(checkpoint);
  }

  if (validationFailures.length > 0) {
    validationFailures = [];
    await context.reportFailedRecords([]);
  }

  await context.reportProgress({
    key: 'validation',
    status: SystemMigrationStatusEnum.succeeded,
    current: validation.scanned,
    total: Math.max(stage.total, validation.scanned)
  });

  return {
    scannedCount: stage.scanned,
    alignedCount: stage.alignedCount,
    deduplicatedCount: stage.deduplicatedCount,
    orphanCount: stage.orphanCount
  };
};
