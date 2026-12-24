import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import {
  DatasetCollectionRepoToken,
  getOceanBaseDatasetCollectionTrainingOrchestration
} from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type { DatasetCollectionTrainingPauseIdentity } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { DatasetDataTrainingWorkMode } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import type { DatasetModelIssue } from '@fastgpt/global/core/ai/model/issue';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import type { PushDataChunkType } from '@fastgpt/global/openapi/core/dataset/data/api';
import type { DatasetDataDocumentTrainingStatus } from '@fastgpt/global/core/dataset/data/utils';
import {
  getLLMMaxChunkSize,
  isDatasetTrainingPausedStatus
} from '@fastgpt/global/core/dataset/training/utils';
import type {
  DatasetCollectionParsePayload,
  DatasetSchemaType,
  DatasetTrainingAppendResultType
} from '@fastgpt/global/core/dataset/type';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { ApiHttpError } from '../../../common/http/apiError';
import { isS3ObjectKey, removeS3TTL } from '../../../common/s3/utils';
import { hasTeamAIPoints, type TeamAIPointBalance } from '../../../support/permission/teamLimit';
import { teamPoint } from '../../../support/wallet/sub/utils';
import {
  createTrainingUsage,
  ensureTrainingUsageItems
} from '../../../support/wallet/usage/controller';
import { serviceEnv } from '../../../env';
import { persistChunkImageReferences } from '../data/inlineImages/entity';
import { getChunkImageReferences } from '../data/inlineImages/utils';
import { getDatasetModelReference } from '../model';
import { getDatasetSynonymTransformContext } from '../synonym/service';
import { datasetQaTrainingService } from './qaService';
import {
  isOceanBaseDatasetTrainingOrchestrationActive,
  scheduleParseRawTextDeletion
} from './mongo/progress';
import { registerRebuild } from './rebuild';
import { filterTrainingDataList, prepareDatasetIndexTrainingChunks } from './utils';

const hasPendingDatasetDataS3Ttl = (data: ReadonlyArray<{ imageId?: string }>) =>
  data.some((item) => Boolean(item.imageId) && isS3ObjectKey(item.imageId, 'dataset'));

/** 预落库一批分块，并在同一事务取消已引用图片的临时过期设置。 */
export const createPendingDatasetData = async (
  input: {
    scope: { teamId: string; tmbId: string; datasetId: string; collectionId: string };
    data: (PushDataChunkType & {
      _id?: string;
      indexStatus?: DatasetDataDocumentTrainingStatus;
      synonymVersion?: number;
      trainingIndexSize?: number;
    })[];
    indexStatus: DatasetDataDocumentTrainingStatus;
    synonymVersion?: number;
    indexSize?: number;
  },
  tx?: DbSession
): Promise<string[]> => {
  if (!tx) {
    const repos: DialectAwareRepoToken[] = [
      DatasetDataRepoToken,
      ...(hasPendingDatasetDataS3Ttl(input.data) ? [S3TtlRepoToken] : [])
    ];
    return runInTransaction((tx) => createPendingDatasetData(input, tx), { repos });
  }
  const { scope, data, indexStatus, synonymVersion, indexSize } = input;
  const createdData = await injectRepo(DatasetDataRepoToken).createMany({
    items: data.map((item) => ({
      ...(item._id ? { _id: String(item._id) } : {}),
      teamId: String(scope.teamId),
      tmbId: String(scope.tmbId),
      datasetId: String(scope.datasetId),
      collectionId: String(scope.collectionId),
      q: item.q ?? '',
      a: item.a,
      imageId: item.imageId,
      metadata: item.metadata,
      chunkIndex: item.chunkIndex ?? 0,
      draftIndexes: item.indexes?.filter(({ text }) => text !== ''),
      indexStatus: item.indexStatus ?? indexStatus,
      synonymVersion: item.synonymVersion ?? synonymVersion,
      trainingIndexSize: item.trainingIndexSize ?? indexSize
    })),
    tx
  });

  const imageKeys = data
    .map((item) => item.imageId)
    .filter((id): id is string => Boolean(id) && isS3ObjectKey(id, 'dataset'));
  if (imageKeys.length > 0) {
    await removeS3TTL({ key: imageKeys, bucketName: 'private', tx });
  }

  return createdData.map(({ _id }) => String(_id));
};

/** 在调用方的事务中保存已通过过滤的 QA 原文（支持保留预生成 _id 供暂存搬运幂等写入）。 */
export const createQaTrainingData = async (
  {
    scope,
    sourceChunks
  }: {
    scope: { teamId: string; tmbId: string; datasetId: string; collectionId: string };
    sourceChunks: (PushDataChunkType & { _id?: string })[];
  },
  tx?: DbSession
): Promise<number> => {
  if (sourceChunks.length === 0) return 0;
  const inserted = await datasetQaTrainingService.createMany({
    items: sourceChunks.map(({ _id, q, chunkIndex, metadata }) => ({
      ...(_id ? { _id: String(_id) } : {}),
      teamId: String(scope.teamId),
      tmbId: String(scope.tmbId),
      datasetId: String(scope.datasetId),
      collectionId: String(scope.collectionId),
      q: q ?? '',
      chunkIndex: chunkIndex ?? 0,
      dataMetadata: metadata,
      status: 'active' as const
    })),
    tx
  });
  return inserted.length;
};

type DatasetTrainingScope = { teamId: string; datasetId: string };

/** 按调用方的分块阶段条件检查知识库训练状态，复用 QA 和解析的判断。 */
const hasDatasetTrainingTaskMatching = async ({
  scope,
  mode,
  tx
}: {
  scope: DatasetTrainingScope;
  mode: Extract<DatasetDataTrainingWorkMode, 'allTraining' | 'documentWork'>;
  tx?: DbSession;
}): Promise<boolean> => {
  const collections = injectRepo(DatasetCollectionRepoToken);
  const dataset = { teamId: String(scope.teamId), datasetId: String(scope.datasetId), tx };
  // 分块与 QA 会分批清理，两类训练判断必须和集合标记使用同一事务快照。
  const excludedCollectionIds = await collections.listDeletingIds(dataset);
  const work = { ...dataset, excludedCollectionIds };
  if (
    await injectRepo(DatasetDataRepoToken).existsTrainingWork({
      ...work,
      mode,
      useReadReplica: false
    })
  )
    return true;
  if (await datasetQaTrainingService.exists(work)) return true;
  return collections.existsTrainingParseInDataset(dataset);
};

/** 查询训练状态时包含旧版重建失败，保证知识库状态和异常列表一致。 */
export const hasDatasetTrainingTask = async (scope: DatasetTrainingScope, tx?: DbSession) =>
  (await getDatasetTrainingStatus(scope, tx)).hasTrainingTask;

/** 状态轮询只公开准备进度，不能透传账号、断点或训练任务编号。 */
export async function getDatasetTrainingStatus(scope: DatasetTrainingScope, tx?: DbSession) {
  const task = await injectRepo(DatasetRepoToken).findRebuildTask({ ...scope, tx });
  if (task)
    return {
      hasTrainingTask: true,
      rebuild: { affectedDataCount: task.affectedDataCount, updatedAt: task.updatedAt }
    };
  return {
    hasTrainingTask: await hasDatasetTrainingTaskMatching({ scope, mode: 'allTraining', tx })
  };
}

/** 检查仍可执行的解析、QA 和分块工作，供知识库同步判断。 */
export const hasActiveDatasetTrainingTask = async (
  scope: DatasetTrainingScope
): Promise<boolean> => {
  if (await injectRepo(DatasetRepoToken).findRebuildTask(scope)) return true;
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const normalizedTeamId = String(scope.teamId);
  const normalizedDatasetId = String(scope.datasetId);
  if (
    await datasetCollectionRepo.existsTrainingParseInDataset({
      teamId: normalizedTeamId,
      datasetId: normalizedDatasetId,
      activeOnly: true
    })
  ) {
    return true;
  }

  const collectionIds = await datasetCollectionRepo.listActiveTrainingIdsByDataset({
    teamId: normalizedTeamId,
    datasetId: normalizedDatasetId
  });
  if (collectionIds.length === 0) return false;

  return Boolean(
    (await datasetQaTrainingService.exists({
      teamId: normalizedTeamId,
      datasetId: normalizedDatasetId,
      collectionIds,
      status: 'active'
    })) ||
    (await injectRepo(DatasetDataRepoToken).existsTrainingWork({
      teamId: normalizedTeamId,
      datasetId: normalizedDatasetId,
      collectionIds,
      mode: 'runnable',
      synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
      useReadReplica: false
    }))
  );
};

/** 登记后即阻止再次重建，即使还没有待训练分块。保留旧版失败分块可被重建的语义。 */
export const hasBlockingDatasetTrainingTask = async (scope: DatasetTrainingScope, tx?: DbSession) =>
  Boolean(await injectRepo(DatasetRepoToken).findRebuildTask({ ...scope, tx })) ||
  hasDatasetTrainingTaskMatching({ scope, mode: 'documentWork', tx });

type DocumentTrainingAdmission = {
  teamId: string;
  tmbId: string;
  datasetId: string;
  collectionId: string;
  billId?: string;
  vectorModelId: string;
  agentModelId?: string;
  vlmModelId?: string;
  teamPoints?: TeamAIPointBalance;
  hasDatasetCapacity?: boolean;
  /** 核额前观察到的集合暂停身份；仅当其与写事务内集合当前暂停身份一致时才允许恢复。 */
  observedTrainingPause?: DatasetCollectionTrainingPauseIdentity;
};

/** 提取集合当前暂停身份；非暂停态或缺失训练状态返回 undefined。 */
export const getCollectionTrainingPauseIdentity = (
  training?: { status?: unknown; pausedAt?: Date } | null
): DatasetCollectionTrainingPauseIdentity | undefined => {
  if (!training || !isDatasetTrainingPausedStatus(training.status)) return undefined;
  const { status, pausedAt } = training;
  return pausedAt !== undefined ? { status, pausedAt } : { status };
};

const isSameTrainingPauseIdentity = (
  left: DatasetCollectionTrainingPauseIdentity | undefined,
  right: DatasetCollectionTrainingPauseIdentity | undefined
): boolean =>
  Boolean(
    left &&
    right &&
    left.status === right.status &&
    (left.pausedAt?.getTime() ?? null) === (right.pausedAt?.getTime() ?? null)
  );

/** 鉴权后立即拦截重建期间的写请求，避免上传、解析或唤醒训练后才发现冲突。事务写锁仍负责并发互斥。 */
export const assertDatasetNotRebuilding = async ({ teamId, datasetId }: DatasetTrainingScope) => {
  if (await injectRepo(DatasetRepoToken).findRebuildTask({ teamId, datasetId }))
    throw new ApiHttpError(409, 'Dataset index rebuild in progress');
};

/**
 * 写入接口前置快速校验：只要集合处于同步原地替换的待清空窗口（`clearBeforePromote === true`，含排队、暂存、失败待重试与清旧），
 * 就在图片上传或向量推理前以 HTTP 409 拒绝，直到同步取消或清旧完成；并发互斥仍由写入事务内的集合写锁兜底。
 */
export const assertDatasetCollectionWritableDuringSync = async ({
  teamId,
  datasetId,
  collectionId
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
}): Promise<DatasetCollectionTrainingPauseIdentity | undefined> => {
  await assertDatasetNotRebuilding({ teamId, datasetId });
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const row = await datasetCollectionRepo.findTrainingAdmissionById({
    id: String(collectionId),
    teamId: String(teamId),
    datasetId: String(datasetId)
  });
  if (row?.training?.parse?.clearBeforePromote) {
    throw new ApiHttpError(409, 'Collection is currently syncing, please retry later');
  }
  if (
    row?.training &&
    isDatasetTrainingPausedStatus(row.training.status) &&
    row.training.pausedAt === undefined
  ) {
    // MongoDB findTrainingAdmissionById 窄投影不含 pausedAt，仅在已暂停分支回读完整集合以捕获精确暂停身份（零 Mongo 仓储改动）。
    const full = await datasetCollectionRepo.findById({
      id: String(collectionId),
      teamId: String(teamId),
      datasetId: String(datasetId)
    });
    return getCollectionTrainingPauseIdentity(full?.training);
  }
  return getCollectionTrainingPauseIdentity(row?.training);
};

/**
 * 写事务内原子获取集合写锁，阻断同步待清空窗口（`clearBeforePromote === true`）期间的分块新增/编辑/删除与索引修改，
 * 避免写操作在同步排队或暂存期间返回 200 后被清旧阶段静默抹除或触发清理竞态。
 */
export const lockDatasetCollectionForChunkWrite = async ({
  vectorModelId,
  teamId,
  datasetId,
  collectionId,
  tx
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  tx: DbSession;
  vectorModelId?: string;
}): Promise<void> => {
  await lockDatasetForIndexWrite({ teamId, datasetId, vectorModelId }, tx);
  const canWrite = await injectRepo(DatasetCollectionRepoToken).lockForChunkWrite({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionId: String(collectionId),
    tx
  });
  if (!canWrite) {
    throw new ApiHttpError(409, 'Collection is currently syncing, please retry later');
  }
};

/** 和重建登记互斥，同时拒绝请求在模型切换前生成、在准备完成后才提交的旧向量。 */
export async function lockDatasetForIndexWrite(
  { teamId, datasetId, vectorModelId }: DatasetTrainingScope & { vectorModelId?: string },
  tx: DbSession
) {
  if (
    !(await injectRepo(DatasetRepoToken).lockForIndexWrite({
      teamId: String(teamId),
      datasetId: String(datasetId),
      vectorModelId,
      tx
    }))
  )
    throw new ApiHttpError(409, 'Dataset index configuration changed or rebuild in progress');
}

/** 在写入工作项的事务内绑定账单并更新集合版本，和 Worker 关账及同步待清空窗口互斥。 */
export const ensureDatasetCollectionTraining = async (
  input: DocumentTrainingAdmission & {
    hasWork?: boolean;
    parse?: boolean;
    parsePayload?: DatasetCollectionParsePayload;
    forceResume?: boolean;
  },
  tx?: DbSession
): Promise<void> => {
  if (!tx) {
    const repos: DialectAwareRepoToken[] = [
      DatasetRepoToken,
      DatasetCollectionRepoToken,
      UsageRepoToken,
      UsageItemRepoToken,
      ...(input.parse && input.hasWork !== false ? [S3TtlRepoToken] : [])
    ];
    return runInTransaction((tx) => ensureDatasetCollectionTraining(input, tx), { repos });
  }
  const {
    teamId,
    tmbId,
    datasetId,
    collectionId,
    billId,
    vectorModelId,
    agentModelId,
    vlmModelId,
    teamPoints,
    hasDatasetCapacity = false,
    hasWork = true,
    parse = false,
    parsePayload,
    forceResume = false,
    observedTrainingPause
  } = input;
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const normalizedTeamId = String(teamId);
  const normalizedDatasetId = String(datasetId);
  const normalizedCollectionId = String(collectionId);
  await lockDatasetForIndexWrite({ teamId, datasetId, vectorModelId }, tx);
  const requestedBillId = billId?.toLowerCase();
  const invalidBill = () => new ApiHttpError(400, 'Invalid training bill');
  if (requestedBillId !== undefined && !ObjectIdSchema.safeParse(requestedBillId).success) {
    throw invalidBill();
  }
  const collection = await datasetCollectionRepo.findTrainingAdmissionById({
    id: normalizedCollectionId,
    teamId: normalizedTeamId,
    datasetId: normalizedDatasetId,
    tx
  });
  if (!collection) throw DatasetErrEnum.unExistCollection;

  const existingUsageId = collection.training?.usageId;
  if (existingUsageId && requestedBillId !== undefined && requestedBillId !== existingUsageId) {
    throw new ApiHttpError(409, 'The document already has a training bill');
  }
  const syncingConflict = () =>
    new ApiHttpError(409, 'Collection is currently syncing, please retry later');
  if (!parse && collection.training?.parse?.clearBeforePromote) {
    throw syncingConflict();
  }
  if (
    parse &&
    collection.training?.parse?.parseRunId &&
    collection.training.parse.status !== 'error'
  ) {
    throw syncingConflict();
  }
  if (!hasWork) return;

  const usageItems = { teamId, vectorModelId, agentModelId, vllmModelId: vlmModelId };
  // 关账和追加都写同一个集合文档，并发发生写冲突时由 MongoDB 事务重试。
  if (collection.training) {
    // 统一双库准入规则：普通追加不使用入口外读余额解除新暂停或跨暂停恢复，
    // 必须在核额前已观察到与写事务内一致的集合暂停身份且额度充足时才恢复；保留显式重训（forceResume）语义。
    let currentPause = getCollectionTrainingPauseIdentity(collection.training);
    if (!forceResume && currentPause && currentPause.pausedAt === undefined) {
      // 同事务内补读 pausedAt，确保 MongoDB 窄投影不丢失同状态重暂停的毫秒身份校验。
      const full = await datasetCollectionRepo.findById({
        id: normalizedCollectionId,
        teamId: normalizedTeamId,
        datasetId: normalizedDatasetId,
        tx
      });
      currentPause = getCollectionTrainingPauseIdentity(full?.training);
    }
    const observedPauseMatches = isSameTrainingPauseIdentity(observedTrainingPause, currentPause);
    const quotaConfirmedResume = Boolean(
      !forceResume &&
      observedPauseMatches &&
      (collection.training.status === 'paused_unpaid' ||
        (collection.training.status === 'paused_capacity' && hasDatasetCapacity)) &&
      teamPoints &&
      hasTeamAIPoints(teamPoints)
    );
    let canResumePaused = Boolean(forceResume || quotaConfirmedResume);
    const isOceanBase = isOceanBaseDatasetTrainingOrchestrationActive();
    const collectionOrchestration = isOceanBase
      ? getOceanBaseDatasetCollectionTrainingOrchestration()
      : undefined;
    if (quotaConfirmedResume && collectionOrchestration) {
      // 团队暂停决定只由团队级恢复入口按持久版本解除；单文档准入不得凭入口外读余额解除决定或恢复暂停集合。
      const activeTeamPause = await collectionOrchestration.findTeamTrainingPause({
        teamId: normalizedTeamId,
        tx
      });
      if (activeTeamPause) {
        canResumePaused = false;
      }
    }
    const updated = collectionOrchestration
      ? await collectionOrchestration.bumpOrInitializeTrainingWithPauseGuard({
          teamId: normalizedTeamId,
          datasetId: normalizedDatasetId,
          collectionId: normalizedCollectionId,
          mode: {
            kind: 'bump',
            resume: canResumePaused,
            ...(!forceResume && canResumePaused && currentPause
              ? { resumeFrom: currentPause }
              : {}),
            activateParse: parse,
            ...(parse && parsePayload ? { parsePayload } : {})
          },
          tx
        })
      : await datasetCollectionRepo.bumpOrInitializeTraining({
          teamId: normalizedTeamId,
          datasetId: normalizedDatasetId,
          collectionId: normalizedCollectionId,
          mode: {
            kind: 'bump',
            resume: canResumePaused,
            activateParse: parse,
            ...(parse && parsePayload ? { parsePayload } : {})
          },
          tx
        });
    if (!updated) {
      throw syncingConflict();
    }
    if (parse) {
      if (parsePayload?.rawTextS3Key) {
        await removeS3TTL({ key: parsePayload.rawTextS3Key, bucketName: 'private', tx });
      }
      // 手动重训直接读原文件，替换未提交的同步任务时也要释放其预取正文。
      await scheduleParseRawTextDeletion({
        key: collection.training.parse?.rawTextS3Key,
        fileId: collection.fileId,
        excludeKey: parsePayload?.rawTextS3Key,
        datasetId: normalizedDatasetId,
        tx
      });
    }
    await ensureTrainingUsageItems({ ...usageItems, usageId: collection.training.usageId }, tx);
    // Worker 投递前失效旧余额，重新领取时会读取最新余额。
    if (canResumePaused) tx.afterCommit(() => teamPoint.clearTeamPointsCache(teamId));
    return;
  }

  const usageId = await (async () => {
    if (requestedBillId === undefined) {
      const usage = await createTrainingUsage({
        ...usageItems,
        tmbId,
        appName: collection.name,
        billSource: UsageSourceEnum.training,
        trainingCollectionId: collectionId,
        tx
      });
      return usage.usageId;
    }

    // 账单已被绑定过时不能再次用于新轮次。
    const claimed = await injectRepo(UsageRepoToken).claimTrainingBill({
      teamId: normalizedTeamId,
      usageId: requestedBillId,
      datasetId: normalizedDatasetId,
      trainingCollectionId: normalizedCollectionId,
      tx
    });
    if (!claimed) throw invalidBill();
    await ensureTrainingUsageItems({ ...usageItems, usageId: requestedBillId }, tx);
    return requestedBillId;
  })();

  await datasetCollectionRepo.bumpOrInitializeTraining({
    teamId: normalizedTeamId,
    datasetId: normalizedDatasetId,
    collectionId: normalizedCollectionId,
    mode: {
      kind: 'initialize',
      usageId: String(usageId),
      activateParse: parse,
      ...(parse && parsePayload ? { parsePayload } : {})
    },
    tx
  });
  if (parse && parsePayload?.rawTextS3Key) {
    await removeS3TTL({ key: parsePayload.rawTextS3Key, bucketName: 'private', tx });
  }
};

/** 预声明普通索引训练追加事务依赖；同义词快照由事务拥有者在入事务前预读。 */
export const resolveAppendDatasetIndexTrainingTxRepos = ({
  hasWork,
  hasS3Ttl
}: {
  hasWork: boolean;
  hasS3Ttl: boolean;
}): DialectAwareRepoToken[] => [
  DatasetRepoToken,
  DatasetCollectionRepoToken,
  UsageRepoToken,
  UsageItemRepoToken,
  ...(hasWork ? [DatasetDataRepoToken] : []),
  ...(hasS3Ttl ? [S3TtlRepoToken] : [])
];

/** 追加普通索引或增强，集合状态和待处理分块一起提交。 */
export const appendDatasetIndexTraining = async (
  {
    data,
    imageUploadKeys,
    indexSize,
    indexStatus = DatasetDataIndexStageEnum.index,
    agentModel,
    vlmModel,
    vlmModelConfigured,
    supportImageEmbedding,
    synonymVersion,
    ...admission
  }: DocumentTrainingAdmission & {
    data: PushDataChunkType[];
    imageUploadKeys?: string[];
    indexSize?: number;
    indexStatus?: DatasetDataDocumentTrainingStatus;
    agentModel?: LLMModelDataType;
    vlmModel?: LLMModelDataType;
    vlmModelConfigured?: boolean;
    supportImageEmbedding?: boolean;
    /** 事务拥有者在入事务前预读的同义词版本号；事务回调仅消费该值，不访问同义词仓储。 */
    synonymVersion?: number;
  },
  tx?: DbSession
): Promise<DatasetTrainingAppendResultType> => {
  const dataToIndex = prepareDatasetIndexTrainingChunks({
    data,
    indexStatus,
    agentModel,
    vlmModel,
    vlmModelConfigured,
    supportImageEmbedding
  });
  const { teamId, tmbId, datasetId, collectionId } = admission;

  const append = async (
    activeTx: DbSession,
    resolvedSynonymVersion: number | undefined
  ): Promise<DatasetTrainingAppendResultType> => {
    await ensureDatasetCollectionTraining(
      { ...admission, hasWork: dataToIndex.length > 0 },
      activeTx
    );
    if (dataToIndex.length === 0) return { insertLen: 0, dataIds: [] };

    await persistChunkImageReferences({
      teamId: String(teamId),
      datasetId: String(datasetId),
      collectionId: String(collectionId),
      data: dataToIndex,
      imageUploadKeys,
      tx: activeTx
    });

    const dataIds = await createPendingDatasetData(
      {
        scope: { teamId, tmbId, datasetId, collectionId },
        data: dataToIndex,
        indexStatus,
        synonymVersion: resolvedSynonymVersion,
        indexSize
      },
      activeTx
    );
    return { insertLen: dataIds.length, dataIds };
  };

  // 自启事务与外传 tx 路径均先预读同义词快照，避免把同义词仓储读入混合方言事务回调。
  const resolvedSynonymVersion =
    dataToIndex.length > 0 && synonymVersion === undefined && serviceEnv.DATASET_SYNONYM_ENABLED
      ? (await getDatasetSynonymTransformContext({ teamId, datasetId }))?.version
      : synonymVersion;

  if (tx) return append(tx, resolvedSynonymVersion);

  const hasS3Ttl =
    dataToIndex.length > 0 &&
    (getChunkImageReferences(dataToIndex).size > 0 || hasPendingDatasetDataS3Ttl(dataToIndex));
  const repos = resolveAppendDatasetIndexTrainingTxRepos({
    hasWork: dataToIndex.length > 0,
    hasS3Ttl
  });
  return runInTransaction((activeTx) => append(activeTx, resolvedSynonymVersion), {
    repos
  });
};

/** 追加 QA 原文，数据 ID 由 Worker 生成问答分块时创建。 */
export const appendDatasetQaTraining = async (
  {
    data,
    imageUploadKeys,
    agentModel,
    ...admission
  }: DocumentTrainingAdmission & {
    data: PushDataChunkType[];
    imageUploadKeys?: string[];
    agentModel: LLMModelDataType;
  },
  tx?: DbSession
): Promise<DatasetTrainingAppendResultType> => {
  const sourceChunks = filterTrainingDataList({ data, maxToken: getLLMMaxChunkSize(agentModel) });
  const { teamId, tmbId, datasetId, collectionId } = admission;

  const append = async (tx: DbSession): Promise<DatasetTrainingAppendResultType> => {
    await ensureDatasetCollectionTraining({ ...admission, hasWork: sourceChunks.length > 0 }, tx);
    if (sourceChunks.length === 0) return { insertLen: 0, dataIds: [] };

    await persistChunkImageReferences({
      teamId: String(teamId),
      datasetId: String(datasetId),
      collectionId: String(collectionId),
      data: sourceChunks,
      imageUploadKeys,
      tx
    });

    const insertLen = await createQaTrainingData(
      { scope: { teamId, tmbId, datasetId, collectionId }, sourceChunks },
      tx
    );
    return { insertLen, dataIds: [] };
  };

  if (tx) return append(tx);

  const hasS3Ttl = sourceChunks.length > 0 && getChunkImageReferences(sourceChunks).size > 0;
  const repos: DialectAwareRepoToken[] = [
    DatasetRepoToken,
    DatasetCollectionRepoToken,
    UsageRepoToken,
    UsageItemRepoToken,
    ...(sourceChunks.length > 0 ? [DatasetQaTrainingRepoToken] : []),
    ...(hasS3Ttl ? [S3TtlRepoToken] : [])
  ];
  return runInTransaction(append, { repos });
};

export const datasetEmbeddingRebuildInProgress = '数据集正在训练或者重建中，请稍后再试';

export class DatasetEmbeddingReferenceChangedError extends Error {}

/** 在短事务中切换模型并登记任务。批量替换可绑定已匹配的旧引用。 */
export const registerDatasetEmbeddingSwitch = async ({
  teamId,
  tmbId,
  datasetId,
  vectorModelId,
  supportsImageEmbedding,
  expectedModelId,
  computeModelIssues
}: {
  teamId: string;
  tmbId: string;
  datasetId: string;
  vectorModelId: string;
  supportsImageEmbedding: boolean;
  expectedModelId?: string;
  computeModelIssues: (
    dataset: Pick<DatasetSchemaType, 'agentModelId' | 'vlmModelId' | 'vectorModelId'>
  ) => DatasetModelIssue[];
}) => {
  const scope = { teamId: String(teamId), datasetId: String(datasetId) };
  return runInTransaction(
    async (tx) => {
      const isBatchReplacement = expectedModelId !== undefined;
      const datasetRepo = injectRepo(DatasetRepoToken);
      const dataset = await datasetRepo.findActiveForEmbeddingSwitch({
        teamId: String(teamId),
        datasetId: String(datasetId),
        excludeFolder: isBatchReplacement,
        includeLegacyModelNames: !isBatchReplacement,
        tx
      });
      const modelId = dataset?.vectorModelId?.toString();
      if (isBatchReplacement && modelId !== expectedModelId) {
        throw new DatasetEmbeddingReferenceChangedError('Dataset index model changed');
      }
      if (!dataset) throw DatasetErrEnum.unExist;
      const oldModelReference = isBatchReplacement
        ? { modelId }
        : getDatasetModelReference(dataset, 'embedding');
      if (oldModelReference.modelId === vectorModelId) throw 'vectorModel 不合法';
      if (await hasBlockingDatasetTrainingTask({ teamId, datasetId }, tx)) {
        throw datasetEmbeddingRebuildInProgress;
      }

      const imageIndex =
        supportsImageEmbedding ||
        Boolean(dataset.vlmModelId || (!isBatchReplacement && dataset.vlmModel));
      await datasetRepo.updateEmbeddingModel({
        teamId: String(teamId),
        datasetId: String(datasetId),
        excludeFolder: isBatchReplacement,
        vectorModelId,
        disableImageIndex: !imageIndex,
        modelIssues:
          dataset.type === DatasetTypeEnum.folder
            ? []
            : computeModelIssues({
                agentModelId: dataset.agentModelId,
                vlmModelId: dataset.vlmModelId,
                vectorModelId
              }),
        tx
      });
      const task = await registerRebuild({
        scope,
        target: {
          kind: 'embedding',
          tmbId: String(tmbId),
          vectorModelId,
          disableImageIndex: !imageIndex
        },
        tx
      });
      return { dataset, oldModelReference, task, scope };
    },
    {
      repos: [
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        DatasetDataRepoToken,
        DatasetQaTrainingRepoToken
      ]
    }
  );
};
