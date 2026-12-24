import {
  enqueueUsageSettlement,
  newUsageEvent
} from '@fastgpt/service/support/wallet/usage/submit';
import { VectorInsertOutcomeUnknownError } from '@fastgpt/service/common/vectorDB/type';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import {
  DatasetRepoToken,
  DatasetTrainingCommitLockRepoToken
} from '@fastgpt/dal/db/repos/dataset/repo';
import {
  DatasetCollectionRepoToken,
  DatasetCollectionTrainingOrchestrationRepoToken
} from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetParseChunkRepoToken } from '@fastgpt/dal/db/repos/datasetParseChunk/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import { VectorTaskRepoToken } from '@fastgpt/dal/db/repos/vectorTask/repo';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import {
  datasetTrainingMQService,
  type DatasetTrainingJobData
} from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import type { Job, Worker } from '@fastgpt/dal/redis/bullmq/types';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import {
  getModelErrorRetryDelayMs,
  isNonRetryableModelError
} from '@fastgpt/global/common/error/model';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  getErrText,
  isExpectedBusinessError,
  isUserConfigError
} from '@fastgpt/global/common/error/utils';
import { delay } from '@fastgpt/global/common/system/utils';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { isImageEmbeddingModel } from '@fastgpt/global/core/ai/model/utils';
import { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  datasetDataDocumentTrainingStatusByMode,
  isDatasetDataDocumentTrainingStatus,
  isDatasetDataModelRebuild,
  isDatasetDataSynonymRebuild
} from '@fastgpt/global/core/dataset/data/utils';
import { getMaxIndexSize } from '@fastgpt/global/core/dataset/training/utils';
import { predictDataLimitLength } from '@fastgpt/global/core/dataset/utils';
import {
  ChunkSettingsSchema,
  DatasetRetrainSettingsSchema
} from '@fastgpt/global/core/dataset/type';
import type {
  DatasetCollectionParsePayload,
  DatasetCollectionSchemaType,
  DatasetEntityType
} from '@fastgpt/global/core/dataset/type';
import type { DatasetCollectionSystemPageInfo } from '@fastgpt/global/core/dataset/pageRange';
import type { PushDataChunkType } from '@fastgpt/global/openapi/core/dataset/data/api';
import type { AdminDatasetTrainingEnhanceResponse } from '@fastgpt/global/openapi/admin/dataset/training/api';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { isS3ObjectKey } from '@fastgpt/service/common/s3/utils';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import {
  getSystemInstanceConfig,
  onSystemInstanceConfigSnapshot
} from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { isProVersion } from '@fastgpt/service/common/system/constants';
import type { GetVectorsRateLimitWaiter } from '@fastgpt/service/core/ai/embedding';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { persistChunkImageReferences } from '@fastgpt/service/core/dataset/data/inlineImages/entity';
import { streamDatasetBackupCsvBatches } from '@fastgpt/service/core/dataset/read';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { writeDatasetMediaParseCache } from '@fastgpt/service/core/dataset/mediaParse';
import { cleanupUnusedDatasetSynonymMappings } from '@fastgpt/service/core/dataset/synonym/controller';
import { getDatasetSynonymTransformContext } from '@fastgpt/service/core/dataset/synonym/service';
import { publishVectorChange } from '@fastgpt/service/core/dataset/vectorTask/service';
import {
  createPendingDatasetData,
  createQaTrainingData
} from '@fastgpt/service/core/dataset/training/orchestration';
import {
  claimDatasetTrainingRun,
  findDatasetTrainingGate,
  isPreparingDocument,
  cleanupDatasetParseChunksByRun,
  clearDatasetTrainingProgress,
  DATASET_PARSE_CLEAR_BATCH_SIZE,
  DATASET_PARSE_LANDING_MAX_BYTES,
  DATASET_PARSE_LANDING_PAGE_SIZE,
  getActiveDatasetTrainingParseState,
  getDeletableParseRawTextS3Key,
  iterateDatasetParsePages,
  lockDatasetTrainingRun,
  markDatasetTrainingItemRunning,
  markDatasetTrainingRebuildBatchRunning,
  prepareDatasetParseStageBatch,
  scheduleParseRawTextDeletion,
  stageDatasetParseChunkBatch,
  type ActiveDatasetTrainingParseState,
  type DatasetTrainingRun
} from '@fastgpt/service/core/dataset/training/mongo/progress';
import type { DatasetTrainingChunk } from '@fastgpt/service/core/dataset/training/utils';
import {
  enqueueDatasetTrainingBatch,
  pauseTeamDatasetTrainingRuns,
  settleDatasetTrainingRoundAfterWrite
} from '@fastgpt/service/core/dataset/training/runtime';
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
import { createVectorUsageRecorder } from '@/service/support/wallet/usage/push';

const logger = getLogger(LogCategories.MODULE.DATASET.EMBEDDING);
const trainingPageSize = 128;
const MAX_PROMOTION_UNKNOWN_OUTCOME_RETRIES = 3;
/** 流式 CSV 暂存期间每累计该条数即提前复核一次团队容量，超限时尽早中止流并回收已写页。 */
const STREAM_CSV_CAPACITY_CHECK_INTERVAL = 10_000;
const MAX_TRAINING_RATE_LIMIT_WAIT_MS = 65_000;
const TRAINING_RATE_LIMIT_POLL_MS = 2_000;
const MAX_TRAINING_RATE_LIMIT_RETRIES_PER_CHUNK = 5;

class DocumentTrainingRunLostError extends Error {}
class DocumentTrainingCommitError extends Error {}
class ParseStagingAbortedError extends Error {}

/** 已提交暂存批次在清旧/转正期间遇到不可通过重试自愈的确定性完整性损坏（缺行、断号、总数不符、目标混杂或写库 Schema 校验失败）。 */
export class StagedParseIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StagedParseIntegrityError';
  }
}

const isDeterministicStagedParseIntegrityError = (error: unknown): boolean =>
  error instanceof StagedParseIntegrityError ||
  error instanceof DbRecordCorruptedError ||
  error instanceof ZodError;

type CommittedParseState = {
  parseRunId: string;
  stagedCount?: number;
  nextPromoteSeq?: number;
  pendingHashRawText?: string;
  pendingSystemPageInfo?: DatasetCollectionSystemPageInfo | null;
} & Pick<DatasetCollectionParsePayload, 'clearBeforePromote'>;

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
  const datasetGate = await findDatasetTrainingGate({
    teamId: String(collection.teamId),
    datasetId: String(collection.datasetId)
  });
  if (!datasetGate?.active || (datasetGate.trainingPause && !collection.training.parse?.parseRunId))
    return;
  if (await isPreparingDocument(scope)) return;

  // 事务前快照同义词开关，使 runnable 判定、repos 声明与回调内清理共用同一值，防 TOCTOU 漂移。
  const synonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
  const reconcileTxRepos: readonly DialectAwareRepoToken[] = [
    DatasetRepoToken,
    DatasetCollectionRepoToken,
    DatasetDataRepoToken,
    DatasetQaTrainingRepoToken,
    ...(synonymEnabled ? [DatasetSynonymRepoToken, DatasetSynonymMappingRepoToken] : [])
  ];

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
        synonymEnabled,
        useReadReplica: false,
        tx
      }))
    );

  const shouldEnqueue =
    collection.training.parse?.status === 'active' ||
    (await hasRunnableWork()) ||
    (await runInTransaction(async (tx) => {
      // 只有错误项或者全部完成时才进入写事务。和追加使用同一个文档的写锁，避免清掉新一轮工作。
      const locked = await datasetCollectionRepo.lockActiveTrainingForReconcile({
        collectionId: String(collectionId),
        tx
      });
      if (!locked?.training || (await isPreparingDocument(scope, tx))) return false;
      if (injectRepo(DatasetCollectionTrainingOrchestrationRepoToken).bounded) {
        const gate = await findDatasetTrainingGate({
          teamId: String(scope.teamId),
          datasetId: String(scope.datasetId),
          tx
        });
        if (!gate?.active) return false;
        if (gate.trainingPause && !locked.training.parse?.parseRunId) return false;
      }

      if (locked.training.parse?.status === 'active' || (await hasRunnableWork(tx))) {
        return true;
      }
      await settleDatasetTrainingRoundAfterWrite(scope, tx);
      // 最后一块提交后进程中断时，对账仍可回收旧词表，包括只剩其他错误项的轮次。
      // TOCTOU 防护：仅在开关快照为真且已声明同义词两仓时执行清理。
      if (synonymEnabled) {
        await cleanupUnusedDatasetSynonymMappings({
          teamId: String(scope.teamId),
          datasetId: String(scope.datasetId),
          tx
        });
      }
      return false;
    }, withMongoCommitTimeout(reconcileTxRepos)));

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
      const parseState = await getActiveDatasetTrainingParseState(ownership);
      if (parseState === null) return;
      if (parseState.active) {
        if (!(await processParse(context, parseState))) return;
        await clearBatchProgress(context);
      }

      const qa = await processQa(context);
      if (qa === 'stopped') return;
      const indexes = await processIndexes(context);
      if (indexes === 'stopped' || (!parseState.active && qa === 'empty' && indexes === 'empty'))
        return;
    }
  } finally {
    await clearDatasetTrainingProgress({ run: ownership }).catch((error) => {
      logger.error('Failed to clear document training progress', { collectionId, runId, error });
    });
  }
}

/** 构造解析完成后回写到集合文档的元信息补丁。 */
function buildParseCollectionUpdate(
  parseUpdate:
    | {
        name?: string;
        rawTextLength?: number;
        hashRawText?: string;
        updateTime?: Date;
        systemPageInfo?: DatasetCollectionSystemPageInfo | null;
      }
    | undefined
) {
  if (!parseUpdate) return undefined;
  const meta = {
    ...(parseUpdate.rawTextLength !== undefined
      ? { rawTextLength: parseUpdate.rawTextLength }
      : {}),
    ...(parseUpdate.hashRawText !== undefined ? { hashRawText: parseUpdate.hashRawText } : {}),
    ...(parseUpdate.updateTime !== undefined ? { updateTime: parseUpdate.updateTime } : {}),
    ...(parseUpdate.systemPageInfo !== undefined
      ? { systemPageInfo: parseUpdate.systemPageInfo }
      : {})
  };
  return parseUpdate.name !== undefined
    ? {
        name: parseUpdate.name,
        nameSortKey: buildDatasetCollectionNameSortKey(parseUpdate.name),
        ...meta
      }
    : meta;
}

/** 在解析暂存或搬运转正阶段保持运行态进度标记，退出时按 runId 清理。 */
async function withParseProgressTracking<T>(
  { ownership, pendingProgressCleanup }: DocumentTrainingContext,
  run: () => Promise<T>
): Promise<{ executed: true; value: T } | { executed: false }> {
  const itemId = ownership.collectionId;
  if (
    !(await markDatasetTrainingItemRunning({
      run: ownership,
      itemId,
      stage: TrainingModeEnum.parse
    }))
  ) {
    return { executed: false };
  }
  try {
    return { executed: true, value: await run() };
  } finally {
    await clearDatasetTrainingProgress({ run: ownership, itemId }).catch((error) => {
      pendingProgressCleanup.add(itemId);
      logger.error('Failed to clear parse landing progress', {
        collectionId: ownership.collectionId,
        itemId,
        error
      });
    });
  }
}

/**
 * 同步原地更新的 `clearing` 子阶段：在暂存提交后、转正写入前，每批最多 500 条清空原集合的旧 QA 训练项、
 * 旧 `dataset_datas` 及对应向量删除 Outbox，清零后在同一短事务关闭 `clearBeforePromote`（若新批次为 0 分块则直接完结解析）。
 * 全程幂等，崩溃或事务提交结果未知均可无缝续跑，彻底避免大文档同步单事务删旧超限。
 */
async function clearExistingCollectionDataForPromotion(
  context: DocumentTrainingContext,
  committedParse: CommittedParseState
): Promise<'ready_to_promote' | 'completed_parse' | 'stopped'> {
  const { scope, ownership } = context;
  const { parseRunId, stagedCount } = committedParse;
  const completeParseOnEmpty = stagedCount === 0;
  const datasetDataRepo = injectRepo(DatasetDataRepoToken);
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const datasetParseChunkRepo = injectRepo(DatasetParseChunkRepoToken);

  const tracked = await withParseProgressTracking<
    'ready_to_promote' | 'completed_parse' | 'stopped'
  >(context, async () => {
    // 非空替换批次在开始删除任何旧数据之前，先核验暂存批次存在、总数一致且首条序号连续，
    // 防止极端存储损坏/暂存丢失场景下先清空旧正式数据再发现无新数据可转正。
    if (!completeParseOnEmpty) {
      const expectedNextSeq = committedParse.nextPromoteSeq ?? 0;
      const expectedRemaining =
        stagedCount !== undefined ? stagedCount - expectedNextSeq : undefined;
      const actualRemaining = await datasetParseChunkRepo.countByParseRun({
        teamId: String(scope.teamId),
        datasetId: String(scope.datasetId),
        collectionId: String(scope.collectionId),
        parseRunId
      });
      if (
        actualRemaining === 0 ||
        (expectedRemaining !== undefined && actualRemaining !== expectedRemaining)
      ) {
        throw new StagedParseIntegrityError(
          `Committed staged parse chunks missing or incomplete before clearing collection ${scope.collectionId} (parseRunId=${parseRunId}, expectedRemaining=${expectedRemaining ?? '>0'}, actualRemaining=${actualRemaining})`
        );
      }
      const { items: headItems } = await datasetParseChunkRepo.listBatchForPromotion({
        teamId: String(scope.teamId),
        datasetId: String(scope.datasetId),
        collectionId: String(scope.collectionId),
        parseRunId,
        limit: 1
      });
      if (headItems.length === 0 || headItems[0].seq !== expectedNextSeq) {
        throw new StagedParseIntegrityError(
          `Staged parse chunk sequence gap before clearing collection ${scope.collectionId} (parseRunId=${parseRunId}, expectedSeq=${expectedNextSeq}, actualSeq=${headItems[0]?.seq ?? 'none'})`
        );
      }
    }

    let consecutiveUnknownOutcomes = 0;
    let markedFormalMutated = false;

    for (;;) {
      if (!(await stillOwnsRun(ownership))) return 'stopped';
      if (await datasetTrainingMQService.getQueue().isPaused()) return 'stopped';

      try {
        const step = await writeWhileOwned(
          scope,
          ownership,
          async (tx) => {
            const qaDeleted = await datasetQaTrainingService.deleteMany({
              teamId: String(scope.teamId),
              datasetId: String(scope.datasetId),
              collectionId: String(scope.collectionId),
              batchSize: DATASET_PARSE_CLEAR_BATCH_SIZE,
              tx
            });
            if (qaDeleted > 0) {
              if (!markedFormalMutated) {
                const marked = await datasetCollectionRepo.markTrainingParseFormalMutated({
                  collectionId: String(ownership.collectionId),
                  runId: ownership.runId,
                  parseRunId,
                  tx
                });
                if (!marked) {
                  throw new Error(
                    `Failed to mark formal mutation during QA clearing for collection ${scope.collectionId} (parseRunId=${parseRunId})`
                  );
                }
              }
              return { done: false as const, completedParse: false as const, mutatedFormal: true };
            }

            const batch = await datasetDataRepo.listBatchForClearing({
              teamId: String(scope.teamId),
              datasetId: String(scope.datasetId),
              collectionId: String(scope.collectionId),
              limit: DATASET_PARSE_CLEAR_BATCH_SIZE,
              tx
            });
            if (batch.length > 0) {
              const vectorIds = batch.flatMap((item) => item.vectorIds);
              if (vectorIds.length > 0) {
                await publishVectorChange({
                  scope: {
                    teamId: String(scope.teamId),
                    datasetId: String(scope.datasetId),
                    collectionId: String(scope.collectionId)
                  },
                  retired: vectorIds,
                  tx
                });
              }
              const deletedCount = await datasetDataRepo.deleteByIds({
                teamId: String(scope.teamId),
                datasetId: String(scope.datasetId),
                collectionId: String(scope.collectionId),
                ids: batch.map((item) => item._id),
                tx
              });
              if (deletedCount !== batch.length) {
                throw new Error(
                  `Staged parse clearing delete mismatch for collection ${scope.collectionId} (expected=${batch.length}, deleted=${deletedCount})`
                );
              }
              if (!markedFormalMutated) {
                const marked = await datasetCollectionRepo.markTrainingParseFormalMutated({
                  collectionId: String(ownership.collectionId),
                  runId: ownership.runId,
                  parseRunId,
                  tx
                });
                if (!marked) {
                  throw new Error(
                    `Failed to mark formal mutation during data clearing for collection ${scope.collectionId} (parseRunId=${parseRunId})`
                  );
                }
              }
              return { done: false as const, completedParse: false as const, mutatedFormal: true };
            }

            const finished = await datasetCollectionRepo.finishTrainingParseClearing({
              collectionId: String(ownership.collectionId),
              runId: ownership.runId,
              parseRunId,
              completeParse: completeParseOnEmpty,
              ...(completeParseOnEmpty && committedParse.pendingHashRawText !== undefined
                ? { hashRawText: committedParse.pendingHashRawText }
                : {}),
              ...(completeParseOnEmpty && committedParse.pendingSystemPageInfo !== undefined
                ? { systemPageInfo: committedParse.pendingSystemPageInfo }
                : {}),
              tx
            });
            if (!finished) {
              throw new Error(
                `Failed to finish staged parse clearing for collection ${scope.collectionId} (parseRunId=${parseRunId})`
              );
            }
            return {
              done: true as const,
              completedParse: completeParseOnEmpty,
              mutatedFormal: false
            };
          },
          [
            DatasetCollectionRepoToken,
            DatasetQaTrainingRepoToken,
            DatasetDataRepoToken,
            VectorTaskRepoToken
          ],
          { allowPausedByCommittedParse: true }
        );

        if (!step) return 'stopped';
        if (step.mutatedFormal) {
          markedFormalMutated = true;
        }
        consecutiveUnknownOutcomes = 0;
        if (step.done) {
          return step.completedParse ? 'completed_parse' : 'ready_to_promote';
        }
      } catch (error) {
        if (!isDbTransactionOutcomeUnknownError(error)) {
          throw error;
        }
        consecutiveUnknownOutcomes += 1;
        if (consecutiveUnknownOutcomes > MAX_PROMOTION_UNKNOWN_OUTCOME_RETRIES) {
          throw error;
        }
        const currentState = await getActiveDatasetTrainingParseState(ownership);
        if (currentState === null) return 'stopped';
        if (!currentState.active) return 'completed_parse';
        if (currentState.parseRunId === parseRunId) {
          if (!currentState.clearBeforePromote) {
            return 'ready_to_promote';
          }
          logger.warn('Staged parse clearing transaction outcome unknown; resuming from primary', {
            collectionId: ownership.collectionId,
            parseRunId,
            attempt: consecutiveUnknownOutcomes,
            error
          });
          continue;
        }
        throw error;
      }
    }
  });

  return tracked.executed ? tracked.value : 'stopped';
}

/** 串行执行已提交暂存批次的「可选清旧（clearing）→ 逐页转正（promoting）」；确定性完整性失败时原子落到 error 终态并回收剩余暂存行，避免对账无限重投。 */
async function executeCommittedParseLanding(
  context: DocumentTrainingContext,
  committedParse: CommittedParseState
): Promise<boolean> {
  try {
    if (committedParse.clearBeforePromote) {
      const clearResult = await clearExistingCollectionDataForPromotion(context, committedParse);
      if (clearResult === 'stopped') return false;
      if (clearResult === 'completed_parse') return true;
    }
    return await promoteStagedParseChunks(context, {
      ...committedParse,
      clearBeforePromote: undefined
    });
  } catch (error) {
    if (!isDeterministicStagedParseIntegrityError(error)) {
      throw error;
    }
    const { scope, ownership } = context;
    const errorMsg = getErrText(error, 'Staged parse integrity check failed');
    logger.error('Committed staged parse failed deterministic integrity check; marking error', {
      collectionId: ownership.collectionId,
      parseRunId: committedParse.parseRunId,
      errorMsg,
      error
    });
    const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
    await writeWhileOwned(
      scope,
      ownership,
      async (tx) => {
        const failed = await datasetCollectionRepo.failTrainingParse({
          collectionId: String(ownership.collectionId),
          runId: ownership.runId,
          expectedParseRunId: committedParse.parseRunId,
          errorMsg,
          tx
        });
        if (!failed) return false;
        tx.afterCommit(() => {
          void cleanupDatasetParseChunksByRun({
            teamId: String(scope.teamId),
            datasetId: String(scope.datasetId),
            collectionId: String(scope.collectionId),
            parseRunId: committedParse.parseRunId
          }).catch((cleanupError) => {
            logger.warn('Failed to cleanup remaining staged chunks after parse integrity failure', {
              collectionId: ownership.collectionId,
              parseRunId: committedParse.parseRunId,
              error: cleanupError
            });
          });
        });
        return true;
      },
      [DatasetCollectionRepoToken],
      { allowPausedByCommittedParse: true }
    );
    return false;
  }
}

/**
 * 将已原子提交的 `parseRunId` 暂存分块逐页搬运至正式表（`dataset_datas` 或 `dataset_qa_trainings`）：
 * 每页在同一短事务内完成「按目标表写入（保留预生成 _id）+ 删除本页暂存行 + 推进连续序号或末页关闭 parse」。
 * 严格校验 `seq` 连续性与总条数 `stagedCount`，缺页拒收；期间不做团队配额拦截，崩溃或提交结果未知均可无缝续跑。
 */
async function promoteStagedParseChunks(
  context: DocumentTrainingContext,
  committedParse: CommittedParseState
): Promise<boolean> {
  const { scope, ownership } = context;
  const { parseRunId, stagedCount: expectedStagedCount } = committedParse;
  const datasetParseChunkRepo = injectRepo(DatasetParseChunkRepoToken);
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);

  const tracked = await withParseProgressTracking(context, async () => {
    let expectedNextSeq = committedParse.nextPromoteSeq ?? 0;
    let lastPageHeadKey: string | undefined;
    let consecutiveUnknownOutcomes = 0;

    for (;;) {
      if (!(await stillOwnsRun(ownership))) return false;
      if (await datasetTrainingMQService.getQueue().isPaused()) return false;

      const { items, hasMore } = await datasetParseChunkRepo.listBatchForPromotion({
        teamId: String(scope.teamId),
        datasetId: String(scope.datasetId),
        collectionId: String(scope.collectionId),
        parseRunId,
        limit: DATASET_PARSE_LANDING_PAGE_SIZE,
        maxBytes: DATASET_PARSE_LANDING_MAX_BYTES
      });

      if (items.length === 0) {
        // 非空批次的末页删除与清除 parseRunId 在同一事务原子提交；仍持有提交指针却查不到任何暂存行说明数据异常，严禁误标完成。
        throw new StagedParseIntegrityError(
          `Committed staged parse chunks missing for collection ${scope.collectionId} (parseRunId=${parseRunId}, expectedNextSeq=${expectedNextSeq}, stagedCount=${expectedStagedCount ?? 'unknown'})`
        );
      }

      // 校验本页序号从 expectedNextSeq 严格连续递增，阻断孤儿清理误删或外部损坏导致的静默丢行。
      for (let i = 0; i < items.length; i += 1) {
        const expectedSeq = expectedNextSeq + i;
        if (items[i].seq !== expectedSeq) {
          throw new StagedParseIntegrityError(
            `Staged parse chunk sequence gap for collection ${scope.collectionId} (parseRunId=${parseRunId}, expectedSeq=${expectedSeq}, actualSeq=${items[i].seq})`
          );
        }
      }
      const nextSeqAfterPage = expectedNextSeq + items.length;
      if (
        !hasMore &&
        expectedStagedCount !== undefined &&
        nextSeqAfterPage !== expectedStagedCount
      ) {
        throw new StagedParseIntegrityError(
          `Staged parse chunk count mismatch for collection ${scope.collectionId} (parseRunId=${parseRunId}, expectedStagedCount=${expectedStagedCount}, actualFinalSeq=${nextSeqAfterPage})`
        );
      }

      const pageHeadKey = String(items[0]._id);
      if (pageHeadKey !== lastPageHeadKey) {
        lastPageHeadKey = pageHeadKey;
        consecutiveUnknownOutcomes = 0;
      }

      try {
        const pageIds = items.map((item) => String(item._id));
        const pageTarget = items[0].target;
        if (items.some((item) => item.target !== pageTarget)) {
          throw new StagedParseIntegrityError(
            `Mixed staged parse chunk targets for collection ${scope.collectionId} (parseRunId=${parseRunId})`
          );
        }
        const hasPromoteDataS3Ttl =
          pageTarget !== 'qa' &&
          items.some((item) => Boolean(item.imageId) && isS3ObjectKey(item.imageId, 'dataset'));
        const promoteRepos: DialectAwareRepoToken[] = [
          DatasetCollectionRepoToken,
          DatasetParseChunkRepoToken,
          ...(pageTarget === 'qa' ? [DatasetQaTrainingRepoToken] : [DatasetDataRepoToken]),
          ...(hasPromoteDataS3Ttl ? [S3TtlRepoToken] : [])
        ];
        const committed = await writeWhileOwned(
          scope,
          ownership,
          async (tx) => {
            if (pageTarget === 'qa') {
              await createQaTrainingData(
                {
                  scope: { ...scope, tmbId: String(items[0].tmbId) },
                  sourceChunks: items.map((item) => ({
                    _id: String(item._id),
                    q: item.q,
                    chunkIndex: item.chunkIndex,
                    metadata: item.metadata,
                    systemPageRange: item.systemPageRange
                  }))
                },
                tx
              );
            } else {
              const fallbackIndexStatus = items[0].indexStatus;
              if (!fallbackIndexStatus) {
                throw new StagedParseIntegrityError(
                  `Staged parse chunk missing indexStatus for collection ${scope.collectionId} (parseRunId=${parseRunId})`
                );
              }
              await createPendingDatasetData(
                {
                  scope: { ...scope, tmbId: String(items[0].tmbId) },
                  data: items.map((item) => ({
                    _id: String(item._id),
                    q: item.q,
                    a: item.a,
                    imageId: item.imageId,
                    metadata: item.metadata,
                    systemPageRange: item.systemPageRange,
                    chunkIndex: item.chunkIndex,
                    indexes: item.draftIndexes,
                    indexStatus: item.indexStatus ?? fallbackIndexStatus,
                    synonymVersion: item.synonymVersion,
                    trainingIndexSize: item.trainingIndexSize
                  })),
                  indexStatus: fallbackIndexStatus
                },
                tx
              );
            }
            const deletedCount = await datasetParseChunkRepo.deleteByIds({
              teamId: String(scope.teamId),
              datasetId: String(scope.datasetId),
              collectionId: String(scope.collectionId),
              parseRunId,
              ids: pageIds,
              tx
            });
            if (deletedCount !== pageIds.length) {
              throw new Error(
                `Staged parse chunk delete mismatch for collection ${scope.collectionId} (expected=${pageIds.length}, deleted=${deletedCount})`
              );
            }
            if (hasMore) {
              const advanced = await datasetCollectionRepo.advanceTrainingParsePromotion({
                collectionId: String(ownership.collectionId),
                runId: ownership.runId,
                parseRunId,
                expectedNextSeq,
                nextSeq: nextSeqAfterPage,
                tx
              });
              if (!advanced) {
                // 必须抛错触发 MongoDB 事务回滚，避免本页已写入的正式数据与已删暂存行被提交而进度停滞导致后续 seq 错位死锁。
                throw new Error(
                  `Failed to advance staged parse promotion progress for collection ${scope.collectionId} (parseRunId=${parseRunId}, expectedNextSeq=${expectedNextSeq})`
                );
              }
            } else {
              const completed = await datasetCollectionRepo.completeTrainingParse({
                collectionId: String(ownership.collectionId),
                runId: ownership.runId,
                expectedParseRunId: parseRunId,
                ...(committedParse.pendingHashRawText !== undefined ||
                committedParse.pendingSystemPageInfo !== undefined
                  ? {
                      update: {
                        ...(committedParse.pendingHashRawText !== undefined
                          ? { hashRawText: committedParse.pendingHashRawText }
                          : {}),
                        ...(committedParse.pendingSystemPageInfo !== undefined
                          ? { systemPageInfo: committedParse.pendingSystemPageInfo }
                          : {})
                      }
                    }
                  : {}),
                tx
              });
              if (!completed) {
                // 同上：必须抛错回滚本页正式写入与暂存删除，保证集合完成状态与数据严格原子一致。
                throw new Error(
                  `Failed to complete staged parse promotion for collection ${scope.collectionId} (parseRunId=${parseRunId})`
                );
              }
            }
            return true;
          },
          promoteRepos,
          { allowPausedByCommittedParse: true }
        );

        if (!committed) return false;
        expectedNextSeq = nextSeqAfterPage;
        if (!hasMore) return true;
      } catch (error) {
        if (!isDbTransactionOutcomeUnknownError(error)) {
          throw error;
        }
        consecutiveUnknownOutcomes += 1;
        // 同一页连续多次提交结果未知时向上抛出，交由 BullMQ 退避重试，避免原地死循环。
        if (consecutiveUnknownOutcomes > MAX_PROMOTION_UNKNOWN_OUTCOME_RETRIES) {
          throw error;
        }
        const currentState = await getActiveDatasetTrainingParseState(ownership);
        if (currentState === null) return false;
        if (!currentState.active) return true;
        if (currentState.parseRunId === parseRunId) {
          expectedNextSeq = currentState.nextPromoteSeq ?? expectedNextSeq;
          logger.warn(
            'Staged parse chunk promotion transaction outcome unknown; resuming from primary',
            {
              collectionId: ownership.collectionId,
              parseRunId,
              pageSize: items.length,
              expectedNextSeq,
              attempt: consecutiveUnknownOutcomes,
              error
            }
          );
          continue;
        }
        throw error;
      }
    }
  });

  return tracked.executed ? tracked.value : false;
}

/** 解析文件并统一通过独立暂存表分页落库与搬运转正（覆盖普通分块、增强、模板/备份与 QA），避免单事务超限。 */
async function processParse(
  context: DocumentTrainingContext,
  parseState: ActiveDatasetTrainingParseState
) {
  // 已提交暂存批次（崩溃、重启恢复）：直接续跑可选清旧（clearing）与搬运转正（promoting），不再重复解析或计费、不受配额暂停阻断。
  if (parseState.parseRunId) {
    return executeCommittedParseLanding(context, {
      parseRunId: parseState.parseRunId,
      stagedCount: parseState.stagedCount,
      nextPromoteSeq: parseState.nextPromoteSeq,
      clearBeforePromote: parseState.clearBeforePromote,
      pendingHashRawText: parseState.pendingHashRawText,
      pendingSystemPageInfo: parseState.pendingSystemPageInfo
    });
  }

  const { dataset, scope, ownership, teamId, usageId } = context;
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const markFailed = (errorMsg: string, tx: DbSession) =>
    datasetCollectionRepo.failTrainingParse({ ...ownership, errorMsg, tx });
  // 跨版本参数不能按默认策略执行。保留待重训状态，用户仍可取消或重新提交。
  const settings = DatasetRetrainSettingsSchema.optional().safeParse(
    context.collection.training?.parse?.retrainSettings
  );
  if (!settings.success) {
    return writeWhileOwned(
      scope,
      ownership,
      (tx) => markFailed(i18nT('dataset:retrain_invalid_settings'), tx),
      [DatasetCollectionRepoToken]
    );
  }
  const retrainSettings = settings.data;
  // 只给本次解析使用新参数。确认暂存前失败或取消，原分块和原配置仍配套。
  const collection = retrainSettings ? { ...context.collection } : context.collection;
  if (retrainSettings) {
    for (const key of ChunkSettingsSchema.keyof().options) delete collection[key];
    Object.assign(collection, retrainSettings);
  }
  const clearBeforePromote = Boolean(parseState.clearBeforePromote);
  const rawTextS3Key = parseState.rawTextS3Key;
  // 普通新建在解析前校验容量与积分；原地更新将清空旧分块，先验积分、切块后再按净增量校验容量。
  if (!(await canStartWork(context, { checkDatasetCapacity: !clearBeforePromote }))) return false;
  const tmbId = String(collection.tmbId);
  const prepared = await runItem(context, {
    stage: TrainingModeEnum.parse,
    itemId: ownership.collectionId,
    run: () =>
      prepareDatasetCollectionParse({
        collection,
        dataset,
        teamId,
        tmbId,
        usageId,
        parseState
      }),
    markFailed
  });
  if (prepared === undefined) {
    return Boolean(await stillOwnsRun(ownership));
  }

  const parseCollectionUpdate = buildParseCollectionUpdate(prepared?.collectionUpdate);
  const hasDeletableTempRawText = Boolean(
    getDeletableParseRawTextS3Key({
      key: rawTextS3Key,
      fileId: collection.fileId,
      datasetId: String(scope.datasetId)
    })
  );
  const scheduleTempRawTextDeletionInTx = async (tx: DbSession) => {
    await scheduleParseRawTextDeletion({
      key: rawTextS3Key,
      fileId: collection.fileId,
      datasetId: String(scope.datasetId),
      tx
    });
  };

  // 无需解析来源（如 virtual 集合）直接结束解析阶段。
  if (!prepared) {
    const committed = await writeWhileOwned(
      scope,
      ownership,
      async (tx) => {
        const ok = await datasetCollectionRepo.completeTrainingParse({
          collectionId: String(ownership.collectionId),
          runId: ownership.runId,
          tx
        });
        if (!ok) return false;
        await scheduleTempRawTextDeletionInTx(tx);
        return true;
      },
      [DatasetCollectionRepoToken, ...(hasDeletableTempRawText ? [S3TtlRepoToken] : [])]
    );
    return Boolean(committed && (await stillOwnsRun(ownership)));
  }

  const isQa = prepared.trainingMode === TrainingModeEnum.qa;
  const indexStatus = isQa
    ? undefined
    : datasetDataDocumentTrainingStatusByMode[prepared.trainingMode];
  if (!isQa && !indexStatus) {
    throw new Error(`Unsupported parse output mode: ${prepared.trainingMode}`);
  }
  const supportImageEmbedding = isQa ? false : isImageEmbeddingModel(prepared.embeddingModelData);
  const synonymVersion = isQa ? undefined : await getSynonymVersion(context);

  // 统一方案 A：所有非空解析结果（普通分块 / 增强 / 图片 / 模板 / 备份 / QA）统一按「500 条 + 4 MiB」分页暂存 ->
  // 短事务原子提交 parseRunId、stagedCount 与 usage_tasks 用量事件 -> 同 Worker 逐页搬运转正至目标表。
  const parseRunId = randomUUID();
  const stagedAt = new Date();
  const paragraphUsageEvent = prepared.paragraphUsage ? newUsageEvent() : undefined;
  const mediaParseUsageEvent = prepared.mediaParseUsage ? newUsageEvent() : undefined;

  type StageAndCommitResult =
    | { status: 'committed'; stagedCount: number }
    | { status: 'completed_empty' }
    | { status: 'failed_business' }
    | { status: 'aborted' };

  const stageAndCommit = await withParseProgressTracking<StageAndCommitResult>(
    context,
    async () => {
      let stagedCount = 0;
      let nextSeq = 0;
      let streamChunkIndex = 0;
      // 流式 CSV 每批累计新索引，原地替换只抵扣一次旧向量数。
      let streamPredictedLimitLen = -prepared.existingCollectionVectorCount;
      let lastCapacityCheckedCount = 0;

      const cleanupUncommittedStaging = async () => {
        if (stagedCount === 0) return;
        await cleanupDatasetParseChunksByRun({
          teamId: String(scope.teamId),
          datasetId: String(scope.datasetId),
          collectionId: String(scope.collectionId),
          parseRunId
        }).catch((cleanupError) => {
          logger.warn('Failed to cleanup uncommitted staged parse chunks', {
            collectionId: ownership.collectionId,
            parseRunId,
            stagedCount,
            error: cleanupError
          });
        });
      };

      const stageBatch = async (rawBatch: DatasetTrainingChunk[]) => {
        if (
          !(await stillOwnsRun(ownership)) ||
          (await datasetTrainingMQService.getQueue().isPaused())
        ) {
          throw new ParseStagingAbortedError();
        }
        if (rawBatch.length === 0) return;

        const preparedBatch = prepareDatasetParseStageBatch({
          data: rawBatch,
          isQa,
          indexStatus,
          agentModel: prepared.agentModelData,
          vlmModel: prepared.vlmModelData,
          vlmModelConfigured: prepared.vlmModelConfigured,
          supportImageEmbedding
        });
        if (preparedBatch.length === 0) return;

        // 暂存落库前校验受管内联图片归属，提前拦截跨集合/旧备份无效引用，避免写入正式表后索引阶段死循环失败。
        await persistChunkImageReferences({
          teamId,
          datasetId: String(scope.datasetId),
          collectionId: String(scope.collectionId),
          data: preparedBatch
        });

        if (!isQa && prepared.streamCsvRawText !== undefined) {
          streamPredictedLimitLen += predictDataLimitLength(prepared.trainingMode, preparedBatch);
          if (
            stagedCount + preparedBatch.length - lastCapacityCheckedCount >=
            STREAM_CSV_CAPACITY_CHECK_INTERVAL
          ) {
            await checkDatasetIndexLimit({
              teamId,
              insertLen: streamPredictedLimitLen
            });
            lastCapacityCheckedCount = stagedCount + preparedBatch.length;
          }
        }

        await stageDatasetParseChunkBatch({
          scope: {
            teamId: String(scope.teamId),
            tmbId,
            datasetId: String(scope.datasetId),
            collectionId: String(scope.collectionId)
          },
          parseRunId,
          trainingRunId: ownership.runId,
          startSeq: nextSeq,
          stagedAt,
          isQa,
          indexStatus,
          synonymVersion,
          trainingIndexSize: isQa ? undefined : collection.indexSize,
          data: preparedBatch
        });
        nextSeq += preparedBatch.length;
        stagedCount += preparedBatch.length;
      };

      let stagingCommitted = false;
      let commitOutcomeUnknown = false;
      try {
        if (prepared.streamCsvRawText !== undefined) {
          await streamDatasetBackupCsvBatches({
            rawText: prepared.streamCsvRawText,
            batchSize: DATASET_PARSE_LANDING_PAGE_SIZE,
            maxBatchBytes: DATASET_PARSE_LANDING_MAX_BYTES,
            onBatch: async (csvBatch) => {
              const indexedBatch: PushDataChunkType[] = csvBatch.map((item) => ({
                ...item,
                indexes: item.indexes?.map((text) => ({
                  type: DatasetDataIndexTypeEnum.custom,
                  text
                })),
                chunkIndex: streamChunkIndex++
              }));
              await stageBatch(indexedBatch);
            }
          });
          if (stagedCount > lastCapacityCheckedCount) {
            await checkDatasetIndexLimit({
              teamId,
              insertLen: streamPredictedLimitLen
            });
            lastCapacityCheckedCount = stagedCount;
          }
        } else if (prepared.trainingData && prepared.trainingData.length > 0) {
          for (const page of iterateDatasetParsePages(prepared.trainingData)) {
            await stageBatch(page);
          }
        }

        const parseCommitRepos: DialectAwareRepoToken[] = [
          DatasetCollectionRepoToken,
          ...((prepared.paragraphUsage && paragraphUsageEvent) ||
          (prepared.mediaParseUsage && mediaParseUsageEvent)
            ? [UsageTaskRepoToken]
            : []),
          ...(hasDeletableTempRawText ? [S3TtlRepoToken] : [])
        ];

        // 空结果（空文件或全部被长度过滤掉）：普通新建直接关闭解析；原地更新仍须提交 parseRunId 进入 clearing 清空旧分块。
        if (stagedCount === 0 && !clearBeforePromote) {
          const completed = await writeWhileOwned(
            scope,
            ownership,
            async (tx) => {
              const ok = await datasetCollectionRepo.completeTrainingParse({
                collectionId: String(ownership.collectionId),
                runId: ownership.runId,
                ...(parseCollectionUpdate ? { update: parseCollectionUpdate } : {}),
                tx
              });
              if (!ok) return false;
              await scheduleTempRawTextDeletionInTx(tx);
              if (prepared.paragraphUsage && paragraphUsageEvent) {
                await pushLLMTrainingUsage(prepared.paragraphUsage, {
                  event: paragraphUsageEvent,
                  tx
                });
              }
              if (prepared.mediaParseUsage && mediaParseUsageEvent) {
                await pushLLMTrainingUsage(prepared.mediaParseUsage, {
                  event: mediaParseUsageEvent,
                  tx
                });
              }
              return true;
            },
            parseCommitRepos
          );
          return completed ? { status: 'completed_empty' } : { status: 'aborted' };
        }

        try {
          stagingCommitted = Boolean(
            await writeWhileOwned(
              scope,
              ownership,
              async (tx) => {
                const committed = await datasetCollectionRepo.commitTrainingParseStaging({
                  collectionId: String(ownership.collectionId),
                  runId: ownership.runId,
                  parseRunId,
                  stagedCount,
                  retrainSettings,
                  ...(parseCollectionUpdate ? { update: parseCollectionUpdate } : {}),
                  tx
                });
                if (!committed) return false;
                await scheduleTempRawTextDeletionInTx(tx);
                if (prepared.paragraphUsage && paragraphUsageEvent) {
                  await pushLLMTrainingUsage(prepared.paragraphUsage, {
                    event: paragraphUsageEvent,
                    tx
                  });
                }
                if (prepared.mediaParseUsage && mediaParseUsageEvent) {
                  await pushLLMTrainingUsage(prepared.mediaParseUsage, {
                    event: mediaParseUsageEvent,
                    tx
                  });
                }
                return true;
              },
              parseCommitRepos
            )
          );
        } catch (commitError) {
          if (!isDbTransactionOutcomeUnknownError(commitError)) {
            throw commitError;
          }
          commitOutcomeUnknown = true;
          // 提交结果未知时回查主库：若回查自身失败，必须保留暂存批次并传播原提交结果未知错误，严禁误删已提交数据。
          let currentState: ActiveDatasetTrainingParseState | null;
          try {
            currentState = await getActiveDatasetTrainingParseState(ownership);
          } catch (readbackError) {
            logger.warn(
              'Parse staging commit outcome unknown and primary verification failed; preserving staging chunks for retry',
              {
                collectionId: ownership.collectionId,
                parseRunId,
                commitError,
                readbackError
              }
            );
            throw commitError;
          }
          if (currentState?.active && currentState.parseRunId === parseRunId) {
            logger.warn('Parse staging commit outcome unknown, but primary confirmed commit', {
              collectionId: ownership.collectionId,
              parseRunId,
              error: commitError
            });
            // 事务已在主库原子提交（parseRunId 与 usage_tasks 同事务落盘），补投一次结算唤醒避免等待定时巡检。
            if ((prepared.paragraphUsage || prepared.mediaParseUsage) && isProVersion()) {
              await enqueueUsageSettlement(teamId);
            }
            stagingCommitted = true;
          } else {
            throw commitError;
          }
        }
      } catch (error) {
        if (error instanceof ParseStagingAbortedError) {
          await cleanupUncommittedStaging();
          return { status: 'aborted' };
        }
        // 仅在明确未提交时清理本地暂存行；一旦进入 outcome-unknown 必须保留暂存，由重试恢复或孤儿巡检按提交状态兜底。
        if (
          !stagingCommitted &&
          !commitOutcomeUnknown &&
          !isDbTransactionOutcomeUnknownError(error)
        ) {
          await cleanupUncommittedStaging();

          const quotaCode = getDatasetParseQuotaErrorCode(error);
          if (quotaCode === TeamErrEnum.aiPointsNotEnough) {
            await pauseTeamDatasetTrainingRuns({ teamId, run: ownership, status: 'paused_unpaid' });
            return { status: 'aborted' };
          }
          if (quotaCode === TeamErrEnum.datasetSizeNotEnough || isExpectedBusinessError(error)) {
            logger.info('Document training parse staging failed with expected business error', {
              collectionId: ownership.collectionId,
              error
            });
            const errorMsg = getErrText(error, 'Dataset parse training failed');
            await writeWhileOwned(
              scope,
              ownership,
              (tx) =>
                datasetCollectionRepo.failTrainingParse({
                  collectionId: String(ownership.collectionId),
                  runId: ownership.runId,
                  errorMsg,
                  tx
                }),
              [DatasetCollectionRepoToken]
            );
            return { status: 'failed_business' };
          }
        }
        throw error;
      }
      if (!stagingCommitted) {
        await cleanupUncommittedStaging();
        return { status: 'aborted' };
      }
      return { status: 'committed', stagedCount };
    }
  );

  if (!stageAndCommit.executed) return false;
  if (stageAndCommit.value.status === 'aborted') return false;
  if (stageAndCommit.value.status === 'failed_business') {
    return Boolean(await stillOwnsRun(ownership));
  }
  if (prepared.mediaParseCache) {
    await writeDatasetMediaParseCache(prepared.mediaParseCache);
  }
  if (prepared.collectionUpdate.name) collection.name = prepared.collectionUpdate.name;
  if (stageAndCommit.value.status === 'completed_empty') {
    return Boolean(await stillOwnsRun(ownership));
  }

  // 同一 Worker 随后生成 QA 和索引，使用刚随暂存提交的配置。
  if (retrainSettings) context.collection = collection;
  return executeCommittedParseLanding(context, {
    parseRunId,
    stagedCount: stageAndCommit.value.stagedCount,
    nextPromoteSeq: 0,
    clearBeforePromote,
    pendingHashRawText: parseCollectionUpdate?.hashRawText,
    pendingSystemPageInfo: parseCollectionUpdate?.systemPageInfo
  });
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
      markFailed: async (errorMsg, tx) => {
        return datasetQaTrainingService.markFailed({
          teamId: String(scope.teamId),
          datasetId: String(scope.datasetId),
          collectionId: String(scope.collectionId),
          id: String(item._id),
          errorMsg,
          tx
        });
      }
    });
    if (!generated) return;

    const synonymVersion = await getSynonymVersion(context);
    const event = newUsageEvent();
    const hasQaOutputS3Ttl = generated.chunks.some(
      (chunk) => Boolean(chunk.imageId) && isS3ObjectKey(chunk.imageId, 'dataset')
    );
    await writeWhileOwned(
      scope,
      ownership,
      async (tx) => {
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
              metadata: item.dataMetadata,
              systemPageRange: item.systemPageRange
            })),
            indexStatus: DatasetDataIndexStageEnum.index,
            synonymVersion
          },
          tx
        );
        await pushLLMTrainingUsage(
          {
            teamId,
            model: generated.model,
            ...generated.usage,
            usageId,
            type: UsageItemTypeEnum.training_qa
          },
          { event, tx }
        );
        return true;
      },
      [
        DatasetCollectionRepoToken,
        DatasetQaTrainingRepoToken,
        DatasetDataRepoToken,
        UsageTaskRepoToken,
        ...(hasQaOutputS3Ttl ? [S3TtlRepoToken] : [])
      ]
    );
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

    const claimed = await writeWhileOwned(
      scope,
      ownership,
      (tx) => markDatasetTrainingRebuildBatchRunning({ scope, claims }, tx),
      [DatasetCollectionRepoToken, DatasetDataRepoToken]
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
    const markFailed = (errorMsg: string, tx: DbSession) =>
      datasetDataRepo.markRunnableWorkItemFailed({
        teamId: String(scope.teamId),
        datasetId: String(scope.datasetId),
        collectionId: String(scope.collectionId),
        id: String(item._id),
        expectedStatus: item.indexStatus,
        synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
        errorMsg,
        tx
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

      const transitioned = await writeWhileOwned(
        scope,
        ownership,
        (tx) =>
          datasetDataRepo.advanceRunnableWorkItemStage({
            teamId: String(scope.teamId),
            datasetId: String(scope.datasetId),
            collectionId: String(scope.collectionId),
            id: String(item._id),
            expectedStatus: stage,
            nextStatus: patch.indexStatus,
            synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
            tx
          }),
        [DatasetCollectionRepoToken, DatasetDataRepoToken]
      );
      if (!transitioned) return;

      Object.assign(item, patch);
    }

    const status = item.indexStatus;
    const diffSynonym = isDatasetDataSynonymRebuild(status);
    const rebuildModel = isDatasetDataModelRebuild(status);
    let localRateLimitExhausted = false;
    await runItem(context, {
      stage: diffSynonym
        ? TrainingModeEnum.rebuildSynonym
        : rebuildModel
          ? TrainingModeEnum.rebuildIndex
          : TrainingModeEnum.index,
      itemId: String(item._id),
      shouldStopRetry: () => localRateLimitExhausted,
      run: async () => {
        localRateLimitExhausted = false;
        const modelHandle = await getTeamModelHandle({ teamId });
        const model = modelHandle.getModelData(getDatasetModelReference(dataset, 'embedding'), {
          type: 'embedding'
        });
        const recordUsage = createVectorUsageRecorder({
          teamId,
          tmbId: String(item.tmbId),
          model,
          usageId,
          includeZero: true
        });
        const commit = async (
          write: (tx: DbSession) => Promise<void>,
          writeRepos: readonly DialectAwareRepoToken[] = []
        ) => {
          const committed = await writeWhileOwned(
            scope,
            ownership,
            async (tx) => {
              if (
                !(await datasetDataRepo.existsRunnableWorkItem({
                  teamId: String(scope.teamId),
                  datasetId: String(scope.datasetId),
                  collectionId: String(scope.collectionId),
                  id: String(item._id),
                  indexStatus: status,
                  synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
                  tx
                }))
              )
                return false;
              await write(tx);
              return true;
            },
            [...new Set([DatasetCollectionRepoToken, DatasetDataRepoToken, ...writeRepos])]
          ).catch((cause) => {
            throw new DocumentTrainingCommitError('Dataset index commit failed', { cause });
          });
          if (!committed) throw new DocumentTrainingRunLostError();
        };
        const waitForRateLimit = createChunkRateLimitWaiter(ownership, () => {
          localRateLimitExhausted = true;
        });
        if (rebuildModel || diffSynonym) {
          return rebuildDatasetDataIndexes({
            recordUsage,
            dataId: String(item._id),
            model,
            diffSynonym,
            commit,
            waitForRateLimit
          });
        }
        if (item.draftIndexes?.some((idx) => idx.type === UNKNOWN_ENUM_VALUE)) {
          throw new Error('Unsupported dataset draft index type');
        }
        const knownDraftIndexes = item.draftIndexes?.flatMap((idx) =>
          idx.type === UNKNOWN_ENUM_VALUE ? [] : [{ type: idx.type, text: idx.text }]
        );
        const indexes = await getIndexTrainingBaseIndexes({
          teamId,
          dataset,
          collection,
          indexes: knownDraftIndexes
        });
        return updateDatasetDataByIndexes({
          recordUsage,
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
          commit,
          waitForRateLimit
        });
      },
      markFailed
    });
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
  { ownership, teamId, pendingProgressCleanup, scope }: DocumentTrainingContext,
  {
    stage,
    itemId,
    run,
    shouldStopRetry,
    markFailed,
    skipOnFailure
  }: {
    stage: TrainingModeEnum;
    itemId: string;
    run: () => Promise<T>;
    shouldStopRetry?: () => boolean;
  } & (
    | {
        markFailed: (errorMsg: string, tx: DbSession) => Promise<boolean>;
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
        // 限流等待期间若失去 runId 或队列被暂停，应直接退出而非误标分块失败。
        if (
          !(await stillOwnsRun(ownership)) ||
          (await datasetTrainingMQService.getQueue().isPaused())
        ) {
          return;
        }
        const retryDelayMs = getModelErrorRetryDelayMs(error);
        if (
          attempt < 2 &&
          // 仅当本次调用的本地 QPM 分批等待器确实耗尽时才停止重放，保留上游 429 的退避重试语义。
          !shouldStopRetry?.() &&
          // 物理行可能已写入。保留 writing 并标记分块失败，等待恢复，不能再次调用模型和插入。
          !(error instanceof VectorInsertOutcomeUnknownError) &&
          !getDatasetParseQuotaErrorCode(error) &&
          !isNonRetryableModelError(error) &&
          !isUserConfigError(error)
        ) {
          if (retryDelayMs !== undefined) {
            if (!(await waitForRateLimitWindow({ ownership, retryAfterMs: retryDelayMs }))) return;
          } else {
            await delay(500);
          }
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
        const itemLogPayload = { collectionId, stage, itemId, error };
        // 容量不足、格式不支持等预期业务/用户错误降级为 info，避免作为系统异常告警。
        if (isExpectedBusinessError(error)) {
          logger.info('Document training item failed', itemLogPayload);
        } else {
          logger.error('Document training item failed', itemLogPayload);
        }
        const errorMsg = getErrText(error, `Dataset ${stage} training failed`);
        await writeWhileOwned(scope, ownership, (tx) => markFailed(errorMsg, tx), [
          DatasetCollectionRepoToken,
          DatasetDataRepoToken,
          DatasetQaTrainingRepoToken
        ]);
        return;
      }
    }
  }
}

/** 命中积分不足或解析入口容量满时，短事务登记团队暂停决定并暂停当前集合，提交后分批暂停其余可执行集合。 */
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
  { ownership, teamId, scope }: DocumentTrainingContext,
  { checkDatasetCapacity = false }: { checkDatasetCapacity?: boolean } = {}
) {
  if (!(await stillOwnsRun(ownership))) return false;
  if (injectRepo(DatasetCollectionTrainingOrchestrationRepoToken).bounded) {
    // OceanBase 模式下知识库被标记删除或处于团队暂停窗口时，不再开始新工作（已提交暂存转正仍由提交守卫豁免）。
    const datasetGate = await findDatasetTrainingGate({
      teamId: String(teamId),
      datasetId: String(scope.datasetId)
    });
    if (!datasetGate?.active) return false;
    if (datasetGate.trainingPause) {
      const parseState = await injectRepo(DatasetCollectionRepoToken).findActiveTrainingParseState({
        collectionId: String(ownership.collectionId),
        runId: ownership.runId
      });
      if (!parseState?.parseRunId) return false;
    }
  }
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

export function runDatasetTrainingCommitTx<T>({
  scope,
  ownership,
  write,
  repos,
  allowPausedByCommittedParse = false
}: {
  scope: Pick<DocumentTrainingContext['scope'], 'teamId' | 'datasetId'>;
  ownership: DatasetTrainingRun;
  write: (tx: DbSession) => Promise<T>;
  repos: readonly DialectAwareRepoToken[];
  allowPausedByCommittedParse?: boolean;
}) {
  const bounded = injectRepo(DatasetCollectionTrainingOrchestrationRepoToken).bounded;
  const commitLock = injectRepo(DatasetTrainingCommitLockRepoToken).lock;
  const txRepos = bounded ? [...new Set([DatasetRepoToken, ...repos])] : repos;
  return runInTransaction(async (tx) => {
    // 全局统一锁序：dataset -> datasetCollection -> dataset_training_pauses，避免与追加/暂停反向加锁触发 1213。
    if (
      bounded &&
      commitLock &&
      !(await commitLock.lockForTrainingCommit({
        teamId: String(scope.teamId),
        datasetId: String(scope.datasetId),
        tx
      }))
    ) {
      return false;
    }
    // 和追加、暂停、重新领取争用同一集合写锁，旧 Worker 不能提交任何子记录。
    if (!(await lockDatasetTrainingRun(ownership, tx))) return false;
    // 仅已提交暂存批次转正传入 allowPausedByCommittedParse 跳过团队暂停门禁。
    if (
      bounded &&
      !allowPausedByCommittedParse &&
      !(await bounded.lockTrainingGate({
        teamId: String(scope.teamId),
        tx
      }))
    ) {
      return false;
    }
    return write(tx);
  }, withMongoCommitTimeout(txRepos));
}

/** 按限流剩余窗口分段等待，期间持续核验 runId 归属与队列暂停状态，避免阻塞取消或停机。 */
async function waitForRateLimitWindow({
  ownership,
  retryAfterMs
}: {
  ownership: DatasetTrainingRun;
  retryAfterMs: number;
}): Promise<boolean> {
  const boundedWaitMs = Math.min(
    Math.max(1000, Math.ceil(retryAfterMs)),
    MAX_TRAINING_RATE_LIMIT_WAIT_MS
  );
  let remainingMs = boundedWaitMs;

  while (remainingMs > 0) {
    if (
      !(await stillOwnsRun(ownership)) ||
      (await datasetTrainingMQService.getQueue().isPaused())
    ) {
      return false;
    }
    const sliceMs = Math.min(remainingMs, TRAINING_RATE_LIMIT_POLL_MS);
    await delay(sliceMs);
    remainingMs -= sliceMs;
  }

  return (await stillOwnsRun(ownership)) && !(await datasetTrainingMQService.getQueue().isPaused());
}

const createChunkRateLimitWaiter =
  (ownership: DatasetTrainingRun, onExhausted: () => void): GetVectorsRateLimitWaiter =>
  async ({ retryAfterMs, attempt }) => {
    if (attempt >= MAX_TRAINING_RATE_LIMIT_RETRIES_PER_CHUNK) {
      onExhausted();
      return false;
    }
    return waitForRateLimitWindow({ ownership, retryAfterMs });
  };

function writeWhileOwned<T>(
  scope: Pick<DocumentTrainingContext['scope'], 'teamId' | 'datasetId'>,
  ownership: DatasetTrainingRun,
  write: (tx: DbSession) => Promise<T>,
  repos: readonly DialectAwareRepoToken[],
  { allowPausedByCommittedParse = false }: { allowPausedByCommittedParse?: boolean } = {}
) {
  return runDatasetTrainingCommitTx({
    scope,
    ownership,
    write,
    repos,
    allowPausedByCommittedParse
  });
}

async function getSynonymVersion({ teamId, scope }: DocumentTrainingContext) {
  return serviceEnv.DATASET_SYNONYM_ENABLED
    ? (await getDatasetSynonymTransformContext({ teamId, datasetId: String(scope.datasetId) }))
        ?.version
    : undefined;
}
