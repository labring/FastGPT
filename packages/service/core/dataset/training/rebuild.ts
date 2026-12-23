import { randomUUID } from 'node:crypto';
import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetRebuildTask } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionTrainingAdmissionDTO } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { isDatasetTrainingPausedStatus } from '@fastgpt/global/core/dataset/training/utils';
import { getLogger, LogCategories } from '../../../common/logger';
import { ApiHttpError } from '../../../common/http/apiError';
import {
  createTrainingUsages,
  ensureTrainingUsageItems
} from '../../../support/wallet/usage/controller';
import { cleanupUnusedDatasetSynonymMappings } from '../synonym/controller';
import { datasetSynonymService } from '../synonym/service';
import { enqueueDatasetTrainingBatch } from './runtime';

type Scope = { teamId: string; datasetId: string };
const collectionLimit = 100;
const chunkLimit = 1000;
const logger = getLogger(LogCategories.MODULE.DATASET.TRAINING);

/** 配置和准备任务同时生效。未准备完的库不能再次切换模型或词表。 */
export async function registerRebuild({
  scope,
  target,
  tx
}: {
  scope: Scope;
  target: { tmbId: string; vectorModelId: string } & (
    | { kind: 'embedding'; disableImageIndex: boolean }
    | { kind: 'synonym'; synonymVersion: number }
  );
  tx: DbSession;
}) {
  const next: DatasetRebuildTask = {
    ...target,
    runId: randomUUID(),
    step: 0,
    affectedDataCount: 0
  };
  if (!(await injectRepo(DatasetRepoToken).advanceRebuildTask({ ...scope, next, tx })))
    throw new ApiHttpError(409, 'Dataset index rebuild already in progress');
  return next;
}

/** 一篇文档可能跨多个事务。仅在它的最后一批创建或延续训练轮次。 */
async function startRounds(
  { teamId, datasetId }: Scope,
  task: DatasetRebuildTask,
  collections: DatasetCollectionTrainingAdmissionDTO[],
  tx: DbSession
) {
  if (!collections.length) return;
  const { tmbId, vectorModelId } = task;
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  // 切换向量模型前已确认无待处理工作，强制开启新账单轮次，避免沿用尚未关账的旧模型明细。
  const startsNewRound = task.kind === 'embedding';
  const newRounds = startsNewRound ? collections : collections.filter(({ training }) => !training);
  const usageIds = await createTrainingUsages(
    {
      teamId,
      tmbId,
      vectorModelId,
      datasetId,
      usageSubcategory: 'rebuild',
      bills: newRounds.map(({ _id, name }) => ({
        appName: name,
        trainingCollectionId: String(_id)
      }))
    },
    tx
  );
  const newUsageByCollection = new Map(
    newRounds.map(({ _id }, index) => [String(_id), usageIds[index]])
  );

  // 同义词重建按当前页复用文档账单，只补缺少的向量模型明细。
  if (!startsNewRound) {
    const reused = collections.flatMap(({ training }) => (training ? [training.usageId] : []));
    if (reused.length)
      await ensureTrainingUsageItems({ teamId, vectorModelId, usageIds: reused }, tx);
  }

  await datasetCollectionRepo.bulkUpdateTrainingForRebuild({
    teamId,
    datasetId,
    operations: collections.map(({ _id, training }) => {
      if (!startsNewRound && training) {
        return {
          collectionId: String(_id),
          kind: 'bump' as const,
          resumePaused: isDatasetTrainingPausedStatus(training.status)
        };
      }

      const usageId = newUsageByCollection.get(String(_id));
      if (!usageId) throw new Error('Document rebuild is missing its training usage');
      return {
        collectionId: String(_id),
        kind: 'startNewRound' as const,
        usageId,
        nextRevision: (training?.revision ?? 0) + 1
      };
    }),
    tx
  });
}

/** 同一库的准备按文档 ID 串行，只有页尾文档可能还没标完。已就绪文档可以并行训练。 */
async function preparePage(scope: Scope, task: DatasetRebuildTask, tx: DbSession) {
  const docs = injectRepo(DatasetCollectionRepoToken);
  const data = injectRepo(DatasetDataRepoToken);
  const page = await docs.listRebuildCollections({
    ...scope,
    collectionId: task.collectionId,
    inclusive: !!task.dataId,
    limit: collectionLimit,
    tx
  });
  const rows = await data.listRebuildPage({
    ...scope,
    collectionIds: page.map((doc) => doc._id),
    after:
      task.collectionId && task.dataId
        ? { collectionId: task.collectionId, dataId: task.dataId }
        : undefined,
    synonymVersion: task.kind === 'synonym' ? task.synonymVersion : undefined,
    limit: chunkLimit + 1,
    tx
  });
  // 第 1001 条只看归属，不参与写入。没有下一条时也要越过页尾的空文档。
  const lookahead = rows[chunkLimit];
  const batch = rows.slice(0, chunkLimit);
  const last = batch.at(-1);
  const partial = lookahead && last?.collectionId === lookahead.collectionId ? last : undefined;
  const cursor = lookahead ? last?.collectionId : page.at(-1)?._id;
  const visited = page.filter((doc) => cursor && doc._id <= cursor);
  const touched = new Set(batch.map((item) => item.collectionId));
  // 断点表明上批已标记过这篇文档。即使续跑前尾块消失，仍要为活跃文档开启轮次。
  if (task.dataId && task.collectionId) touched.add(task.collectionId);
  const ready = visited.filter((doc) => touched.has(doc._id) && doc._id !== partial?.collectionId);
  const disableImageIndex = task.kind === 'embedding' && task.disableImageIndex;
  const reset = visited.filter(
    (doc) =>
      !(task.dataId && doc._id === task.collectionId) &&
      (disableImageIndex || (doc.training && touched.has(doc._id)))
  );
  if (reset.length)
    await docs.prepareRebuildCollections({
      ...scope,
      ids: reset.map((doc) => doc._id),
      disableImageIndex,
      tx
    });
  // 末篇尚未写入新轮次，与并发删除、旧任务领取也必须产生写冲突。
  if (
    partial &&
    !(await docs.lockForChunkWrite({ ...scope, collectionId: partial.collectionId, tx }))
  )
    throw new Error('Rebuild collection changed');
  const changed = await data.markCollectionsRebuildPending({
    ...scope,
    dataIds: batch.map((row) => row._id),
    indexStatus:
      task.kind === 'embedding'
        ? DatasetDataIndexStageEnum.rebuildIndexPending
        : DatasetDataIndexStageEnum.rebuildSynonymPending,
    synonymVersion: task.kind === 'synonym' ? task.synonymVersion : undefined,
    tx
  });
  if (changed !== batch.length) throw new Error('Rebuild page changed');
  await startRounds(scope, task, ready, tx);
  const affectedDataCount = task.affectedDataCount + changed;
  const next =
    lookahead || page.length === collectionLimit
      ? {
          ...task,
          step: task.step + 1,
          collectionId: cursor,
          dataId: partial?._id,
          affectedDataCount
        }
      : undefined;
  // CAS 失败必须回滚本批的标记、账单和轮次；不能仅忽略进度更新。
  if (
    !(await injectRepo(DatasetRepoToken).advanceRebuildTask({ ...scope, expected: task, next, tx }))
  )
    throw new ApiHttpError(409, 'Dataset rebuild progress changed');
  if (!next && task.kind === 'synonym' && !affectedDataCount)
    await cleanupUnusedDatasetSynonymMappings({ ...scope, tx });
  return { next, affectedDataCount, collectionIds: ready.map((doc) => doc._id) };
}

/** 不在外层事务中循环。提交后即使 MQ 不可用，已发布的轮次也可由训练对账补投。 */
export async function runRebuild({
  scope,
  task: initial,
  assertValid
}: {
  scope: Scope;
  task: DatasetRebuildTask;
  assertValid?: () => void;
}) {
  let task = initial;
  while (true) {
    assertValid?.();
    const result = await runInTransaction(
      (tx) => preparePage(scope, task, tx),
      withMongoCommitTimeout([
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        DatasetDataRepoToken,
        UsageRepoToken,
        UsageItemRepoToken,
        ...(task.kind === 'synonym'
          ? [DatasetSynonymRepoToken, DatasetSynonymMappingRepoToken]
          : [])
      ])
    );
    if (result.collectionIds.length)
      await enqueueDatasetTrainingBatch({
        teamId: scope.teamId,
        collectionIds: result.collectionIds
      });
    if (!result.next) return result.affectedDataCount;
    task = result.next;
  }
}

/** 复用 App 补偿周期。由主库判定停滞，执行者每批仍须校验 runId 和 step。 */
export async function recoverDatasetRebuilds(assertValid: () => void) {
  for await (const { teamId, _id: datasetId, rebuildTask } of injectRepo(
    DatasetRepoToken
  ).iterateRebuildTasks(10 * 60 * 1000)) {
    try {
      assertValid();
      const scope = { teamId, datasetId };
      const dataset = await injectRepo(DatasetRepoToken).findActiveForEmbeddingSwitch({
        ...scope,
        useReadReplica: false
      });
      if (!dataset) continue;
      // 接管时只信当前配置，避免按已经失效的模型或词表版本继续准备。
      if (
        (dataset.vectorModelId &&
          normalizeEntityId(dataset.vectorModelId) !==
            normalizeEntityId(rebuildTask.vectorModelId)) ||
        (rebuildTask.kind === 'synonym' &&
          (await datasetSynonymService.getConfig({ ...scope, useReadReplica: false }))?.version !==
            rebuildTask.synonymVersion)
      )
        throw new Error('Dataset rebuild target changed');
      await runRebuild({ scope, task: rebuildTask, assertValid });
    } catch (error) {
      assertValid();
      if (isDbTransactionOutcomeUnknownError(error)) throw error;
      logger.error('Failed to resume dataset rebuild', { datasetId, error });
    }
  }
}
