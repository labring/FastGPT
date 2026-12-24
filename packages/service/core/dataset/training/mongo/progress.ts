import {
  DatasetRepoToken,
  getOceanBaseDatasetTrainingGate
} from '@fastgpt/dal/db/repos/dataset/repo';
import { resolveTransactionDialect, runInTransaction } from '@fastgpt/dal/db/transaction';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DatasetCollectionRepoToken,
  getOceanBaseDatasetCollectionTrainingOrchestration
} from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetTrainingPause } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type { DatasetDataTrainingWorkItemDTO } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { DatasetParseChunkRepoToken } from '@fastgpt/dal/db/repos/datasetParseChunk/repo';
import type {
  DatasetParseChunkDeleteScope,
  DatasetParseChunkScanCursor
} from '@fastgpt/dal/db/repos/datasetParseChunk/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { createEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import type { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import type { DatasetDataDocumentTrainingStatus } from '@fastgpt/global/core/dataset/data/utils';
import { getLLMMaxChunkSize } from '@fastgpt/global/core/dataset/training/utils';
import { estimateDatasetChunkPayloadBytes } from '@fastgpt/global/core/dataset/utils';
import type { PushDataChunkType } from '@fastgpt/global/openapi/core/dataset/data/api';
import type {
  DatasetCollectionParsePayload,
  DatasetCollectionSchemaType,
  DatasetCollectionTrainingPausedStatus,
  DatasetDataSchemaType
} from '@fastgpt/global/core/dataset/type';
import { getLogger, LogCategories } from '../../../../common/logger';
import { isAuthorizedDatasetFileS3Key } from '../../../../common/s3/sources/dataset/key';
import { scheduleS3Deletion } from '../../../../common/s3/utils';
import { serviceEnv } from '../../../../env';
import { parseChunkImageKey } from '../../data/inlineImages/utils';
import { filterTrainingDataList, prepareDatasetIndexTrainingChunks } from '../utils';

const logger = getLogger(LogCategories.MODULE.DATASET.TRAINING);
/** 解析结果分页暂存与搬运转正的单页条数上限。 */
export const DATASET_PARSE_LANDING_PAGE_SIZE = 500;
/** 同步原地更新 `clearing` 子阶段每批清理的旧分块/QA 条数上限。 */
export const DATASET_PARSE_CLEAR_BATCH_SIZE = 500;
/** 解析结果分页暂存与搬运转正的单页 UTF-8 字节预算（4 MiB），防止 QA 等大文本分块单页撑爆 MongoDB 16 MB 事务上限。 */
export const DATASET_PARSE_LANDING_MAX_BYTES = 4 * 1024 * 1024;
/** 未提交孤儿暂存批次的保留窗口（24 小时），仅清理未绑定已提交指针且已失权的残留批次。 */
export const DATASET_PARSE_ORPHAN_RETENTION_MS = 24 * 60 * 60 * 1000;
const PARSE_CHUNK_CLEANUP_BATCH_SIZE = 1000;
const PARSE_CHUNK_SYNC_CLEANUP_BATCH_LIMIT = 10;
let orphanParseChunkScanCursor: DatasetParseChunkScanCursor | undefined;

/**
 * 统一校验临时解析原文 S3 key 是否可安全删除：必须非空、非集合原始 fileId、非指定保留 key、非受管内联图且归属当前 dataset。
 */
export const getDeletableParseRawTextS3Key = ({
  key,
  fileId,
  excludeKey,
  datasetId
}: {
  key?: string;
  fileId?: string;
  excludeKey?: string;
  datasetId: string;
}): string | undefined => {
  if (!key) return undefined;
  if (fileId && key === fileId) return undefined;
  if (excludeKey && key === excludeKey) return undefined;
  if (parseChunkImageKey(key)) return undefined;
  if (!isAuthorizedDatasetFileS3Key({ key, datasetId: String(datasetId) })) return undefined;
  return key;
};

/** 统一预约删除临时解析原文 S3 对象，避免多处手写守卫条件漂移或漏判 fileId。 */
export const scheduleParseRawTextDeletion = async ({
  key,
  fileId,
  excludeKey,
  datasetId,
  tx
}: {
  key?: string;
  fileId?: string;
  excludeKey?: string;
  datasetId: string;
  tx?: DbSession;
}): Promise<boolean> => {
  const deletableKey = getDeletableParseRawTextS3Key({ key, fileId, excludeKey, datasetId });
  if (!deletableKey) return false;
  await scheduleS3Deletion({
    bucketName: 'private',
    key: deletableKey,
    delayMs: 0,
    tx
  });
  return true;
};

export type DatasetTrainingRun = { collectionId: string; runId: string };
export type ActiveDatasetTrainingParseState = {
  active: boolean;
  parseRunId?: string;
  stagedCount?: number;
  nextPromoteSeq?: number;
  pendingHashRawText?: string;
} & DatasetCollectionParsePayload;

/** 按条数上限与字节预算切分暂存页（单条超大时仍至少切出 1 条避免死循环）。 */
export function* iterateDatasetParsePages<
  T extends {
    q?: string;
    a?: string;
    imageId?: string;
    indexes?: ReadonlyArray<{ text: string }>;
    metadata?: Record<string, unknown>;
  }
>(
  items: readonly T[],
  {
    maxCount = DATASET_PARSE_LANDING_PAGE_SIZE,
    maxBytes = DATASET_PARSE_LANDING_MAX_BYTES
  }: { maxCount?: number; maxBytes?: number } = {}
): Generator<T[]> {
  let start = 0;
  while (start < items.length) {
    let end = start;
    let pageBytes = 0;
    while (end < items.length && end - start < maxCount) {
      const itemBytes = estimateDatasetChunkPayloadBytes(items[end]);
      if (end > start && pageBytes + itemBytes > maxBytes) {
        break;
      }
      pageBytes += itemBytes;
      end += 1;
    }
    yield items.slice(start, end);
    start = end;
  }
}

/**
 * 统一构造待暂存分块（QA 过滤模型上下文上限，非 QA 归一化索引与图片训练态）。
 */
export const prepareDatasetParseStageBatch = ({
  data,
  isQa,
  indexStatus,
  agentModel,
  vlmModel,
  vlmModelConfigured,
  supportImageEmbedding
}: {
  data: PushDataChunkType[];
  isQa: boolean;
  indexStatus?: DatasetDataDocumentTrainingStatus;
  agentModel?: LLMModelDataType;
  vlmModel?: LLMModelDataType;
  vlmModelConfigured?: boolean;
  supportImageEmbedding?: boolean;
}): (PushDataChunkType & { indexStatus?: DatasetDataDocumentTrainingStatus })[] => {
  if (isQa) {
    return filterTrainingDataList({
      data,
      maxToken: agentModel ? getLLMMaxChunkSize(agentModel) : Infinity
    });
  }
  if (!indexStatus) {
    throw new Error('Missing indexStatus for non-QA dataset parse stage batch');
  }
  return prepareDatasetIndexTrainingChunks({
    data,
    indexStatus,
    agentModel,
    vlmModel,
    vlmModelConfigured,
    supportImageEmbedding
  });
};

/**
 * 将一页已准备好的分块（`data` 或 `qa`）写入独立暂存集合 `dataset_parse_chunks`。
 */
export const stageDatasetParseChunkBatch = async ({
  scope,
  parseRunId,
  trainingRunId,
  startSeq,
  stagedAt,
  isQa,
  indexStatus,
  synonymVersion,
  trainingIndexSize,
  data
}: {
  scope: { teamId: string; tmbId: string; datasetId: string; collectionId: string };
  parseRunId: string;
  trainingRunId?: string;
  startSeq: number;
  stagedAt: Date;
  isQa: boolean;
  indexStatus?: DatasetDataDocumentTrainingStatus;
  synonymVersion?: number;
  trainingIndexSize?: number;
  data: readonly (PushDataChunkType & { indexStatus?: DatasetDataDocumentTrainingStatus })[];
}): Promise<number> => {
  if (data.length === 0) return 0;
  if (!isQa && !indexStatus) {
    throw new Error(`Missing indexStatus for non-QA staged parse chunks (${scope.collectionId})`);
  }

  let seq = startSeq;
  return injectRepo(DatasetParseChunkRepoToken).createMany({
    items: data.map((item) => {
      if (isQa) {
        return {
          _id: createEntityId(),
          teamId: String(scope.teamId),
          tmbId: String(scope.tmbId),
          datasetId: String(scope.datasetId),
          collectionId: String(scope.collectionId),
          parseRunId,
          ...(trainingRunId !== undefined ? { trainingRunId } : {}),
          target: 'qa' as const,
          seq: seq++,
          q: item.q ?? '',
          ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
          chunkIndex: item.chunkIndex ?? 0,
          createdAt: stagedAt
        };
      }
      const draftIndexes = item.indexes?.filter(({ text }) => text !== '');
      return {
        _id: createEntityId(),
        teamId: String(scope.teamId),
        tmbId: String(scope.tmbId),
        datasetId: String(scope.datasetId),
        collectionId: String(scope.collectionId),
        parseRunId,
        ...(trainingRunId !== undefined ? { trainingRunId } : {}),
        target: 'data' as const,
        seq: seq++,
        q: item.q ?? '',
        ...(item.a !== undefined ? { a: item.a } : {}),
        ...(item.imageId !== undefined ? { imageId: item.imageId } : {}),
        ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
        chunkIndex: item.chunkIndex ?? 0,
        ...(draftIndexes && draftIndexes.length > 0 ? { draftIndexes } : {}),
        indexStatus: item.indexStatus ?? indexStatus!,
        ...(synonymVersion !== undefined ? { synonymVersion } : {}),
        ...(trainingIndexSize !== undefined ? { trainingIndexSize } : {}),
        createdAt: stagedAt
      };
    })
  });
};

export type DatasetTrainingIndexWorkItem = DatasetDataTrainingWorkItemDTO;

type DatasetTrainingRebuildClaim = {
  pending:
    | DatasetDataIndexStageEnum.rebuildIndexPending
    | DatasetDataIndexStageEnum.rebuildSynonymPending;
  running:
    | DatasetDataIndexStageEnum.rebuildIndexRunning
    | DatasetDataIndexStageEnum.rebuildSynonymRunning;
  ids: DatasetDataSchemaType['_id'][];
};

/** 从主库读取当前执行的解析状态及已提交暂存批次 ID。执行权已失效时返回 null。 */
export const getActiveDatasetTrainingParseState = async (
  run: DatasetTrainingRun
): Promise<ActiveDatasetTrainingParseState | null> =>
  injectRepo(DatasetCollectionRepoToken).findActiveTrainingParseState({
    collectionId: String(run.collectionId),
    runId: run.runId
  });

/** 分页清理单次解析暂存批次，避免大文件产生超大单次写操作。 */
export const cleanupDatasetParseChunksByRun = async ({
  teamId,
  datasetId,
  collectionId,
  parseRunId
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  parseRunId: string;
}): Promise<number> => {
  const repo = injectRepo(DatasetParseChunkRepoToken);
  let deletedTotal = 0;
  for (;;) {
    const deleted = await repo.deleteBatchByParseRun({
      teamId: String(teamId),
      datasetId: String(datasetId),
      collectionId: String(collectionId),
      parseRunId,
      limit: PARSE_CHUNK_CLEANUP_BATCH_SIZE
    });
    deletedTotal += deleted;
    if (deleted < PARSE_CHUNK_CLEANUP_BATCH_SIZE) break;
  }
  return deletedTotal;
};

/** 分页按范围清理暂存分块，供孤儿巡检和删除后清理复用。 */
export const cleanupDatasetParseChunksByScope = async (
  scope: DatasetParseChunkDeleteScope,
  { maxBatches }: { maxBatches?: number } = {}
): Promise<{ deletedCount: number; hasMore: boolean }> => {
  const repo = injectRepo(DatasetParseChunkRepoToken);
  let deletedCount = 0;
  let batches = 0;
  for (;;) {
    const deleted = await repo.deleteBatchByScope({
      scope,
      limit: PARSE_CHUNK_CLEANUP_BATCH_SIZE
    });
    deletedCount += deleted;
    batches += 1;
    if (deleted < PARSE_CHUNK_CLEANUP_BATCH_SIZE) {
      return { deletedCount, hasMore: false };
    }
    if (maxBatches !== undefined && batches >= maxBatches) {
      return { deletedCount, hasMore: true };
    }
  }
};

/**
 * 集合或知识库删除提交后的暂存分块清理：
 * 先同步清理前若干批（普通文档可一次清完），若命中超大暂存批次则把剩余分页交给后台继续清理，
 * 同时由定时孤儿巡检按批次提交状态兜底回收，避免阻塞删除接口或撑爆主事务。
 */
export const scheduleDatasetParseChunksCleanup = async (
  scope: DatasetParseChunkDeleteScope
): Promise<void> => {
  try {
    const { hasMore } = await cleanupDatasetParseChunksByScope(scope, {
      maxBatches: PARSE_CHUNK_SYNC_CLEANUP_BATCH_LIMIT
    });
    if (!hasMore) return;

    void cleanupDatasetParseChunksByScope(scope).catch((error) => {
      logger.warn('Failed to drain remaining staged parse chunks in background', {
        scope,
        error
      });
    });
  } catch (error) {
    logger.warn('Failed to cleanup staged parse chunks after deletion', { scope, error });
  }
};

/**
 * 定时巡检并回收超期的孤儿暂存批次：
 * - 逐批核对主库集合状态：已提交 `parseRunId` 或仍被当前活跃执行权 `trainingRunId` 持有的在途写入均严格保护，
 *   绝不因长期停机、队列积压或超长导入任务误删有效暂存数据；
 * - 仅对未提交且已失权、集合已删或解析已结束的孤儿批次执行有界分页删除。
 */
export const cleanupOrphanDatasetParseChunks = async ({
  before,
  maxBatches = 200,
  maxInspectedRuns = 200
}: {
  before: Date;
  maxBatches?: number;
  maxInspectedRuns?: number;
}): Promise<{ deletedCount: number; protectedRuns: number }> => {
  const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  const protectedParseRunIds: string[] = [];
  let cursor = orphanParseChunkScanCursor;
  let deletedCount = 0;
  let deletedBatches = 0;
  let inspectedRuns = 0;

  while (deletedBatches < maxBatches && inspectedRuns < maxInspectedRuns) {
    const candidate = await stagingRepo.findExpiredBatchScope({
      before,
      after: cursor,
      excludeParseRunIds: protectedParseRunIds
    });
    if (!candidate) {
      // 完整扫到末尾后归零游标，下一轮从最老记录重新开始，避免长期受保护批次阻塞后续孤儿清理。
      cursor = undefined;
      break;
    }
    inspectedRuns += 1;

    const protectedRun = await collectionRepo.isTrainingParseRunProtected({
      collectionId: candidate.collectionId,
      parseRunId: candidate.parseRunId,
      trainingRunId: candidate.trainingRunId
    });
    if (protectedRun) {
      protectedParseRunIds.push(candidate.parseRunId);
      cursor = candidate.cursor;
      continue;
    }

    let exhaustedBatch = false;
    while (deletedBatches < maxBatches) {
      const deleted = await stagingRepo.deleteBatchByParseRun({
        teamId: candidate.teamId,
        datasetId: candidate.datasetId,
        collectionId: candidate.collectionId,
        parseRunId: candidate.parseRunId,
        limit: PARSE_CHUNK_CLEANUP_BATCH_SIZE
      });
      deletedCount += deleted;
      deletedBatches += 1;
      if (deleted < PARSE_CHUNK_CLEANUP_BATCH_SIZE) {
        exhaustedBatch = true;
        break;
      }
    }
    if (exhaustedBatch) {
      cursor = candidate.cursor;
    }
  }

  orphanParseChunkScanCursor = cursor;
  return {
    deletedCount,
    protectedRuns: protectedParseRunIds.length
  };
};

/** 只有断点指向本篇且还有页内进度时，才阻止该文档进入训练。 */
export async function isPreparingDocument(
  { teamId, datasetId, collectionId }: { teamId: string; datasetId: string; collectionId: string },
  tx?: DbSession
) {
  const task = await injectRepo(DatasetRepoToken).findRebuildTask({
    teamId: String(teamId),
    datasetId: String(datasetId),
    tx
  });
  return !!task?.dataId && task.collectionId === normalizeEntityId(String(collectionId));
}

/** 判断知识库/集合训练编排在当前事务上下文下是否启用 OceanBase 有界编排路径。 */
export const isOceanBaseDatasetTrainingOrchestrationActive = (): boolean =>
  resolveTransactionDialect([DatasetRepoToken, DatasetCollectionRepoToken]) === 'oceanbase' &&
  getOceanBaseDatasetTrainingGate() !== undefined &&
  getOceanBaseDatasetCollectionTrainingOrchestration() !== undefined;

/** 用于后台恢复/团队删除收尾等非关键路径的无异常判定：主方言为 OceanBase 且两域编排能力可用时返回 true。 */
export const canRunOceanBaseDatasetTrainingOrchestrationRecovery = (): boolean =>
  getOceanBaseDatasetTrainingGate() !== undefined &&
  getOceanBaseDatasetCollectionTrainingOrchestration() !== undefined;

/** 训练门禁视图：合并知识库删除状态与团队暂停决定，供领取/对账/开工/提交共用。 */
export type DatasetTrainingGate = {
  active: boolean;
  trainingPause?: DatasetTrainingPause;
};

/** 读取训练门禁：MongoDB 沿用 `existsActive`；OceanBase 合并知识库删除状态与团队暂停决定。 */
export const findDatasetTrainingGate = async ({
  teamId,
  datasetId,
  tx
}: {
  teamId: string;
  datasetId: string;
  tx?: DbSession;
}): Promise<DatasetTrainingGate | null> => {
  const datasetGateOps = getOceanBaseDatasetTrainingGate();
  const collectionOrchestration = getOceanBaseDatasetCollectionTrainingOrchestration();
  if (
    resolveTransactionDialect([DatasetRepoToken, DatasetCollectionRepoToken]) !== 'oceanbase' ||
    !datasetGateOps ||
    !collectionOrchestration
  ) {
    const active = await injectRepo(DatasetRepoToken).existsActive({
      id: datasetId,
      teamId,
      useReadReplica: false,
      tx
    });
    return { active };
  }
  const datasetGate = await datasetGateOps.findTrainingGate({
    teamId,
    datasetId,
    tx
  });
  if (!datasetGate) return null;
  if (!datasetGate.active) return { active: false };
  const trainingPause = await collectionOrchestration.findTeamTrainingPause({
    teamId,
    tx
  });
  return {
    active: true,
    ...(trainingPause !== undefined ? { trainingPause } : {})
  };
};

/**
 * OceanBase 训练提交前门禁锁：先与知识库删除决定互斥占锁，再在同一事务内争用 `dataset_training_pauses`。
 * MongoDB 沿用既有 `lockDatasetTrainingRun` 写锁，此处直接返回 `true`。
 */
export const lockDatasetTrainingCommit = async ({
  teamId,
  datasetId,
  allowPaused = false,
  tx
}: {
  teamId: string;
  datasetId: string;
  allowPaused?: boolean;
  tx?: DbSession;
}): Promise<boolean> => {
  const datasetGateOps = getOceanBaseDatasetTrainingGate();
  const collectionOrchestration = getOceanBaseDatasetCollectionTrainingOrchestration();
  if (
    resolveTransactionDialect([DatasetRepoToken, DatasetCollectionRepoToken]) !== 'oceanbase' ||
    !datasetGateOps ||
    !collectionOrchestration
  ) {
    return true;
  }
  const lock = async (activeTx: DbSession) => {
    if (
      !(await datasetGateOps.lockForTrainingCommit({
        teamId,
        datasetId,
        tx: activeTx
      }))
    ) {
      return false;
    }
    if (allowPaused) return true;
    return collectionOrchestration.lockTrainingGate({
      teamId,
      tx: activeTx
    });
  };
  if (tx) return lock(tx);
  return runInTransaction(lock, {
    repos: [DatasetRepoToken, DatasetCollectionRepoToken]
  });
};

/** 旧消息可能在标记中途到达。检查断点和领取执行权与标记批次写同一文档。 */
export const claimDatasetTrainingRun = async (
  { collectionId, runId }: DatasetTrainingRun,
  tx?: DbSession
): Promise<DatasetCollectionSchemaType | null> => {
  if (!tx)
    return runInTransaction((active) => claimDatasetTrainingRun({ collectionId, runId }, active), {
      repos: [DatasetRepoToken, DatasetCollectionRepoToken]
    });
  const docs = injectRepo(DatasetCollectionRepoToken);
  const doc = await docs.findActiveTrainingForReconcile({ collectionId, tx });
  if (!doc) return null;
  if (isOceanBaseDatasetTrainingOrchestrationActive()) {
    // OceanBase 下与删除/团队暂停共用知识库与暂停协调表守卫：决定已提交时拒绝领取，避免旧 Worker 继续提交。
    const gate = await findDatasetTrainingGate({
      teamId: String(doc.teamId),
      datasetId: String(doc.datasetId),
      tx
    });
    if (!gate?.active) return null;
    if (gate.trainingPause && !doc.training?.parse?.parseRunId) return null;
  }
  if (
    await isPreparingDocument(
      { teamId: doc.teamId, datasetId: doc.datasetId, collectionId: doc._id },
      tx
    )
  )
    return null;
  return docs.claimTrainingRun({ collectionId: doc._id, runId, tx });
};

/** 提交工作结果前锁住当前轮次，和追加、暂停及接管共享写冲突检测。 */
export const lockDatasetTrainingRun = async (
  run: DatasetTrainingRun,
  tx?: DbSession
): Promise<boolean> =>
  injectRepo(DatasetCollectionRepoToken).lockTrainingRun({
    collectionId: String(run.collectionId),
    runId: run.runId,
    tx
  });

/** 使用调用方已锁定本轮执行权的事务，批量领取重建分块并回读仍可执行的记录。 */
export const markDatasetTrainingRebuildBatchRunning = async (
  {
    scope,
    claims
  }: {
    scope: Pick<DatasetDataSchemaType, 'teamId' | 'datasetId' | 'collectionId'>;
    claims: DatasetTrainingRebuildClaim[];
  },
  tx: DbSession | undefined
): Promise<DatasetTrainingIndexWorkItem[]> =>
  injectRepo(DatasetDataRepoToken).claimRebuildBatchRunning({
    teamId: String(scope.teamId),
    datasetId: String(scope.datasetId),
    collectionId: String(scope.collectionId),
    synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
    claims: claims.map(({ pending, running, ids }) => ({
      pending,
      running,
      ids: ids.map(String)
    })),
    tx
  });

/** 标记当前执行实际开始处理的阶段。 */
export const markDatasetTrainingItemRunning = async (
  { run, itemId, stage }: { run: DatasetTrainingRun; itemId: string; stage: TrainingModeEnum },
  tx?: DbSession
): Promise<boolean> =>
  injectRepo(DatasetCollectionRepoToken).markTrainingItemRunning({
    collectionId: String(run.collectionId),
    runId: run.runId,
    itemId,
    stage,
    tx
  });

/** 清理当前执行的单项进度，或在 Job 退出时一起释放所有权。 */
export const clearDatasetTrainingProgress = async (
  { run, itemId }: { run: DatasetTrainingRun; itemId?: string },
  tx?: DbSession
): Promise<void> =>
  injectRepo(DatasetCollectionRepoToken).clearTrainingProgress({
    collectionId: String(run.collectionId),
    runId: run.runId,
    ...(itemId !== undefined ? { itemId } : {}),
    tx
  });

/** MongoDB 路径：校验当前执行权并原子暂停触发集合，避免已失权或刚恢复的旧 Worker 误暂停团队新轮次。 */
export const pauseOwnedDatasetTrainingRun = async (
  {
    teamId,
    run,
    status,
    pausedAt
  }: {
    teamId: string;
    run: DatasetTrainingRun;
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  },
  tx?: DbSession
): Promise<boolean> =>
  injectRepo(DatasetCollectionRepoToken).pauseOwnedTrainingRun({
    teamId: String(teamId),
    collectionId: String(run.collectionId),
    runId: run.runId,
    status,
    pausedAt,
    tx
  });

/** OceanBase 路径：校验当前执行权并原子暂停触发集合，返回所属知识库 ID；失权或刚恢复返回 null。 */
export const pauseOwnedDatasetTrainingRunWithDatasetId = async (
  {
    teamId,
    run,
    status,
    pausedAt
  }: {
    teamId: string;
    run: DatasetTrainingRun;
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  },
  tx?: DbSession
): Promise<string | null> => {
  const collectionOrchestration = getOceanBaseDatasetCollectionTrainingOrchestration();
  if (!collectionOrchestration) {
    return null;
  }
  return collectionOrchestration.pauseOwnedTrainingRunWithDatasetId({
    teamId: String(teamId),
    collectionId: String(run.collectionId),
    runId: run.runId,
    status,
    pausedAt,
    tx
  });
};

/** MongoDB 路径：按条件直接原地暂停团队内全部待解析集合，避免将大批量积压集合读入 Worker 内存。 */
export const pauseTeamActiveParseTrainingRuns = async (
  {
    teamId,
    status,
    pausedAt
  }: {
    teamId: string;
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  },
  tx?: DbSession
): Promise<number> =>
  injectRepo(DatasetCollectionRepoToken).pauseTeamActiveParseTrainingRuns({
    teamId: String(teamId),
    status,
    pausedAt,
    tx
  });

/** 查询指定候选集合中仍存在可执行索引/重建分块的集合 ID。 */
export const findCollectionIdsWithRunnableDatasetIndex = async (
  {
    teamId,
    datasetId,
    collectionIds
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: string[];
  },
  tx?: DbSession
): Promise<string[]> =>
  injectRepo(DatasetDataRepoToken).findCollectionIdsWithRunnableIndex({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionIds: collectionIds.map(String),
    synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
    tx
  });

/** MongoDB 路径：在当前事务内按集合 ID 批量暂停团队活跃轮次。 */
export const pauseTeamDatasetTrainingCollections = async (
  {
    teamId,
    collectionIds,
    status,
    pausedAt
  }: {
    teamId: string;
    collectionIds: string[];
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  },
  tx?: DbSession
): Promise<number> => {
  if (collectionIds.length === 0) return 0;
  return injectRepo(DatasetCollectionRepoToken).pauseTeamTrainingCollections({
    teamId: String(teamId),
    collectionIds: collectionIds.map(String),
    status,
    pausedAt,
    tx
  });
};
