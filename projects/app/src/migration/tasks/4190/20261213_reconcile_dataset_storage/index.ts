import { z } from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';

export const DATASET_STORAGE_MIGRATION_ID = '20261213_reconcile_dataset_storage';

const count = z.number().int().nonnegative();
const checkpointSchema = z.object({
  storeKey: z.string().min(1),
  before: count,
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  after: z.string().min(1).max(128).nullable(),
  chunks: count,
  matched: count,
  scheduled: count,
  skipped: count,
  skippedIds: z.array(ObjectIdSchema).max(10),
  vectors: count,
  protectedCount: count,
  retired: count,
  chunksDone: z.boolean(),
  vectorsDone: z.boolean()
});

/**
 * 管理员在旧节点退出、确认库对应关系后手动启动。存量规模未知，正反向按主键分批续跑。
 * 失败保留当前批次起点，按原引用和任务登记幂等重放。完成表示扫描、投递和只读文件核查完成，
 * 实际补写与删除由现有训练队列和 vector_tasks 分别负责。
 */
export async function reconcileDatasetStorage(context: SystemMigrationContext) {
  const service = await import('./service');
  const { running, succeeded } = SystemMigrationStatusEnum;
  const previous = await context.getCheckpoint(checkpointSchema);
  await context.reportProgress({ key: 'chunks', status: running, current: previous?.chunks ?? 0 });
  await context.assertActive();
  const state = previous ?? {
    ...(await service.readBounds()),
    lastId: null,
    after: null,
    chunks: 0,
    matched: 0,
    scheduled: 0,
    skipped: 0,
    skippedIds: [] as string[],
    vectors: 0,
    protectedCount: 0,
    retired: 0,
    chunksDone: false,
    vectorsDone: false
  };
  service.assertSameStore(state.storeKey);
  if (!previous) await context.saveCheckpoint({ ...state });
  let retrying = (await context.getFailedRecords()).length > 0;
  while (!state.chunksDone) {
    await context.assertActive();
    const batch = await service.scanChunks(context, state);
    if (batch) {
      state.chunks += batch.scanned;
      state.lastId = batch.lastId;
      state.matched += batch.matched;
      state.scheduled += batch.scheduled;
      state.skipped += batch.skipped;
      state.skippedIds = [...state.skippedIds, ...batch.skippedIds].slice(0, 10);
    } else state.chunksDone = true;
    await context.assertActive();
    if (retrying) {
      await context.reportFailedRecords([]);
      retrying = false;
    }
    await context.saveCheckpoint({ ...state });
    await context.reportProgress({ key: 'chunks', status: running, current: state.chunks });
  }
  await context.reportProgress({ key: 'chunks', status: succeeded, current: state.chunks });
  await context.reportProgress({ key: 'vectors', status: running, current: state.vectors });
  while (!state.vectorsDone) {
    await context.assertActive();
    const batch = await service.scanVectors(context, state);
    if (batch) {
      state.vectors += batch.scanned;
      state.after = batch.after;
      state.retired += batch.retired;
      state.protectedCount += batch.protectedCount;
    } else state.vectorsDone = true;
    await context.assertActive();
    await context.saveCheckpoint({ ...state });
    await context.reportProgress({ key: 'vectors', status: running, current: state.vectors });
  }
  await context.reportProgress({ key: 'vectors', status: succeeded, current: state.vectors });
  await context.reportProgress({ key: 'files', status: running, current: 0 });
  await context.assertActive();
  const { inspectFiles } = await import('./files');
  const files = await inspectFiles(context).catch(() => {
    context.signal.throwIfAborted();
    throw new Error('Unable to inspect dataset and chat files. Check storage access and retry.');
  });
  await context.assertActive();
  await context.reportProgress({ key: 'files', status: succeeded, current: files.files });
  const { chunks, scheduled, skipped, vectors, retired, protectedCount } = state;
  return {
    chunks,
    scheduled,
    skipped,
    skippedIds: state.skippedIds.join(', ') || '-',
    vectors,
    retired,
    protectedCount,
    ...files
  };
}
