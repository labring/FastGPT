import { checkCreateResourceParent } from '../../../common/parentFolder/depth';
import { defaultSubtreeMaxDepth } from '@fastgpt/global/common/parentFolder/subtree';
import { assertParentPlanAcyclic } from '../../../common/parentFolder/parentPlan';
import { UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import type {
  CollectionTagLabelType,
  DatasetCollectionSchemaType,
  DatasetEntityType
} from '@fastgpt/global/core/dataset/type';
import { datasetDataDocumentTrainingStatusByMode } from '@fastgpt/global/core/dataset/data/utils';
import { isImageEmbeddingModel } from '@fastgpt/global/core/ai/model/utils';
import { predictDataLimitLength } from '../../../../global/core/dataset/utils';
import {
  createEntityId,
  normalizeEntityId,
  type EntityId
} from '@fastgpt/global/common/string/entityId';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { delImgByRelatedId } from '../../../common/file/image/controller';
import { getLogger, LogCategories } from '../../../common/logger';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import { DbConfigurationError, isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { isRedisError } from '@fastgpt/dal/redis/runtime';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { scheduleBatchVectorDeletion } from '../vectorTask/service';
import { checkDatasetIndexLimit } from '../../../support/permission/teamLimit';
import { createTrainingUsages } from '../../../support/wallet/usage/controller';
import { getTeamModelHandle } from '../../ai/model/catalog/service';
import type { ModelHandle } from '../../ai/model/catalog/handle';
import { getDatasetModelReference } from '../model';
import { rawText2Chunks, type DatasetImportTable } from '../read';
import { hasLegacyMongoSource } from '../../../common/db/dialect';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetCollectionTagRepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { VectorTaskRepoToken } from '@fastgpt/dal/db/repos/vectorTask/repo';
import { DatasetParseChunkRepoToken } from '@fastgpt/dal/db/repos/datasetParseChunk/repo';
import type {
  DatasetCollectionBasicMetaDTO,
  DatasetCollectionDeleteDetailDTO,
  DatasetCollectionDTO,
  DatasetCollectionIdDatasetDTO,
  DatasetCollectionParseRawTextKeyDTO,
  DatasetCollectionSubtreeNodeView
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { collectionDeleteMQService, type DatasetDeleteJobData } from '@fastgpt/dal/redis/bullmq';
import { buildDatasetCollectionNameSortKey } from './sortKey';
import { createOrGetCollectionTags, getTrainingModeByCollection } from './utils';

import { hashStr } from '@fastgpt/global/common/string/tools';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import {
  computedCollectionChunkSettings,
  getLLMMaxChunkSize
} from '@fastgpt/global/core/dataset/training/utils';
import type {
  ApiCreateDatasetCollectionParams,
  CreateCollectionWithResultResponseType
} from '@fastgpt/global/openapi/core/dataset/collection/createApi';
import { getS3DatasetSource } from '../../../common/s3/sources/dataset';
import { isAuthorizedDatasetFileS3Key } from '../../../common/s3/sources/dataset/key';
import { isS3ObjectKey, removeS3TTL, scheduleS3Deletion } from '../../../common/s3/utils';
import {
  getChunkImageCleanupPrefixes,
  getChunkImageReferences,
  parseChunkImageKey
} from '../data/inlineImages/utils';
import {
  createCollectionPermissionsBatch,
  deleteCollectionPermissions,
  moveCollectionPermissionsBatch,
  syncMovedCollectionPermissionDescendants
} from '../../../support/permission/collection/controller';
import {
  appendDatasetIndexTraining,
  appendDatasetQaTraining,
  ensureDatasetCollectionTraining,
  resolveAppendDatasetIndexTrainingTxRepos
} from '../training/orchestration';
import { serviceEnv } from '../../../env';
import { getDatasetSynonymTransformContext } from '../synonym/service';
import { getDeletableParseRawTextS3Key } from '../training/mongo/progress';
import { enqueueDatasetTrainingBatch } from '../training/runtime';
import { getDatasetImageIndexCapability } from '../utils';
import {
  assertActiveMemberInTx,
  withMemberResourceWriteBarrier,
  type MemberWriteBarrierCheckMode
} from '../../../support/user/memberWriteBarrier';
import type { RedisLeaseContext } from '@fastgpt/dal/redis/caches/lease';

const logger = getLogger(LogCategories.MODULE.DATASET);

/** folder 骨架按层 insertMany 的批大小 */
export const API_FILE_FOLDER_BATCH_SIZE = 500;
/** 自动同步补建 file 时单个事务覆盖的节点数上限；首次导入不使用该值分批 */
export const API_FILE_FILE_BATCH_SIZE = 200;
/**
 * API 文件批量写入事务的提交时长上限。
 * 创建接口刻意让本轮全部 file 共用一个事务，以保证调用方只会观察到「全部提交」或「全部回滚」。
 * 目标部署的 MongoDB 事务配置已经用 10 万条完整数据验证；这里不再按该常量拆分创建批次。
 * `maxCommitTimeMS` 只控制提交阶段，不会修改服务端 `transactionLifetimeLimitSeconds`，部署时需保持
 * 与 10 万条压测环境一致的事务生命周期配置。
 * 须明显小于调用方的 HTTP 超时，否则客户端先断连、服务端事务仍会提交。
 */
export const API_FILE_FILE_COMMIT_TIMEOUT_MS = 5 * 60 * 1000;

const resolveCreateCollectionsTxRepos = (
  collections: ReadonlyArray<Pick<CreateOneCollectionParams, 'datasetId' | 'fileId' | 'tags'>>
): DialectAwareRepoToken[] => {
  const hasTags = collections.some((item) => Boolean(item.tags?.length));
  const hasLegacyStringTags =
    hasLegacyMongoSource() &&
    collections.some((item) => item.tags?.some((tag) => typeof tag === 'string'));
  const hasAuthorizedS3File = collections.some(
    ({ fileId, datasetId }) =>
      Boolean(fileId) &&
      isS3ObjectKey(fileId, 'dataset') &&
      isAuthorizedDatasetFileS3Key({ key: fileId, datasetId })
  );

  return [
    TeamMemberRepoToken,
    DatasetCollectionRepoToken,
    DatasetRepoToken,
    ResourcePermissionRepoToken,
    ...(hasTags ? [DatasetCollectionTagV2RepoToken] : []),
    ...(hasLegacyStringTags ? [DatasetCollectionTagRepoToken] : []),
    ...(hasAuthorizedS3File ? [S3TtlRepoToken] : [])
  ];
};

const dedupeTxRepos = (repos: readonly DialectAwareRepoToken[]): DialectAwareRepoToken[] => [
  ...new Set(repos)
];

/** 供同事务建库 + 写集合入口预声明 collection/training/S3-TTL 仓储依赖。 */
export const resolveCreateCollectionAndInsertTxRepos = ({
  datasetId,
  fileId,
  tags,
  hasDataS3Ttl = false,
  trainingMode
}: {
  datasetId: string;
  fileId?: string;
  tags?: CreateOneCollectionParams['tags'];
  hasDataS3Ttl?: boolean;
  trainingMode?: TrainingModeEnum;
}): DialectAwareRepoToken[] => {
  const trainingRepos: DialectAwareRepoToken[] = trainingMode
    ? trainingMode === TrainingModeEnum.qa
      ? [UsageRepoToken, UsageItemRepoToken, DatasetQaTrainingRepoToken]
      : resolveAppendDatasetIndexTrainingTxRepos({
          hasWork: true,
          hasS3Ttl: false
        })
    : [UsageRepoToken, UsageItemRepoToken];
  return dedupeTxRepos([
    ...resolveCreateCollectionsTxRepos([{ datasetId, fileId, tags }]),
    ...trainingRepos,
    ...(hasDataS3Ttl ? [S3TtlRepoToken] : [])
  ]);
};

export type BulkInsertCollectionDoc = {
  /** 调用方预生成的实体 ID，以便同轮后续节点直接引用。 */
  _id: EntityId;
  name: string;
  metadata?: Record<string, unknown>;
  type: DatasetCollectionTypeEnum;
  apiFileId: string;
  apiFileParentId?: string | null;
  parentId: EntityId | null;
  /** API 目录级同步范围标记；自动补建祖先为 false，显式或自动展开目录为 true */
  syncChildren?: boolean;
  /**
   * 缺省 = 继承父级（与 schema default 一致）。必须与同一轮 file 的取值一致，
   * 否则一次导入里目录与文件权限口径不同：目录名与层级会按继承态外泄
   */
  inheritPermission?: boolean;
};

/**
 * 分批 insertMany 建 **folder** 骨架。
 * 只适用于 folder：folder 无关联账单/队列，可容忍批级部分失败；file 走 createApiFileCollectionsBatch（全事务）。
 * 每批（insertMany + ACL 初始化）在**同一事务**内：ACL 行与 collection 必须同时落库，
 * 否则启用态下会出现「有目录但没有任何权限行」的不可见节点。
 * - 未传外部 `tx` 时：本函数按批开启独立事务；若单批失败，仅作为兜底按 `_id` 回查实际落库情况并返回成功/失败清单。
 * - 传入外部 `tx` 时：失败直接原样抛出交由外层 `runInTransaction` 回滚与重试，绝不吞异常或做事务外回查。
 */
export const bulkInsertFolderCollections = async ({
  teamId,
  tmbId,
  datasetId,
  docs,
  tx: externalTx,
  memberWriteCheckMode = 'active'
}: {
  teamId: string;
  tmbId: string;
  datasetId: string;
  docs: BulkInsertCollectionDoc[];
  tx?: DbSession;
  memberWriteCheckMode?: MemberWriteBarrierCheckMode;
}): Promise<{ successApiFileIds: string[]; failedApiFileIds: string[] }> => {
  const successApiFileIds: string[] = [];
  const failedApiFileIds: string[] = [];
  if (docs.length === 0) return { successApiFileIds, failedApiFileIds };

  for (let i = 0; i < docs.length; i += API_FILE_FOLDER_BATCH_SIZE) {
    const batch = docs.slice(i, i + API_FILE_FOLDER_BATCH_SIZE);

    try {
      const batchCollections = batch.map((doc) => ({
        ...doc,
        _id: doc._id,
        teamId,
        tmbId,
        datasetId,
        parentId: doc.parentId ?? null,
        apiFileParentId: doc.apiFileParentId ?? undefined
      }));
      const insertBatch = async (writeTx: DbSession) => {
        await createCollections({
          collections: batchCollections,
          tx: writeTx
        });
      };

      if (externalTx) {
        await insertBatch(externalTx);
      } else {
        const repos = resolveCreateCollectionsTxRepos(batchCollections);
        await withMemberResourceWriteBarrier({
          teamId,
          tmbId,
          fn: (barrier) =>
            runInTransaction(async (writeTx) => {
              await insertBatch(writeTx);
              await assertActiveMemberInTx({
                teamId,
                tmbId,
                tx: writeTx,
                mode: memberWriteCheckMode
              });
              barrier.assertValid();
            }, withMongoCommitTimeout(repos))
        });
      }
      successApiFileIds.push(...batch.map((doc) => doc.apiFileId));
    } catch (error) {
      // 外层事务调用方由外层 runInTransaction 统一处理回滚与重试，不得在此吞掉异常或做事务外回查；
      // 成员离职拦截、Redis 写屏障/基础设施故障与提交结果未知同样直接上抛，防止被降级为局部目录失败计数。
      if (
        externalTx ||
        error === TeamErrEnum.userNotActive ||
        isRedisError(error) ||
        isDbTransactionOutcomeUnknownError(error)
      ) {
        throw error;
      }
      try {
        const landedIds = new Set(
          await injectRepo(DatasetCollectionRepoToken).findExistingIds({
            teamId: String(teamId),
            ids: batch.map((doc) => doc._id)
          })
        );

        for (const doc of batch) {
          if (landedIds.has(doc._id)) successApiFileIds.push(doc.apiFileId);
          else failedApiFileIds.push(doc.apiFileId);
        }

        logger.warn('Bulk insert folder batch failed', {
          teamId,
          datasetId,
          batchSize: batch.length,
          landedSize: landedIds.size,
          error
        });
      } catch (recoveryError) {
        // 回查自身也会失败（如 DB 不可达），此时无法判定落库情况，整批按失败上报
        logger.warn('Bulk insert folder batch failed and recovery query failed', {
          teamId,
          datasetId,
          batchSize: batch.length,
          error,
          recoveryError
        });
        failedApiFileIds.push(...batch.map((doc) => doc.apiFileId));
      }
    }
  }

  return { successApiFileIds, failedApiFileIds };
};

export type BulkUpdateCollectionParentItem = {
  _id: EntityId;
  parentId: EntityId | null;
  /** server 侧父节点 id；挂到知识库根时是根哨兵 id 或 null */
  apiFileParentId: string | null;
};

/** 批量校正已存在节点的层级；根节点清除远端父字段，重复执行幂等。不抛异常。 */
export const bulkUpdateCollectionsParent = async ({
  teamId,
  updates,
  tx
}: {
  teamId: string;
  updates: BulkUpdateCollectionParentItem[];
  /** 与 ACL 迁移同事务时传入，避免 parentId 与权限快照各自成功 */
  tx?: DbSession;
}): Promise<{
  successIds: string[];
  failedIds: string[];
  /**
   * 实际命中（filter 匹配到文档）的 op 数。可能小于 updates.length：目标行在调用前被删/重建过。
   * 这种「命中 0 条」不会进 failedIds（驱动不报错），调用方需自行比对并告警。
   */
  matchedCount: number;
}> => {
  const successIds: string[] = [];
  const failedIds: string[] = [];
  if (updates.length === 0) return { successIds, failedIds, matchedCount: 0 };

  try {
    return await injectRepo(DatasetCollectionRepoToken).bulkUpdateParents({
      teamId: String(teamId),
      updates: updates.map((item) => ({
        id: String(item._id),
        parentId: item.parentId ?? null,
        apiFileParentId: item.apiFileParentId
      })),
      tx
    });
  } catch (error) {
    logger.warn('Bulk update collection parent failed', {
      teamId,
      count: updates.length,
      error
    });
    failedIds.push(...updates.map((item) => item._id));
  }

  return { successIds, failedIds, matchedCount: 0 };
};

export type BulkMoveCollectionParentItem = {
  /** collection _id，同时也是 ACL 的 resourceId */
  _id: EntityId;
  datasetId: EntityId;
  type: DatasetCollectionTypeEnum;
  inheritPermission?: boolean;
  /** 变更前的父级 collection _id；null = dataset 根 */
  oldParentId: EntityId | null;
  /** 变更后的父级 collection _id；null = dataset 根 */
  newParentId: EntityId | null;
  /** server 侧父节点 id */
  apiFileParentId: string | null;
};

/**
 * 批量校正父级 = ACL 迁移 + parentId 写入。
 *
 * 两者必须在同一事务内：ACL 要读**变更前**的父级才能剥离旧继承位，所以它先于 parentId 写入；
 * 只剩一半会留下「快照按新父级算、parentId 仍是旧父级」的错位节点。
 * 调用方负责开事务（`runInTransaction`）。
 */
export const bulkMoveCollectionsParent = async ({
  teamId,
  items,
  tx
}: {
  teamId: string;
  items: BulkMoveCollectionParentItem[];
  tx?: DbSession;
}) => {
  if (items.length === 0) return { successIds: [], failedIds: [], matchedCount: 0 };
  if (!tx) {
    throw new DbConfigurationError('bulkMoveCollectionsParent requires tx');
  }

  // 树结构校验独立于 ACL，按知识库隔离读取涉及的祖先；关闭态和独立态也不能成环。
  const byDataset = new Map<string, BulkMoveCollectionParentItem[]>();
  for (const item of items) {
    const list = byDataset.get(item.datasetId) ?? [];
    list.push(item);
    byDataset.set(item.datasetId, list);
  }
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  for (const [datasetId, updates] of byDataset) {
    await assertParentPlanAcyclic({
      changes: updates.map((item) => ({
        id: item._id,
        parentId: item.newParentId ?? null
      })),
      loadParents: async (ids) => {
        const parents = await collectionRepo.listIdAndParentByIds({
          teamId: String(teamId),
          datasetId: String(datasetId),
          ids: ids.map(String),
          tx
        });
        return parents.map((item) => ({
          id: String(item._id),
          parentId: item.parentId ? String(item.parentId) : null
        }));
      }
    });
  }

  // 计划可能在拉取远端树、鉴权或事务重试期间失效；先核对真实源状态，不能按旧父级剥离新 ACL。
  for (const [datasetId, updates] of byDataset) {
    for (let offset = 0; offset < updates.length; offset += 1000) {
      const batch = updates.slice(offset, offset + 1000);
      const sources = await collectionRepo.listMoveSourceStatesByIds({
        teamId: String(teamId),
        datasetId: String(datasetId),
        ids: batch.map((item) => String(item._id)),
        tx
      });
      const byId = new Map(sources.map((item) => [String(item._id), item]));
      if (
        batch.some((item) => {
          const source = byId.get(item._id);
          return (
            !source ||
            (source.parentId ? String(source.parentId) : null) !== item.oldParentId ||
            source.type !== item.type ||
            (source.inheritPermission !== false) !== (item.inheritPermission !== false)
          );
        })
      ) {
        throw new UserError('Collection parent plan has changed', '文件位置或权限已变更，请重试');
      }
    }
  }

  // 第一阶段：parentId 仍是旧值，因此 ACL 可以从旧父级剥离继承位；函数同时按新拓扑算出移动节点的新快照。
  const movedFolders = await moveCollectionPermissionsBatch({
    teamId,
    items: items.map((item) => ({
      collectionId: item._id,
      datasetId: item.datasetId,
      oldParentId: item.oldParentId,
      newParentId: item.newParentId ?? null,
      type: item.type,
      inheritPermission: item.inheritPermission
    })),
    tx
  });

  // 第二阶段：所有节点的 parentId 一次性写入。失败必须抛错，让第一阶段的 ACL 写入同事务回滚。
  const result = await bulkUpdateCollectionsParent({
    teamId,
    updates: items.map((item) => ({
      _id: item._id,
      parentId: item.newParentId,
      apiFileParentId: item.apiFileParentId
    })),
    tx
  });

  // bulkUpdateCollectionsParent 为兼容独立调用会把写入异常转换成结果；组合迁移不能沿用该语义，
  // 否则 ACL 已按新父级重算、parentId 却仍是旧值。这里抛错交给外层事务整体回滚。
  if (result.failedIds.length > 0 || result.matchedCount !== items.length) {
    throw new Error(
      `Bulk move collection parent failed: expected=${items.length}, matched=${result.matchedCount}, failed=${result.failedIds.length}`
    );
  }

  // 第三阶段：此时递归读取的是新树；同批迁移节点在第一阶段已各自处理，必须作为递归停止点。
  await syncMovedCollectionPermissionDescendants({
    teamId,
    folders: movedFolders,
    movedCollectionIds: new Set(items.map((item) => item._id)),
    tx
  });

  return result;
};

/**
 * 解析模型数据 + 计算 chunk 设置 + 清理与 trainingType 互斥的字段。
 * 批量创建时整批复用同一份结果，避免逐文件重复计算。
 * 导出供单测直接断言计算结果（避免测试复制一份计算逻辑当断言基准）。
 */
export type DatasetModelAuthContext = {
  modelHandle: ModelHandle;
  authorizedIds: Set<string>;
};

export const formatCollectionParamsByDataset = async ({
  dataset,
  createCollectionParams,
  modelAuthContext
}: {
  dataset: DatasetEntityType;
  /** name 不是公共参数（逐文件不同），故此处不要求 */
  createCollectionParams: Omit<CreateOneCollectionParams, 'name' | 'tx'>;
  modelAuthContext?: DatasetModelAuthContext;
}) => {
  const modelHandle =
    modelAuthContext?.modelHandle ?? (await getTeamModelHandle({ teamId: String(dataset.teamId) }));
  const agentModelData = modelHandle.getModelData(getDatasetModelReference(dataset, 'agent'), {
    type: 'llm'
  });
  const embeddingModelData = modelHandle.getModelData(
    getDatasetModelReference(dataset, 'embedding'),
    { type: 'embedding', authorizedIds: modelAuthContext?.authorizedIds }
  );
  const vlmModelData = modelHandle.getModelData(getDatasetModelReference(dataset, 'vlm'), {
    type: 'llm',
    vision: true,
    optional: true
  });

  // Adapter 4.9.0
  if (createCollectionParams.trainingType === DatasetCollectionDataProcessModeEnum.auto) {
    createCollectionParams.trainingType = DatasetCollectionDataProcessModeEnum.chunk;
    createCollectionParams.autoIndexes = true;
  }

  const formatCreateCollectionParams = computedCollectionChunkSettings({
    ...createCollectionParams,
    llmModel: agentModelData,
    vectorModel: embeddingModelData
  });

  // Set default params
  const trainingType =
    formatCreateCollectionParams.trainingType || DatasetCollectionDataProcessModeEnum.chunk;
  const trainingMode = getTrainingModeByCollection({
    trainingType: trainingType,
    autoIndexes: formatCreateCollectionParams.autoIndexes,
    imageIndex: formatCreateCollectionParams.imageIndex,
    supportImageIndex: getDatasetImageIndexCapability({
      vectorModel: embeddingModelData,
      vlmModel: vlmModelData
    }).supportImageIndex
  });

  if (
    trainingType === DatasetCollectionDataProcessModeEnum.qa ||
    trainingType === DatasetCollectionDataProcessModeEnum.backup ||
    trainingType === DatasetCollectionDataProcessModeEnum.template
  ) {
    delete formatCreateCollectionParams.chunkTriggerType;
    delete formatCreateCollectionParams.chunkTriggerMinSize;
    delete formatCreateCollectionParams.dataEnhanceCollectionName;
    delete formatCreateCollectionParams.imageIndex;
    // 模板 FAQ 需要保留 autoIndexes，供 getTrainingModeByCollection 选择 auto 队列；
    // QA/备份导入仍不使用 autoIndex。
    if (trainingType !== DatasetCollectionDataProcessModeEnum.template) {
      delete formatCreateCollectionParams.autoIndexes;
    }

    if (
      trainingType === DatasetCollectionDataProcessModeEnum.backup ||
      trainingType === DatasetCollectionDataProcessModeEnum.template
    ) {
      delete formatCreateCollectionParams.paragraphChunkAIMode;
      delete formatCreateCollectionParams.paragraphChunkDeep;
      delete formatCreateCollectionParams.paragraphChunkMinSize;
      delete formatCreateCollectionParams.chunkSplitMode;
      delete formatCreateCollectionParams.chunkSize;
      delete formatCreateCollectionParams.chunkSplitter;
      delete formatCreateCollectionParams.indexSize;
      delete formatCreateCollectionParams.indexPrefixTitle;
    }
  }
  if (trainingType !== DatasetCollectionDataProcessModeEnum.qa) {
    delete formatCreateCollectionParams.qaPrompt;
  }

  return {
    agentModelData,
    embeddingModelData,
    vlmModelData,
    formatCreateCollectionParams,
    trainingType,
    trainingMode
  };
};

/**
 * 统一解析模型与分块配置、切分输入分块、校验 V1 条数上限与团队容量，并构造 `formattedData`。
 * 需在外层事务与成员写屏障之外提前调用，避免外部模型/向量库统计占用写槽位与事务排空预算。
 */
export const prepareCollectionInsertInput = async ({
  dataset,
  rawText,
  importedTable,
  imageIds,
  createCollectionParams,
  backupParse = false,
  maxChunks,
  estimatedChunkCount,
  modelAuthContext
}: {
  dataset: DatasetEntityType;
  rawText?: string;
  importedTable?: DatasetImportTable;
  imageIds?: string[];
  createCollectionParams: CreateOneCollectionParams;
  modelAuthContext?: DatasetModelAuthContext;
  backupParse?: boolean;
  maxChunks?: number;
  estimatedChunkCount?: number;
}) => {
  const {
    agentModelData,
    embeddingModelData,
    vlmModelData,
    formatCreateCollectionParams,
    trainingType,
    trainingMode
  } = await formatCollectionParamsByDataset({ dataset, createCollectionParams, modelAuthContext });

  const teamId = formatCreateCollectionParams.teamId;
  const tmbId = formatCreateCollectionParams.tmbId;

  const {
    chunks,
    chunkSize,
    indexSize
  }: {
    chunks: Array<{
      q?: string;
      a?: string;
      imageId?: string;
      indexes?: string[];
      metadata?: Record<string, unknown>;
    }>;
    chunkSize?: number;
    indexSize?: number;
  } = await (async () => {
    const { chunkSize, indexSize } = formatCreateCollectionParams;
    if (importedTable) return { chunks: importedTable.chunks, chunkSize, indexSize };
    if (rawText) {
      const parsedChunks = await rawText2Chunks({
        rawText,
        chunkTriggerType: formatCreateCollectionParams.chunkTriggerType,
        chunkTriggerMinSize: formatCreateCollectionParams.chunkTriggerMinSize,
        chunkSize,
        paragraphChunkDeep: formatCreateCollectionParams.paragraphChunkDeep,
        paragraphChunkMinSize: formatCreateCollectionParams.paragraphChunkMinSize,
        maxSize: getLLMMaxChunkSize(agentModelData),
        overlapRatio: trainingType === DatasetCollectionDataProcessModeEnum.chunk ? 0.2 : 0,
        customReg: formatCreateCollectionParams.chunkSplitter
          ? [formatCreateCollectionParams.chunkSplitter]
          : [],
        chunkSettingMode: formatCreateCollectionParams.chunkSettingMode,
        trainingType,
        backupParse
      });
      return { chunks: parsedChunks, chunkSize, indexSize };
    }
    if (imageIds) {
      return {
        chunks: imageIds.map((imageId: string) => ({
          imageId,
          indexes: []
        }))
      };
    }
    return { chunks: [], chunkSize, indexSize };
  })();

  if (maxChunks !== undefined && chunks.length > maxChunks) {
    throw new UserConfigError(
      `Sync dataset import chunk count ${chunks.length} exceeds limit ${maxChunks}`,
      i18nT('dataset:legacy_import_chunk_limit_exceeded')
    );
  }

  // V2 模板/备份传入精确有效行数，按 100% 与 V1 保持同一准入口径
  const insertLen =
    estimatedChunkCount !== undefined
      ? predictDataLimitLength(trainingMode, { length: estimatedChunkCount })
      : predictDataLimitLength(trainingMode, chunks);
  await checkDatasetIndexLimit({
    teamId,
    insertLen
  });

  const formattedData = chunks.map((item, chunkIndex) => ({
    ...item,
    indexes: item.indexes?.map((text) => ({ type: DatasetDataIndexTypeEnum.custom, text })),
    chunkIndex
  }));

  return {
    agentModelData,
    embeddingModelData,
    vlmModelData,
    formatCreateCollectionParams,
    trainingType,
    trainingMode,
    teamId,
    tmbId,
    chunkSize,
    indexSize,
    formattedData
  };
};

export type PreparedCollectionInsertInput = Awaited<
  ReturnType<typeof prepareCollectionInsertInput>
>;

export const createCollectionAndInsertData = async ({
  dataset,
  rawText,
  importedTable,
  imageIds,
  createCollectionParams,
  backupParse = false,
  maxChunks,
  estimatedChunkCount,
  asyncStaging = false,
  tx,
  modelAuthContext,
  prepared,
  memberWriteCheckMode = 'active'
}: {
  dataset: DatasetEntityType;
  rawText?: string;
  importedTable?: DatasetImportTable;
  imageIds?: string[];
  createCollectionParams: CreateOneCollectionParams;
  modelAuthContext?: DatasetModelAuthContext;
  /** 事务外预计算好的模型、分块与向量额度校验结果；传入后事务内不再重复访问外部向量统计。 */
  prepared?: PreparedCollectionInsertInput;

  backupParse?: boolean;
  /** 同步写入上限（用于已弃用的 V1 模板/备份接口兜底，超出后拒绝并提示迁移至异步 V2 接口）。 */
  maxChunks?: number;
  /** 异步结构化导入（V2 模板/备份）已精确计数的有效分块数，按 100% 与 V1 口径对齐校验容量。 */
  estimatedChunkCount?: number;
  /**
   * 对已有正文（如站点整站爬虫 `websiteProcessor`）启用「先建集合、Worker 异步暂存转正」：
   * 先将正文上传至临时 S3 对象，校验模型与配额（保留爬虫早停语义）后单事务建集合并绑定 `training.parse.rawTextS3Key`，
   * 交由文档 Worker 统一走独立暂存表分页落库与搬运转正，既避免 Worker 二次爬源站，也消除先写分块后建集合路径。
   */
  asyncStaging?: boolean;

  tx?: DbSession;
  /** 成员写屏障状态校验口径；交互式路径默认 `active`，后台定时同步显式传 `notLeft`。 */
  memberWriteCheckMode?: MemberWriteBarrierCheckMode;
}): Promise<CreateCollectionWithResultResponseType> => {
  const needsParse = !rawText && !importedTable && !imageIds;
  if (asyncStaging && !needsParse) {
    if (tx) {
      throw new DbConfigurationError(
        'createCollectionAndInsertData asyncStaging cannot be combined with an external transaction'
      );
    }
    if (!rawText) {
      throw new DbConfigurationError(
        'createCollectionAndInsertData asyncStaging requires rawText input'
      );
    }

    const {
      agentModelData,
      embeddingModelData,
      vlmModelData,
      formatCreateCollectionParams,
      trainingType
    } = await formatCollectionParamsByDataset({
      dataset,
      createCollectionParams,
      modelAuthContext
    });
    const teamId = formatCreateCollectionParams.teamId;
    const tmbId = formatCreateCollectionParams.tmbId;
    const datasetId = String(dataset._id);

    // 保留爬虫早停语义：额度不足或模型不可用时立即中止，不建空集合。
    await checkDatasetIndexLimit({ teamId, insertLen: 1 });

    const rawTextS3Key = await getS3DatasetSource().upload({
      datasetId,
      buffer: Buffer.from(rawText, 'utf-8'),
      filename: 'parse-source.txt',
      contentType: 'text/plain; charset=UTF-8'
    });

    const requestedTags = cloneCollectionTagLabels(formatCreateCollectionParams.tags);

    let collectionId = '';
    try {
      collectionId = await withMemberResourceWriteBarrier({
        teamId,
        tmbId,
        fn: (barrier) =>
          runInTransaction(
            async (activeTx) => {
              const collection = await createOneCollection({
                ...formatCreateCollectionParams,
                tags: requestedTags,
                name: createCollectionParams.name,
                trainingType,
                chunkSize: formatCreateCollectionParams.chunkSize,
                indexSize: formatCreateCollectionParams.indexSize,
                // 不提前落盘 hashRawText/rawTextLength，待 Worker 完整转正后再原子发布 hashRawText；
                // 若异步容量/模型校验失败，下次整站爬取可识别未落地并原地重试恢复。
                tx: activeTx
              });
              const createdId = String(collection._id);
              await ensureDatasetCollectionTraining(
                {
                  teamId,
                  tmbId,
                  datasetId,
                  collectionId: createdId,
                  vectorModelId: embeddingModelData.modelId!,
                  agentModelId: agentModelData.modelId,
                  vlmModelId: vlmModelData?.modelId,
                  parse: true,
                  parsePayload: { rawTextS3Key }
                },
                activeTx
              );
              await assertActiveMemberInTx({
                teamId,
                tmbId,
                tx: activeTx,
                mode: memberWriteCheckMode
              });
              barrier.assertValid();
              return createdId;
            },
            withMongoCommitTimeout(
              resolveCreateCollectionAndInsertTxRepos({
                datasetId,
                fileId: formatCreateCollectionParams.fileId,
                tags: requestedTags,
                hasDataS3Ttl: true
              })
            )
          )
      });
    } catch (error) {
      if (!isDbTransactionOutcomeUnknownError(error)) {
        await scheduleS3Deletion({
          bucketName: 'private',
          key: rawTextS3Key,
          delayMs: 0
        }).catch((cleanupError) => {
          logger.warn(
            'Failed to cleanup temp parse rawText S3 object after collection create error',
            {
              datasetId,
              rawTextS3Key,
              error: cleanupError
            }
          );
        });
      }
      throw error;
    }

    await enqueueDatasetTrainingBatch({ teamId, collectionIds: [collectionId] });
    return {
      collectionId,
      results: { insertLen: 0 }
    };
  }

  const {
    agentModelData,
    embeddingModelData,
    vlmModelData,
    formatCreateCollectionParams,
    trainingType,
    trainingMode,
    teamId,
    tmbId,
    chunkSize,
    indexSize,
    formattedData
  } =
    prepared ??
    (await prepareCollectionInsertInput({
      dataset,
      rawText,
      importedTable,
      imageIds,
      createCollectionParams,
      backupParse,
      maxChunks,
      estimatedChunkCount,
      modelAuthContext
    }));

  const requestedTags = cloneCollectionTagLabels(formatCreateCollectionParams.tags);
  // 自启事务与外传 tx 路径均在进入事务前预读同义词版本，避免在事务回调内读取同义词仓储。
  const preloadedSynonymVersion =
    !needsParse &&
    trainingMode !== TrainingModeEnum.qa &&
    formattedData.length > 0 &&
    serviceEnv.DATASET_SYNONYM_ENABLED
      ? (await getDatasetSynonymTransformContext({ teamId, datasetId: String(dataset._id) }))
          ?.version
      : undefined;
  const create = async (activeTx: DbSession) => {
    const collection = await createOneCollection({
      ...formatCreateCollectionParams,
      tags: requestedTags,
      name: createCollectionParams.name,
      trainingType,
      chunkSize,
      indexSize,
      hashRawText: rawText ? hashStr(rawText) : undefined,
      rawTextLength: rawText?.length ?? importedTable?.rawTextLength,
      tx: activeTx
    });

    const collectionId = String(collection._id);
    const scope = { teamId, tmbId, datasetId: String(dataset._id), collectionId };
    const models = {
      vectorModelId: embeddingModelData.modelId!,
      agentModelId: agentModelData.modelId,
      vlmModelId: vlmModelData?.modelId
    };
    const { insertLen } = await (async () => {
      const input = { ...scope, ...models };
      if (needsParse) {
        await ensureDatasetCollectionTraining({ ...input, parse: true }, activeTx);
        return { insertLen: 0 };
      }
      if (trainingMode === TrainingModeEnum.qa) {
        return appendDatasetQaTraining(
          { ...input, data: formattedData, agentModel: agentModelData },
          activeTx
        );
      }
      const indexStatus = datasetDataDocumentTrainingStatusByMode[trainingMode];
      if (!indexStatus) throw new Error(`Unsupported collection training mode: ${trainingMode}`);

      return appendDatasetIndexTraining(
        {
          ...input,
          data: formattedData,
          indexSize,
          indexStatus,
          agentModel: agentModelData,
          vlmModel: vlmModelData,
          supportImageEmbedding: isImageEmbeddingModel(embeddingModelData),
          ...(preloadedSynonymVersion !== undefined
            ? { synonymVersion: preloadedSynonymVersion }
            : {})
        },
        activeTx
      );
    })();

    return {
      collectionId,
      results: { insertLen }
    };
  };

  // 外层事务还能写 ACL 或其他集合，只能由拥有事务的调用方投递。
  if (tx) return create(tx);

  const hasDataS3Ttl =
    !needsParse &&
    (getChunkImageReferences(formattedData).size > 0 ||
      formattedData.some(
        (item) => Boolean(item.imageId) && isS3ObjectKey(item.imageId, 'dataset')
      ));
  const result = await withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      runInTransaction(
        async (activeTx) => {
          const created = await create(activeTx);
          await assertActiveMemberInTx({
            teamId,
            tmbId,
            tx: activeTx,
            mode: memberWriteCheckMode
          });
          barrier.assertValid();
          return created;
        },
        withMongoCommitTimeout(
          resolveCreateCollectionAndInsertTxRepos({
            datasetId: String(dataset._id),
            fileId: formatCreateCollectionParams.fileId,
            tags: requestedTags,
            hasDataS3Ttl,
            ...(needsParse ? {} : { trainingMode })
          })
        )
      )
  });
  if (needsParse || result.results.insertLen > 0) {
    await enqueueDatasetTrainingBatch({ teamId, collectionIds: [result.collectionId] });
  }
  return result;
};

export type CreateOneCollectionParams = ApiCreateDatasetCollectionParams & {
  teamId: string;
  tmbId: string;
  name: string;
  type: DatasetCollectionTypeEnum;
  fileId?: string;
  /** 仅可信重训/同步路径继承，外部入参不开放。 */
  chunkImagePrefixId?: string;
  rawLink?: string;
  externalFileId?: string;
  externalFileUrl?: string;
  apiFileId?: string;
  apiFileParentId?: string;
  syncChildren?: boolean;
  rawTextLength?: number;
  hashRawText?: string;
  createTime?: Date;
  updateTime?: Date;
  tx?: DbSession;
};
/** 深拷贝集合标签入参快照，避免事务外预检与事务内写入读取到可变数组或对象引用。 */
export const cloneCollectionTagLabels = (
  tags?: readonly CollectionTagLabelType[]
): CollectionTagLabelType[] | undefined =>
  tags?.map((tag) =>
    typeof tag === 'string'
      ? tag
      : { ...tag, value: Array.isArray(tag.value) ? [...tag.value] : tag.value }
  );

/** 基于标签入参快照解析事务依赖的仓储 Token（含 V2 与受开关门控的旧版标签仓储）。 */
export const resolveCollectionCreateTxRepos = ({
  baseRepos,
  tagLists
}: {
  baseRepos: readonly DialectAwareRepoToken[];
  tagLists: ReadonlyArray<readonly CollectionTagLabelType[] | undefined>;
}): readonly DialectAwareRepoToken[] => {
  const requiresTagV2Repo = tagLists.some((tags) => Boolean(tags && tags.length > 0));
  const requiresLegacyTagRepo =
    hasLegacyMongoSource() &&
    tagLists.some((tags) => Boolean(tags?.some((tag) => typeof tag === 'string')));
  return [
    ...baseRepos,
    ...(requiresTagV2Repo ? [DatasetCollectionTagV2RepoToken] : []),
    ...(requiresLegacyTagRepo ? [DatasetCollectionTagRepoToken] : [])
  ];
};

const COLLECTION_CREATE_BASE_TX_REPOS = [
  TeamMemberRepoToken,
  DatasetCollectionRepoToken,
  DatasetRepoToken,
  ResourcePermissionRepoToken
] as const;

/** 异步入队/批量创建 API 文件集合事务的基础仓储依赖（不含动态标签与 S3-TTL 仓储）。 */
export const COLLECTION_ASYNC_STAGING_BASE_TX_REPOS = [
  ...COLLECTION_CREATE_BASE_TX_REPOS,
  UsageRepoToken,
  UsageItemRepoToken
] as const;

/**
 * 批量创建集合，统一标签解析、文档构造、文件 TTL 和 ACL 初始化。
 * 同一团队/知识库/标签组合只解析一次；父目录须已创建且类型合法，目录树由上层按层提交。
 * 普通创建使用配置深度；外部库目录和正文（apiFileId）使用 20 层上限，叶子不占目录层数。
 * 祖先读取在当前事务内复用，深度策略不会改变父级类型、归属和环检测。
 * 单条与批量均使用此入口；集合、ACL 和文件状态共享事务，任一失败整体回滚。
 */
export async function createCollections({
  collections,
  tx,
  memberWriteCheckMode = 'active'
}: {
  collections: (Omit<CreateOneCollectionParams, 'tx'> & {
    _id?: string;
    training?: DatasetCollectionSchemaType['training'];
    /** 可信内部兼容转换：复用同位置旧节点，或其目录内正文的 owner 与完整权限。 */
    permissionSourceCollectionId?: string;
  })[];
  tx?: DbSession;
  memberWriteCheckMode?: MemberWriteBarrierCheckMode;
}) {
  if (collections.length === 0) return [];

  if (collections.some(({ fileId }) => fileId && parseChunkImageKey(fileId)))
    throw new UserError('Chunk images cannot be imported as source files');

  const snapshottedCollections = collections.map((item) => ({
    ...item,
    tags: cloneCollectionTagLabels(item.tags)
  }));

  const fn = async (activeTx: DbSession) => {
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    // 权限复用必须读取本事务的真实来源；不能把请求或规划时的 ACL 快照直接写给新集合。
    const permissionSourceIds = [
      ...new Set(
        snapshottedCollections.flatMap((item) =>
          item.permissionSourceCollectionId ? [item.permissionSourceCollectionId] : []
        )
      )
    ];
    const sources = new Map<
      string,
      Pick<
        DatasetCollectionSchemaType,
        '_id' | 'teamId' | 'datasetId' | 'tmbId' | 'parentId' | 'type' | 'inheritPermission'
      >
    >();
    if (permissionSourceIds.length > 0) {
      const rows = await collectionRepo.findPermissionSourcesByIds({
        ids: permissionSourceIds.map(String),
        tx: activeTx
      });
      for (const row of rows) sources.set(String(row._id), row);
    }
    const permissionSourceById = new Map<string, string>();

    // 1. 标签可能新增文档，必须在当前事务内解析，不能随模型参数提前计算。
    const tagsByKey = new Map<string, Awaited<ReturnType<typeof createOrGetCollectionTags>>>();
    const docs: (Omit<CreateOneCollectionParams, 'tx' | 'parentId' | 'tags'> & {
      _id: string;
      parentId: string | null;
      tags: Awaited<ReturnType<typeof createOrGetCollectionTags>> | undefined;
    })[] = [];
    for (const { permissionSourceCollectionId, ...props } of snapshottedCollections) {
      const source = permissionSourceCollectionId
        ? sources.get(permissionSourceCollectionId)
        : undefined;
      const insideSource = source && String(source._id) === String(props.parentId ?? '');
      if (
        permissionSourceCollectionId &&
        (!source ||
          String(source.teamId) !== String(props.teamId) ||
          String(source.datasetId) !== String(props.datasetId) ||
          (insideSource && source.type !== DatasetCollectionTypeEnum.folder) ||
          (!insideSource && String(source.parentId ?? '') !== String(props.parentId ?? '')))
      ) {
        throw new UserError(
          'Collection permission source has changed',
          '文件位置或权限已变更，请重试'
        );
      }
      const key = JSON.stringify([props.teamId, props.datasetId, props.tags]);
      if (!tagsByKey.has(key)) {
        // TOCTOU 防护：仅在快照包含非空标签并已声明 DatasetCollectionTagV2RepoToken 时访问标签仓储。
        const resolvedTags =
          props.tags && props.tags.length > 0
            ? await createOrGetCollectionTags({
                tags: props.tags,
                teamId: props.teamId,
                datasetId: props.datasetId,
                tx: activeTx
              })
            : props.tags !== undefined
              ? []
              : undefined;
        tagsByKey.set(key, resolvedTags);
      }
      const id = props._id ?? createEntityId();
      if (permissionSourceCollectionId)
        permissionSourceById.set(String(id), permissionSourceCollectionId);
      docs.push({
        ...props,
        _id: id,
        ...(source
          ? {
              tmbId: String(source.tmbId),
              inheritPermission: insideSource ? true : source.inheritPermission
            }
          : {}),
        parentId: props.parentId ? String(props.parentId) : null,
        tags: tagsByKey.get(key)
      });
    }

    // 同批目录尚无父级快照，必须由调用方按层建树，不能把子级快照误算成仅 owner。
    const newIds = new Set(docs.map((doc) => String(doc._id)));
    if (docs.some((doc) => doc.parentId && newIds.has(String(doc.parentId)))) {
      throw new Error('Collection batch parents must already exist');
    }

    // 父级必须属于同一知识库且为文件夹；只有新建文件夹才增加策略深度。
    const checkedParents = new Set<string>();
    // 同批文件夹常共享祖先；缓存事务内的只读查询，避免沿每条父链重复往返数据库。
    const parentCache = new Map<
      string,
      Promise<Pick<DatasetCollectionSchemaType, '_id' | 'parentId' | 'type'> | null>
    >();
    for (const doc of docs) {
      const isFolder = doc.type === DatasetCollectionTypeEnum.folder;
      // apiFileId 是外部库的资源身份，普通创建 HTTP 入参不接收该字段。
      // 导入、增量同步和已有文件重建均保留这一身份，统一采用外部树的遍历上限。
      const maxDepth = doc.apiFileId ? defaultSubtreeMaxDepth : undefined;
      const key = JSON.stringify([doc.teamId, doc.datasetId, doc.parentId, isFolder, maxDepth]);
      if (checkedParents.has(key)) continue;
      await checkCreateResourceParent({
        parentId: doc.parentId,
        findResource: (id) => {
          const key = JSON.stringify([doc.teamId, doc.datasetId, id]);
          const cached = parentCache.get(key);
          if (cached) return cached;
          const parent = collectionRepo.findParentLinkById({
            id: String(id),
            teamId: String(doc.teamId),
            datasetId: String(doc.datasetId),
            tx: activeTx
          });
          parentCache.set(key, parent);
          return parent;
        },
        isFolder,
        maxDepth,
        isFolderType: (type) => type === DatasetCollectionTypeEnum.folder
      });
      checkedParents.add(key);
    }

    // 2. 创建集合并按父级去重初始化快照。关闭态不需要 collection ACL；独立态仍须拒绝。
    const created = await collectionRepo.createMany({
      items: docs.map((doc) => ({
        ...doc,
        _id: String(doc._id),
        teamId: String(doc.teamId),
        tmbId: String(doc.tmbId),
        datasetId: String(doc.datasetId),
        parentId: doc.parentId ? String(doc.parentId) : null,
        nameSortKey: buildDatasetCollectionNameSortKey(doc.name)
      })),
      tx: activeTx
    });
    const byTeam = new Map<string, typeof docs>();
    for (const doc of docs) {
      const items = byTeam.get(doc.teamId) ?? [];
      items.push(doc);
      byTeam.set(doc.teamId, items);
    }
    for (const [teamId, items] of byTeam) {
      await createCollectionPermissionsBatch({
        teamId,
        resources: items.map((doc) => ({
          collectionId: String(doc._id),
          datasetId: doc.datasetId,
          parentId: doc.parentId,
          tmbId: doc.tmbId,
          inheritPermission: doc.inheritPermission,
          permissionSourceCollectionId: permissionSourceById.get(String(doc._id))
        })),
        tx: activeTx
      });
    }

    // 3. 自有文件才去掉 TTL；按 key 去重，集合与文件状态必须一起提交。
    const fileKeys = new Set<string>();
    for (const { fileId, datasetId } of docs) {
      if (
        isS3ObjectKey(fileId, 'dataset') &&
        isAuthorizedDatasetFileS3Key({ key: fileId, datasetId }) &&
        !fileKeys.has(fileId)
      ) {
        await removeS3TTL({ key: fileId, bucketName: 'private', tx: activeTx });
        fileKeys.add(fileId);
      }
    }
    return created;
  };

  if (tx) {
    return fn(tx);
  }
  const repos = resolveCreateCollectionsTxRepos(snapshottedCollections);
  const memberTargets = Array.from(
    new Map(
      snapshottedCollections.map((item) => {
        const normalizedTeamId = normalizeEntityId(String(item.teamId));
        const normalizedTmbId = normalizeEntityId(String(item.tmbId));
        return [
          `${normalizedTeamId}:${normalizedTmbId}`,
          { teamId: normalizedTeamId, tmbId: normalizedTmbId }
        ] as const;
      })
    ).entries()
  )
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, target]) => target);

  const runUnderBarriers = (
    index: number,
    barriers: RedisLeaseContext[]
  ): Promise<DatasetCollectionDTO[]> => {
    const target = memberTargets[index];
    if (!target) {
      return runInTransaction(async (activeTx) => {
        const created = await fn(activeTx);
        for (const memberTarget of memberTargets) {
          await assertActiveMemberInTx({
            teamId: memberTarget.teamId,
            tmbId: memberTarget.tmbId,
            tx: activeTx,
            mode: memberWriteCheckMode
          });
        }
        for (const barrier of barriers) {
          barrier.assertValid();
        }
        return created;
      }, withMongoCommitTimeout(repos));
    }
    return withMemberResourceWriteBarrier({
      teamId: target.teamId,
      tmbId: target.tmbId,
      fn: (barrier) => runUnderBarriers(index + 1, [...barriers, barrier])
    });
  };

  return runUnderBarriers(0, []);
}

/** 单条创建复用批量持久化，返回原有集合文档；外部传入的 _id 不得用于普通创建。 */
export async function createOneCollection({
  tx,
  memberWriteCheckMode,
  ...props
}: CreateOneCollectionParams & { memberWriteCheckMode?: MemberWriteBarrierCheckMode }) {
  const [collection] = await createCollections({
    collections: [{ ...props, _id: undefined, training: undefined }],
    tx,
    memberWriteCheckMode
  });
  return collection;
}

export type CreateApiFileCollectionItem = {
  name: string;
  apiFileId: string;
  /**
   * server 侧父节点 id；带子文档的 file 与不带子文档的同级文件取值相同。
   * 调用方须先归一：无 server 父级时不传（而不是传 null），与 createOneCollection 的落库形态一致，
   * 否则同一知识库里会出现「null」与「缺字段」两种形态
   */
  apiFileParentId?: string;
  /** 本地父目录 collection _id；调用方已解析好，缺省表示落在 dataset 根 */
  parentId?: string;
  /**
   * 缺省 = 继承父级。**逐文件**取值，不取请求级：一次导入里只有用户显式选中的节点
   * 该落独立态，展开出的后代必须保持继承，否则 4w 节点各自维护 ACL 且互不传播
   */
  inheritPermission?: boolean;
  metadata?: Record<string, any>;
  /** 旧目录兼容转换时保留原 owner 与 ACL；外部 API 不开放此字段。 */
  permissionSourceCollectionId?: string;
};

/**
 * 批量创建进入解析队列的 API 文件；模型参数只计算一次，集合、ACL 和队列批量写入。
 * 每篇文档独立绑定账单，解析完成后按集合设置选择下游阶段。
 * 全部写入共享事务，任一失败整体回滚；文件正文由解析队列处理，不在这里切块。
 */
/**
 * 在写屏障与数据库事务之外预计算 API 文件批量导入的模型配置与向量容量额度，
 * 避免冷缓存下 `Vector.getVectorCount` 外部 I/O 占用成员写槽位与离职 5s 排空预算。
 */
export const prepareApiFileCollectionsBatch = async ({
  dataset,
  createCollectionParams,
  indexLimitEstimate,
  fileCount,
  modelAuthContext
}: {
  dataset: DatasetEntityType;
  createCollectionParams: Omit<
    CreateOneCollectionParams,
    'name' | 'apiFileId' | 'apiFileParentId' | 'parentId' | 'tx' | 'inheritPermission'
  >;
  indexLimitEstimate?: number;
  fileCount: number;
  modelAuthContext?: DatasetModelAuthContext;
}) => {
  const {
    agentModelData,
    embeddingModelData,
    vlmModelData,
    formatCreateCollectionParams,
    trainingType
  } = await formatCollectionParamsByDataset({ dataset, createCollectionParams, modelAuthContext });
  const teamId = formatCreateCollectionParams.teamId;
  const tmbId = formatCreateCollectionParams.tmbId;
  await checkDatasetIndexLimit({ teamId, insertLen: indexLimitEstimate ?? fileCount });
  const requestedTags = cloneCollectionTagLabels(formatCreateCollectionParams.tags);

  return {
    agentModelData,
    embeddingModelData,
    vlmModelData,
    formatCreateCollectionParams,
    trainingType,
    teamId,
    tmbId,
    requestedTags
  };
};

export type PreparedApiFileCollectionsBatch = Awaited<
  ReturnType<typeof prepareApiFileCollectionsBatch>
>;

export const createApiFileCollectionsBatch = async ({
  dataset,
  files,
  createCollectionParams,
  indexLimitEstimate,
  tx,
  modelAuthContext,
  prepared,
  memberWriteCheckMode = 'active'
}: {
  dataset: DatasetEntityType;
  files: CreateApiFileCollectionItem[];
  /** 逐文件身份、位置和继承设置由 files 提供，不得被请求公共参数覆盖。 */
  createCollectionParams: Omit<
    CreateOneCollectionParams,
    'name' | 'apiFileId' | 'apiFileParentId' | 'parentId' | 'tx' | 'inheritPermission'
  >;
  /** 缺省按文件数预估；同步的旧解析路径没有已知分块，传 0 保留其原估算契约。 */
  indexLimitEstimate?: number;
  tx?: DbSession;
  modelAuthContext?: DatasetModelAuthContext;
  /** 事务与写屏障之外预计算好的模型参数和额度结果；传入后事务内零外部向量统计。 */
  prepared?: PreparedApiFileCollectionsBatch;
  memberWriteCheckMode?: MemberWriteBarrierCheckMode;
}): Promise<{ collectionIds: string[] }> => {
  if (files.length === 0) return { collectionIds: [] };

  // 1. 模型和训练参数整批计算；未预计算时在本层进入写屏障与事务之前完成。
  const {
    agentModelData,
    embeddingModelData,
    vlmModelData,
    formatCreateCollectionParams,
    trainingType,
    teamId,
    tmbId,
    requestedTags
  } =
    prepared ??
    (await prepareApiFileCollectionsBatch({
      dataset,
      createCollectionParams,
      indexLimitEstimate,
      fileCount: files.length,
      modelAuthContext
    }));
  const create = async (writeTx: DbSession) => {
    // 预分配集合 ID，批量账单和集合在一个事务写入，避免按文件逐条往返 MongoDB。
    const ids = files.map(() => createEntityId());
    const usageIds = await createTrainingUsages(
      {
        teamId,
        tmbId,
        vectorModelId: embeddingModelData.modelId!,
        agentModelId: agentModelData.modelId,
        vllmModelId: vlmModelData?.modelId,
        bills: files.map(({ name }, index) => ({
          appName: name,
          trainingCollectionId: ids[index]
        }))
      },
      writeTx
    );
    // 2. 复用通用持久化：标签、字段与 ACL 初始化不再维护单独的 API 文件实现。
    const collections = await createCollections({
      collections: files.map((file, index) => ({
        ...formatCreateCollectionParams,
        tags: requestedTags,
        _id: ids[index],
        training: {
          status: 'active',
          usageId: usageIds[index],
          revision: 1,
          parse: { status: 'active' }
        },
        name: file.name,
        type: DatasetCollectionTypeEnum.apiFile,
        datasetId: String(dataset._id),
        parentId: file.parentId,
        apiFileId: file.apiFileId,
        apiFileParentId: file.apiFileParentId,
        inheritPermission: file.inheritPermission,
        permissionSourceCollectionId: file.permissionSourceCollectionId,
        metadata: file.metadata,
        trainingType,
        chunkSize: formatCreateCollectionParams.chunkSize,
        indexSize: formatCreateCollectionParams.indexSize,
        hashRawText: undefined,
        rawTextLength: undefined
      })),
      tx: writeTx
    });

    const collectionIds = collections.map((collection) => String(collection._id));
    return { collectionIds };
  };
  if (tx) return create(tx);

  const result = await withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      runInTransaction(
        async (writeTx) => {
          const created = await create(writeTx);
          await assertActiveMemberInTx({
            teamId,
            tmbId,
            tx: writeTx,
            mode: memberWriteCheckMode
          });
          barrier.assertValid();
          return created;
        },
        withMongoCommitTimeout(
          dedupeTxRepos([
            ...resolveCreateCollectionsTxRepos(
              files.map(() => ({
                datasetId: String(dataset._id),
                fileId: formatCreateCollectionParams.fileId,
                tags: requestedTags
              }))
            ),
            UsageRepoToken,
            UsageItemRepoToken
          ])
        )
      )
  });
  await enqueueDatasetTrainingBatch({
    teamId,
    collectionIds: result.collectionIds
  });
  return result;
};

/** 旧图片仅按实际字符串关联，避免将非字符串元数据强转成其他图片的删除键。 */
export const delCollectionRelatedSource = async ({
  collections,
  tx
}: {
  collections: {
    teamId: string;
    metadata?: {
      relatedImgId?: unknown;
    };
  }[];
  tx?: DbSession;
}) => {
  if (collections.length === 0) return;

  const teamId = collections[0].teamId;

  if (!teamId) return Promise.reject('teamId is not exist');

  const relatedImageIds = collections
    .map((item) => item.metadata?.relatedImgId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  // 删除关联旧解析图像（同一 tx 串行执行）
  await delImgByRelatedId({
    teamId,
    relateIds: relatedImageIds,
    tx
  });
};

/** 独立图片和源文件按所属知识库的实际 key 回收，分块内嵌图片由文档前缀统一回收。 */
const ownedFileKeys = (rows: { datasetId: string; imageId?: string | null }[]) =>
  rows.flatMap(({ datasetId, imageId }) =>
    imageId &&
    !parseChunkImageKey(imageId) &&
    isAuthorizedDatasetFileS3Key({ key: imageId, datasetId })
      ? [imageId]
      : []
  );

async function deleteFiles(keys: string[], tx: DbSession) {
  if (keys.length)
    await scheduleS3Deletion({ bucketName: 'private', keys: [...new Set(keys)], delayMs: 0, tx });
}

const getRawTextKeys = (rows: DatasetCollectionParseRawTextKeyDTO[]) =>
  rows.flatMap((row) => {
    const key = getDeletableParseRawTextS3Key({
      key: row.training?.parse?.rawTextS3Key,
      fileId: row.fileId,
      datasetId: row.datasetId
    });
    return key ? [key] : [];
  });

/** 单个知识库内按范围标记，事务提交后唤醒同一删除队列。 */
export async function markCollectionsForDeletion(input: {
  teamId: string;
  datasetId: string;
  collectionIds: readonly string[] | 'all';
  tx?: DbSession;
}): Promise<void> {
  const { teamId, datasetId, tx } = input;
  if (!tx) {
    return runInTransaction(
      (tx) => markCollectionsForDeletion({ ...input, tx }),
      withMongoCommitTimeout([DatasetCollectionRepoToken, S3TtlRepoToken])
    );
  }

  const repo = injectRepo(DatasetCollectionRepoToken);
  const scope = { teamId, datasetId, tx };
  let count = 0;
  if (input.collectionIds === 'all') {
    for await (const batch of repo.iterateActiveDeletionBatches(scope)) {
      await deleteFiles(getRawTextKeys(batch), tx);
      count += await repo.markForDeletion({ ...scope, collectionIds: batch.map((row) => row._id) });
    }
  } else {
    const { collectionIds } = input;
    const rows = await repo.listParseRawTextKeysByIds({ teamId, collectionIds, tx });
    await deleteFiles(getRawTextKeys(rows.filter((row) => row.datasetId === datasetId)), tx);
    count = await repo.markForDeletion({ ...scope, collectionIds });
  }
  if (count) {
    tx.afterCommit(async () => {
      await collectionDeleteMQService.addJob({ teamId, datasetId });
    });
  }
}

/** 按知识库分组标记集合，事务提交后由删除队列分批回收关联资源。 */
export async function delCollection({
  collections,
  tx
}: {
  collections: Pick<DatasetCollectionSchemaType, '_id' | 'teamId' | 'datasetId'>[];
  tx: DbSession;
  // 兼容 Pro 同步入口传入的完整删除参数，不再提供同步删除分支。
  delImg?: true;
  delFile?: true;
}) {
  if (!collections.length) return;
  const teamId = collections[0].teamId;
  if (!teamId) return Promise.reject('teamId is not exist');
  const idsByDataset = new Map<string, string[]>();
  for (const item of collections) {
    const datasetId = String(item.datasetId);
    const ids = idsByDataset.get(datasetId) ?? [];
    ids.push(String(item._id));
    idsByDataset.set(datasetId, ids);
  }
  for (const [datasetId, collectionIds] of idsByDataset) {
    await markCollectionsForDeletion({ teamId, datasetId, collectionIds, tx });
  }
}

/** 每轮从主库重新取标记。每批独立提交，崩溃后从剩余分块继续，不需要额外的进度记录。 */
export async function cleanupDeletedCollections({ teamId, datasetId }: DatasetDeleteJobData) {
  const repo = injectRepo(DatasetCollectionRepoToken);
  const data = injectRepo(DatasetDataRepoToken);
  const qa = injectRepo(DatasetQaTrainingRepoToken);
  // 历史站点的独立图片也可能挂在链接等普通集合上，仍按旧分块的实际 key 清理。
  const dataset = await injectRepo(DatasetRepoToken).findTypeAndApiServer({ teamId, datasetId });
  // 只在当前任务中隔离坏数据，保留删除标记，修复后由补建任务继续回收。
  const excluded = new Set<string>();
  const validBatch = <T extends object>(
    items: (T | { invalidCollectionId: string })[]
  ): items is T[] => {
    let valid = true;
    for (const row of items) {
      if (!('invalidCollectionId' in row)) continue;
      valid = false;
      const collectionId = row.invalidCollectionId;
      if (excluded.has(collectionId)) continue;
      excluded.add(collectionId);
      logger.warn('Skipped corrupt collection during deletion', {
        teamId,
        datasetId,
        collectionId
      });
    }
    return valid;
  };
  while (true) {
    const done = await runInTransaction(
      async (tx) => {
        const collections = await repo.listPendingDeletion({
          teamId,
          datasetId,
          excludedCollectionIds: [...excluded],
          tx
        });
        if (!collections.length) return true;
        if (!validBatch(collections)) return false;
        const collectionIds = collections.map((item) => item._id);
        const scope = { teamId, datasetId, collectionIds, tx };
        const rows = await data.listDeletionBatch(scope);
        if (!validBatch(rows)) return false;
        if (rows.length) {
          await scheduleBatchVectorDeletion({ teamId, rows, tx });
          const images = new Set(
            collections
              .filter(
                (item) =>
                  dataset?.type === DatasetTypeEnum.websiteDataset ||
                  item.type === DatasetCollectionTypeEnum.images
              )
              .map((item) => item._id)
          );
          await deleteFiles(ownedFileKeys(rows.filter((row) => images.has(row.collectionId))), tx);
          await data.deleteBatch({ teamId, datasetId, ids: rows.map((item) => item._id), tx });
          return false;
        }
        if (await qa.deleteMany({ ...scope, batchSize: 500 })) return false;
        if (
          await injectRepo(DatasetParseChunkRepoToken).deleteBatchByScope({
            scope: {
              teamId,
              datasetIds: [datasetId],
              collectionIds
            },
            limit: 500,
            tx
          })
        )
          return false;

        // 最后一批才移除删除凭据。ACL、旧图及源文件清理登记失败时整轮回滚。
        await delCollectionRelatedSource({ collections, tx });
        const prefixes = getChunkImageCleanupPrefixes(collections);
        if (prefixes.length) {
          await scheduleS3Deletion({ bucketName: 'private', prefixes, delayMs: 0, tx });
        }
        await deleteFiles(
          ownedFileKeys(collections.map(({ fileId }) => ({ datasetId, imageId: fileId }))),
          tx
        );
        // 允许切换期间删除。与续写权限的批次按同一知识库串行提交，避免删完父记录又补回 ACL。
        await injectRepo(DatasetRepoToken).lockCollectionPermissionFlag({ teamId, datasetId, tx });
        await deleteCollectionPermissions({ teamId, collectionIds, tx });
        await repo.deleteByIds({ teamId, collectionIds, markedOnly: true, tx });
        return false;
      },
      withMongoCommitTimeout([
        DatasetCollectionRepoToken,
        DatasetDataRepoToken,
        VectorTaskRepoToken,
        DatasetQaTrainingRepoToken,
        DatasetParseChunkRepoToken,
        ImageRepoToken,
        DatasetRepoToken,
        ResourcePermissionRepoToken,
        S3TtlRepoToken
      ])
    );
    if (done) return;
  }
}

const ID_DATASET_FIELDS = new Set(['_id', 'datasetId']);
const BASIC_META_FIELDS = new Set(['_id', 'parentId', 'name', 'metadata']);
const DELETE_DETAIL_FIELDS = new Set([
  '_id',
  'teamId',
  'name',
  'type',
  'datasetId',
  'fileId',
  'metadata',
  'parentId',
  'apiFileId',
  'apiFileParentId'
]);

/** 将调用方请求的空格字段串精确收敛为对应的最小集合子树窄视图。 */
export const resolveCollectionSubtreeNodeView = (
  fields?: string
): DatasetCollectionSubtreeNodeView => {
  if (!fields) return 'full';
  const tokens = fields.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 'full';
  if (tokens.every((token) => ID_DATASET_FIELDS.has(token))) return 'idDataset';
  if (tokens.every((token) => BASIC_META_FIELDS.has(token))) return 'basicMeta';
  if (tokens.every((token) => DELETE_DETAIL_FIELDS.has(token))) return 'deleteDetail';
  return 'full';
};

/** 查找团队内 collection 及其全部子节点，固定根的 dataset 范围；返回 [根, ...子孙]。 */
export async function findCollectionAndAllChildren({
  teamId,
  collectionId,
  fields = '_id datasetId',
  tx
}: {
  teamId: string;
  collectionId: string;
  fields?: string;
  tx?: DbSession;
}): Promise<
  Array<
    | DatasetCollectionIdDatasetDTO
    | DatasetCollectionBasicMetaDTO
    | DatasetCollectionDeleteDetailDTO
    | DatasetCollectionDTO
  >
> {
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  const normalizedTeamId = String(teamId);
  const normalizedCollectionId = String(collectionId);
  const view = resolveCollectionSubtreeNodeView(fields);

  const root = await collectionRepo.findSubtreeNodeById({
    id: normalizedCollectionId,
    teamId: normalizedTeamId,
    view: 'idDataset',
    tx
  });
  if (!root) {
    throw new Error('Collection not found');
  }
  const rootDatasetId = String(root.datasetId);

  const find = async (
    id: string
  ): Promise<
    Array<
      | DatasetCollectionIdDatasetDTO
      | DatasetCollectionBasicMetaDTO
      | DatasetCollectionDeleteDetailDTO
      | DatasetCollectionDTO
    >
  > => {
    const children = await collectionRepo.listSubtreeNodesByParent({
      teamId: normalizedTeamId,
      datasetId: rootDatasetId,
      parentId: id,
      view,
      tx
    });
    let list: Array<
      | DatasetCollectionIdDatasetDTO
      | DatasetCollectionBasicMetaDTO
      | DatasetCollectionDeleteDetailDTO
      | DatasetCollectionDTO
    > = children;
    for (const child of children) {
      list = list.concat(await find(String(child._id)));
    }
    return list;
  };

  const rootNode =
    view === 'idDataset'
      ? root
      : await collectionRepo.findSubtreeNodeById({
          id: normalizedCollectionId,
          teamId: normalizedTeamId,
          view,
          tx
        });
  if (!rootNode) {
    throw new Error('Collection not found');
  }

  const children = await find(normalizedCollectionId);
  return [rootNode, ...children];
}
