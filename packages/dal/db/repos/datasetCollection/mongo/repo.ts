import type { AnyBulkWriteOperation, FilterQuery, Types, UpdateQuery } from 'mongoose';
import type z from 'zod';
import {
  EntityIdSchema,
  EntityIdStringSchema,
  isValidEntityId,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import {
  DatasetCollectionTypeEnum,
  type TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  ChunkSettingsSchema,
  DatasetRetrainSettingsSchema,
  type DatasetCollectionParsePayload,
  type DatasetCollectionTrainingPausedStatus
} from '@fastgpt/global/core/dataset/type';
import { DbRecordCorruptedError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import {
  buildEqOrInFilter,
  DEFAULT_MONGO_INSERT_CHUNK_SIZE,
  MAX_MONGO_INSERT_CHUNK_SIZE
} from '../../../mongo/query';
import type { MongoReadOpts } from '../../../mongo/session';
import {
  clampQueryLimit,
  clampQueryOffset,
  PersistedDateSchema,
  resolveEntityIdScope
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateDatasetCollectionWriteSchema,
  DatasetCollectionApiImportRowReadSchema,
  DatasetCollectionApiSyncStateRowReadSchema,
  DatasetCollectionArchiveItemReadSchema,
  DatasetCollectionAuditDisplayReadSchema,
  DatasetCollectionBasicMetaReadSchema,
  DatasetCollectionCleanupTargetReadSchema,
  DatasetCollectionDatasetIdReadSchema,
  DatasetCollectionDeleteDetailReadSchema,
  DatasetCollectionIdDatasetReadSchema,
  DatasetCollectionIdParentReadSchema,
  DatasetCollectionIdReadSchema,
  DatasetCollectionIdTypeReadSchema,
  DatasetCollectionListItemReadSchema,
  DatasetCollectionMoveSourceStateReadSchema,
  DatasetCollectionMetadataPatchSchema,
  DatasetCollectionNameReadSchema,
  DatasetCollectionParentLinkReadSchema,
  DatasetCollectionParseRawTextKeyReadSchema,
  DatasetCollectionParseTaskReadSchema,
  DatasetCollectionPathNodeReadSchema,
  DatasetCollectionPausedTrainingItemReadSchema,
  DatasetCollectionPermissionItemReadSchema,
  DatasetCollectionPermissionSourceReadSchema,
  DatasetCollectionPermissionSyncRowReadSchema,
  DatasetCollectionReadSchema,
  DatasetCollectionRecallSourceReadSchema,
  DatasetCollectionReconcileLockReadSchema,
  DatasetCollectionReconcileReadSchema,
  DatasetCollectionRetryLockReadSchema,
  DatasetCollectionRootPermissionNodeReadSchema,
  DatasetCollectionSyncChildrenFlagReadSchema,
  DatasetCollectionSyncPlanSnapshotReadSchema,
  DatasetCollectionTagCandidateReadSchema,
  DatasetCollectionTagSnapshotReadSchema,
  DatasetCollectionTrainingPausedStatusWriteSchema,
  DatasetCollectionTrainingStatusReadSchema,
  DatasetCollectionTrainingAdmissionReadSchema,
  DatasetCollectionTreeNodeReadSchema,
  type BulkRenameDatasetCollectionRepoItem,
  type BulkUpdateDatasetCollectionParentItem,
  type CreateDatasetCollectionWriteInput,
  type DatasetCollectionApiImportRowDTO,
  type DatasetCollectionApiSyncStateRowDTO,
  type DatasetCollectionArchiveItemDTO,
  type DatasetCollectionAuditDisplayDTO,
  type DatasetCollectionDTO,
  type DatasetCollectionIdDatasetDTO,
  type DatasetCollectionIdParentDTO,
  type DatasetCollectionIdTypeDTO,
  type DatasetCollectionListFilter,
  type DatasetCollectionListItemDTO,
  type DatasetCollectionListSortBy,
  type DatasetCollectionListSortOrder,
  type DatasetCollectionMoveSourceStateDTO,
  type DatasetCollectionParentLinkDTO,
  type DatasetCollectionParseRawTextKeyDTO,
  type DatasetCollectionParseTaskDTO,
  type DatasetCollectionPathNodeDTO,
  type DatasetCollectionPausedTrainingItemDTO,
  type DatasetCollectionPermissionItemDTO,
  type DatasetCollectionPermissionSourceDTO,
  type DatasetCollectionPermissionSyncRowDTO,
  type DatasetCollectionRebuildTrainingOp,
  type DatasetCollectionRecallSourceDTO,
  type DatasetCollectionReconcileDTO,
  type DatasetCollectionReconcileLockDTO,
  type DatasetCollectionRepository,
  type DatasetCollectionRetryLockDTO,
  type DatasetCollectionRootPermissionNodeDTO,
  type DatasetCollectionStoredTag,
  type DatasetCollectionSubtreeNodeView,
  type DatasetCollectionSubtreeNodeViewMap,
  type DatasetCollectionSyncChildrenFlagDTO,
  DatasetCollectionSyncDeleteSnapshotReadSchema,
  type DatasetCollectionSyncDeleteSnapshotDTO,
  type DatasetCollectionSyncPlanSnapshotDTO,
  type DatasetCollectionTagCandidateDTO,
  type DatasetCollectionTagLeafPrefilter,
  type DatasetCollectionTagPrefilterClause,
  type DatasetCollectionTagSnapshotDTO,
  type DatasetCollectionTrainingAdmissionDTO,
  type DatasetCollectionTrainingStatusDTO,
  type DatasetCollectionTreeNodeDTO,
  type LegacyApiFileFolderMigrationRepoItem,
  type UpdateDatasetCollectionMetadataInput
} from '../repo.type';
import { datasetCollectionMongoCollection, type DatasetCollectionMongoDoc } from './schema';

const DEFAULT_ARCHIVE_BATCH_SIZE = 500;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 10_000;

const ID_CURSOR_FROM_DOC_SCHEMA = DatasetCollectionIdReadSchema.transform((row) => row._id);

const ID_PROJECTION = { _id: 1 } as const;
const DATASET_ID_ONLY_PROJECTION = { _id: 0, datasetId: 1 } as const;
const NAME_ONLY_PROJECTION = { _id: 0, name: 1 } as const;
const HANDOVER_OWNER_SCHEMA = DatasetCollectionIdDatasetReadSchema.extend({
  tmbId: EntityIdSchema
});
const ID_DATASET_PROJECTION = { _id: 1, datasetId: 1 } as const;
const ID_PARENT_PROJECTION = { _id: 1, parentId: 1 } as const;
const ID_TYPE_PROJECTION = { _id: 1, type: 1 } as const;
const PARENT_LINK_PROJECTION = { _id: 1, parentId: 1, type: 1 } as const;
const PATH_NODE_PROJECTION = { _id: 1, name: 1, parentId: 1 } as const;
const TREE_NODE_PROJECTION = { _id: 1, parentId: 1, inheritPermission: 1 } as const;
const MOVE_SOURCE_STATE_PROJECTION = {
  _id: 1,
  parentId: 1,
  type: 1,
  inheritPermission: 1
} as const;
const ROOT_PERMISSION_NODE_PROJECTION = { _id: 1, type: 1, tmbId: 1 } as const;
const PERMISSION_ITEM_PROJECTION = {
  _id: 1,
  datasetId: 1,
  tmbId: 1,
  parentId: 1,
  inheritPermission: 1,
  type: 1
} as const;
const PERMISSION_SOURCE_PROJECTION = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  tmbId: 1,
  parentId: 1,
  type: 1,
  inheritPermission: 1
} as const;
const BASIC_META_PROJECTION = { _id: 1, parentId: 1, name: 1, metadata: 1 } as const;
// 清理目录必须与 getChunkImagePrefix 接受的范围一致，不能用错误的前缀回收其他文件。
const PendingDeletionSchema = DatasetCollectionCleanupTargetReadSchema.merge(
  DatasetCollectionIdTypeReadSchema
).refine(
  ({ chunkImagePrefixId }) => !chunkImagePrefixId || /^[a-f0-9]{24}$/.test(chunkImagePrefixId),
  {
    path: ['chunkImagePrefixId'],
    message: 'Invalid chunk image scope'
  }
);
const DELETE_DETAIL_PROJECTION = {
  _id: 1,
  teamId: 1,
  name: 1,
  type: 1,
  datasetId: 1,
  fileId: 1,
  metadata: 1,
  parentId: 1,
  apiFileId: 1,
  apiFileParentId: 1
} as const;
const CHUNK_IMAGE_PREFIX_ONLY_PROJECTION = {
  _id: 0,
  chunkImagePrefixId: 1
} as const;
const PARSE_RAW_TEXT_KEY_PROJECTION = {
  _id: 1,
  datasetId: 1,
  fileId: 1,
  'training.parse.rawTextS3Key': 1
} as const;
const CLEANUP_TARGET_PROJECTION = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  fileId: 1,
  metadata: 1,
  chunkImagePrefixId: 1,
  'training.parse.rawTextS3Key': 1
} as const;
const RECALL_SOURCE_PROJECTION = {
  _id: 1,
  type: 1,
  name: 1,
  fileId: 1,
  rawLink: 1,
  apiFileId: 1,
  externalFileId: 1,
  externalFileUrl: 1
} as const;
const LIST_ITEM_PROJECTION = {
  _id: 1,
  parentId: 1,
  tmbId: 1,
  name: 1,
  type: 1,
  forbid: 1,
  createTime: 1,
  updateTime: 1,
  trainingType: 1,
  'training.status': 1,
  'training.parse.status': 1,
  fileId: 1,
  rawLink: 1,
  tags: 1,
  externalFileId: 1,
  apiFileId: 1,
  syncChildren: 1
} as const;
const API_FILE_ID_ONLY_PROJECTION = { _id: 0, apiFileId: 1 } as const;
const API_IMPORT_ROW_PROJECTION = {
  _id: 1,
  apiFileId: 1,
  apiFileParentId: 1,
  parentId: 1,
  type: 1,
  inheritPermission: 1,
  metadata: 1,
  syncChildren: 1
} as const;
const API_SYNC_STATE_ROW_PROJECTION = {
  _id: 1,
  name: 1,
  apiFileId: 1,
  apiFileParentId: 1,
  parentId: 1,
  type: 1,
  syncChildren: 1,
  metadata: 1
} as const;
const PERMISSION_SYNC_ROW_PROJECTION = {
  _id: 1,
  apiFileId: 1,
  apiFileParentId: 1,
  type: 1,
  parentId: 1,
  inheritPermission: 1,
  metadata: 1
} as const;
const SYNC_CHILDREN_FLAG_PROJECTION = { _id: 1, syncChildren: 1 } as const;
const SYNC_PLAN_SNAPSHOT_PROJECTION = {
  _id: 1,
  parentId: 1,
  type: 1,
  name: 1,
  apiFileId: 1,
  apiFileParentId: 1,
  inheritPermission: 1,
  syncChildren: 1,
  metadata: 1
} as const;
const SYNC_DELETE_SNAPSHOT_PROJECTION = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  parentId: 1,
  type: 1,
  apiFileId: 1,
  fileId: 1,
  metadata: 1
} as const;
const ARCHIVE_ITEM_PROJECTION = {
  _id: 1,
  parentId: 1,
  name: 1,
  type: 1,
  fileId: 1
} as const;
const AUDIT_DISPLAY_PROJECTION = {
  _id: 1,
  name: 1,
  type: 1,
  datasetId: 1
} as const;
const TAG_CANDIDATE_PROJECTION = { _id: 1, tags: 1 } as const;
const TAG_SNAPSHOT_PROJECTION = { _id: 1, datasetId: 1, tags: 1 } as const;
const TRAINING_STATUS_BASE_PROJECTION = {
  _id: 1,
  'training.status': 1,
  'training.parse.status': 1
} as const;
const TRAINING_STATUS_RUNNING_PROJECTION = {
  _id: 1,
  'training.status': 1,
  'training.parse.status': 1,
  'training.runId': 1,
  'training.runningItems': 1
} as const;
// 准入、追加训练与取消只需训练状态、账单和回收信息，不加载待执行参数或运行明细。
const TRAINING_ADMISSION_PROJECTION = {
  _id: 1,
  name: 1,
  fileId: 1,
  'training.status': 1,
  'training.usageId': 1,
  'training.revision': 1,
  'training.parse.status': 1,
  'training.parse.clearBeforePromote': 1,
  'training.parse.rawTextS3Key': 1,
  'training.parse.parseRunId': 1
} as const;
const TRAINING_RECONCILE_PROJECTION = { _id: 1, teamId: 1, datasetId: 1, training: 1 } as const;
const TRAINING_RECONCILE_LOCK_PROJECTION = { _id: 1, training: 1 } as const;
const TRAINING_RETRY_LOCK_PROJECTION = { _id: 1, training: 1, autoIndexes: 1 } as const;
const TRAINING_PARSE_STATUS_ONLY_PROJECTION = { _id: 0, 'training.parse.status': 1 } as const;
const TRAINING_PARSE_STATE_PROJECTION = {
  _id: 0,
  'training.parse.status': 1,
  'training.parse.parseRunId': 1,
  'training.parse.stagedCount': 1,
  'training.parse.nextPromoteSeq': 1,
  'training.parse.rawTextS3Key': 1,
  'training.parse.pendingName': 1,
  'training.parse.clearBeforePromote': 1,
  'training.parse.pendingHashRawText': 1
} as const;
const TRAINING_PARSE_TASK_PROJECTION = { _id: 1, teamId: 1, datasetId: 1 } as const;
const PAUSED_TRAINING_ITEM_PROJECTION = {
  _id: 1,
  datasetId: 1,
  'training.status': 1,
  'training.pausedAt': 1
} as const;

type ReplicaMongoReadOpts = MongoReadOpts & {
  readConcern?: { level: 'local' };
};

/** 将 Mongoose `toObject()` 产出的 `training.runningItems` Map 归一化为普通对象。 */
const normalizeRawTrainingRunningItems = (raw: unknown): unknown => {
  if (raw === null || typeof raw !== 'object' || !('training' in raw)) {
    return raw;
  }
  const training = raw.training;
  if (training === null || typeof training !== 'object' || !('runningItems' in training)) {
    return raw;
  }
  const runningItems = training.runningItems;
  if (!(runningItems instanceof Map)) {
    return raw;
  }
  return {
    ...raw,
    training: {
      ...training,
      runningItems: Object.fromEntries(runningItems.entries())
    }
  };
};

/** 展开合法 24-hex tagId 的大小写精确候选项（避免 `RegExp('i')` 破坏复合索引范围界限）。 */
const buildTagIdCandidates = (tagId: string): string[] => {
  const normalized = normalizeEntityId(tagId);
  if (!isValidEntityId(normalized)) {
    return [normalized];
  }
  const upper = normalized.toUpperCase();
  return upper !== normalized ? [normalized, upper] : [normalized];
};

const buildTagIdMatchCondition = (tagId: string): string | { $in: string[] } => {
  const candidates = buildTagIdCandidates(tagId);
  return candidates.length === 1 ? candidates[0] : { $in: candidates };
};

const buildTrainingResumeUpdate = (): UpdateQuery<DatasetCollectionMongoDoc> => ({
  $set: { 'training.status': 'active' },
  $unset: {
    'training.pausedAt': '',
    'training.runId': '',
    'training.runningItems': ''
  },
  $inc: { 'training.revision': 1 }
});

const buildTrainingPauseUpdate = ({
  status,
  pausedAt
}: {
  status: DatasetCollectionTrainingPausedStatus;
  pausedAt: Date;
}): UpdateQuery<DatasetCollectionMongoDoc> => ({
  $set: { 'training.status': status, 'training.pausedAt': pausedAt },
  $unset: { 'training.runId': '', 'training.runningItems': '' },
  $inc: { 'training.revision': 1 }
});

const SUBTREE_VIEW_CONFIG: {
  [K in DatasetCollectionSubtreeNodeView]: {
    projection: Record<string, 1>;
    schema: z.ZodType<DatasetCollectionSubtreeNodeViewMap[K]>;
  };
} = {
  idDataset: {
    projection: { ...ID_DATASET_PROJECTION },
    schema: DatasetCollectionIdDatasetReadSchema
  },
  basicMeta: {
    projection: { ...BASIC_META_PROJECTION },
    schema: DatasetCollectionBasicMetaReadSchema
  },
  deleteDetail: {
    projection: { ...DELETE_DETAIL_PROJECTION },
    schema: DatasetCollectionDeleteDetailReadSchema
  },
  full: {
    projection: {},
    schema: DatasetCollectionReadSchema
  }
};

/**
 * dataset_collections 集合的 MongoDB 完整领域仓储实现。
 * 统一封装底层驱动访问、ObjectId 转换、事务与读写分离（含 `readConcern: local` 副本读）及 Zod 读归一化。
 */
export class MongoDatasetCollectionRepository
  extends MongoRepositoryBase<DatasetCollectionMongoDoc, typeof DatasetCollectionReadSchema>
  implements DatasetCollectionRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetCollectionMongoCollection,
      readSchema: DatasetCollectionReadSchema,
      runtime
    });
  }

  /**
   * 构造支持副本 `readConcern: local` 的只读选项（1:1 对齐旧 `readFromSecondary`）：
   * - 活跃事务/会话内强制透传 `session`，不覆盖读关注与读偏好；
   * - 非事务副本读下发 `readPreference: 'secondaryPreferred'` + `readConcern: { level: 'local' }`；
   * - 非事务强制主库读下发 `readPreference: 'primary'`。
   */
  protected override readOpts({
    tx,
    useReadReplica = false,
    forcePrimary = false
  }: DbReadOptions & { forcePrimary?: boolean } = {}): ReplicaMongoReadOpts {
    const opts = super.readOpts({ tx, useReadReplica, forcePrimary });
    if (useReadReplica && opts.session === undefined) {
      return {
        ...opts,
        readConcern: { level: 'local' }
      };
    }
    return opts;
  }

  private buildListFilterMatch(
    filter: DatasetCollectionListFilter
  ): FilterQuery<DatasetCollectionMongoDoc> | null {
    const teamOid = this.tryOid(filter.teamId);
    const datasetOid = this.tryOid(filter.datasetId);
    if (teamOid === null || datasetOid === null) {
      return null;
    }

    const match: FilterQuery<DatasetCollectionMongoDoc> = {
      teamId: teamOid,
      datasetId: datasetOid
    };

    if (filter.selectFolder) {
      match.type = DatasetCollectionTypeEnum.folder;
    }

    if (filter.parentScope !== undefined) {
      if (filter.parentScope.kind === 'root') {
        match.parentId = null;
      } else if (filter.parentScope.kind === 'parent') {
        const parentOid = this.tryOid(filter.parentScope.parentId);
        if (parentOid === null) {
          return null;
        }
        match.parentId = parentOid;
      } else {
        const parentOids = this.validUniqueOids(filter.parentScope.parentIds);
        if (parentOids.length === 0) {
          return null;
        }
        match.parentId = { $in: parentOids };
      }
    }

    if (filter.nameContains !== undefined && filter.nameContains.length > 0) {
      match.name = new RegExp(replaceRegChars(filter.nameContains), 'i');
    }

    if (filter.tagFilters !== undefined && filter.tagFilters.length > 0) {
      const conditions = filter.tagFilters.map((item) => ({
        tags: {
          $elemMatch: {
            tagId: item.tagId,
            value: { $in: [...item.values] }
          }
        }
      }));
      if (conditions.length === 1) {
        match.tags = conditions[0].tags;
      } else {
        match.$or = conditions;
      }
    }

    if (filter.allowedCollectionIds !== undefined) {
      const allowedOids = this.validUniqueOids(filter.allowedCollectionIds);
      if (allowedOids.length === 0) {
        return null;
      }
      match._id = { $in: allowedOids };
    }

    return match;
  }

  private buildPausedScopeFilter({
    teamId,
    datasetId,
    collectionId,
    collectionIds
  }: {
    teamId: string;
    datasetId?: string;
    collectionId?: string;
    collectionIds?: readonly string[];
  }): FilterQuery<DatasetCollectionMongoDoc> | null {
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return null;

    const filter: FilterQuery<DatasetCollectionMongoDoc> = { teamId: teamOid };
    if (datasetId !== undefined) {
      const datasetOid = this.tryOid(datasetId);
      if (datasetOid === null) return null;
      filter.datasetId = datasetOid;
    }
    const idScope = this.buildEntityScopeFilter({
      singleId: collectionId,
      multiIds: collectionIds
    });
    if (idScope === null) return null;
    if (idScope !== undefined) {
      filter._id = idScope;
    }
    return filter;
  }

  /* ============ 1. 基础读取与增删 ============ */

  async findById({
    id,
    teamId,
    datasetId,
    excludeTraining = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId?: string;
    datasetId?: string;
    excludeTraining?: boolean;
  } & DbReadOptions): Promise<DatasetCollectionDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const datasetOid = datasetId !== undefined ? this.tryOid(datasetId) : undefined;
    if (idOid === null || teamOid === null || datasetOid === null) {
      return null;
    }

    const row = await this.model
      .findOne(
        {
          _id: idOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {}),
          ...(datasetOid !== undefined ? { datasetId: datasetOid } : {})
        },
        excludeTraining ? { training: 0 } : undefined,
        readOpts
      )
      .lean();
    return this.parseNullable(normalizeRawTrainingRunningItems(row));
  }

  async findByIds({
    ids,
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    teamId?: string;
    datasetId?: string;
  } & DbReadOptions): Promise<DatasetCollectionDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const datasetOid = datasetId !== undefined ? this.tryOid(datasetId) : undefined;
    const oids = this.validUniqueOids(ids);
    if (teamOid === null || datasetOid === null || oids.length === 0) {
      return [];
    }

    const results: DatasetCollectionDTO[] = [];
    for (const chunk of this.chunkBatch(oids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const docs = await this.model
        .find(
          {
            _id: buildEqOrInFilter(chunk),
            ...(teamOid !== undefined ? { teamId: teamOid } : {}),
            ...(datasetOid !== undefined ? { datasetId: datasetOid } : {})
          },
          undefined,
          readOpts
        )
        .lean();
      for (const item of this.parseList(docs.map(normalizeRawTrainingRunningItems))) {
        results.push(item);
      }
    }
    return results;
  }

  async findIdByExternalFileId({
    datasetId,
    externalFileId,
    tx,
    useReadReplica
  }: { datasetId: string; externalFileId: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(datasetId);
    if (datasetOid === null || !externalFileId) {
      return null;
    }

    const row = await this.model
      .findOne({ datasetId: datasetOid, externalFileId }, ID_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(row, DatasetCollectionIdReadSchema)?._id ?? null;
  }

  async findIdByApiFileId({
    teamId,
    datasetId,
    apiFileId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    apiFileId: string;
  } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null || !apiFileId) {
      return null;
    }

    const row = await this.model
      .findOne({ teamId: teamOid, datasetId: datasetOid, apiFileId }, ID_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(row, DatasetCollectionIdReadSchema)?._id ?? null;
  }

  async existsById({ id, tx, useReadReplica }: { id: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    // 孤儿回收仅检查物理存在性，不能抢先清空标记集合的图片和向量引用。
    const row = await this.model
      .findOne({ _id: idOid }, ID_PROJECTION, { ...readOpts, includeDeleting: true })
      .lean();
    return row !== null;
  }

  async findNameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const row = await this.model.findOne({ _id: idOid }, NAME_ONLY_PROJECTION, readOpts).lean();
    return this.parseNullable(row, DatasetCollectionNameReadSchema)?.name ?? null;
  }

  async findDatasetIdById({
    teamId,
    collectionId,
    tx,
    useReadReplica
  }: { teamId: string; collectionId: string } & DbReadOptions): Promise<string | undefined> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || collectionOid === null) {
      return undefined;
    }

    const row = await this.model
      .findOne({ _id: collectionOid, teamId: teamOid }, DATASET_ID_ONLY_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(row, DatasetCollectionDatasetIdReadSchema)?.datasetId;
  }

  async findExistingIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const oids = this.validUniqueOids(ids);
    if (teamOid === null || oids.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: DatasetCollectionIdReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({ teamId: teamOid, _id: idFilter })
    });
    return rows.map((row) => row._id);
  }

  async findPermissionSourcesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<DatasetCollectionPermissionSourceDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: PERMISSION_SOURCE_PROJECTION,
      readSchema: DatasetCollectionPermissionSourceReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({ _id: idFilter })
    });
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateDatasetCollectionWriteInput[] } & DbWriteOptions): Promise<
    DatasetCollectionDTO[]
  > {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return [];
    }

    const docs = items.map((item) => {
      const parsed = CreateDatasetCollectionWriteSchema.parse(item);
      return {
        ...parsed,
        ...(parsed._id !== undefined ? { _id: this.oid(parsed._id) } : {}),
        parentId:
          parsed.parentId !== undefined && parsed.parentId !== null
            ? this.oid(parsed.parentId)
            : null,
        teamId: this.oid(parsed.teamId),
        tmbId: this.oid(parsed.tmbId),
        datasetId: this.oid(parsed.datasetId)
      };
    });

    const parsedDocs: DatasetCollectionDTO[] = [];
    for (const chunk of this.chunkBatch(docs, DEFAULT_MONGO_INSERT_CHUNK_SIZE)) {
      const inserted = await this.withUniqueConflict(() =>
        this.model.insertMany(chunk, { ...txOpts, ordered: true })
      );
      for (const doc of inserted) {
        parsedDocs.push(this.parseRow(normalizeRawTrainingRunningItems(doc.toObject())));
      }
    }
    return parsedDocs;
  }

  /** 手工写入分块时同步更新有效集合，和删除标记竞争同一条记录。 */
  async touchForDataInsert({
    teamId,
    datasetId,
    collectionId,
    tx
  }: Parameters<DatasetCollectionRepository['touchForDataInsert']>[0]) {
    const result = await this.model.updateOne(
      {
        _id: this.oid(collectionId),
        teamId: this.oid(teamId),
        datasetId: this.oid(datasetId),
        deleteTime: null
      },
      { $currentDate: { updateTime: true } },
      this.txOpts(tx)
    );
    return result.matchedCount === 1;
  }

  async *iterateActiveDeletionBatches({
    teamId,
    datasetId,
    tx
  }: Parameters<DatasetCollectionRepository['iterateActiveDeletionBatches']>[0]) {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const scope = { teamId: this.oid(teamId), datasetId: this.oid(datasetId), deleteTime: null };
    // 目录名称索引的排序字段不受删除标记影响。清除 training 前只读出标记和回收临时正文所需字段。
    let batch: DatasetCollectionParseRawTextKeyDTO[] = [];
    for await (const row of this.iterateRows(
      this.model
        .find(scope, PARSE_RAW_TEXT_KEY_PROJECTION, readOpts)
        .sort({ parentId: 1, nameSortKey: 1, _id: 1 })
        .lean()
        .cursor({ batchSize: MAX_MONGO_INSERT_CHUNK_SIZE }),
      DatasetCollectionParseRawTextKeyReadSchema,
      'strict'
    )) {
      batch.push(row);
      if (batch.length === MAX_MONGO_INSERT_CHUNK_SIZE) {
        yield batch;
        batch = [];
      }
    }
    if (batch.length) yield batch;
  }

  /** 标记、停训和释放唯一外部文件 ID 同时提交，旧 runId 不能再发布。 */
  async markForDeletion({
    teamId,
    datasetId,
    collectionIds,
    tx
  }: Parameters<DatasetCollectionRepository['markForDeletion']>[0]) {
    const txOpts = this.txOpts(tx);
    const scope = { teamId: this.oid(teamId), datasetId: this.oid(datasetId), deleteTime: null };
    const update = {
      $set: { deleteTime: new Date(), forbid: true },
      $unset: { training: 1, externalFileId: 1 }
    };
    let count = 0;
    for (const ids of this.chunkBatch(
      this.validUniqueOids(collectionIds),
      MAX_MONGO_INSERT_CHUNK_SIZE
    )) {
      const result = await this.model.updateMany({ ...scope, _id: { $in: ids } }, update, txOpts);
      count += result.modifiedCount;
    }
    return count;
  }

  async *iterateDeletionDatasets() {
    const cursor = this.model
      .aggregate([
        { $match: { deleteTime: { $type: 'date' } } },
        { $group: { _id: '$datasetId', teamId: { $first: '$teamId' } } }
      ])
      .read('primary')
      .cursor({ batchSize: 100 });
    yield* this.iterateRows(cursor, DatasetCollectionReadSchema.pick({ _id: true, teamId: true }));
  }

  async listPendingDeletion({
    teamId,
    datasetId,
    excludedCollectionIds,
    tx
  }: Parameters<DatasetCollectionRepository['listPendingDeletion']>[0]) {
    const rows = await this.model
      .find(
        {
          teamId: this.oid(teamId),
          datasetId: this.oid(datasetId),
          deleteTime: { $type: 'date' },
          ...(excludedCollectionIds.length
            ? { _id: { $nin: this.validUniqueOids(excludedCollectionIds) } }
            : {})
        },
        { ...CLEANUP_TARGET_PROJECTION, type: 1 },
        this.readOpts({ tx })
      )
      .limit(100)
      .lean();
    return rows.map((row) => {
      try {
        return this.parseRow(row, PendingDeletionSchema);
      } catch (error) {
        if (!(error instanceof DbRecordCorruptedError)) throw error;
        return { invalidCollectionId: this.parseRow(row, ID_CURSOR_FROM_DOC_SCHEMA) };
      }
    });
  }

  async listDeletingIds({
    teamId,
    datasetId,
    tx
  }: Parameters<DatasetCollectionRepository['listDeletingIds']>[0]) {
    const rows = await this.model
      .find(
        { teamId: this.oid(teamId), datasetId: this.oid(datasetId), deleteTime: { $type: 'date' } },
        ID_PROJECTION,
        this.readOpts({ tx, forcePrimary: true })
      )
      .lean();
    return rows.map((row) => this.parseRow(row, ID_CURSOR_FROM_DOC_SCHEMA));
  }

  async deleteByIds({
    collectionIds,
    teamId,
    markedOnly,
    includeDeleting,
    tx
  }: Parameters<DatasetCollectionRepository['deleteByIds']>[0]): Promise<number> {
    const txOpts = { ...this.txOpts(tx), ...(includeDeleting ? { includeDeleting } : {}) };
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const oids = this.validUniqueOids(collectionIds);
    if (teamOid === null || oids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      txOpts,
      buildFilter: (idFilter) => ({
        ...(teamOid !== undefined ? { teamId: teamOid } : {}),
        ...(markedOnly ? { deleteTime: { $type: 'date' as const } } : {}),
        _id: idFilter
      })
    });
  }

  /* ============ 2. 目录树、路径、权限与所有权 ============ */

  async findParentLinkById({
    teamId,
    datasetId,
    id,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    id: string;
  } & DbReadOptions): Promise<DatasetCollectionParentLinkDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const idOid = this.tryOid(id);
    if (teamOid === null || datasetOid === null || idOid === null) {
      return null;
    }

    const row = await this.model
      .findOne(
        { _id: idOid, teamId: teamOid, datasetId: datasetOid },
        PARENT_LINK_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(row, DatasetCollectionParentLinkReadSchema);
  }

  async listIdAndTypeByParents({
    teamId,
    datasetId,
    parentIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    parentIds: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionIdTypeDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const parentOids = this.validUniqueOids(parentIds);
    if (teamOid === null || datasetOid === null || parentOids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: parentOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_TYPE_PROJECTION,
      readSchema: DatasetCollectionIdTypeReadSchema,
      readOpts,
      buildFilter: (parentFilter) => ({
        teamId: teamOid,
        datasetId: datasetOid,
        parentId: parentFilter
      })
    });
  }

  async listIdAndParentByIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionIdParentDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const oids = this.validUniqueOids(ids);
    if (teamOid === null || datasetOid === null || oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PARENT_PROJECTION,
      readSchema: DatasetCollectionIdParentReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        datasetId: datasetOid,
        _id: idFilter
      })
    });
  }

  async listFolderLinksByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<
    DatasetCollectionIdParentDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          type: DatasetCollectionTypeEnum.folder
        },
        ID_PARENT_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(rows, DatasetCollectionIdParentReadSchema);
  }

  async findPathNodeById({
    teamId,
    datasetId,
    id,
    folderOnly = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    id: string;
    folderOnly?: boolean;
  } & DbReadOptions): Promise<DatasetCollectionPathNodeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const idOid = this.tryOid(id);
    if (teamOid === null || datasetOid === null || idOid === null) {
      return null;
    }

    const row = await this.model
      .findOne(
        {
          _id: idOid,
          teamId: teamOid,
          datasetId: datasetOid,
          ...(folderOnly ? { type: DatasetCollectionTypeEnum.folder } : {})
        },
        PATH_NODE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(row, DatasetCollectionPathNodeReadSchema);
  }

  async findSubtreeNodeById<TView extends DatasetCollectionSubtreeNodeView>({
    id,
    teamId,
    view,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId?: string;
    view: TView;
  } & DbReadOptions): Promise<DatasetCollectionSubtreeNodeViewMap[TView] | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (idOid === null || teamOid === null) {
      return null;
    }

    const config = SUBTREE_VIEW_CONFIG[view];
    const projection = Object.keys(config.projection).length > 0 ? config.projection : undefined;
    const row = await this.model
      .findOne(
        {
          _id: idOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {})
        },
        projection,
        readOpts
      )
      .lean();
    return this.parseNullable(normalizeRawTrainingRunningItems(row), config.schema);
  }

  async listSubtreeNodesByParent<TView extends DatasetCollectionSubtreeNodeView>({
    teamId,
    datasetId,
    parentId,
    view,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    parentId: string;
    view: TView;
  } & DbReadOptions): Promise<DatasetCollectionSubtreeNodeViewMap[TView][]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const parentOid = this.tryOid(parentId);
    if (teamOid === null || datasetOid === null || parentOid === null) {
      return [];
    }

    const config = SUBTREE_VIEW_CONFIG[view];
    const projection = Object.keys(config.projection).length > 0 ? config.projection : undefined;
    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          parentId: parentOid
        },
        projection,
        readOpts
      )
      .lean();
    return this.parseList(rows.map(normalizeRawTrainingRunningItems), config.schema);
  }

  async findDirectChildren({
    teamId,
    datasetId,
    parentIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId?: string;
    parentIds: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionTreeNodeDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = datasetId !== undefined ? this.tryOid(datasetId) : undefined;
    const parentOids = this.validUniqueOids(parentIds);
    if (teamOid === null || datasetOid === null || parentOids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: parentOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: TREE_NODE_PROJECTION,
      readSchema: DatasetCollectionTreeNodeReadSchema,
      readOpts,
      buildFilter: (parentFilter) => ({
        teamId: teamOid,
        ...(datasetOid !== undefined ? { datasetId: datasetOid } : {}),
        parentId: parentFilter
      })
    });
  }

  async listTreeNodesByIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionTreeNodeDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const oids = this.validUniqueOids(ids);
    if (teamOid === null || datasetOid === null || oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: TREE_NODE_PROJECTION,
      readSchema: DatasetCollectionTreeNodeReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        datasetId: datasetOid,
        _id: idFilter
      })
    });
  }

  async listMoveSourceStatesByIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionMoveSourceStateDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const oids = this.validUniqueOids(ids);
    if (teamOid === null || datasetOid === null || oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: MOVE_SOURCE_STATE_PROJECTION,
      readSchema: DatasetCollectionMoveSourceStateReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        datasetId: datasetOid,
        _id: idFilter
      })
    });
  }

  async listRootInheritingForPermissionSync({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<
    DatasetCollectionRootPermissionNodeDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          parentId: null,
          inheritPermission: { $ne: false }
        },
        ROOT_PERMISSION_NODE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(rows, DatasetCollectionRootPermissionNodeReadSchema);
  }

  async listPermissionItems({
    teamId,
    datasetId,
    datasetIds,
    excludeFolder = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId?: string;
    datasetIds?: readonly string[];
    excludeFolder?: boolean;
  } & DbReadOptions): Promise<{
    items: DatasetCollectionPermissionItemDTO[];
    skippedCount: number;
  }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return { items: [], skippedCount: 0 };
    }

    const scopeFilter = this.buildEntityScopeFilter({
      singleId: datasetId,
      multiIds: datasetIds
    });
    if (scopeFilter === null) {
      return { items: [], skippedCount: 0 };
    }

    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          ...(scopeFilter !== undefined ? { datasetId: scopeFilter } : {}),
          ...(excludeFolder ? { type: { $ne: DatasetCollectionTypeEnum.folder } } : {})
        },
        PERMISSION_ITEM_PROJECTION,
        readOpts
      )
      .lean();
    const items = this.parseList(rows, DatasetCollectionPermissionItemReadSchema);
    return {
      items,
      skippedCount: rows.length - items.length
    };
  }

  async listPermissionItemsByIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionPermissionItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const oids = this.validUniqueOids(ids);
    if (teamOid === null || datasetOid === null || oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: PERMISSION_ITEM_PROJECTION,
      readSchema: DatasetCollectionPermissionItemReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        datasetId: datasetOid,
        _id: idFilter
      })
    });
  }

  async setInheritPermission({
    id,
    teamId,
    inheritPermission,
    tx
  }: { id: string; teamId: string; inheritPermission: boolean } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return;
    }

    await this.model.updateOne(
      { _id: idOid, teamId: teamOid },
      { $set: { inheritPermission } },
      txOpts
    );
  }

  async setParentAndInheritPermission({
    id,
    parentId,
    inheritPermission,
    tx
  }: {
    id: string;
    parentId: string | null;
    inheritPermission: boolean;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const parentOid = parentId !== null ? this.tryOid(parentId) : null;
    if (idOid === null || (parentId !== null && parentOid === null)) {
      return;
    }

    await this.model.updateOne(
      { _id: idOid },
      { $set: { parentId: parentOid, inheritPermission } },
      txOpts
    );
  }

  async resetInheritPermissionByDataset({
    teamId,
    datasetId,
    ids,
    onlyInheriting = false,
    tx
  }: {
    teamId: string;
    datasetId: string;
    ids?: readonly string[];
    onlyInheriting?: boolean;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return;
    }

    await this.model.updateMany(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        ...(ids ? { _id: { $in: this.validUniqueOids(ids) } } : {}),
        ...(onlyInheriting ? { inheritPermission: { $ne: false } } : {})
      },
      { $set: { inheritPermission: true } },
      txOpts
    );
  }

  async markIndependent({
    teamId,
    datasetId,
    collectionIds,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOids = this.validUniqueOids(collectionIds);
    if (teamOid === null || datasetOid === null || collectionOids.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(collectionOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      await this.model.updateMany(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          _id: buildEqOrInFilter(chunk)
        },
        { $set: { inheritPermission: false } },
        txOpts
      );
    }
  }

  async countByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return 0;
    }

    return this.model.countDocuments({ teamId: teamOid, datasetId: datasetOid }, readOpts);
  }

  async listIdsByDatasets({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOids = this.validUniqueOids(datasetIds);
    if (teamOid === null || datasetOids.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: datasetOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: DatasetCollectionIdReadSchema,
      readOpts,
      buildFilter: (datasetFilter) => ({ teamId: teamOid, datasetId: datasetFilter })
    });
    return rows.map((row) => row._id);
  }

  async listIdAndDatasetByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<DatasetCollectionIdDatasetDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const rows = await this.model.find({ teamId: teamOid }, ID_DATASET_PROJECTION, readOpts).lean();
    return this.parseList(rows, DatasetCollectionIdDatasetReadSchema);
  }

  async listIdAndDatasetByIds({
    teamId,
    collectionIds,
    includeOwner,
    onRowError,
    tx,
    useReadReplica
  }: {
    teamId: string;
    collectionIds: readonly string[];
    includeOwner?: boolean;
    onRowError?: 'strict' | 'skip';
  } & DbReadOptions): Promise<(DatasetCollectionIdDatasetDTO & { tmbId?: string })[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const oids = this.validUniqueOids(collectionIds);
    if (teamOid === null || oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: includeOwner ? { ...ID_DATASET_PROJECTION, tmbId: 1 } : ID_DATASET_PROJECTION,
      readSchema: includeOwner ? HANDOVER_OWNER_SCHEMA : DatasetCollectionIdDatasetReadSchema,
      onRowError,
      readOpts,
      buildFilter: (idFilter) => ({ teamId: teamOid, _id: idFilter })
    });
  }

  async listOwnedIdAndDatasetPage({
    teamId,
    tmbId,
    afterId,
    limit,
    onRowError,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    afterId?: string;
    limit: number;
    onRowError?: 'strict' | 'skip';
  } & DbReadOptions): Promise<{
    items: DatasetCollectionIdDatasetDTO[];
    nextCursor?: string;
  }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    const afterOid = afterId !== undefined ? this.tryOid(afterId) : undefined;
    if (teamOid === null || tmbOid === null || afterOid === null) {
      return { items: [] };
    }

    return this.findKeysetPage({
      onRowError,
      filter: {
        teamId: teamOid,
        tmbId: tmbOid,
        ...(afterOid !== undefined ? { _id: { $gt: afterOid } } : {})
      },
      projection: ID_DATASET_PROJECTION,
      sort: { _id: 1 },
      limit,
      defaultLimit: 500,
      maxLimit: 5000,
      cursorSchema: ID_CURSOR_FROM_DOC_SCHEMA,
      readSchema: DatasetCollectionIdDatasetReadSchema,
      readOpts
    });
  }

  async existsOwnedByMember({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; tmbId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return false;
    }
    const doc = await this.model
      .findOne({ teamId: teamOid, tmbId: tmbOid }, { _id: 1 }, readOpts)
      .lean();
    return doc !== null;
  }

  async transferOwnerById({
    id,
    teamId,
    fromTmbId,
    toTmbId,
    tx
  }: {
    id: string;
    teamId?: string;
    fromTmbId?: string;
    toTmbId: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const fromOid = fromTmbId !== undefined ? this.tryOid(fromTmbId) : undefined;
    const toTmbOid = this.tryOid(toTmbId);
    if (idOid === null || teamOid === null || fromOid === null || toTmbOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: idOid,
        ...(teamOid !== undefined ? { teamId: teamOid } : {}),
        ...(fromOid !== undefined ? { tmbId: fromOid } : {})
      },
      { $set: { tmbId: toTmbOid } },
      txOpts
    );
    return (res.matchedCount ?? 0) === 1;
  }

  async transferOwnerByIds({
    teamId,
    collectionIds,
    fromTmbId,
    toTmbId,
    tx
  }: {
    teamId: string;
    collectionIds: readonly string[];
    fromTmbId: string;
    toTmbId: string;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const fromTmbOid = this.tryOid(fromTmbId);
    const toTmbOid = this.tryOid(toTmbId);
    const oids = this.validUniqueOids(collectionIds);
    if (teamOid === null || fromTmbOid === null || toTmbOid === null || oids.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(oids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      await this.model.updateMany(
        {
          teamId: teamOid,
          _id: buildEqOrInFilter(chunk),
          tmbId: fromTmbOid
        },
        { $set: { tmbId: toTmbOid } },
        txOpts
      );
    }
  }

  async transferOwnerByDatasets({
    teamId,
    datasetIds,
    fromTmbId,
    toTmbId,
    tx
  }: {
    teamId: string;
    datasetIds: readonly string[];
    fromTmbId: string;
    toTmbId: string;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const fromTmbOid = this.tryOid(fromTmbId);
    const toTmbOid = this.tryOid(toTmbId);
    const datasetOids = this.validUniqueOids(datasetIds);
    if (teamOid === null || fromTmbOid === null || toTmbOid === null || datasetOids.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(datasetOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      await this.model.updateMany(
        {
          teamId: teamOid,
          datasetId: buildEqOrInFilter(chunk),
          tmbId: fromTmbOid
        },
        { $set: { tmbId: toTmbOid } },
        txOpts
      );
    }
  }

  /* ============ 3. 元数据更新、改名、层级与图片前缀 ============ */

  async updateMetadataById({
    id,
    metadata,
    name,
    nameSortKey,
    updateTime,
    tags,
    forbid,
    syncChildren,
    createTime,
    tx
  }: UpdateDatasetCollectionMetadataInput & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsedMetadata =
      metadata === undefined ? undefined : DatasetCollectionMetadataPatchSchema.parse(metadata);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return;
    }

    const filter: FilterQuery<DatasetCollectionMongoDoc> = { _id: idOid, deleteTime: null };

    const setFields: Record<string, unknown> = {};
    if (name !== undefined) {
      setFields.name = name;
      setFields.nameSortKey = nameSortKey;
    }
    if (updateTime !== undefined) {
      setFields.updateTime = PersistedDateSchema.parse(updateTime);
    }
    if (tags !== undefined) {
      setFields.tags = tags;
    }
    if (forbid !== undefined) {
      setFields.forbid = forbid;
    }
    if (syncChildren !== undefined) {
      setFields.syncChildren = syncChildren;
    }
    if (createTime !== undefined) {
      setFields.createTime = PersistedDateSchema.parse(createTime);
    }

    const metadataSet: Record<string, unknown> = {};
    const metadataUnset: string[] = [];
    for (const [key, value] of Object.entries(parsedMetadata ?? {})) {
      if (value === undefined) {
        metadataUnset.push(key);
      } else {
        Object.defineProperty(metadataSet, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true
        });
      }
    }
    const hasMetadataMutation = metadataUnset.length > 0 || Object.keys(metadataSet).length > 0;
    if (Object.keys(setFields).length === 0 && !hasMetadataMutation) {
      return;
    }

    if (!hasMetadataMutation) {
      await this.model.updateOne(filter, { $set: setFields }, txOpts);
      return;
    }

    // 聚合管道一次原子完成：缺失 metadata 保持缺失，null/数组等非对象归一为空对象，顶层删除与合并同批生效。
    const baseMetadata = {
      $cond: [
        { $eq: [{ $type: '$metadata' }, 'object'] },
        '$metadata',
        { $literal: {} }
      ]
    };
    const filteredMetadata =
      metadataUnset.length > 0
        ? {
            $arrayToObject: {
              $filter: {
                input: { $objectToArray: baseMetadata },
                as: 'entry',
                cond: { $not: [{ $in: ['$$entry.k', { $literal: metadataUnset }] }] }
              }
            }
          }
        : baseMetadata;
    const mergedMetadata =
      Object.keys(metadataSet).length > 0
        ? { $mergeObjects: [filteredMetadata, { $literal: metadataSet }] }
        : filteredMetadata;
    const metadataExpression =
      Object.keys(metadataSet).length > 0
        ? mergedMetadata
        : {
            $switch: {
              branches: [
                { case: { $eq: [{ $type: '$metadata' }, 'missing'] }, then: '$$REMOVE' },
                { case: { $eq: [{ $type: '$metadata' }, 'object'] }, then: mergedMetadata }
              ],
              default: { $literal: {} }
            }
          };

    const pipelineSet: Record<string, unknown> = { metadata: metadataExpression };
    for (const [key, value] of Object.entries(setFields)) {
      pipelineSet[key] = { $literal: value };
    }
    await this.model.updateOne(filter, [{ $set: pipelineSet }], txOpts);
  }

  async bulkRename({
    teamId,
    datasetId,
    items,
    tx
  }: {
    teamId: string;
    datasetId: string;
    items: readonly BulkRenameDatasetCollectionRepoItem[];
  } & DbWriteOptions): Promise<{ modifiedCount: number }> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null || items.length === 0) {
      return { modifiedCount: 0 };
    }

    const operations: AnyBulkWriteOperation<DatasetCollectionMongoDoc>[] = [];
    for (const item of items) {
      const colOid = this.tryOid(item.collectionId);
      if (colOid === null) continue;
      operations.push({
        updateOne: {
          filter: {
            deleteTime: null,
            _id: colOid,
            teamId: teamOid,
            datasetId: datasetOid,
            ...(item.apiFileId !== undefined ? { apiFileId: item.apiFileId } : {})
          },
          update: {
            $set: {
              name: item.name,
              nameSortKey: item.nameSortKey
            }
          }
        }
      });
    }

    if (operations.length === 0) {
      return { modifiedCount: 0 };
    }

    let modifiedCount = 0;
    for (const chunk of this.chunkBatch(operations, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const result = await this.model.bulkWrite(chunk, txOpts);
      modifiedCount += result.modifiedCount ?? 0;
    }
    return { modifiedCount };
  }

  async bulkUpdateParents({
    teamId,
    updates,
    tx
  }: {
    teamId: string;
    updates: readonly BulkUpdateDatasetCollectionParentItem[];
  } & DbWriteOptions): Promise<{
    successIds: string[];
    failedIds: string[];
    matchedCount: number;
  }> {
    const txOpts = this.txOpts(tx);
    const successIds: string[] = [];
    const failedIds: string[] = [];
    if (updates.length === 0) {
      return { successIds, failedIds, matchedCount: 0 };
    }

    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return {
        successIds,
        failedIds: updates.map((item) => item.id),
        matchedCount: 0
      };
    }

    const validEntries: Array<{
      id: string;
      op: AnyBulkWriteOperation<DatasetCollectionMongoDoc>;
    }> = [];
    for (const item of updates) {
      const idOid = this.tryOid(item.id);
      const parentOid = item.parentId !== null ? this.tryOid(item.parentId) : null;
      if (idOid === null || (item.parentId !== null && parentOid === null)) {
        failedIds.push(item.id);
        continue;
      }
      const setPayload: Record<string, unknown> = {
        parentId: parentOid,
        ...(item.apiFileParentId !== null && item.apiFileParentId !== undefined
          ? { apiFileParentId: item.apiFileParentId }
          : {})
      };
      const updateDoc: UpdateQuery<DatasetCollectionMongoDoc> =
        item.apiFileParentId === null || item.apiFileParentId === undefined
          ? { $set: setPayload, $unset: { apiFileParentId: 1 } }
          : { $set: setPayload };
      validEntries.push({
        id: item.id,
        op: {
          updateOne: {
            filter: { deleteTime: null, _id: idOid, teamId: teamOid },
            update: updateDoc
          }
        }
      });
    }

    let matchedCount = 0;
    // 活跃事务内批量写强制 ordered: true，避免并行/乱序破坏事务一致性。
    const ordered = this.isInActiveTransaction(txOpts);
    for (const chunk of this.chunkBatch(validEntries, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const result: {
        matchedCount?: number;
        mongoose?: { validationErrors?: Error[]; results?: Array<unknown | null> };
      } = await this.model.bulkWrite(
        chunk.map((entry) => entry.op),
        { ordered, ...txOpts }
      );
      matchedCount += result.matchedCount ?? 0;
      chunk.forEach((entry, index) => {
        if (result.mongoose?.results?.[index]) {
          failedIds.push(entry.id);
        } else {
          successIds.push(entry.id);
        }
      });
    }

    return { successIds, failedIds, matchedCount };
  }

  async setForbidByIds({
    teamId,
    datasetId,
    collectionIds,
    forbid,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    forbid: boolean;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const oids = this.validUniqueOids(collectionIds);
    if (teamOid === null || datasetOid === null || oids.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(oids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      await this.model.updateMany(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          _id: buildEqOrInFilter(chunk)
        },
        { $set: { forbid } },
        txOpts
      );
    }
  }

  async setSyncChildrenByIds({
    teamId,
    datasetId,
    collectionIds,
    syncChildren,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    syncChildren: boolean;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const oids = this.validUniqueOids(collectionIds);
    if (teamOid === null || datasetOid === null || oids.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(oids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      await this.model.updateMany(
        {
          _id: buildEqOrInFilter(chunk),
          teamId: teamOid,
          datasetId: datasetOid
        },
        { $set: { syncChildren } },
        txOpts
      );
    }
  }

  /** 首批使遗留 Worker 的执行权失效，保留旧账单供同义词复用。 */
  async prepareRebuildCollections({
    teamId,
    datasetId,
    ids,
    disableImageIndex,
    tx
  }: Parameters<DatasetCollectionRepository['prepareRebuildCollections']>[0]) {
    const opts = this.txOpts(tx);
    if (!ids.length) return;
    await this.model.updateMany(
      {
        teamId: this.oid(teamId),
        datasetId: this.oid(datasetId),
        _id: { $in: ids.map((id) => this.oid(id)) },
        deleteTime: null
      },
      {
        $unset: { 'training.runId': '', 'training.runningItems': '' },
        ...(disableImageIndex ? { $set: { imageIndex: false } } : {})
      },
      opts
    );
  }

  async ensureChunkImagePrefixId({
    teamId,
    datasetId,
    collectionId,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbWriteOptions): Promise<string | null> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const colOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || colOid === null) {
      return null;
    }

    const scopeFilter = { _id: colOid, teamId: teamOid, datasetId: datasetOid };
    await this.model.updateOne(
      { ...scopeFilter, chunkImagePrefixId: { $exists: false } },
      // 从 Mongo 的 _id 生成规范值，避免合法的大写 ObjectId 入参形成另一条目录。
      [{ $set: { chunkImagePrefixId: { $toString: '$_id' } } }],
      txOpts
    );

    const row = await this.model
      .findOne(scopeFilter, CHUNK_IMAGE_PREFIX_ONLY_PROJECTION, txOpts)
      .lean();
    return typeof row?.chunkImagePrefixId === 'string' && row.chunkImagePrefixId.length > 0
      ? row.chunkImagePrefixId
      : null;
  }

  async hasChunkImagePrefixId({
    teamId,
    datasetId,
    collectionId,
    chunkImagePrefixId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    chunkImagePrefixId: string;
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const colOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || colOid === null || !chunkImagePrefixId) {
      return false;
    }

    const row = await this.model
      .findOne(
        {
          _id: colOid,
          teamId: teamOid,
          datasetId: datasetOid,
          chunkImagePrefixId
        },
        ID_PROJECTION,
        readOpts
      )
      .lean();
    return row !== null;
  }

  async listParseRawTextKeysByIds({
    teamId,
    collectionIds,
    tx,
    useReadReplica
  }: { teamId: string; collectionIds: readonly string[] } & DbReadOptions): Promise<
    DatasetCollectionParseRawTextKeyDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const oids = this.validUniqueOids(collectionIds);
    if (teamOid === null || oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: PARSE_RAW_TEXT_KEY_PROJECTION,
      readSchema: DatasetCollectionParseRawTextKeyReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter,
        'training.parse.rawTextS3Key': { $exists: true }
      })
    });
  }

  /** 整库删除只需关联旧图的字段。解析失败时中止，避免把损坏的一批当成已清空。 */
  async listDatasetDeletionBatch({
    teamId,
    datasetId,
    tx
  }: Parameters<DatasetCollectionRepository['listDatasetDeletionBatch']>[0]) {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const rows = await this.model
      .find(
        { teamId: this.oid(teamId), datasetId: this.oid(datasetId) },
        { _id: 1, teamId: 1, datasetId: 1, 'metadata.relatedImgId': 1 },
        { ...readOpts, includeDeleting: true }
      )
      .limit(100)
      .lean();
    return rows.map((row) => this.parseRow(row, DatasetCollectionCleanupTargetReadSchema));
  }

  /* ============ 4. API 知识库同步 ============ */

  async listByDataset({
    teamId,
    datasetId,
    types,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    types?: readonly DatasetCollectionTypeEnum[];
  } & DbReadOptions): Promise<DatasetCollectionDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }
    if (types !== undefined && types.length === 0) {
      return [];
    }

    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          ...(types !== undefined ? { type: buildEqOrInFilter(types) } : {})
        },
        undefined,
        readOpts
      )
      .lean();
    return this.parseList(rows.map(normalizeRawTrainingRunningItems));
  }

  async listSyncPlanSnapshotsByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
  } & DbReadOptions): Promise<DatasetCollectionSyncPlanSnapshotDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid
        },
        SYNC_PLAN_SNAPSHOT_PROJECTION,
        readOpts
      )
      .lean();
    // 同步规划必须读取全量本地树关系与同步范围，遇规划字段损坏立即 Fail-Fast 中止结构写入，防止漏读后误判为 missingFiles 重复建档。
    return rows.map((row) => this.parseRow(row, DatasetCollectionSyncPlanSnapshotReadSchema));
  }

  async listSyncDeleteSnapshotsByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
  } & DbReadOptions): Promise<DatasetCollectionSyncDeleteSnapshotDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid
        },
        SYNC_DELETE_SNAPSHOT_PROJECTION,
        readOpts
      )
      .lean();
    // 同步删除前必须读取完整最小树关系，遇损坏行立即 Fail-Fast 中止删除，防止漏读子节点导致误删父目录。
    return rows.map((row) => this.parseRow(row, DatasetCollectionSyncDeleteSnapshotReadSchema));
  }

  async listApiFileIdsByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const rows = await this.model
      .find({ teamId: teamOid, datasetId: datasetOid }, API_FILE_ID_ONLY_PROJECTION, readOpts)
      .lean();
    const ids: string[] = [];
    for (const row of rows) {
      if (typeof row.apiFileId === 'string' && row.apiFileId.length > 0) {
        ids.push(row.apiFileId);
      }
    }
    return ids;
  }

  async listApiCollectionsForImport({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<
    DatasetCollectionApiImportRowDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const rows = await this.model
      .find({ teamId: teamOid, datasetId: datasetOid }, API_IMPORT_ROW_PROJECTION, readOpts)
      .lean();
    return this.parseList(rows, DatasetCollectionApiImportRowReadSchema);
  }

  async listApiCollectionsForSyncState({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<
    DatasetCollectionApiSyncStateRowDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          apiFileId: { $exists: true, $ne: null }
        },
        API_SYNC_STATE_ROW_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(rows, DatasetCollectionApiSyncStateRowReadSchema);
  }

  async listPermissionSyncTargets({
    teamId,
    datasetId,
    ids,
    parentIds,
    onlyWithApiFileId = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids?: readonly string[];
    parentIds?: readonly string[];
    onlyWithApiFileId?: boolean;
  } & DbReadOptions): Promise<DatasetCollectionPermissionSyncRowDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const baseFilter: FilterQuery<DatasetCollectionMongoDoc> = {
      teamId: teamOid,
      datasetId: datasetOid,
      ...(onlyWithApiFileId ? { apiFileId: { $exists: true, $ne: null } } : {})
    };

    const oids = ids !== undefined ? this.validUniqueOids(ids) : undefined;
    const parentOids = parentIds !== undefined ? this.validUniqueOids(parentIds) : undefined;
    if (
      (oids !== undefined && oids.length === 0) ||
      (parentOids !== undefined && parentOids.length === 0)
    ) {
      return [];
    }

    if (oids !== undefined && parentOids !== undefined) {
      const results: DatasetCollectionPermissionSyncRowDTO[] = [];
      for (const parentChunk of this.chunkBatch(parentOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
        const parentFilter = buildEqOrInFilter(parentChunk);
        const batch = await this.findManyByInChunks({
          values: oids,
          chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
          projection: PERMISSION_SYNC_ROW_PROJECTION,
          readSchema: DatasetCollectionPermissionSyncRowReadSchema,
          readOpts,
          buildFilter: (idFilter) => ({ ...baseFilter, parentId: parentFilter, _id: idFilter })
        });
        results.push(...batch);
      }
      return results;
    }

    if (oids !== undefined) {
      return this.findManyByInChunks({
        values: oids,
        chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
        projection: PERMISSION_SYNC_ROW_PROJECTION,
        readSchema: DatasetCollectionPermissionSyncRowReadSchema,
        readOpts,
        buildFilter: (idFilter) => ({ ...baseFilter, _id: idFilter })
      });
    }

    if (parentOids !== undefined) {
      return this.findManyByInChunks({
        values: parentOids,
        chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
        projection: PERMISSION_SYNC_ROW_PROJECTION,
        readSchema: DatasetCollectionPermissionSyncRowReadSchema,
        readOpts,
        buildFilter: (parentFilter) => ({ ...baseFilter, parentId: parentFilter })
      });
    }

    const rows = await this.model.find(baseFilter, PERMISSION_SYNC_ROW_PROJECTION, readOpts).lean();
    return this.parseList(rows, DatasetCollectionPermissionSyncRowReadSchema);
  }

  async listSyncChildrenFlagsByIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionSyncChildrenFlagDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const oids = this.validUniqueOids(ids);
    if (teamOid === null || datasetOid === null || oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: SYNC_CHILDREN_FLAG_PROJECTION,
      readSchema: DatasetCollectionSyncChildrenFlagReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        datasetId: datasetOid,
        _id: idFilter
      })
    });
  }

  async findIdAndParentByApiFileIdOrSource({
    teamId,
    datasetId,
    apiFileIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    apiFileIds: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionIdParentDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const uniqueApiFileIds = Array.from(new Set(apiFileIds.filter(Boolean)));
    if (teamOid === null || datasetOid === null || uniqueApiFileIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionIdParentDTO[] = [];
    const seen = new Set<string>();
    for (const chunk of this.chunkBatch(uniqueApiFileIds, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const idFilter = buildEqOrInFilter(chunk);
      const rows = await this.model
        .find(
          {
            teamId: teamOid,
            datasetId: datasetOid,
            $or: [{ apiFileId: idFilter }, { 'metadata.apiFileSourceId': idFilter }]
          },
          ID_PARENT_PROJECTION,
          readOpts
        )
        .lean();
      for (const parsed of this.parseList(rows, DatasetCollectionIdParentReadSchema)) {
        if (!seen.has(parsed._id)) {
          seen.add(parsed._id);
          results.push(parsed);
        }
      }
    }
    return results;
  }

  async findExistingIdsByApiFileIds({
    teamId,
    datasetId,
    apiFileIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    apiFileIds: readonly string[];
  } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const uniqueApiFileIds = Array.from(new Set(apiFileIds.filter(Boolean)));
    if (teamOid === null || datasetOid === null || uniqueApiFileIds.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: uniqueApiFileIds,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: DatasetCollectionIdReadSchema,
      readOpts,
      buildFilter: (apiIdFilter) => ({
        teamId: teamOid,
        datasetId: datasetOid,
        apiFileId: apiIdFilter
      })
    });
    return rows.map((row) => row._id);
  }

  async applyLegacyApiFileFolderMigrations({
    teamId,
    datasetId,
    migrations,
    tx
  }: {
    teamId: string;
    datasetId: string;
    migrations: readonly LegacyApiFileFolderMigrationRepoItem[];
  } & DbWriteOptions): Promise<{ matchedCount: number }> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null || migrations.length === 0) {
      return { matchedCount: 0 };
    }

    const operations: AnyBulkWriteOperation<DatasetCollectionMongoDoc>[] = [];
    for (const item of migrations) {
      const colOid = this.tryOid(item.collectionId);
      const oldParentOid = item.oldParentId !== null ? this.tryOid(item.oldParentId) : null;
      if (colOid === null || (item.oldParentId !== null && oldParentOid === null)) {
        continue;
      }
      operations.push({
        updateOne: {
          filter: {
            deleteTime: null,
            _id: colOid,
            teamId: teamOid,
            datasetId: datasetOid,
            type: DatasetCollectionTypeEnum.folder,
            apiFileId: item.sourceId,
            parentId: oldParentOid,
            inheritPermission: item.inheritPermission === false ? false : { $ne: false },
            'metadata.apiFileSourceId': { $exists: false }
          },
          update: {
            $set: {
              apiFileId: item.directoryId,
              'metadata.apiFileSourceId': item.sourceId,
              'metadata.apiFileLegacyDocument': true
            }
          }
        }
      });
    }

    if (operations.length === 0) {
      return { matchedCount: 0 };
    }

    let matchedCount = 0;
    for (const chunk of this.chunkBatch(operations, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const result = await this.model.bulkWrite(chunk, { ...txOpts, ordered: true });
      matchedCount += result.matchedCount ?? 0;
    }
    return { matchedCount };
  }

  async reEnableSyncFolders({
    teamId,
    datasetId,
    folderIds,
    tx
  }: {
    teamId: string;
    datasetId: string;
    folderIds: readonly string[];
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const folderOids = this.validUniqueOids(folderIds);
    if (teamOid === null || datasetOid === null || folderOids.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(folderOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      await this.model.updateMany(
        {
          _id: buildEqOrInFilter(chunk),
          teamId: teamOid,
          datasetId: datasetOid,
          type: DatasetCollectionTypeEnum.folder
        },
        { $set: { syncChildren: true } },
        txOpts
      );
    }
  }

  async reEnableAllPausedApiFolders({
    teamId,
    datasetId,
    tx
  }: { teamId: string; datasetId: string } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return;
    }

    await this.model.updateMany(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        type: DatasetCollectionTypeEnum.folder,
        apiFileId: { $exists: true, $ne: null },
        syncChildren: false
      },
      { $set: { syncChildren: true } },
      txOpts
    );
  }

  /* ============ 5. 检索、列表、归档、审计与标签 ============ */

  async findNonFolderIdsByDatasetIds({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOids = this.validUniqueOids(datasetIds);
    if (teamOid === null || datasetOids.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: datasetOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: DatasetCollectionIdReadSchema,
      readOpts,
      buildFilter: (datasetFilter) => ({
        teamId: teamOid,
        datasetId: datasetFilter,
        type: { $ne: DatasetCollectionTypeEnum.folder }
      })
    });
    return rows.map((row) => row._id);
  }

  async countNonFolderByDatasetIds({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<
    Map<string, number>
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const counts = new Map<string, number>();
    for (const id of datasetIds) {
      counts.set(id, 0);
    }

    const teamOid = this.tryOid(teamId);
    const validRawIds = datasetIds.filter((id) => isValidEntityId(id));
    if (teamOid === null || validRawIds.length === 0) {
      return counts;
    }

    // 保留调用方入参原始大小写键，同时按规范小写 ID 映射聚合结果。
    const rawKeysByCanonical = new Map<string, string[]>();
    for (const rawId of validRawIds) {
      const canonical = normalizeEntityId(rawId);
      const list = rawKeysByCanonical.get(canonical) ?? [];
      list.push(rawId);
      rawKeysByCanonical.set(canonical, list);
    }
    const uniqueOids = Array.from(rawKeysByCanonical.keys()).map((id) => this.oid(id));

    for (const chunk of this.chunkBatch(uniqueOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const rows = await this.model.aggregate<{ _id: Types.ObjectId; count: number }>(
        [
          {
            $match: {
              deleteTime: null,
              teamId: teamOid,
              datasetId: buildEqOrInFilter(chunk),
              type: { $ne: DatasetCollectionTypeEnum.folder }
            }
          },
          { $group: { _id: '$datasetId', count: { $sum: 1 } } }
        ],
        readOpts
      );
      for (const row of rows) {
        const canonical = normalizeEntityId(String(row._id));
        const rawKeys = rawKeysByCanonical.get(canonical);
        if (rawKeys !== undefined) {
          for (const key of rawKeys) {
            counts.set(key, row.count);
          }
        } else {
          counts.set(canonical, row.count);
        }
      }
    }

    return counts;
  }

  async findRecallSourcesByIds({
    ids,
    tx,
    useReadReplica = true
  }: { ids: readonly string[] } & DbReadOptions): Promise<DatasetCollectionRecallSourceDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: RECALL_SOURCE_PROJECTION,
      readSchema: DatasetCollectionRecallSourceReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({ _id: idFilter })
    });
  }

  async listForbidIdsByDatasets({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOids = this.validUniqueOids(datasetIds);
    if (teamOid === null || datasetOids.length === 0) {
      return [];
    }

    // 检索排除列表需要包含标记后尚未清空的集合，并继续走原有覆盖索引。
    const options = { ...readOpts, includeDeleting: true };
    const rows = await this.findManyByInChunks({
      values: datasetOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: DatasetCollectionIdReadSchema,
      readOpts: options,
      buildFilter: (datasetFilter) => ({
        teamId: teamOid,
        datasetId: datasetFilter,
        forbid: true
      })
    });
    return rows.map((row) => row._id);
  }

  async listIdsAndTypesByDatasetsAndIds({
    teamId,
    datasetIds,
    ids,
    tx,
    useReadReplica = true
  }: {
    teamId: string;
    datasetIds: readonly string[];
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionIdTypeDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOids = this.validUniqueOids(datasetIds);
    const oids = this.validUniqueOids(ids);
    if (teamOid === null || datasetOids.length === 0 || oids.length === 0) {
      return [];
    }

    const datasetFilter = buildEqOrInFilter(datasetOids);
    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_TYPE_PROJECTION,
      readSchema: DatasetCollectionIdTypeReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        datasetId: datasetFilter,
        _id: idFilter
      })
    });
  }

  async listIdsByDatasetsAndParents({
    teamId,
    datasetIds,
    parentIds,
    tx,
    useReadReplica = true
  }: {
    teamId: string;
    datasetIds: readonly string[];
    parentIds: readonly string[];
  } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOids = this.validUniqueOids(datasetIds);
    const parentOids = this.validUniqueOids(parentIds);
    if (teamOid === null || datasetOids.length === 0 || parentOids.length === 0) {
      return [];
    }

    const datasetFilter = buildEqOrInFilter(datasetOids);
    const rows = await this.findManyByInChunks({
      values: parentOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: DatasetCollectionIdReadSchema,
      readOpts,
      buildFilter: (parentFilter) => ({
        teamId: teamOid,
        datasetId: datasetFilter,
        parentId: parentFilter
      })
    });
    return rows.map((row) => row._id);
  }

  async listIdsByDatasetsAndCreateTime({
    teamId,
    datasetIds,
    createTimeGte,
    createTimeLte,
    tx,
    useReadReplica = true
  }: {
    teamId: string;
    datasetIds: readonly string[];
    createTimeGte?: Date;
    createTimeLte?: Date;
  } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOids = this.validUniqueOids(datasetIds);
    if (
      teamOid === null ||
      datasetOids.length === 0 ||
      (createTimeGte === undefined && createTimeLte === undefined)
    ) {
      return [];
    }

    const createTimeFilter: { $gte?: Date; $lte?: Date } = {
      ...(createTimeGte !== undefined ? { $gte: createTimeGte } : {}),
      ...(createTimeLte !== undefined ? { $lte: createTimeLte } : {})
    };
    const rows = await this.findManyByInChunks({
      values: datasetOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: DatasetCollectionIdReadSchema,
      readOpts,
      buildFilter: (datasetFilter) => ({
        teamId: teamOid,
        datasetId: datasetFilter,
        createTime: createTimeFilter
      })
    });
    return rows.map((row) => row._id);
  }

  async listTagPrefilterCandidates({
    teamId,
    datasetId,
    requiredAllTagIds,
    anyTagIds,
    andValueFilters,
    tx,
    useReadReplica = true
  }: {
    teamId: string;
    datasetId: string;
    requiredAllTagIds?: readonly string[];
    anyTagIds?: readonly string[];
    andValueFilters?: readonly DatasetCollectionTagPrefilterClause[];
  } & DbReadOptions): Promise<DatasetCollectionTagCandidateDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const buildLeaf = (
      leaf: DatasetCollectionTagLeafPrefilter
    ): FilterQuery<DatasetCollectionMongoDoc> => {
      if (leaf.kind === 'hasTag') {
        return { 'tags.tagId': leaf.tagId };
      }
      if (leaf.kind === 'arrayAll') {
        return { tags: { $elemMatch: { tagId: leaf.tagId, value: { $all: [...leaf.values] } } } };
      }
      return {
        $or: [
          {
            tags: {
              $elemMatch: {
                tagId: leaf.tagId,
                value: { [`$${leaf.op}`]: leaf.value }
              }
            }
          },
          {
            tags: {
              $elemMatch: {
                tagId: leaf.tagId,
                value: { $type: 'string' }
              }
            }
          }
        ]
      };
    };

    const filter: FilterQuery<DatasetCollectionMongoDoc> = {
      teamId: teamOid,
      datasetId: datasetOid
    };

    if (requiredAllTagIds !== undefined && requiredAllTagIds.length > 0) {
      filter['tags.tagId'] = { $all: [...requiredAllTagIds] };
    } else if (anyTagIds !== undefined && anyTagIds.length > 0) {
      filter['tags.tagId'] = { $in: [...anyTagIds] };
    }

    const valueMatches: FilterQuery<DatasetCollectionMongoDoc>[] = [];
    if (andValueFilters !== undefined) {
      for (const clause of andValueFilters) {
        if (clause.kind === 'orGroup') {
          if (clause.branches.length > 0) {
            valueMatches.push({ $or: clause.branches.map(buildLeaf) });
          }
        } else {
          valueMatches.push(buildLeaf(clause));
        }
      }
    }
    if (valueMatches.length > 0) {
      filter.$and = valueMatches;
    }

    const rows = await this.model.find(filter, TAG_CANDIDATE_PROJECTION, readOpts).lean();
    return this.parseList(rows, DatasetCollectionTagCandidateReadSchema);
  }

  async aggregateUsedTagValues({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<
    Array<{ tagId: string; values: unknown[] }>
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const grouped = await this.model.aggregate<{ _id: string; values: unknown[] }>(
      [
        {
          $match: {
            deleteTime: null,
            teamId: teamOid,
            datasetId: datasetOid
          }
        },
        { $project: { tags: 1 } },
        { $unwind: '$tags' },
        {
          $match: {
            'tags.tagId': { $exists: true, $nin: [null, ''] },
            'tags.value': { $exists: true }
          }
        },
        {
          $project: {
            tagId: { $toString: '$tags.tagId' },
            values: {
              $cond: {
                if: { $isArray: '$tags.value' },
                then: '$tags.value',
                else: ['$tags.value']
              }
            }
          }
        },
        { $unwind: '$values' },
        {
          $group: {
            _id: '$tagId',
            values: { $addToSet: '$values' }
          }
        }
      ],
      readOpts
    );

    return grouped.map((item) => ({
      tagId: String(item._id),
      values: item.values
    }));
  }

  async listPermissionCandidates({
    filter,
    tx,
    useReadReplica = true
  }: { filter: DatasetCollectionListFilter } & DbReadOptions): Promise<
    DatasetCollectionPermissionItemDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const match = this.buildListFilterMatch(filter);
    if (match === null) {
      return [];
    }

    const rows = await this.model.find(match, PERMISSION_ITEM_PROJECTION, readOpts).lean();
    return this.parseList(rows, DatasetCollectionPermissionItemReadSchema);
  }

  async listPage({
    filter,
    sortBy,
    sortOrder,
    offset,
    limit,
    tx,
    useReadReplica = true
  }: {
    filter: DatasetCollectionListFilter;
    sortBy: DatasetCollectionListSortBy;
    sortOrder: DatasetCollectionListSortOrder;
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<DatasetCollectionListItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const match = this.buildListFilterMatch(filter);
    if (match === null) {
      return [];
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_LIST_LIMIT,
      maxLimit: MAX_LIST_LIMIT
    });
    const sortDirection = sortOrder === 'desc' ? -1 : 1;

    if (sortBy === 'name') {
      const rows = await this.model
        .find(match, LIST_ITEM_PROJECTION, {
          ...readOpts,
          sort: { nameSortKey: sortDirection, _id: sortDirection },
          skip: safeOffset,
          limit: safeLimit
        })
        .lean();
      return this.parseList(rows, DatasetCollectionListItemReadSchema);
    }

    // 不加 _id 兜底键：默认 updateTime 排序依赖 (teamId,datasetId,parentId,updateTime) 索引，
    // 追加非索引字段会让 Mongo 退化为阻塞排序，分页越深代价越高。
    const rows = await this.model
      .find(match, LIST_ITEM_PROJECTION, {
        ...readOpts,
        sort: { [sortBy]: sortDirection },
        skip: safeOffset,
        limit: safeLimit
      })
      .lean();
    return this.parseList(rows, DatasetCollectionListItemReadSchema);
  }

  async countByListFilter({
    filter,
    tx,
    useReadReplica = false
  }: { filter: DatasetCollectionListFilter } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const match = this.buildListFilterMatch(filter);
    if (match === null) {
      return 0;
    }

    return this.model.countDocuments(match, readOpts);
  }

  async findArchiveItemsByIds({
    teamId,
    datasetId,
    collectionIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionArchiveItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const oids = this.validUniqueOids(collectionIds);
    if (teamOid === null || datasetOid === null || oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ARCHIVE_ITEM_PROJECTION,
      readSchema: DatasetCollectionArchiveItemReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        datasetId: datasetOid,
        _id: idFilter
      })
    });
  }

  async *iterateArchiveItemsByParentIds({
    teamId,
    datasetId,
    parentIds,
    batchSize = DEFAULT_ARCHIVE_BATCH_SIZE,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    parentIds: readonly string[];
    batchSize?: number;
  } & DbReadOptions): AsyncGenerator<DatasetCollectionArchiveItemDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const parentOids = this.validUniqueOids(parentIds);
    if (teamOid === null || datasetOid === null || parentOids.length === 0) {
      return;
    }

    const safeBatchSize = clampQueryLimit(batchSize, {
      defaultLimit: DEFAULT_ARCHIVE_BATCH_SIZE,
      maxLimit: 5000
    });

    for (const chunk of this.chunkBatch(parentOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const cursor = this.model
        .find(
          {
            teamId: teamOid,
            datasetId: datasetOid,
            parentId: buildEqOrInFilter(chunk)
          },
          ARCHIVE_ITEM_PROJECTION,
          readOpts
        )
        .lean()
        .cursor({ batchSize: safeBatchSize });
      try {
        for await (const doc of cursor) {
          const parsed = this.parseList([doc], DatasetCollectionArchiveItemReadSchema);
          if (parsed[0] !== undefined) {
            yield parsed[0];
          }
        }
      } finally {
        await cursor.close().catch(() => undefined);
      }
    }
  }

  async listAuditDisplaysByIds({
    teamId,
    ids,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    ids: readonly string[];
    datasetId?: string;
  } & DbReadOptions): Promise<DatasetCollectionAuditDisplayDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    // 严格校验 teamId：审计补查依赖 Promise.allSettled 拒绝分支保留原始快照，非法 teamId 绝不能静默返回 [] 导致误标 deleted: true。
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const teamOid = this.oid(validTeamId);
    const datasetOid = datasetId !== undefined ? this.tryOid(datasetId) : undefined;
    const oids = this.validUniqueOids(ids);
    if (datasetOid === null || oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: AUDIT_DISPLAY_PROJECTION,
      readSchema: DatasetCollectionAuditDisplayReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        ...(datasetOid !== undefined ? { datasetId: datasetOid } : {}),
        _id: idFilter
      })
    });
  }

  async listTagSnapshotsByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<
    DatasetCollectionTagSnapshotDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const oids = this.validUniqueOids(ids);
    if (teamOid === null || oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: TAG_SNAPSHOT_PROJECTION,
      readSchema: DatasetCollectionTagSnapshotReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: teamOid
      })
    });
  }

  async listByTagOptionValues({
    teamId,
    datasetId,
    tagId,
    optionValues,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    tagId: string;
    optionValues: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionTagCandidateDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null || !tagId || optionValues.length === 0) {
      return [];
    }

    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          tags: {
            $elemMatch: {
              tagId: buildTagIdMatchCondition(tagId),
              value: { $in: [...optionValues] }
            }
          }
        },
        TAG_CANDIDATE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(rows, DatasetCollectionTagCandidateReadSchema);
  }

  async pullTagsByTagIds({
    teamId,
    datasetId,
    tagIds,
    tx
  }: {
    teamId: string;
    datasetId: string;
    tagIds: readonly string[];
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const candidates = Array.from(new Set(tagIds.filter(Boolean).flatMap(buildTagIdCandidates)));
    if (teamOid === null || datasetOid === null || candidates.length === 0) {
      return;
    }

    const matchCondition = candidates.length === 1 ? candidates[0] : { $in: candidates };
    // 使用 $elemMatch 守卫确保仅匹配数组形态的 tags 字段，避免历史脏非数组字段在 $pull 时抛错。
    await this.model.updateMany(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        tags: { $elemMatch: { tagId: matchCondition } }
      },
      { $pull: { tags: { tagId: matchCondition } } },
      txOpts
    );
  }

  async setTagsById({
    id,
    teamId,
    tags,
    tx
  }: {
    id: string;
    teamId: string;
    tags: readonly DatasetCollectionStoredTag[];
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return;
    }

    await this.model.updateOne(
      { _id: idOid, teamId: teamOid },
      { $set: { tags: [...tags] } },
      txOpts
    );
  }

  async bulkSetTags({
    teamId,
    updates,
    tx
  }: {
    teamId: string;
    updates: readonly { id: string; tags: readonly DatasetCollectionStoredTag[] }[];
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || updates.length === 0) {
      return;
    }

    const operations: AnyBulkWriteOperation<DatasetCollectionMongoDoc>[] = [];
    for (const item of updates) {
      const idOid = this.tryOid(item.id);
      if (idOid === null) continue;
      operations.push({
        updateOne: {
          filter: { deleteTime: null, _id: idOid, teamId: teamOid },
          update: { $set: { tags: [...item.tags] } }
        }
      });
    }

    if (operations.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(operations, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      await this.model.bulkWrite(chunk, txOpts);
    }
  }

  /* ============ 6. 文档训练状态机与对账 ============ */

  async findTrainingStatusById({
    id,
    teamId,
    datasetId,
    includeRunning = false,
    tx,
    useReadReplica = false
  }: {
    id: string;
    teamId: string;
    datasetId: string;
    includeRunning?: boolean;
  } & DbReadOptions): Promise<DatasetCollectionTrainingStatusDTO | null> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: !useReadReplica
    });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (idOid === null || teamOid === null || datasetOid === null) {
      return null;
    }

    const row = await this.model
      .findOne(
        { _id: idOid, teamId: teamOid, datasetId: datasetOid },
        includeRunning ? TRAINING_STATUS_RUNNING_PROJECTION : TRAINING_STATUS_BASE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(
      normalizeRawTrainingRunningItems(row),
      DatasetCollectionTrainingStatusReadSchema
    );
  }

  async findTrainingAdmissionById({
    id,
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    datasetId: string;
  } & DbReadOptions): Promise<DatasetCollectionTrainingAdmissionDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (idOid === null || teamOid === null || datasetOid === null) {
      return null;
    }

    const row = await this.model
      .findOne(
        { _id: idOid, teamId: teamOid, datasetId: datasetOid },
        TRAINING_ADMISSION_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(row, DatasetCollectionTrainingAdmissionReadSchema);
  }

  async listRebuildCollections({
    teamId,
    datasetId,
    collectionId,
    inclusive,
    limit,
    tx
  }: Parameters<DatasetCollectionRepository['listRebuildCollections']>[0]) {
    const opts = this.readOpts({ tx, forcePrimary: true });
    const rows = await this.model
      .find(
        {
          teamId: this.oid(teamId),
          datasetId: this.oid(datasetId),
          deleteTime: null,
          ...(collectionId !== undefined
            ? {
                _id: inclusive ? { $gte: this.oid(collectionId) } : { $gt: this.oid(collectionId) }
              }
            : {})
        },
        TRAINING_ADMISSION_PROJECTION,
        opts
      )
      .sort({ _id: 1 })
      .limit(limit)
      .lean();
    return rows.map((row) => this.parseRow(row, DatasetCollectionTrainingAdmissionReadSchema));
  }

  async findActiveTrainingForReconcile({
    collectionId,
    tx
  }: { collectionId: string } & DbReadOptions): Promise<DatasetCollectionReconcileDTO | null> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const colOid = this.tryOid(collectionId);
    if (colOid === null) {
      return null;
    }

    const row = await this.model
      .findOne(
        { _id: colOid, 'training.status': 'active' },
        TRAINING_RECONCILE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(
      normalizeRawTrainingRunningItems(row),
      DatasetCollectionReconcileReadSchema
    );
  }

  async lockActiveTrainingForReconcile({
    collectionId,
    tx
  }: { collectionId: string } & DbWriteOptions): Promise<DatasetCollectionReconcileLockDTO | null> {
    const txOpts = this.txOpts(tx);
    const colOid = this.tryOid(collectionId);
    if (colOid === null) {
      return null;
    }

    const row = await this.model
      .findOneAndUpdate(
        { _id: colOid, 'training.status': 'active' },
        { $inc: { 'training.revision': 1 } },
        {
          ...txOpts,
          returnDocument: 'after',
          projection: TRAINING_RECONCILE_LOCK_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(
      normalizeRawTrainingRunningItems(row),
      DatasetCollectionReconcileLockReadSchema
    );
  }

  async findActiveTrainingParseState({
    collectionId,
    runId,
    tx
  }: Parameters<DatasetCollectionRepository['findActiveTrainingParseState']>[0]): ReturnType<
    DatasetCollectionRepository['findActiveTrainingParseState']
  > {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const colOid = this.tryOid(collectionId);
    if (colOid === null || !runId) {
      return null;
    }

    const row = await this.model
      .findOne(
        { _id: colOid, 'training.status': 'active', 'training.runId': runId },
        TRAINING_PARSE_STATE_PROJECTION,
        readOpts
      )
      .lean();
    if (row === null) {
      return null;
    }
    const active = row.training?.parse?.status === 'active';
    const parseRunId =
      active && typeof row.training?.parse?.parseRunId === 'string' && row.training.parse.parseRunId
        ? row.training.parse.parseRunId
        : undefined;
    const rawStagedCount = row.training?.parse?.stagedCount;
    let stagedCount: number | undefined;
    if (parseRunId !== undefined && rawStagedCount !== undefined && rawStagedCount !== null) {
      if (
        typeof rawStagedCount !== 'number' ||
        !Number.isInteger(rawStagedCount) ||
        rawStagedCount < 0
      ) {
        throw new Error(
          `Corrupted training.parse.stagedCount on collection ${collectionId}: ${String(rawStagedCount)}`
        );
      }
      stagedCount = rawStagedCount;
    }
    const rawNextPromoteSeq = row.training?.parse?.nextPromoteSeq;
    let nextPromoteSeq: number | undefined;
    if (parseRunId !== undefined && rawNextPromoteSeq !== undefined && rawNextPromoteSeq !== null) {
      if (
        typeof rawNextPromoteSeq !== 'number' ||
        !Number.isInteger(rawNextPromoteSeq) ||
        rawNextPromoteSeq < 0
      ) {
        throw new Error(
          `Corrupted training.parse.nextPromoteSeq on collection ${collectionId}: ${String(rawNextPromoteSeq)}`
        );
      }
      nextPromoteSeq = rawNextPromoteSeq;
    }
    const rawTextS3Key =
      active &&
      typeof row.training?.parse?.rawTextS3Key === 'string' &&
      row.training.parse.rawTextS3Key
        ? row.training.parse.rawTextS3Key
        : undefined;
    const pendingName =
      active && typeof row.training?.parse?.pendingName === 'string'
        ? row.training.parse.pendingName
        : undefined;
    const clearBeforePromote =
      active && row.training?.parse?.clearBeforePromote === true ? true : undefined;
    const pendingHashRawText =
      parseRunId !== undefined && typeof row.training?.parse?.pendingHashRawText === 'string'
        ? row.training.parse.pendingHashRawText
        : undefined;
    return {
      active,
      ...(parseRunId !== undefined ? { parseRunId } : {}),
      ...(stagedCount !== undefined ? { stagedCount } : {}),
      ...(nextPromoteSeq !== undefined ? { nextPromoteSeq } : {}),
      ...(pendingHashRawText !== undefined ? { pendingHashRawText } : {}),
      ...(rawTextS3Key !== undefined ? { rawTextS3Key } : {}),
      ...(pendingName !== undefined ? { pendingName } : {}),
      ...(clearBeforePromote !== undefined ? { clearBeforePromote } : {})
    };
  }

  async claimTrainingRun({
    collectionId,
    runId,
    tx
  }: {
    collectionId: string;
    runId: string;
  } & DbWriteOptions): Promise<DatasetCollectionDTO | null> {
    const txOpts = this.txOpts(tx);
    const colOid = this.tryOid(collectionId);
    if (colOid === null || !runId) {
      return null;
    }

    const row = await this.model
      .findOneAndUpdate(
        { _id: colOid, 'training.status': 'active' },
        {
          $set: { 'training.runId': runId },
          $unset: { 'training.runningItems': '' },
          $inc: { 'training.revision': 1 }
        },
        { ...txOpts, returnDocument: 'after' }
      )
      .lean();
    return this.parseNullable(normalizeRawTrainingRunningItems(row));
  }

  async lockTrainingRun({
    collectionId,
    runId,
    teamId,
    datasetId,
    usageId,
    tx
  }: {
    collectionId: string;
    runId: string;
    teamId?: string;
    datasetId?: string;
    usageId?: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const colOid = this.tryOid(collectionId);
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const datasetOid = datasetId !== undefined ? this.tryOid(datasetId) : undefined;
    if (colOid === null || teamOid === null || datasetOid === null || !runId) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: colOid,
        'training.status': 'active',
        'training.runId': runId,
        ...(teamOid !== undefined ? { teamId: teamOid } : {}),
        ...(datasetOid !== undefined ? { datasetId: datasetOid } : {}),
        ...(usageId !== undefined ? { 'training.usageId': usageId } : {})
      },
      { $inc: { 'training.revision': 1 } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async existsOwnedTrainingRun({
    collectionId,
    runId,
    teamId,
    datasetId,
    usageId,
    tx
  }: {
    collectionId: string;
    runId: string;
    teamId?: string;
    datasetId?: string;
    usageId?: string;
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const colOid = this.tryOid(collectionId);
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const datasetOid = datasetId !== undefined ? this.tryOid(datasetId) : undefined;
    if (colOid === null || teamOid === null || datasetOid === null || !runId) {
      return false;
    }

    const row = await this.model
      .findOne(
        {
          _id: colOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {}),
          ...(datasetOid !== undefined ? { datasetId: datasetOid } : {}),
          'training.status': 'active',
          'training.runId': runId,
          ...(usageId !== undefined ? { 'training.usageId': usageId } : {})
        },
        ID_PROJECTION,
        readOpts
      )
      .lean();
    return row !== null;
  }

  async markTrainingItemRunning({
    collectionId,
    runId,
    itemId,
    stage,
    tx
  }: {
    collectionId: string;
    runId: string;
    itemId: string;
    stage: TrainingModeEnum;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const colOid = this.tryOid(collectionId);
    if (colOid === null || !runId || !itemId) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: colOid, 'training.status': 'active', 'training.runId': runId },
      { $set: { [`training.runningItems.${itemId}`]: stage } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async clearTrainingProgress({
    collectionId,
    runId,
    itemId,
    tx
  }: {
    collectionId: string;
    runId: string;
    itemId?: string;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const colOid = this.tryOid(collectionId);
    if (colOid === null || !runId) {
      return;
    }

    const unset =
      itemId === undefined
        ? { 'training.runId': '', 'training.runningItems': '' }
        : { [`training.runningItems.${itemId}`]: '' };
    await this.model.updateOne(
      { _id: colOid, 'training.status': 'active', 'training.runId': runId },
      { $unset: unset },
      txOpts
    );
  }

  async failTrainingParse({
    collectionId,
    runId,
    errorMsg,
    expectedParseRunId,
    tx
  }: {
    collectionId: string;
    runId: string;
    errorMsg: string;
    expectedParseRunId?: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const colOid = this.tryOid(collectionId);
    if (colOid === null || !runId) {
      return false;
    }

    // 未传入 expectedParseRunId 时仅允许未提交批次（无 parseRunId）标错，防止提交前异常误改已提交批次；
    // 传入 expectedParseRunId 时按精确 parseRunId 落到 error 终态并保留 parseRunId，用于终止确定性完整性失败的无限重投。
    const res = await this.model.updateOne(
      {
        _id: colOid,
        'training.status': 'active',
        'training.runId': runId,
        'training.parse.status': 'active',
        'training.parse.parseRunId':
          expectedParseRunId !== undefined ? expectedParseRunId : { $exists: false }
      },
      {
        $set: {
          'training.parse.status': 'error',
          'training.parse.errorMsg': errorMsg
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  private buildParseCollectionUpdateFields(
    update?: (
      | { name?: undefined; nameSortKey?: undefined }
      | { name: string; nameSortKey: string }
    ) & {
      rawTextLength?: number;
      hashRawText?: string;
      updateTime?: Date;
    }
  ): Record<string, unknown> {
    const setFields: Record<string, unknown> = {};
    if (update !== undefined) {
      if (update.name !== undefined) {
        setFields.name = update.name;
        setFields.nameSortKey = update.nameSortKey;
      }
      if (update.rawTextLength !== undefined) {
        setFields.rawTextLength = update.rawTextLength;
      }
      if (update.hashRawText !== undefined) {
        setFields.hashRawText = update.hashRawText;
      }
      if (update.updateTime !== undefined) {
        setFields.updateTime = PersistedDateSchema.parse(update.updateTime);
      }
    }
    return setFields;
  }

  async commitTrainingParseStaging({
    collectionId,
    runId,
    parseRunId,
    stagedCount,
    retrainSettings,
    update,
    tx
  }: Parameters<DatasetCollectionRepository['commitTrainingParseStaging']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const colOid = this.tryOid(collectionId);
    if (
      colOid === null ||
      !runId ||
      !parseRunId ||
      !Number.isInteger(stagedCount) ||
      stagedCount < 0
    ) {
      return false;
    }

    // hashRawText 仅代表正式表已完整落地的版本，提交暂存时先寄存于 training.parse.pendingHashRawText，
    // 直到末页转正或空批清旧完结时才原子发布到集合顶层，避免清旧前失败/取消污染判重基准。
    // 重训配置与整批暂存一起生效，切换模式时清掉已不适用的旧参数（如 QA 提示词）。
    const settings = retrainSettings && DatasetRetrainSettingsSchema.parse(retrainSettings);
    const unsetSettings = settings
      ? Object.fromEntries(
          ChunkSettingsSchema.keyof()
            .options.filter((key) => settings[key] === undefined)
            .map((key) => [key, ''])
        )
      : {};
    const { hashRawText: pendingHashRawText, ...nonHashUpdate } = update ?? {};
    const setFields: Record<string, unknown> = {
      ...settings,
      ...this.buildParseCollectionUpdateFields(nonHashUpdate),
      'training.parse.parseRunId': parseRunId,
      'training.parse.stagedCount': stagedCount,
      'training.parse.nextPromoteSeq': 0,
      ...(pendingHashRawText !== undefined
        ? { 'training.parse.pendingHashRawText': pendingHashRawText }
        : {})
    };

    const res = await this.model.updateOne(
      {
        _id: colOid,
        'training.status': 'active',
        'training.runId': runId,
        'training.parse.status': 'active',
        'training.parse.parseRunId': { $exists: false },
        // 空分块批次仅允许同步原地更新（clearBeforePromote=true）进入 clearing 清空旧分块后再完结。
        ...(stagedCount === 0 ? { 'training.parse.clearBeforePromote': true } : {})
      },
      {
        $set: setFields,
        $unset: {
          ...unsetSettings,
          'training.parse.retrainSettings': '',
          'training.parse.rawTextS3Key': '',
          'training.parse.pendingName': ''
        },
        $inc: { 'training.revision': 1 }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async markTrainingParseFormalMutated({
    collectionId,
    runId,
    parseRunId,
    tx
  }: {
    collectionId: string;
    runId: string;
    parseRunId: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const colOid = this.tryOid(collectionId);
    if (colOid === null || !runId || !parseRunId) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: colOid,
        'training.status': 'active',
        'training.runId': runId,
        'training.parse.status': 'active',
        'training.parse.parseRunId': parseRunId
      },
      {
        $set: { parseIncomplete: true },
        $unset: { hashRawText: '' }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async finishTrainingParseClearing({
    collectionId,
    runId,
    parseRunId,
    completeParse = false,
    hashRawText,
    tx
  }: {
    collectionId: string;
    runId: string;
    parseRunId: string;
    completeParse?: boolean;
    hashRawText?: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const colOid = this.tryOid(collectionId);
    if (colOid === null || !runId || !parseRunId) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: colOid,
        'training.status': 'active',
        'training.runId': runId,
        'training.parse.status': 'active',
        'training.parse.parseRunId': parseRunId,
        'training.parse.clearBeforePromote': true
      },
      completeParse
        ? {
            ...(hashRawText !== undefined ? { $set: { hashRawText } } : {}),
            $unset: { 'training.parse': '', parseIncomplete: '' },
            $inc: { 'training.revision': 1 }
          }
        : {
            $set: { parseIncomplete: true },
            $unset: { 'training.parse.clearBeforePromote': '', hashRawText: '' },
            $inc: { 'training.revision': 1 }
          },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async advanceTrainingParsePromotion({
    collectionId,
    runId,
    parseRunId,
    expectedNextSeq,
    nextSeq,
    tx
  }: {
    collectionId: string;
    runId: string;
    parseRunId: string;
    expectedNextSeq: number;
    nextSeq: number;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const colOid = this.tryOid(collectionId);
    if (
      colOid === null ||
      !runId ||
      !parseRunId ||
      !Number.isInteger(expectedNextSeq) ||
      expectedNextSeq < 0 ||
      !Number.isInteger(nextSeq) ||
      nextSeq <= expectedNextSeq
    ) {
      return false;
    }

    const filter: FilterQuery<DatasetCollectionMongoDoc> = {
      _id: colOid,
      'training.status': 'active',
      'training.runId': runId,
      'training.parse.status': 'active',
      'training.parse.parseRunId': parseRunId,
      'training.parse.clearBeforePromote': { $ne: true },
      ...(expectedNextSeq === 0
        ? {
            $or: [
              { 'training.parse.nextPromoteSeq': 0 },
              { 'training.parse.nextPromoteSeq': { $exists: false } }
            ]
          }
        : { 'training.parse.nextPromoteSeq': expectedNextSeq })
    };

    const res = await this.model.updateOne(
      filter,
      {
        $set: { 'training.parse.nextPromoteSeq': nextSeq, parseIncomplete: true },
        $unset: { hashRawText: '' }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async isTrainingParseRunProtected({
    collectionId,
    parseRunId,
    trainingRunId,
    tx
  }: {
    collectionId: string;
    parseRunId: string;
    trainingRunId?: string;
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const colOid = this.tryOid(collectionId);
    if (colOid === null || !parseRunId) {
      return false;
    }

    // 两类暂存批次受保护：1) 活跃态（active）的已提交 parseRunId；2) 仍被当前活跃执行权持有的在途写入（防超长任务被孤儿巡检误删）。
    // 已落入 error 终态的已提交批次不再受保护，便于异步与孤儿巡检回收残留暂存行。
    const orConditions: FilterQuery<DatasetCollectionMongoDoc>[] = [
      { 'training.parse.status': 'active', 'training.parse.parseRunId': parseRunId }
    ];
    if (trainingRunId) {
      orConditions.push({
        'training.status': 'active',
        'training.runId': trainingRunId,
        'training.parse.status': 'active',
        'training.parse.parseRunId': { $exists: false }
      });
    }

    const row = await this.model
      .findOne(
        {
          _id: colOid,
          $or: orConditions
        },
        ID_PROJECTION,
        readOpts
      )
      .lean();
    return row !== null;
  }

  async completeTrainingParse({
    collectionId,
    runId,
    expectedParseRunId,
    update,
    tx
  }: {
    collectionId: string;
    runId: string;
    expectedParseRunId?: string;
    update?: (
      | { name?: undefined; nameSortKey?: undefined }
      | { name: string; nameSortKey: string }
    ) & {
      rawTextLength?: number;
      hashRawText?: string;
      updateTime?: Date;
    };
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const colOid = this.tryOid(collectionId);
    if (colOid === null || !runId) {
      return false;
    }

    const setFields = this.buildParseCollectionUpdateFields(update);

    const res = await this.model.updateOne(
      {
        _id: colOid,
        'training.status': 'active',
        'training.runId': runId,
        'training.parse.status': 'active',
        'training.parse.parseRunId':
          expectedParseRunId !== undefined ? expectedParseRunId : { $exists: false },
        ...(expectedParseRunId !== undefined
          ? { 'training.parse.clearBeforePromote': { $ne: true } }
          : {})
      },
      {
        ...(Object.keys(setFields).length > 0 ? { $set: setFields } : {}),
        $unset: { 'training.parse': '', parseIncomplete: '' }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async existsTrainingParseInDataset({
    teamId,
    datasetId,
    activeOnly = false,
    tx
  }: {
    teamId: string;
    datasetId: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return false;
    }

    const filter: FilterQuery<DatasetCollectionMongoDoc> = activeOnly
      ? {
          teamId: teamOid,
          datasetId: datasetOid,
          'training.status': 'active',
          'training.parse.status': 'active'
        }
      : {
          teamId: teamOid,
          datasetId: datasetOid,
          'training.parse': { $exists: true }
        };
    const row = await this.model.findOne(filter, ID_PROJECTION, readOpts).lean();
    return row !== null;
  }

  async findTrainingParseTaskById({
    id,
    scope,
    tx,
    useReadReplica
  }: {
    id: string;
    scope?: { teamId: string; datasetId: string; collectionId: string };
  } & DbReadOptions): Promise<DatasetCollectionParseTaskDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }
    if (scope !== undefined && scope.collectionId.toLowerCase() !== id.toLowerCase()) {
      return null;
    }
    const teamOid = scope !== undefined ? this.tryOid(scope.teamId) : undefined;
    const datasetOid = scope !== undefined ? this.tryOid(scope.datasetId) : undefined;
    if (teamOid === null || datasetOid === null) {
      return null;
    }

    const row = await this.model
      .findOne(
        {
          _id: idOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {}),
          ...(datasetOid !== undefined ? { datasetId: datasetOid } : {}),
          'training.parse': { $exists: true }
        },
        TRAINING_PARSE_TASK_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(row, DatasetCollectionParseTaskReadSchema);
  }

  async listActiveTrainingIdsByDataset({
    teamId,
    datasetId,
    tx
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const query = this.model.distinct('_id', {
      teamId: teamOid,
      datasetId: datasetOid,
      'training.status': 'active'
    });
    if (readOpts.session !== undefined) {
      query.session(readOpts.session);
    } else if (readOpts.readPreference !== undefined) {
      query.read(readOpts.readPreference);
    }
    const ids = await query;
    return ids.map((value) => normalizeEntityId(String(value)));
  }

  async *iterateActiveTrainingIds({
    teamId,
    datasetId,
    collectionIds,
    tx
  }: {
    teamId?: string;
    datasetId?: string;
    collectionIds?: readonly string[];
  } & DbReadOptions = {}): AsyncGenerator<string> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const datasetOid = datasetId !== undefined ? this.tryOid(datasetId) : undefined;
    if (teamOid === null || datasetOid === null) {
      return;
    }

    const baseFilter: FilterQuery<DatasetCollectionMongoDoc> = {
      ...(teamOid !== undefined ? { teamId: teamOid } : {}),
      ...(datasetOid !== undefined ? { datasetId: datasetOid } : {}),
      'training.status': 'active'
    };

    if (collectionIds !== undefined) {
      const oids = this.validUniqueOids(collectionIds);
      if (oids.length === 0) return;

      for (const chunk of this.chunkBatch(oids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
        const cursor = this.model
          .find({ ...baseFilter, _id: buildEqOrInFilter(chunk) }, ID_PROJECTION, readOpts)
          .lean()
          .cursor();
        try {
          for await (const doc of cursor) {
            const parsed = EntityIdSchema.safeParse(doc._id);
            if (parsed.success) {
              yield parsed.data;
            }
          }
        } finally {
          await cursor.close().catch(() => undefined);
        }
      }
      return;
    }

    const cursor = this.model.find(baseFilter, ID_PROJECTION, readOpts).lean().cursor();
    try {
      for await (const doc of cursor) {
        const parsed = EntityIdSchema.safeParse(doc._id);
        if (parsed.success) {
          yield parsed.data;
        }
      }
    } finally {
      await cursor.close().catch(() => undefined);
    }
  }

  async bumpOrInitializeTraining({
    teamId,
    datasetId,
    collectionId,
    mode,
    tx
  }: Parameters<DatasetCollectionRepository['bumpOrInitializeTraining']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const colOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || colOid === null) {
      return false;
    }

    const baseFilter = { deleteTime: null, _id: colOid, teamId: teamOid, datasetId: datasetOid };
    const buildActiveParseState = (parsePayload?: DatasetCollectionParsePayload) => ({
      status: 'active' as const,
      ...(parsePayload?.rawTextS3Key ? { rawTextS3Key: parsePayload.rawTextS3Key } : {}),
      ...(parsePayload?.pendingName !== undefined ? { pendingName: parsePayload.pendingName } : {}),
      ...(parsePayload?.clearBeforePromote ? { clearBeforePromote: true } : {}),
      ...(parsePayload?.retrainSettings
        ? { retrainSettings: DatasetRetrainSettingsSchema.parse(parsePayload.retrainSettings) }
        : {})
    });

    if (mode.kind === 'bump') {
      const resumeUpdate = mode.resume ? buildTrainingResumeUpdate() : undefined;
      const setPayload: Record<string, unknown> = {
        ...(resumeUpdate?.$set ?? {}),
        ...(mode.activateParse
          ? { 'training.parse': buildActiveParseState(mode.parsePayload) }
          : {})
      };
      // 重新激活解析（如 syncCollection）禁止覆盖已提交 parseRunId 的清旧/转正批次，并撤销旧在途执行权；
      // 普通追加（pushData/insertImages）在集合处于同步原地替换整个待清空窗口（clearBeforePromote=true，含排队、暂存、失败待重试与清旧）
      // 均须被原子拦截，直到同步取消或清旧完成，防止已确认的新增分块随后被清旧吞掉。
      const unsetPayload: Record<string, string> = {
        ...(resumeUpdate?.$unset ?? {}),
        ...(mode.activateParse ? { 'training.runId': '', 'training.runningItems': '' } : {})
      };
      const filter: FilterQuery<DatasetCollectionMongoDoc> = {
        ...baseFilter,
        ...(mode.activateParse
          ? {
              $or: [
                { 'training.parse.parseRunId': { $exists: false } },
                { 'training.parse.status': 'error' }
              ]
            }
          : { 'training.parse.clearBeforePromote': { $ne: true } })
      };
      const res = await this.model.updateOne(
        filter,
        {
          $inc: { 'training.revision': 1 },
          ...(Object.keys(unsetPayload).length > 0 ? { $unset: unsetPayload } : {}),
          ...(Object.keys(setPayload).length > 0 ? { $set: setPayload } : {})
        },
        txOpts
      );
      return res.matchedCount > 0;
    }

    const validUsageId = EntityIdStringSchema.parse(mode.usageId);
    const parseState = mode.activateParse ? buildActiveParseState(mode.parsePayload) : undefined;
    const res = await this.model.updateOne(
      baseFilter,
      {
        $set: {
          training: {
            status: 'active',
            usageId: validUsageId,
            revision: 1,
            ...(parseState ? { parse: parseState } : {})
          }
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async lockForChunkWrite({
    teamId,
    datasetId,
    collectionId,
    tx
  }: Parameters<DatasetCollectionRepository['lockForChunkWrite']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const colOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || colOid === null) {
      return false;
    }

    // 无论集合是否已有 training 子文档，都在集合文档上原子获取写锁并拦截整个待清空同步窗口（clearBeforePromote=true）；
    // 至少推进 1ms updateTime 确保 WiredTiger 持有真实文档写锁，与并发 syncCollection 严格串行。
    const now = new Date();
    const bumpedNow = new Date(now.getTime() + 1);
    const res = await this.model.updateOne(
      {
        _id: colOid,
        teamId: teamOid,
        datasetId: datasetOid,
        'training.parse.clearBeforePromote': { $ne: true }
      },
      [
        {
          $set: {
            updateTime: {
              $cond: [{ $eq: ['$updateTime', now] }, bumpedNow, now]
            }
          }
        }
      ],
      txOpts
    );
    return res.matchedCount > 0;
  }

  async bulkUpdateTrainingForRebuild({
    teamId,
    datasetId,
    operations,
    tx
  }: {
    teamId: string;
    datasetId: string;
    operations: readonly DatasetCollectionRebuildTrainingOp[];
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null || operations.length === 0) {
      return;
    }

    const bulkOps: AnyBulkWriteOperation<DatasetCollectionMongoDoc>[] = [];
    for (const op of operations) {
      const colOid = this.tryOid(op.collectionId);
      if (colOid === null) continue;
      const filter = { deleteTime: null, _id: colOid, teamId: teamOid, datasetId: datasetOid };
      if (op.kind === 'bump') {
        bulkOps.push({
          updateOne: {
            filter,
            update: op.resumePaused
              ? buildTrainingResumeUpdate()
              : { $inc: { 'training.revision': 1 } }
          }
        });
      } else {
        const validUsageId = EntityIdStringSchema.parse(op.usageId);
        bulkOps.push({
          updateOne: {
            filter,
            update: {
              $set: {
                training: {
                  status: 'active',
                  revision: op.nextRevision,
                  usageId: validUsageId
                }
              }
            }
          }
        });
      }
    }

    if (bulkOps.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(bulkOps, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      await this.model.bulkWrite(chunk, { ...txOpts, ordered: true });
    }
  }

  async touchTrainingRound({
    teamId,
    datasetId,
    collectionId,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const colOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || colOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: colOid, teamId: teamOid, datasetId: datasetOid, training: { $exists: true } },
      { $inc: { 'training.revision': 1 } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async unsetTrainingIfNoParse({
    teamId,
    datasetId,
    collectionId,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const colOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || colOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: colOid,
        teamId: teamOid,
        datasetId: datasetOid,
        'training.parse': { $exists: false }
      },
      { $unset: { training: '' } },
      txOpts
    );
    return res.modifiedCount > 0;
  }

  async revokeActiveTrainingByDatasets({
    teamId,
    datasetIds,
    tx
  }: { teamId: string; datasetIds?: readonly string[] } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return;
    }

    const update: UpdateQuery<DatasetCollectionMongoDoc> = {
      $unset: { 'training.runId': '', 'training.runningItems': '' },
      $inc: { 'training.revision': 1 }
    };

    if (datasetIds !== undefined) {
      const datasetOids = this.validUniqueOids(datasetIds);
      if (datasetOids.length === 0) return;
      for (const chunk of this.chunkBatch(datasetOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
        await this.model.updateMany(
          {
            teamId: teamOid,
            datasetId: buildEqOrInFilter(chunk),
            'training.status': 'active'
          },
          update,
          txOpts
        );
      }
      return;
    }

    await this.model.updateMany({ teamId: teamOid, 'training.status': 'active' }, update, txOpts);
  }

  async pauseOwnedTrainingRun({
    teamId,
    collectionId,
    runId,
    status,
    pausedAt,
    tx
  }: {
    teamId: string;
    collectionId: string;
    runId: string;
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const colOid = this.tryOid(collectionId);
    if (teamOid === null || colOid === null || !runId) {
      return false;
    }

    const validStatus = DatasetCollectionTrainingPausedStatusWriteSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);
    const res = await this.model.updateOne(
      {
        _id: colOid,
        teamId: teamOid,
        'training.status': 'active',
        'training.runId': runId
      },
      buildTrainingPauseUpdate({ status: validStatus, pausedAt: validPausedAt }),
      txOpts
    );
    return res.matchedCount > 0;
  }

  async pauseTeamActiveParseTrainingRuns({
    teamId,
    status,
    pausedAt,
    tx
  }: {
    teamId: string;
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    const validStatus = DatasetCollectionTrainingPausedStatusWriteSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);
    // 已进入暂存搬运转正的文档（含 parseRunId）无 AI 或向量写入开销，不随团队配额暂停而滞留半生效状态。
    const res = await this.model.updateMany(
      {
        teamId: teamOid,
        'training.status': 'active',
        'training.parse.status': 'active',
        'training.parse.parseRunId': { $exists: false }
      },
      buildTrainingPauseUpdate({ status: validStatus, pausedAt: validPausedAt }),
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async listActiveTeamTrainingPage({
    teamId,
    afterId,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    afterId?: string;
    limit: number;
  } & DbReadOptions): Promise<{
    items: Array<{ collectionId: string; datasetId: string }>;
    nextCursor?: string;
  }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const afterOid = afterId !== undefined ? this.tryOid(afterId) : undefined;
    if (teamOid === null || afterOid === null) {
      return { items: [] };
    }

    const { items, nextCursor } = await this.findKeysetPage({
      filter: {
        teamId: teamOid,
        'training.status': 'active',
        'training.parse.parseRunId': { $exists: false },
        ...(afterOid !== undefined ? { _id: { $gt: afterOid } } : {})
      },
      projection: ID_DATASET_PROJECTION,
      sort: { _id: 1 },
      limit,
      defaultLimit: 1000,
      maxLimit: 5000,
      cursorSchema: ID_CURSOR_FROM_DOC_SCHEMA,
      readSchema: DatasetCollectionIdDatasetReadSchema,
      readOpts
    });
    return {
      items: items.map((row) => ({
        collectionId: row._id,
        datasetId: row.datasetId
      })),
      ...(nextCursor !== undefined ? { nextCursor } : {})
    };
  }

  async pauseTeamTrainingCollections({
    teamId,
    collectionIds,
    status,
    pausedAt,
    tx
  }: {
    teamId: string;
    collectionIds: readonly string[];
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const oids = this.validUniqueOids(collectionIds);
    if (teamOid === null || oids.length === 0) {
      return 0;
    }

    const validStatus = DatasetCollectionTrainingPausedStatusWriteSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);
    const update = buildTrainingPauseUpdate({ status: validStatus, pausedAt: validPausedAt });
    let modifiedCount = 0;
    for (const chunk of this.chunkBatch(oids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const res = await this.model.updateMany(
        {
          teamId: teamOid,
          _id: buildEqOrInFilter(chunk),
          'training.status': 'active',
          'training.parse.parseRunId': { $exists: false }
        },
        update,
        txOpts
      );
      modifiedCount += res.modifiedCount ?? 0;
    }
    return modifiedCount;
  }

  async distinctPausedTrainingStatuses({
    teamId,
    datasetId,
    collectionId,
    collectionIds,
    statuses,
    tx
  }: {
    teamId: string;
    datasetId?: string;
    collectionId?: string;
    collectionIds?: readonly string[];
    statuses: readonly DatasetCollectionTrainingPausedStatus[];
  } & DbReadOptions): Promise<DatasetCollectionTrainingPausedStatus[]> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    if (statuses.length === 0) {
      return [];
    }
    const baseFilter = this.buildPausedScopeFilter({
      teamId,
      datasetId,
      collectionId,
      collectionIds
    });
    if (baseFilter === null) {
      return [];
    }

    const query = this.model.distinct('training.status', {
      ...baseFilter,
      'training.status': { $in: [...statuses] }
    });
    if (readOpts.session !== undefined) {
      query.session(readOpts.session);
    } else if (readOpts.readPreference !== undefined) {
      query.read(readOpts.readPreference);
    }
    const rawValues = await query;
    const valid: DatasetCollectionTrainingPausedStatus[] = [];
    for (const value of rawValues) {
      const parsed = DatasetCollectionTrainingPausedStatusWriteSchema.safeParse(value);
      if (parsed.success) {
        valid.push(parsed.data);
      }
    }
    return valid;
  }

  async *iteratePausedTrainingForResume({
    teamId,
    datasetId,
    collectionId,
    collectionIds,
    statuses,
    tx
  }: {
    teamId: string;
    datasetId?: string;
    collectionId?: string;
    collectionIds?: readonly string[];
    statuses: readonly DatasetCollectionTrainingPausedStatus[];
  } & DbReadOptions): AsyncGenerator<DatasetCollectionPausedTrainingItemDTO> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    if (statuses.length === 0) {
      return;
    }
    const baseFilter = this.buildPausedScopeFilter({
      teamId,
      datasetId,
      collectionId,
      collectionIds
    });
    if (baseFilter === null) {
      return;
    }

    const cursor = this.model
      .find(
        {
          ...baseFilter,
          'training.status': { $in: [...statuses] }
        },
        PAUSED_TRAINING_ITEM_PROJECTION,
        readOpts
      )
      .lean()
      .cursor();
    try {
      for await (const doc of cursor) {
        const parsed = this.parseList([doc], DatasetCollectionPausedTrainingItemReadSchema);
        if (parsed[0] !== undefined) {
          yield parsed[0];
        }
      }
    } finally {
      await cursor.close().catch(() => undefined);
    }
  }

  async resumePausedTrainingCas({
    teamId,
    datasetId,
    collectionId,
    collectionIds,
    id,
    expectedStatus,
    expectedPausedAt,
    tx
  }: {
    teamId: string;
    datasetId?: string;
    collectionId?: string;
    collectionIds?: readonly string[];
    id: string;
    expectedStatus?: DatasetCollectionTrainingPausedStatus;
    expectedPausedAt?: Date;
  } & DbWriteOptions): Promise<{ parseActive: boolean } | null> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }
    // 显式校验目标 id 落在 collectionId/collectionIds 交集作用域内，避免 _id: idOid 覆盖 baseFilter._id 导致越权恢复。
    const idScope = resolveEntityIdScope({
      singleId: collectionId,
      multiIds: collectionIds
    });
    if (idScope === null) {
      return null;
    }
    if (idScope !== undefined && !idScope.includes(idOid.toHexString())) {
      return null;
    }
    const baseFilter = this.buildPausedScopeFilter({
      teamId,
      datasetId
    });
    if (baseFilter === null) {
      return null;
    }

    const row = await this.model
      .findOneAndUpdate(
        {
          ...baseFilter,
          _id: idOid,
          'training.status': expectedStatus ?? null,
          'training.pausedAt': expectedPausedAt ?? null
        },
        buildTrainingResumeUpdate(),
        {
          ...txOpts,
          returnDocument: 'after',
          projection: TRAINING_PARSE_STATUS_ONLY_PROJECTION
        }
      )
      .lean();
    if (row === null) {
      return null;
    }
    return {
      parseActive: row.training?.parse?.status === 'active'
    };
  }

  async distinctTeamIdsWithPausedTraining({
    statuses,
    tx
  }: { statuses: readonly DatasetCollectionTrainingPausedStatus[] } & DbReadOptions): Promise<
    string[]
  > {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    if (statuses.length === 0) {
      return [];
    }

    const query = this.model.distinct('teamId', {
      'training.status': { $in: [...statuses] }
    });
    if (readOpts.session !== undefined) {
      query.session(readOpts.session);
    } else if (readOpts.readPreference !== undefined) {
      query.read(readOpts.readPreference);
    }
    const teams = await query;
    return teams.map((id) => normalizeEntityId(String(id)));
  }

  async lockTrainingForRetry({
    teamId,
    datasetId,
    collectionId,
    allowPaused,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    allowPaused: boolean;
  } & DbWriteOptions): Promise<DatasetCollectionRetryLockDTO | null> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const colOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || colOid === null) {
      return null;
    }

    const row = await this.model
      .findOneAndUpdate(
        {
          _id: colOid,
          teamId: teamOid,
          datasetId: datasetOid,
          ...(allowPaused ? { training: { $exists: true } } : { 'training.status': 'active' })
        },
        { $inc: { 'training.revision': 1 } },
        {
          ...txOpts,
          returnDocument: 'after',
          projection: TRAINING_RETRY_LOCK_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(
      normalizeRawTrainingRunningItems(row),
      DatasetCollectionRetryLockReadSchema
    );
  }

  async retryTrainingParse({
    teamId,
    datasetId,
    collectionId,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const colOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || colOid === null) {
      return;
    }

    // 带 parseRunId 的失败态代表已提交批次完整性损坏，严禁原地重试重新解析以免与已转正数据重复写入。
    await this.model.updateOne(
      {
        _id: colOid,
        teamId: teamOid,
        datasetId: datasetOid,
        'training.parse.status': 'error',
        'training.parse.parseRunId': { $exists: false }
      },
      {
        $set: { 'training.parse.status': 'active' },
        $unset: { 'training.parse.errorMsg': '' }
      },
      txOpts
    );
  }

  async cancelTrainingTask({
    teamId,
    datasetId,
    collectionId,
    cancelParse,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    cancelParse: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const colOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || colOid === null) {
      return false;
    }

    // 活跃态（active）的已提交暂存批次不可中途取消以保证整批原子落库；
    // 未提交批次或已落入 error 终态的已提交批次允许取消清除失败态（保留已转正数据）。
    const res = await this.model.updateOne(
      {
        _id: colOid,
        teamId: teamOid,
        datasetId: datasetOid,
        training: { $exists: true },
        ...(cancelParse
          ? {
              'training.parse': { $exists: true },
              $or: [
                { 'training.parse.parseRunId': { $exists: false } },
                { 'training.parse.status': 'error' }
              ]
            }
          : {})
      },
      {
        $inc: { 'training.revision': 1 },
        $unset: {
          'training.runId': '',
          'training.runningItems': '',
          ...(cancelParse ? { 'training.parse': '' } : {})
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }
}
