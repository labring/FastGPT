import { toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { SystemMigrationStatusEnum as Status } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { chunk } from 'lodash-es';
import z from 'zod';
import type { SystemMigrationContext } from '@/migration/registry';
import { loadModelMigrationErrorTranslations, modelMigrationError as errorMessage } from './errors';
import {
  createBatchWriter,
  prepareMigration,
  readStageEndId,
  readStageIds,
  stages,
  validateBatch,
  type WriteStage
} from './service';
import { MissingDefaultModelError } from './utils';

const CursorSchema = z.object({
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  scanned: z.number().int().nonnegative(),
  completed: z.boolean()
});
const CheckpointSchema = z.object({
  appVersions: CursorSchema,
  datasets: CursorSchema,
  appIssues: CursorSchema
});

const initializeCursor = async (stage: WriteStage): Promise<z.infer<typeof CursorSchema>> => ({
  endId: await readStageEndId(stage),
  lastId: null,
  scanned: 0,
  completed: false
});
const failureKey = ({ data }: SystemMigrationFailedRecord) => `${data.target}:${data.id}`;

/**
 * 分批断点续跑，以固定的 _id 上界遍历存量版本和知识库。原地写入可重放，
 * 且错误快照先于游标保存，重试会先处理游标已越过的失败记录。
 */
export const cleanupInvalidModelsAndInitIssues = async (context: SystemMigrationContext) => {
  await loadModelMigrationErrorTranslations();
  const assertActive = async () => {
    context.signal.throwIfAborted();
    await context.assertActive();
  };

  await context.reportProgress({ key: 'preflight', status: Status.running });
  await assertActive();
  await prepareMigration(assertActive).catch((error: unknown) => {
    if (error instanceof MissingDefaultModelError) return context.fail({ message: error.message });
    throw error;
  });
  await context.reportProgress({ key: 'preflight', status: Status.succeeded });

  const checkpoint = (await context.getCheckpoint(CheckpointSchema)) ?? {
    appVersions: await initializeCursor('appVersions'),
    datasets: await initializeCursor('datasets'),
    appIssues: await initializeCursor('appIssues')
  };
  const previousFailures = await context.getFailedRecords();
  const failures = new Map(previousFailures.map((record) => [failureKey(record), record]));
  const writeBatch = createBatchWriter({ assertActive, signal: context.signal });

  const saveFailureSnapshot = async () => {
    await assertActive();
    await context.reportFailedRecords([...failures.values()]);
  };

  for (const stage of stages) {
    const cursor = checkpoint[stage];
    await context.reportProgress({ key: stage, status: Status.running, current: cursor.scanned });

    const processBatch = async (ids: string[]) => {
      const batchFailures = await writeBatch(stage, ids);
      const processedKeys = ids.map((id) => `${stage}:${id}`);
      if (stage === 'appVersions' && failures.size > 0) {
        const failedKeys = new Set(batchFailures.map(failureKey));
        const appIds = toUniqueEntityIds(
          processedKeys.flatMap((key) => {
            const appId = failures.get(key)?.data.appId;
            return typeof appId === 'string' && !failedKeys.has(key) ? [appId] : [];
          })
        );
        if (appIds.length > 0) {
          // 版本提交后仍保留失败记录，直到应用标记也已刷新，确保中途退出后可以重放。
          const appFailures = await writeBatch('appIssues', appIds);
          processedKeys.push(...appIds.map((id) => `appIssues:${id}`));
          batchFailures.push(...appFailures);
        }
      }
      for (const key of processedKeys) failures.delete(key);
      for (const record of batchFailures) failures.set(failureKey(record), record);
      await saveFailureSnapshot();
    };

    const failedIds = previousFailures.flatMap(({ data }) =>
      data.target === stage ? [ObjectIdSchema.parse(data.id)] : []
    );
    for (const ids of chunk([...new Set(failedIds)], stage === 'appVersions' ? 200 : 500)) {
      await processBatch(ids);
      await context.saveCheckpoint(checkpoint);
    }

    while (!cursor.completed) {
      await assertActive();
      const ids = await readStageIds(stage, cursor);
      const last = ids.at(-1);
      if (!last) break;
      await processBatch(ids);
      cursor.lastId = last;
      cursor.scanned += ids.length;
      await context.saveCheckpoint(checkpoint);
      await context.reportProgress({ key: stage, status: Status.running, current: cursor.scanned });
    }

    if (!cursor.completed) {
      cursor.completed = true;
      await context.saveCheckpoint(checkpoint);
    }
    await context.reportProgress({
      key: stage,
      status: Status.succeeded,
      current: cursor.scanned,
      total: cursor.scanned
    });
  }

  const validation = 'validation';
  await context.reportProgress({ key: validation, status: Status.running });
  let validated = 0;
  // 校验阶段每次对当前记录重新取上界，核验迁移期间可能发生的发版和知识库更新。
  for (const stage of ['datasets', 'appIssues'] as const) {
    const endId = await readStageEndId(stage);
    let lastId: string | null = null;
    while (true) {
      await assertActive();
      const ids = await readStageIds(stage, { endId, lastId });
      const last = ids.at(-1);
      if (!last) break;
      const invalidRows = await validateBatch(stage, ids);
      const previousFailureCount = failures.size;
      for (const record of invalidRows) {
        const key = failureKey(record);
        // 批次写入已经记录具体失败原因，复查只补充新发现的记录。
        if (!failures.has(key)) failures.set(key, record);
      }
      if (failures.size > previousFailureCount) await saveFailureSnapshot();
      lastId = last;
      validated += ids.length;
      await context.reportProgress({ key: validation, status: Status.running, current: validated });
    }
  }

  if (failures.size) {
    return context.fail({
      message: errorMessage('unresolvedReferences'),
      failedRecords: [...failures.values()]
    });
  }
  await context.reportProgress({
    key: validation,
    status: Status.succeeded,
    current: validated,
    total: validated
  });
  return {
    versions: checkpoint.appVersions.scanned,
    datasets: checkpoint.datasets.scanned,
    apps: checkpoint.appIssues.scanned
  };
};
