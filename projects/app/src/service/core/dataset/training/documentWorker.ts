import { randomUUID } from 'node:crypto';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  datasetTrainingMQService,
  type DatasetTrainingJobData
} from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import type { Job, Worker } from '@fastgpt/dal/redis/bullmq/types';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { isModelConfigError } from '@fastgpt/global/common/error/model';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { delay } from '@fastgpt/global/common/system/utils';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { isImageEmbeddingModel } from '@fastgpt/global/core/ai/model/utils';
import { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import {
  datasetDataDocumentTrainingStatusByMode,
  isDatasetDataDocumentTrainingStatus,
  isDatasetDataModelRebuild,
  isDatasetDataSynonymRebuild
} from '@fastgpt/global/core/dataset/data/utils';
import { getLLMMaxChunkSize, getMaxIndexSize } from '@fastgpt/global/core/dataset/training/utils';
import type {
  DatasetCollectionSchemaType,
  DatasetEntityType
} from '@fastgpt/global/core/dataset/type';
import type { AdminDatasetTrainingEnhanceResponse } from '@fastgpt/global/openapi/admin/dataset/training/api';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import type { ClientSession } from '@fastgpt/service/common/mongo';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';
import {
  getSystemInstanceConfig,
  onSystemInstanceConfigSnapshot
} from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { isProVersion } from '@fastgpt/service/common/system/constants';
import { isEmbeddingRequestError } from '@fastgpt/service/core/ai/embedding/error';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { cleanupUnusedDatasetSynonymMappings } from '@fastgpt/service/core/dataset/synonym/controller';
import { getDatasetSynonymTransformContext } from '@fastgpt/service/core/dataset/synonym/service';
import {
  createPendingDatasetData,
  createQaTrainingData
} from '@fastgpt/service/core/dataset/training/orchestration';
import {
  claimDatasetTrainingRun,
  clearDatasetTrainingProgress,
  hasActiveDatasetTrainingParse,
  lockDatasetTrainingRun,
  markDatasetTrainingItemRunning,
  markDatasetTrainingRebuildBatchRunning,
  type DatasetTrainingRun
} from '@fastgpt/service/core/dataset/training/mongo/progress';
import {
  enqueueDatasetTrainingBatch,
  pauseTeamDatasetTrainingRuns,
  settleDatasetTrainingRoundAfterWrite
} from '@fastgpt/service/core/dataset/training/runtime';
import {
  filterTrainingDataList,
  prepareDatasetIndexTrainingChunks
} from '@fastgpt/service/core/dataset/training/utils';
import { serviceEnv } from '@fastgpt/service/env';
import {
  checkDatasetIndexLimit,
  checkTeamAIPoints
} from '@fastgpt/service/support/permission/teamLimit';
import { pushLLMTrainingUsage } from '@fastgpt/service/support/wallet/usage/controller';
import { postDatasetTrainingEnhance } from '@fastgpt/service/thirdProvider/fastgptPro/api';
import {
  rebuildDatasetDataIndexes,
  updateDatasetDataByIndexes
} from '@/service/core/dataset/data/data';
import {
  getDatasetParseQuotaErrorCode,
  prepareDatasetCollectionParse
} from '@/service/core/dataset/queues/datasetParse';
import { generateDatasetQa } from '@/service/core/dataset/queues/generateQA';
import { getIndexTrainingBaseIndexes } from '@/service/core/dataset/queues/indexInput';
import { pushGenerateVectorUsage } from '@/service/support/wallet/usage/push';

const logger = getLogger(LogCategories.MODULE.DATASET.EMBEDDING);
const trainingPageSize = 128;

class DocumentTrainingRunLostError extends Error {}
class DocumentTrainingCommitError extends Error {}

const getWorkScope = (
  collection: Pick<DatasetCollectionSchemaType, '_id' | 'teamId' | 'datasetId'>
) => ({
  collectionId: collection._id,
  teamId: collection.teamId,
  datasetId: collection.datasetId
});

/** Job 完成和周期对账共用。补投仍可执行的工作，或在集合事务锁保护下结束空训练轮次。 */
export const reconcileDatasetTraining = async (collectionId: string): Promise<void> => {
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const datasetDataRepo = injectRepo(DatasetDataRepoToken);
  const collection = await datasetCollectionRepo.findActiveTrainingForReconcile({
    collectionId: String(collectionId)
  });
  if (!collection?.training) return;

  const scope = getWorkScope(collection);
  const dataset = await injectRepo(DatasetRepoToken).existsActive({
    id: String(collection.datasetId),
    teamId: String(collection.teamId),
    useReadReplica: false
  });
  if (!dataset) return;

  const hasRunnableWork = async (tx?: DbSession) =>
    Boolean(
      (await datasetQaTrainingService.exists({
        teamId: String(scope.teamId),
        datasetId: String(scope.datasetId),
        collectionId: String(scope.collectionId),
        status: 'active',
        tx
      })) ||
      (await datasetDataRepo.existsTrainingWork({
        teamId: String(scope.teamId),
        datasetId: String(scope.datasetId),
        collectionId: String(scope.collectionId),
        mode: 'runnable',
        synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
        useReadReplica: false,
        tx
      }))
    );

  const shouldEnqueue =
    collection.training.parse?.status === 'active' ||
    (await hasRunnableWork()) ||
    (await mongoSessionRun(async (session) => {
      const tx = bridgeClientSessionToDbSession(session);
      // 只有错误项或者全部完成时才进入写事务。和追加使用同一个文档的写锁，避免清掉新一轮工作。
      const locked = await datasetCollectionRepo.lockActiveTrainingForReconcile({
        collectionId: String(collectionId),
        tx
      });
      if (!locked?.training) return false;

      if (locked.training.parse?.status === 'active' || (await hasRunnableWork(tx))) {
        return true;
      }
      await settleDatasetTrainingRoundAfterWrite(scope, tx);
      // 最后一块提交后进程中断时，对账仍可回收旧词表，包括只剩其他错误项的轮次。
      await cleanupUnusedDatasetSynonymMappings(
        { teamId: String(scope.teamId), datasetId: String(scope.datasetId) },
        session
      );
      return false;
    }));

  if (shouldEnqueue) {
    await enqueueDatasetTrainingBatch({
      collectionIds: [collectionId],
      teamId: String(collection.teamId)
    });
  }
};

let concurrencyUpdate = Promise.resolve();
let unsubscribeSnapshot: (() => void) | undefined;

/** 快照可能连续下发；串行写入全局和本进程配置，避免旧快照最后覆盖新值。 */
const applyTrainingConcurrency = (concurrency: number) => {
  const updated = concurrencyUpdate.then(async () => {
    await datasetTrainingMQService.getQueue().setGlobalConcurrency(concurrency);
    const worker = datasetTrainingMQService.getWorker(
      (job) => processDatasetTraining(job.data.collectionId),
      concurrency
    );
    worker.off('completed', onTrainingCompleted).on('completed', onTrainingCompleted);
    return worker;
  });
  concurrencyUpdate = updated.then(
    () => undefined,
    () => undefined
  );
  return updated;
};

/** 注册文档 Worker，并根据文档并发配置热更集群和本进程。 */
export const initDatasetTrainingWorker = (): Promise<Worker<DatasetTrainingJobData>> => {
  unsubscribeSnapshot ??= onSystemInstanceConfigSnapshot((snapshot) => {
    void applyTrainingConcurrency(snapshot.performance.dataset.documentMaxProcess).catch(
      (error) => {
        logger.warn('Failed to reload dataset training concurrency', { error });
      }
    );
  });
  return applyTrainingConcurrency(getSystemInstanceConfig().performance.dataset.documentMaxProcess);
};

function onTrainingCompleted(job: Job<DatasetTrainingJobData>) {
  void reconcileDatasetTraining(job.data.collectionId).catch((error) => {
    logger.error('Failed to reconcile completed dataset training', {
      collectionId: job.data.collectionId,
      error
    });
  });
}

type DocumentTrainingContext = {
  collection: DatasetCollectionSchemaType;
  dataset: DatasetEntityType;
  scope: ReturnType<typeof getWorkScope>;
  ownership: DatasetTrainingRun;
  teamId: string;
  usageId: string;
  documentChunkMaxProcess: number;
  pendingProgressCleanup: Set<string>;
};

/** 同一 Job 逐轮处理解析、QA 和索引，直到工作清空或需要释放槽位。 */
async function processDatasetTraining(collectionId: string) {
  const runId = randomUUID();
  const ownership = { collectionId, runId };
  const collection = await claimDatasetTrainingRun(ownership);
  if (!collection?.training) return;

  try {
    const dataset = await injectRepo(DatasetRepoToken).findById({
      id: String(collection.datasetId),
      teamId: String(collection.teamId),
      activeOnly: true,
      useReadReplica: false
    });
    if (!dataset) return;

    const context: DocumentTrainingContext = {
      collection,
      dataset,
      scope: getWorkScope(collection),
      ownership,
      teamId: String(collection.teamId),
      usageId: collection.training.usageId,
      documentChunkMaxProcess:
        getSystemInstanceConfig().performance.dataset.documentChunkMaxProcess,
      pendingProgressCleanup: new Set()
    };

    for (;;) {
      // 解析和 QA 可能在执行期间被重新激活，每轮都从主库按可执行状态读取。
      const hasParse = await hasActiveDatasetTrainingParse(ownership);
      if (hasParse === null) return;
      if (hasParse) {
        if (!(await processParse(context))) return;
        await clearBatchProgress(context);
      }

      const qa = await processQa(context);
      if (qa === 'stopped') return;
      const indexes = await processIndexes(context);
      if (indexes === 'stopped' || (!hasParse && qa === 'empty' && indexes === 'empty')) return;
    }
  } finally {
    await clearDatasetTrainingProgress({ run: ownership }).catch((error) => {
      logger.error('Failed to clear document training progress', { collectionId, runId, error });
    });
  }
}

/** 解析文件并写入下游待办，解析失败后仍可继续处理独立追加的分块。 */
async function processParse(context: DocumentTrainingContext) {
  const { collection, dataset, scope, ownership, teamId, usageId } = context;
  // 解析前置同时校验知识库容量与 AI 积分，额度耗尽时先收敛整队待解析任务，避免批量文件继续读 S3/分块。
  if (!(await canStartWork(context, { checkDatasetCapacity: true }))) return false;
  const tmbId = String(collection.tmbId);
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const prepared = await runItem(context, {
    stage: TrainingModeEnum.parse,
    itemId: ownership.collectionId,
    run: () => prepareDatasetCollectionParse({ collection, dataset, teamId, tmbId, usageId }),
    markFailed: async (errorMsg, session) =>
      datasetCollectionRepo.failTrainingParse({
        collectionId: String(ownership.collectionId),
        runId: ownership.runId,
        errorMsg,
        tx: bridgeClientSessionToDbSession(session)
      })
  });
  if (prepared !== undefined) {
    const synonymVersion =
      prepared && prepared.trainingMode !== TrainingModeEnum.qa
        ? await getSynonymVersion(context)
        : undefined;
    const committed = await writeWhileOwned(ownership, async (session) => {
      const tx = bridgeClientSessionToDbSession(session);
      const parseUpdate = prepared?.collectionUpdate;
      const parseCollectionUpdate = parseUpdate
        ? parseUpdate.name !== undefined
          ? {
              name: parseUpdate.name,
              nameSortKey: buildDatasetCollectionNameSortKey(parseUpdate.name),
              ...(parseUpdate.rawTextLength !== undefined
                ? { rawTextLength: parseUpdate.rawTextLength }
                : {}),
              ...(parseUpdate.hashRawText !== undefined
                ? { hashRawText: parseUpdate.hashRawText }
                : {})
            }
          : {
              ...(parseUpdate.rawTextLength !== undefined
                ? { rawTextLength: parseUpdate.rawTextLength }
                : {}),
              ...(parseUpdate.hashRawText !== undefined
                ? { hashRawText: parseUpdate.hashRawText }
                : {})
            }
        : undefined;
      const completed = await datasetCollectionRepo.completeTrainingParse({
        collectionId: String(ownership.collectionId),
        runId: ownership.runId,
        ...(parseCollectionUpdate ? { update: parseCollectionUpdate } : {}),
        tx
      });
      if (!completed) return false;
      if (!prepared) return true;

      if (prepared.trainingMode === TrainingModeEnum.qa) {
        const sourceChunks = filterTrainingDataList({
          data: prepared.trainingData,
          maxToken: prepared.agentModelData ? getLLMMaxChunkSize(prepared.agentModelData) : Infinity
        });
        await createQaTrainingData({ scope: { ...scope, tmbId }, sourceChunks }, tx);
      } else {
        const indexStatus = datasetDataDocumentTrainingStatusByMode[prepared.trainingMode];
        if (!indexStatus)
          throw new Error(`Unsupported parse output mode: ${prepared.trainingMode}`);
        const data = prepareDatasetIndexTrainingChunks({
          data: prepared.trainingData,
          indexStatus,
          agentModel: prepared.agentModelData,
          vlmModel: prepared.vlmModelData,
          vlmModelConfigured: prepared.vlmModelConfigured,
          supportImageEmbedding: isImageEmbeddingModel(prepared.embeddingModelData)
        });
        await createPendingDatasetData(
          {
            scope: { ...scope, tmbId },
            data,
            indexStatus,
            indexSize: collection.indexSize,
            synonymVersion
          },
          tx
        );
      }
      return true;
    });
    if (!committed) return false;
    if (prepared?.paragraphUsage) await pushLLMTrainingUsage(prepared.paragraphUsage);
    if (prepared?.collectionUpdate.name) collection.name = prepared.collectionUpdate.name;
  }
  return Boolean(await stillOwnsRun(ownership));
}

/** 生成 QA 并返回本次 Job 可用于索引的剩余额度。 */
async function processQa(context: DocumentTrainingContext) {
  const { collection, dataset, scope, ownership, teamId, usageId } = context;

  // 原文成功裂变后立刻删除，子分块和删除在同一事务提交。
  const qaItems = await datasetQaTrainingService.list({
    teamId: String(scope.teamId),
    datasetId: String(scope.datasetId),
    collectionId: String(scope.collectionId),
    status: 'active',
    sort: 'chunkOrder',
    limit: trainingPageSize
  });
  const processItem = async (item: (typeof qaItems)[number]) => {
    const generated = await runItem(context, {
      stage: TrainingModeEnum.qa,
      itemId: String(item._id),
      run: async () => {
        const handle = await getTeamModelHandle({ teamId });
        const model = handle.getModelData(getDatasetModelReference(dataset, 'agent'), {
          type: 'llm'
        });
        const result = await generateDatasetQa({
          teamId,
          text: item.q,
          qaPrompt: collection.qaPrompt,
          model
        });
        const chunks = result.chunks.filter(({ q }) => Boolean(q));
        if (!chunks.length) throw new Error('QA 未生成有效结果');
        return { chunks, model, usage: result.usage };
      },
      markFailed: async (errorMsg, session) => {
        return datasetQaTrainingService.markFailed({
          teamId: String(scope.teamId),
          datasetId: String(scope.datasetId),
          collectionId: String(scope.collectionId),
          id: String(item._id),
          errorMsg,
          tx: bridgeClientSessionToDbSession(session)
        });
      }
    });
    if (!generated) return;

    const synonymVersion = await getSynonymVersion(context);
    const committed = await writeWhileOwned(ownership, async (session) => {
      const tx = bridgeClientSessionToDbSession(session);
      const deletedCount = await datasetQaTrainingService.deleteOne({
        id: String(item._id),
        teamId: String(scope.teamId),
        datasetId: String(scope.datasetId),
        collectionId: String(scope.collectionId),
        status: 'active',
        tx
      });
      if (deletedCount !== 1) return false;
      await createPendingDatasetData(
        {
          scope: { ...scope, tmbId: String(item.tmbId) },
          data: generated.chunks.map((chunk) => ({
            ...chunk,
            chunkIndex: item.chunkIndex,
            metadata: item.dataMetadata
          })),
          indexStatus: DatasetDataIndexStageEnum.index,
          synonymVersion
        },
        tx
      );
      return true;
    });
    if (committed) {
      await pushLLMTrainingUsage({
        teamId,
        model: generated.model,
        ...generated.usage,
        usageId,
        type: UsageItemTypeEnum.training_qa
      });
    }
  };

  return processItems(context, { items: qaItems, processItem });
}

/** 处理一页分块增强、首次索引或重建。 */
async function processIndexes(context: DocumentTrainingContext) {
  const { collection, dataset, scope, ownership, teamId, usageId } = context;
  const datasetDataRepo = injectRepo(DatasetDataRepoToken);

  // QA 新建的子块可在本轮进入索引。按可执行状态读取，沿用现有状态索引满足 limit。
  const indexItems = await datasetDataRepo.listRunnableIndexWork({
    teamId: String(scope.teamId),
    datasetId: String(scope.datasetId),
    collectionId: String(scope.collectionId),
    synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
    limit: trainingPageSize,
    useReadReplica: false
  });

  /** 批量领取即将并发执行的重建分块，回读事务内仍可执行的运行态记录。 */
  const claimRebuildBatch = async (batch: typeof indexItems) => {
    const claims = (
      [
        {
          pending: DatasetDataIndexStageEnum.rebuildIndexPending,
          running: DatasetDataIndexStageEnum.rebuildIndexRunning
        },
        {
          pending: DatasetDataIndexStageEnum.rebuildSynonymPending,
          running: DatasetDataIndexStageEnum.rebuildSynonymRunning
        }
      ] as const
    ).flatMap(({ pending, running }) => {
      const ids = batch.filter(({ indexStatus }) => indexStatus === pending).map(({ _id }) => _id);
      return ids.length ? [{ pending, running, ids }] : [];
    });
    if (!claims.length) return batch;

    const claimed = await writeWhileOwned(ownership, (session) =>
      markDatasetTrainingRebuildBatchRunning(
        { scope, claims },
        bridgeClientSessionToDbSession(session)
      )
    );
    if (!claimed) return [];

    const pendingIds = new Set(claims.flatMap(({ ids }) => ids.map(String)));
    const claimedById = new Map(claimed.map((item) => [String(item._id), item]));
    return batch.flatMap((item) => {
      const id = String(item._id);
      if (!pendingIds.has(id)) return [item];
      const claimedItem = claimedById.get(id);
      return claimedItem ? [claimedItem] : [];
    });
  };

  const processIndexItem = async (item: (typeof indexItems)[number]) => {
    const markFailed = (errorMsg: string, session: ClientSession) =>
      datasetDataRepo.markRunnableWorkItemFailed({
        teamId: String(scope.teamId),
        datasetId: String(scope.datasetId),
        collectionId: String(scope.collectionId),
        id: String(item._id),
        expectedStatus: item.indexStatus,
        synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
        errorMsg,
        tx: bridgeClientSessionToDbSession(session)
      });

    // 同一分块可连续完成图片、自动增强后再写索引，只占本轮一个分块名额。
    while (
      isDatasetDataDocumentTrainingStatus(item.indexStatus) &&
      item.indexStatus !== DatasetDataIndexStageEnum.index
    ) {
      const stage = item.indexStatus;
      const result = await runItem<AdminDatasetTrainingEnhanceResponse>(context, {
        stage: TrainingModeEnum[stage],
        itemId: String(item._id),
        run: async () => {
          if (
            !isProVersion() ||
            getSystemInstanceConfig().license.data?.functions?.datasetEnhance === false
          ) {
            return { status: 'skipped', reason: 'license' };
          }
          const handle = await getTeamModelHandle({ teamId });
          const model = handle.findModelData(
            getDatasetModelReference(
              dataset,
              stage === DatasetDataIndexStageEnum.auto ? 'agent' : 'vlm'
            ),
            {
              type: ModelTypeEnum.llm,
              ...(stage !== DatasetDataIndexStageEnum.auto && { vision: true })
            }
          );
          if (!model?.modelId) return { status: 'skipped' };

          const common = {
            teamId,
            datasetId: String(scope.datasetId),
            collectionId: String(scope.collectionId),
            dataId: String(item._id),
            runId: ownership.runId,
            modelId: model.modelId,
            usageId
          };
          if (stage === DatasetDataIndexStageEnum.imageParse) {
            if (!item.imageId) return { status: 'skipped' };
            return postDatasetTrainingEnhance({
              ...common,
              mode: stage,
              imageId: item.imageId
            });
          }
          if (stage === DatasetDataIndexStageEnum.image) {
            return postDatasetTrainingEnhance({
              ...common,
              mode: stage,
              q: item.q,
              autoIndexes: collection.autoIndexes
            });
          }
          return postDatasetTrainingEnhance({ ...common, mode: stage, q: item.q, a: item.a });
        },
        // 图片解析失败保留当前阶段，异常列表可重新解析或补充描述后索引。
        ...(stage === DatasetDataIndexStageEnum.imageParse
          ? { markFailed }
          : { skipOnFailure: { status: 'skipped' as const } })
      });
      if (!result || result.status === 'aborted') return;

      if (result.status === 'committed') {
        // Pro 已在原子事务内推进该分块阶段并登记用量，回读主库最新状态以进入下一阶段。
        const reloaded = await datasetDataRepo.findRunnableIndexWorkById({
          teamId: String(scope.teamId),
          datasetId: String(scope.datasetId),
          collectionId: String(scope.collectionId),
          id: String(item._id),
          synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
          useReadReplica: false
        });
        if (!reloaded) return;
        Object.assign(item, reloaded);
        continue;
      }

      const licenseUnavailable = result.reason === 'license';
      const patch = {
        indexStatus:
          stage === DatasetDataIndexStageEnum.image && collection.autoIndexes && !licenseUnavailable
            ? DatasetDataIndexStageEnum.auto
            : DatasetDataIndexStageEnum.index
      };

      const transitioned = await writeWhileOwned(ownership, (session) =>
        datasetDataRepo.advanceRunnableWorkItemStage({
          teamId: String(scope.teamId),
          datasetId: String(scope.datasetId),
          collectionId: String(scope.collectionId),
          id: String(item._id),
          expectedStatus: stage,
          nextStatus: patch.indexStatus,
          synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
          tx: bridgeClientSessionToDbSession(session)
        })
      );
      if (!transitioned) return;

      Object.assign(item, patch);
    }

    const status = item.indexStatus;
    const diffSynonym = isDatasetDataSynonymRebuild(status);
    const rebuildModel = isDatasetDataModelRebuild(status);
    const indexed = await runItem(context, {
      stage: diffSynonym
        ? TrainingModeEnum.rebuildSynonym
        : rebuildModel
          ? TrainingModeEnum.rebuildIndex
          : TrainingModeEnum.index,
      itemId: String(item._id),
      run: async () => {
        const modelHandle = await getTeamModelHandle({ teamId });
        const model = modelHandle.getModelData(getDatasetModelReference(dataset, 'embedding'), {
          type: 'embedding'
        });
        const commit = async (write: (session: ClientSession) => Promise<void>) => {
          const committed = await writeWhileOwned(ownership, async (session) => {
            if (
              !(await datasetDataRepo.existsRunnableWorkItem({
                teamId: String(scope.teamId),
                datasetId: String(scope.datasetId),
                collectionId: String(scope.collectionId),
                id: String(item._id),
                indexStatus: status,
                synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
                tx: bridgeClientSessionToDbSession(session)
              }))
            )
              return false;
            await write(session);
            return true;
          }).catch((cause) => {
            throw new DocumentTrainingCommitError('Dataset index commit failed', { cause });
          });
          if (!committed) throw new DocumentTrainingRunLostError();
        };
        if (rebuildModel || diffSynonym) {
          const { tokens } = await rebuildDatasetDataIndexes({
            dataId: String(item._id),
            model,
            diffSynonym,
            commit
          });
          return { model, tokens };
        }
        const indexes = await getIndexTrainingBaseIndexes({
          teamId,
          dataset,
          collection,
          indexes: item.draftIndexes
        });
        const { tokens } = await updateDatasetDataByIndexes({
          dataId: String(item._id),
          q: item.q,
          a: item.a,
          imageId: item.imageId,
          imageDescMap: item.imageDescMap,
          indexes,
          model,
          imageIndex: collection.imageIndex,
          indexSize: item.trainingIndexSize || getMaxIndexSize(model),
          indexPrefix: collection.indexPrefixTitle ? `# ${collection.name}` : undefined,
          commit
        });
        return { model, tokens };
      },
      markFailed
    });
    if (indexed) {
      pushGenerateVectorUsage({
        teamId,
        tmbId: String(item.tmbId),
        inputTokens: indexed.tokens,
        model: indexed.model,
        usageId
      });
    }
  };

  const result = await processItems(context, {
    items: indexItems,
    prepareBatch: claimRebuildBatch,
    processItem: processIndexItem
  });
  if (indexItems.some(({ indexStatus }) => isDatasetDataSynonymRebuild(indexStatus))) {
    await cleanupUnusedDatasetSynonymMappings({ teamId, datasetId: String(scope.datasetId) });
  }
  return result;
}

async function processItems<T>(
  context: DocumentTrainingContext,
  {
    items,
    prepareBatch,
    processItem
  }: {
    items: T[];
    prepareBatch?: (items: T[]) => Promise<T[]>;
    processItem: (item: T) => Promise<void>;
  }
) {
  const { documentChunkMaxProcess } = context;
  if (!items.length) return 'empty';
  for (let start = 0; start < items.length; start += documentChunkMaxProcess) {
    if (!(await canStartWork(context))) return 'stopped';
    const batch = items.slice(start, start + documentChunkMaxProcess);
    const ready = prepareBatch ? await prepareBatch(batch) : batch;
    // 等待已经开始的调用返回再让 BullMQ 归还槽位。
    const results = await Promise.allSettled(ready.map(processItem));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
    await clearBatchProgress(context);
  }
  return 'processed';
}

/** 按当前 runId 补清进度。补清失败时记录日志，由 Job 收尾清理剩余标记。 */
async function clearBatchProgress({ ownership, pendingProgressCleanup }: DocumentTrainingContext) {
  if (!pendingProgressCleanup.size) return;
  await Promise.all(
    Array.from(pendingProgressCleanup, (itemId) =>
      clearDatasetTrainingProgress({ run: ownership, itemId }).catch((error) => {
        logger.error('Failed to clear batch training progress', {
          collectionId: ownership.collectionId,
          runId: ownership.runId,
          itemId,
          error
        });
      })
    )
  );
  pendingProgressCleanup.clear();
}

/** 处理单项业务重试、失败标记与欠费暂停。 */
async function runItem<T>(
  { ownership, teamId, pendingProgressCleanup }: DocumentTrainingContext,
  {
    stage,
    itemId,
    run,
    markFailed,
    skipOnFailure
  }: {
    stage: TrainingModeEnum;
    itemId: string;
    run: () => Promise<T>;
  } & (
    | {
        markFailed: (errorMsg: string, session: ClientSession) => Promise<boolean>;
        skipOnFailure?: never;
      }
    | { markFailed?: never; skipOnFailure: T }
  )
): Promise<T | undefined> {
  const { collectionId } = ownership;
  // 重建分块已有单独的 Running 状态。其他阶段只标记进入 Worker 调用的工作项。
  const trackProgress =
    stage !== TrainingModeEnum.rebuildIndex && stage !== TrainingModeEnum.rebuildSynonym;
  if (trackProgress && !(await markDatasetTrainingItemRunning({ run: ownership, itemId, stage })))
    return;

  try {
    return await runWithRetries();
  } finally {
    if (trackProgress) {
      // 单项清理失败时继续提交结果，并在当前并发组结束后补清标记。
      await clearDatasetTrainingProgress({ run: ownership, itemId }).catch((error) => {
        pendingProgressCleanup.add(itemId);
        logger.error('Failed to clear training item progress', { collectionId, itemId, error });
      });
    }
  }

  async function runWithRetries(): Promise<T | undefined> {
    for (let attempt = 0; ; attempt++) {
      if (!(await stillOwnsRun(ownership))) return;

      try {
        return await run();
      } catch (error) {
        if (error instanceof DocumentTrainingRunLostError) {
          logger.info('Document training commit rejected after losing runId', {
            collectionId,
            stage,
            itemId
          });
          return;
        }
        // 提交故障触发 Job 退避重试，业务调用重试耗尽才标记该条分块错误。
        if (error instanceof DocumentTrainingCommitError) throw error.cause;
        if (await pauseOnQuotaError({ ownership, teamId, error })) return;
        if (
          attempt < 2 &&
          !getDatasetParseQuotaErrorCode(error) &&
          !isModelConfigError(error) &&
          (!isEmbeddingRequestError(error) || error.retryable)
        ) {
          await delay(500);
          continue;
        }

        if (!markFailed) {
          logger.warn('Optional document enhancement skipped after retries', {
            collectionId,
            stage,
            itemId,
            error
          });
          return skipOnFailure;
        }
        logger.error('Document training item failed', { collectionId, stage, itemId, error });
        const errorMsg = getErrText(error, `Dataset ${stage} training failed`);
        await writeWhileOwned(ownership, (session) => markFailed(errorMsg, session));
        return;
      }
    }
  }
}

/** 命中积分不足或解析入口容量满时，在单事务内原子暂停当前集合及同团队其余可执行集合。 */
async function pauseOnQuotaError({
  ownership,
  teamId,
  error,
  checkDatasetCapacity = false
}: Pick<DocumentTrainingContext, 'ownership' | 'teamId'> & {
  error: unknown;
  checkDatasetCapacity?: boolean;
}): Promise<boolean> {
  const quotaError = getDatasetParseQuotaErrorCode(error);
  if (quotaError === TeamErrEnum.aiPointsNotEnough) {
    await pauseTeamDatasetTrainingRuns({ teamId, run: ownership, status: 'paused_unpaid' });
    return true;
  }
  if (checkDatasetCapacity && quotaError === TeamErrEnum.datasetSizeNotEnough) {
    logger.info('Dataset training paused because team dataset capacity is full', {
      teamId,
      collectionId: ownership.collectionId
    });
    await pauseTeamDatasetTrainingRuns({ teamId, run: ownership, status: 'paused_capacity' });
    return true;
  }
  return false;
}

async function canStartWork(
  { ownership, teamId }: DocumentTrainingContext,
  { checkDatasetCapacity = false }: { checkDatasetCapacity?: boolean } = {}
) {
  if (!(await stillOwnsRun(ownership))) return false;
  try {
    if (checkDatasetCapacity) {
      await checkDatasetIndexLimit({ teamId, insertLen: 1 });
    } else {
      await checkTeamAIPoints(teamId);
    }
  } catch (error) {
    if (await pauseOnQuotaError({ ownership, teamId, error, checkDatasetCapacity })) {
      return false;
    }
    throw error;
  }
  return !(await datasetTrainingMQService.getQueue().isPaused());
}

function stillOwnsRun(ownership: DatasetTrainingRun) {
  return injectRepo(DatasetCollectionRepoToken).existsOwnedTrainingRun({
    collectionId: String(ownership.collectionId),
    runId: ownership.runId
  });
}

function writeWhileOwned<T>(
  ownership: DatasetTrainingRun,
  write: (session: ClientSession) => Promise<T>
) {
  return mongoSessionRun(async (session) => {
    // 和追加、暂停、重新领取争用同一集合写锁，旧 Worker 不能提交任何子记录。
    return (
      (await lockDatasetTrainingRun(ownership, bridgeClientSessionToDbSession(session))) &&
      (await write(session))
    );
  });
}

async function getSynonymVersion({ teamId, scope }: DocumentTrainingContext) {
  return serviceEnv.DATASET_SYNONYM_ENABLED
    ? (await getDatasetSynonymTransformContext({ teamId, datasetId: String(scope.datasetId) }))
        ?.version
    : undefined;
}
