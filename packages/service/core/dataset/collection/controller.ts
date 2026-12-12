import { checkCreateResourceParent } from '../../../common/parentFolder/depth';
import { defaultSubtreeMaxDepth } from '@fastgpt/global/common/parentFolder/subtree';
import { assertParentPlanAcyclic } from '../../../common/parentFolder/parentPlan';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import type {
  DatasetCollectionSchemaType,
  DatasetEntityType
} from '@fastgpt/global/core/dataset/type';
import { datasetDataDocumentTrainingStatusByMode } from '@fastgpt/global/core/dataset/data/utils';
import { isImageEmbeddingModel } from '@fastgpt/global/core/ai/model/utils';
import { predictDataLimitLength } from '../../../../global/core/dataset/utils';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { delImgByRelatedId } from '../../../common/file/image/controller';
import type { ClientSession } from '../../../common/mongo';
import { getLogger, LogCategories } from '../../../common/logger';
import { resolveBridgedDbSession } from '../../../common/mongo/sessionRun';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import type { DbSession } from '@fastgpt/dal/db/types';
import { deleteDatasetDataVector } from '../../../common/vectorDB/controller';
import { checkDatasetIndexLimit } from '../../../support/permission/teamLimit';
import { createTrainingUsages } from '../../../support/wallet/usage/controller';
import { getTeamModelHandle } from '../../ai/model/catalog/service';
import type { ModelHandle } from '../../ai/model/catalog/handle';
import { getDatasetModelReference } from '../model';
import { rawText2Chunks, type DatasetImportTable } from '../read';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type {
  DatasetCollectionBasicMetaDTO,
  DatasetCollectionDeleteDetailDTO,
  DatasetCollectionDTO,
  DatasetCollectionIdDatasetDTO,
  DatasetCollectionSubtreeNodeView
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { datasetQaTrainingService } from '../training/qaService';
import { buildDatasetCollectionNameSortKey } from './sortKey';
import { createOrGetCollectionTags, getTrainingModeByCollection } from './utils';

import { hashStr } from '@fastgpt/global/common/string/tools';
import { retryFn } from '@fastgpt/global/common/system/utils';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import {
  computedCollectionChunkSettings,
  getLLMMaxChunkSize
} from '@fastgpt/global/core/dataset/training/utils';
import type {
  ApiCreateDatasetCollectionParams,
  CreateCollectionWithResultResponseType
} from '@fastgpt/global/openapi/core/dataset/collection/createApi';
import { isAuthorizedDatasetFileS3Key } from '../../../common/s3/sources/dataset/key';
import { isS3ObjectKey, removeS3TTL, scheduleS3Deletion } from '../../../common/s3/utils';
import { getChunkImageCleanupPrefixes, parseChunkImageKey } from '../data/inlineImages/utils';
import {
  createCollectionPermissionsBatch,
  deleteCollectionPermissions,
  moveCollectionPermissionsBatch,
  syncMovedCollectionPermissionDescendants
} from '../../../support/permission/collection/controller';
import {
  appendDatasetIndexTraining,
  appendDatasetQaTraining,
  ensureDatasetCollectionTraining
} from '../training/orchestration';
import { enqueueDatasetTrainingBatch } from '../training/runtime';
import { getDatasetImageIndexCapability } from '../utils';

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

type CollectionIdInput = string | { toHexString(): string };

const toCollectionIdString = (id: CollectionIdInput): string =>
  typeof id === 'string' ? id : id.toHexString();

export type BulkInsertCollectionDoc = {
  /** 调用方预生成的实体 ID，以便同轮后续节点直接引用；兼容过渡期 ObjectId，WP 3.3a-3 收窄。 */
  _id: CollectionIdInput;
  name: string;
  metadata?: Record<string, unknown>;
  type: DatasetCollectionTypeEnum;
  apiFileId: string;
  apiFileParentId?: string | null;
  parentId: CollectionIdInput | null;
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
 * 批失败时按 _id 回查实际落库情况：事务失败即整批未落库，回查主要作为兜底与观测。
 */
export const bulkInsertFolderCollections = async ({
  teamId,
  tmbId,
  datasetId,
  docs,
  tx: externalTx,
  session: externalSession
}: {
  teamId: string;
  tmbId: string;
  datasetId: string;
  docs: BulkInsertCollectionDoc[];
  tx?: DbSession;
  /** @deprecated 过渡期兼容 pro/admin 调用方，WP 3.3a-3 移除。 */
  session?: ClientSession;
}): Promise<{ successApiFileIds: string[]; failedApiFileIds: string[] }> => {
  const resolvedExternalTx = resolveBridgedDbSession({
    tx: externalTx,
    session: externalSession,
    operationName: 'bulkInsertFolderCollections'
  });
  const successApiFileIds: string[] = [];
  const failedApiFileIds: string[] = [];
  if (docs.length === 0) return { successApiFileIds, failedApiFileIds };

  for (let i = 0; i < docs.length; i += API_FILE_FOLDER_BATCH_SIZE) {
    const batch = docs.slice(i, i + API_FILE_FOLDER_BATCH_SIZE);

    try {
      const insertBatch = async (writeTx: DbSession) => {
        await createCollections({
          collections: batch.map((doc) => ({
            ...doc,
            _id: toCollectionIdString(doc._id),
            teamId,
            tmbId,
            datasetId,
            parentId: doc.parentId ? toCollectionIdString(doc.parentId) : null,
            apiFileParentId: doc.apiFileParentId ?? undefined
          })),
          tx: writeTx
        });
      };

      if (resolvedExternalTx) {
        await insertBatch(resolvedExternalTx);
      } else {
        await runInTransaction(insertBatch, { dialect: 'mongo', timeoutScope: 'commit' });
      }
      successApiFileIds.push(...batch.map((doc) => doc.apiFileId));
    } catch (error) {
      try {
        const landedIds = new Set(
          await injectRepo(DatasetCollectionRepoToken).findExistingIds({
            teamId: String(teamId),
            ids: batch.map((doc) => toCollectionIdString(doc._id))
          })
        );

        for (const doc of batch) {
          if (landedIds.has(toCollectionIdString(doc._id))) successApiFileIds.push(doc.apiFileId);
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
  _id: string;
  parentId: CollectionIdInput | null;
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
        parentId: item.parentId ? toCollectionIdString(item.parentId) : null,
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
  _id: string;
  datasetId: string;
  type: DatasetCollectionTypeEnum;
  inheritPermission?: boolean;
  /** 变更前的父级 collection _id；null = dataset 根 */
  oldParentId: string | null;
  /** 变更后的父级 collection _id；null = dataset 根 */
  newParentId: CollectionIdInput | null;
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
  tx: rawTx,
  session
}: {
  teamId: string;
  items: BulkMoveCollectionParentItem[];
  tx?: DbSession;
  /** @deprecated 过渡期兼容 pro/admin 调用方，WP 3.3a-3 移除。 */
  session?: ClientSession;
}) => {
  const tx = resolveBridgedDbSession({
    tx: rawTx,
    session,
    operationName: 'bulkMoveCollectionsParent'
  });
  if (items.length === 0) return { successIds: [], failedIds: [], matchedCount: 0 };
  if (!tx) {
    throw new DbConfigurationError('bulkMoveCollectionsParent requires tx or session');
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
        parentId: item.newParentId ? toCollectionIdString(item.newParentId) : null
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
      newParentId: item.newParentId ? toCollectionIdString(item.newParentId) : null,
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

export const createCollectionAndInsertData = async ({
  dataset,
  rawText,
  importedTable,
  imageIds,
  createCollectionParams,
  backupParse = false,
  tx,
  modelAuthContext
}: {
  dataset: DatasetEntityType;
  rawText?: string;
  importedTable?: DatasetImportTable;
  imageIds?: string[];
  createCollectionParams: CreateOneCollectionParams;
  modelAuthContext?: DatasetModelAuthContext;

  backupParse?: boolean;

  tx?: DbSession;
}): Promise<CreateCollectionWithResultResponseType> => {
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

  // 1. split chunks or create image chunks
  const {
    chunks,
    chunkSize,
    indexSize
  }: {
    chunks: Array<{
      q?: string;
      a?: string; // answer or custom content
      imageId?: string;
      indexes?: string[];
    }>;
    chunkSize?: number;
    indexSize?: number;
  } = await (async () => {
    const { chunkSize, indexSize } = formatCreateCollectionParams;
    if (importedTable) return { chunks: importedTable.chunks, chunkSize, indexSize };
    if (rawText) {
      // Process text chunks
      const chunks = await rawText2Chunks({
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
      return { chunks, chunkSize, indexSize };
    }

    if (imageIds) {
      // Process image chunks
      const chunks = imageIds.map((imageId: string) => ({
        imageId,
        indexes: []
      }));
      return { chunks };
    }

    return { chunks: [], chunkSize, indexSize };
  })();

  // 2. auth limit
  await checkDatasetIndexLimit({
    teamId,
    insertLen: predictDataLimitLength(trainingMode, chunks)
  });

  const needsParse = !rawText && !importedTable && !imageIds;
  const formattedData = chunks.map((item, chunkIndex) => ({
    ...item,
    indexes: item.indexes?.map((text) => ({ type: DatasetDataIndexTypeEnum.custom, text })),
    chunkIndex
  }));

  const create = async (activeTx: DbSession) => {
    const collection = await createOneCollection({
      ...formatCreateCollectionParams,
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
          supportImageEmbedding: isImageEmbeddingModel(embeddingModelData)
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

  const result = await runInTransaction(create, { dialect: 'mongo', timeoutScope: 'commit' });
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
/**
 * 批量创建集合，统一标签解析、文档构造、文件 TTL 和 ACL 初始化。
 * 同一团队/知识库/标签组合只解析一次；父目录须已创建且类型合法，目录树由上层按层提交。
 * 普通创建使用配置深度；外部库目录和正文（apiFileId）使用 20 层上限，叶子不占目录层数。
 * 祖先读取在当前事务内复用，深度策略不会改变父级类型、归属和环检测。
 * 单条与批量均使用此入口；集合、ACL 和文件状态共享事务，任一失败整体回滚。
 */
export async function createCollections({
  collections,
  tx
}: {
  collections: (Omit<CreateOneCollectionParams, 'tx'> & {
    _id?: string;
    training?: DatasetCollectionSchemaType['training'];
    /** 可信内部兼容转换：复用同位置旧节点，或其目录内正文的 owner 与完整权限。 */
    permissionSourceCollectionId?: string;
  })[];
  tx?: DbSession;
}) {
  if (collections.length === 0) return [];

  if (collections.some(({ fileId }) => fileId && parseChunkImageKey(fileId)))
    throw new UserError('Chunk images cannot be imported as source files');

  const fn = async (activeTx: DbSession) => {
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    // 权限复用必须读取本事务的真实来源；不能把请求或规划时的 ACL 快照直接写给新集合。
    const permissionSourceIds = [
      ...new Set(
        collections.flatMap((item) =>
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
    for (const { permissionSourceCollectionId, ...props } of collections) {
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
        tagsByKey.set(
          key,
          await createOrGetCollectionTags({
            tags: props.tags,
            teamId: props.teamId,
            datasetId: props.datasetId,
            tx: activeTx
          })
        );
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

  return tx ? fn(tx) : runInTransaction(fn, { dialect: 'mongo', timeoutScope: 'commit' });
}

/** 单条创建复用批量持久化，返回原有集合文档；外部传入的 _id 不得用于普通创建。 */
export async function createOneCollection({ tx, ...props }: CreateOneCollectionParams) {
  const [collection] = await createCollections({
    collections: [{ ...props, _id: undefined, training: undefined }],
    tx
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
export const createApiFileCollectionsBatch = async ({
  dataset,
  files,
  createCollectionParams,
  indexLimitEstimate,
  tx,
  session,
  modelAuthContext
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
  /** @deprecated 过渡期兼容 pro/admin 调用方，WP 3.3a-3 移除。 */
  session?: ClientSession;
  modelAuthContext?: DatasetModelAuthContext;
}): Promise<{ collectionIds: string[] }> => {
  const activeTx = resolveBridgedDbSession({
    tx,
    session,
    operationName: 'createApiFileCollectionsBatch'
  });
  if (files.length === 0) return { collectionIds: [] };

  // 1. 模型和训练参数整批计算；额度估算由上层业务策略决定。
  const {
    agentModelData,
    embeddingModelData,
    vlmModelData,
    formatCreateCollectionParams,
    trainingType
  } = await formatCollectionParamsByDataset({ dataset, createCollectionParams, modelAuthContext });
  const teamId = formatCreateCollectionParams.teamId;
  const tmbId = formatCreateCollectionParams.tmbId;
  await checkDatasetIndexLimit({ teamId, insertLen: indexLimitEstimate ?? files.length });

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
  if (activeTx) return create(activeTx);

  const result = await runInTransaction(create, { dialect: 'mongo', timeoutScope: 'commit' });
  await enqueueDatasetTrainingBatch({
    teamId,
    collectionIds: result.collectionIds
  });
  return result;
};

/* delete collection related images/files */
export const delCollectionRelatedSource = async ({
  collections,
  tx
}: {
  collections: {
    teamId: string;
    fileId?: string;
    metadata?: {
      relatedImgId?: string;
    };
  }[];
  tx?: DbSession;
}) => {
  if (collections.length === 0) return;

  const teamId = collections[0].teamId;

  if (!teamId) return Promise.reject('teamId is not exist');

  // FIXME: 兼容旧解析图像删除
  const relatedImageIds = collections
    .map((item) => item?.metadata?.relatedImgId || '')
    .filter(Boolean);

  // 删除关联旧解析图像（同一 tx 串行执行）
  await delImgByRelatedId({
    teamId,
    relateIds: relatedImageIds,
    tx
  });
};
/**
 * 删除集合及关联数据：分块、任务、全文和 ACL 必须随调用方事务一起提交或回滚。
 * 同一事务的数据库操作顺序执行；事务内失败交给外层重试整段回调，不能在已中止事务中局部重试。
 * S3 删除意图（prefix / keys）在同一事务内写入 0s Outbox 并在提交后经 `afterCommit` 冲刷；向量删除沿用既有行为。
 */
export async function delCollection({
  collections,
  tx: rawTx,
  session,
  delImg = true,
  delFile = true
}: {
  collections: Pick<
    DatasetCollectionSchemaType,
    '_id' | 'teamId' | 'datasetId' | 'type' | 'fileId' | 'metadata'
  >[];
  tx?: DbSession;
  /** @deprecated 过渡期兼容 pro/admin 调用方，WP 3.3a-3 移除。 */
  session?: ClientSession;
  delImg: boolean;
  delFile: boolean;
}) {
  const tx = resolveBridgedDbSession({
    tx: rawTx,
    session,
    operationName: 'delCollection'
  });
  if (collections.length === 0) return;
  if (!tx) {
    throw new DbConfigurationError('delCollection requires tx or session');
  }

  const teamId = collections[0].teamId;

  if (!teamId) return Promise.reject('teamId is not exist');

  const datasetIds = Array.from(new Set(collections.map((item) => String(item.datasetId))));
  const collectionIds = collections.map((item) => String(item._id));

  const datasetDataRepo = injectRepo(DatasetDataRepoToken);
  const imageCollectionIds = collections
    .filter((item) => item.type === DatasetCollectionTypeEnum.images)
    .map((item) => String(item._id));
  const imageDatas = await datasetDataRepo.listImageRefsByCollections({
    teamId: String(teamId),
    datasetIds,
    collectionIds: imageCollectionIds,
    tx
  });
  // 只删除归属于该图片集合 dataset 的 key，避免脏数据里的外库 key 被跨库物理删除。
  const imageIds = imageDatas
    .filter(
      (item) =>
        !!item.imageId &&
        !parseChunkImageKey(item.imageId) &&
        isAuthorizedDatasetFileS3Key({
          key: item.imageId,
          datasetId: String(item.datasetId)
        })
    )
    .map((item) => item.imageId!);

  const remove = async () => {
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    // 从事务内真实集合读取范围，不能依赖调用方投影是否携带新字段。
    const imageScopes = delImg
      ? await collectionRepo.listChunkImageScopesByIds({
          teamId: String(teamId),
          collectionIds,
          tx
        })
      : [];
    const fileKeys = delFile
      ? collections
          .filter(
            (item) =>
              !!item.fileId &&
              !parseChunkImageKey(item.fileId) &&
              isAuthorizedDatasetFileS3Key({ key: item.fileId, datasetId: String(item.datasetId) })
          )
          .map((item) => item.fileId!)
      : [];
    const chunkImagePrefixes = getChunkImageCleanupPrefixes(imageScopes);
    const keysToDelete = [...new Set([...fileKeys, ...(delImg ? imageIds : [])])];
    // 同一 session 不并行发起 Mongo 写入；重建失败时旧分块和旧任务必须随集合一起恢复。
    // 先写集合记录，使删除与文档 Worker 的 runId 提交互斥。
    await collectionRepo.deleteByIds({ teamId: String(teamId), collectionIds, tx });
    await datasetQaTrainingService.deleteMany({
      teamId: String(teamId),
      datasetIds: datasetIds.map(String),
      collectionIds: collectionIds.map(String),
      tx
    });
    await datasetDataRepo.deleteByScope({
      scope: {
        teamId: String(teamId),
        datasetIds,
        collectionIds
      },
      tx
    });

    await Promise.all([
      // Delete images if needed
      ...(delImg // 兼容旧图像删除
        ? [
            delImgByRelatedId({
              teamId,
              relateIds: collections
                .map((item) => item?.metadata?.relatedImgId || '')
                .filter(Boolean)
            })
          ]
        : []),
      // Delete vector data
      deleteDatasetDataVector({ teamId, datasetIds, collectionIds })
    ]);

    // delete collection permission snapshots (same transaction)
    await deleteCollectionPermissions({ teamId, collectionIds, tx });

    // 同事务批量登记 S3 立即删除 Outbox，事务提交后经 afterCommit 精准冲刷。
    if (chunkImagePrefixes.length > 0) {
      await scheduleS3Deletion({
        bucketName: 'private',
        prefixes: chunkImagePrefixes,
        delayMs: 0,
        tx
      });
    }
    if (keysToDelete.length > 0) {
      await scheduleS3Deletion({
        bucketName: 'private',
        keys: keysToDelete,
        delayMs: 0,
        tx
      });
    }
  };

  const inTransaction =
    rawTx !== undefined ||
    (session !== undefined &&
      session !== null &&
      typeof session.inTransaction === 'function' &&
      session.inTransaction());
  if (inTransaction) return remove();
  return retryFn(remove);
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
  fields = '_id datasetId'
}: {
  teamId: string;
  collectionId: string;
  fields?: string;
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
    view: 'idDataset'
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
      view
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
          view
        });
  if (!rootNode) {
    throw new Error('Collection not found');
  }

  const children = await find(normalizedCollectionId);
  return [rootNode, ...children];
}
