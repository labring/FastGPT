import type { AnyBulkWriteOperation, FilterQuery, Types, UpdateQuery } from 'mongoose';
import z from 'zod';
import { createEntityId, EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  datasetDataDocumentTrainingStatuses,
  datasetDataDocumentWorkStatuses,
  datasetDataRebuildFailedStatuses,
  datasetDataRebuildIndexProcessingStatuses,
  datasetDataRebuildSynonymProcessingStatuses,
  datasetDataSystemIndexTypes,
  datasetDataTrainingStatuses,
  isDatasetDataSynonymRebuild
} from '@fastgpt/global/core/dataset/data/utils';
import { DbConfigurationError, DbRecordCorruptedError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter, MAX_MONGO_INSERT_CHUNK_SIZE } from '../../../mongo/query';
import { withLocalReplicaReadOpts, type MongoReadOpts } from '../../../mongo/session';
import {
  clampQueryLimit,
  dedupeNonEmptyStrings,
  nullishToDefault,
  omitUndefinedFields,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  CreateDatasetDataWriteSchema,
  DatasetDataArchiveImageReadSchema,
  DatasetDataBackupExportRowReadSchema,
  DatasetDataCollectionExportRowReadSchema,
  DatasetDataDeletionReadSchema,
  DatasetDataDraftIndexWriteSchema,
  DatasetDataEditableTrainingItemReadSchema,
  DatasetDataEnhancementStateReadSchema,
  DatasetDataHistoryWriteSchema,
  DatasetDataImageRefReadSchema,
  DatasetDataIndexItemWriteSchema,
  DatasetDataListItemReadSchema,
  DatasetDataQuoteDetailReadSchema,
  DatasetDataQuoteItemReadSchema,
  DatasetDataReadSchema,
  DatasetDataRebuildSnapshotReadSchema,
  DatasetDataRecallItemReadSchema,
  DatasetDataScopeRefReadSchema,
  DatasetDataSynonymSnapshotReadSchema,
  DatasetDataTrainingWorkItemReadSchema,
  type CreateDatasetDataWriteInput,
  type DatasetDataArchiveImageDTO,
  type DatasetDataBackupExportRowDTO,
  type DatasetDataBackupExportSchemaDTO,
  type DatasetDataCollectionCountDTO,
  type DatasetDataCollectionDetailCounts,
  type DatasetDataCollectionExportRowDTO,
  type DatasetDataCollectionTrainingStatusCounts,
  type DatasetDataDatasetCountDTO,
  type DatasetDataDeleteScope,
  type DatasetDataDraftIndexWriteInput,
  type DatasetDataDTO,
  type DatasetDataEditableTrainingItemDTO,
  type DatasetDataEnhancementStateDTO,
  type DatasetDataHistoryWriteInput,
  type DatasetDataImageRefDTO,
  type DatasetDataIndexItemWriteInput,
  type DatasetDataListItemDTO,
  type DatasetDataQuoteDetailDTO,
  type DatasetDataQuoteItemDTO,
  type DatasetDataRebuildBatchClaim,
  type DatasetDataRebuildSnapshotDTO,
  type DatasetDataEditSnapshotDTO,
  type DatasetDataRecallItemDTO,
  type DatasetDataRepository,
  type DatasetDataScopeRefDTO,
  type DatasetDataSynonymSnapshotDTO,
  type DatasetDataTrainingWorkItemDTO
} from '../repo.type';
import { datasetDataMongoCollection, type DatasetDataMongoDoc } from './schema';

const DEFAULT_ARCHIVE_BATCH_SIZE = 500;
const DEFAULT_EXPORT_BATCH_SIZE = 1000;
const DEFAULT_COLLECTION_EXPORT_LIMIT = 50_000;
const DEFAULT_BACKUP_EXPORT_LIMIT = 50_000;
const DEFAULT_QUOTE_LIMIT = 20;
const MAX_QUOTE_LIMIT = 100;
const DEFAULT_LIST_PAGE_LIMIT = 10;
const MAX_LIST_PAGE_LIMIT = 30;
const DEFAULT_TRAINING_PAGE_SIZE = 128;
const MAX_TRAINING_PAGE_SIZE = 1000;

const DATASET_DATA_FULL_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  datasetId: 1,
  collectionId: 1,
  q: 1,
  a: 1,
  imageId: 1,
  imageDescMap: 1,
  metadata: 1,
  history: 1,
  indexes: 1,
  draftIndexes: 1,
  createTime: 1,
  updateTime: 1,
  chunkIndex: 1,
  indexStatus: 1,
  indexError: 1,
  indexErrorMsg: 1,
  trainingIndexSize: 1,
  synonymVersion: 1,
  synonymRebuildingVersion: 1
} as const;

const DATASET_DATA_QUOTE_DETAIL_PROJECTION = {
  _id: 1,
  collectionId: 1,
  q: 1,
  a: 1,
  imageId: 1
} as const;

const DATASET_DATA_REBUILD_SNAPSHOT_PROJECTION = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  collectionId: 1,
  indexes: 1,
  updateTime: 1,
  synonymVersion: 1
} as const;

const DATASET_DATA_RECALL_PROJECTION = {
  _id: 1,
  datasetId: 1,
  collectionId: 1,
  updateTime: 1,
  q: 1,
  synonymVersion: 1,
  teamId: 1,
  a: 1,
  imageId: 1,
  imageDescMap: 1,
  chunkIndex: 1,
  indexes: 1,
  metadata: 1
} as const;

const DATASET_DATA_QUOTE_ITEM_PROJECTION = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  q: 1,
  a: 1,
  imageId: 1,
  history: 1,
  updateTime: 1,
  chunkIndex: 1
} as const;

const DATASET_DATA_LIST_ITEM_PROJECTION = {
  _id: 1,
  datasetId: 1,
  collectionId: 1,
  createTime: 1,
  q: 1,
  a: 1,
  chunkIndex: 1,
  imageId: 1,
  indexStatus: 1,
  indexError: 1,
  indexErrorMsg: 1
} as const;

const DATASET_DATA_SYNONYM_SNAPSHOT_PROJECTION = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  synonymVersion: 1,
  q: 1,
  a: 1,
  imageDescMap: 1,
  updateTime: 1
} as const;

const DATASET_DATA_IMAGE_REF_PROJECTION = {
  _id: 1,
  datasetId: 1,
  imageId: 1
} as const;

const DATASET_DATA_ARCHIVE_IMAGE_PROJECTION = {
  _id: 1,
  collectionId: 1,
  imageId: 1
} as const;

const DATASET_DATA_SCOPE_REF_PROJECTION = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  collectionId: 1
} as const;

const DATASET_DATA_EDITABLE_TRAINING_PROJECTION = {
  _id: 1,
  q: 1,
  a: 1,
  imageId: 1,
  indexes: 1
} as const;

const DATASET_DATA_TRAINING_WORK_PROJECTION = {
  _id: 1,
  tmbId: 1,
  q: 1,
  a: 1,
  imageId: 1,
  imageDescMap: 1,
  draftIndexes: 1,
  indexStatus: 1,
  trainingIndexSize: 1
} as const;

const DATASET_DATA_ENHANCEMENT_STATE_PROJECTION = {
  _id: 1,
  indexStatus: 1,
  indexError: 1
} as const;

const DATASET_DATA_COLLECTION_EXPORT_PROJECTION = {
  _id: 1,
  q: 1,
  a: 1
} as const;

const DATASET_DATA_BACKUP_EXPORT_PROJECTION = {
  _id: 1,
  q: 1,
  a: 1,
  indexes: 1,
  metadata: 1
} as const;

/* ===== Aggregation Expression Constants (1:1 with pre-DAL query.ts) ===== */

const indexFailedExpr = { $eq: [{ $ifNull: ['$indexError', false] }, true] };
const sumCondition = (condition: Record<string, unknown>) => ({
  $sum: { $cond: [condition, 1, 0] }
});

const countRebuild = (
  statuses: readonly DatasetDataIndexStageEnum[],
  historicalFailure: DatasetDataIndexStatusEnum
) => {
  const rebuilding = { $in: ['$indexStatus', [...statuses]] };
  return {
    active: sumCondition({ $and: [rebuilding, { $not: [indexFailedExpr] }] }),
    failed: sumCondition({
      $or: [{ $eq: ['$indexStatus', historicalFailure] }, { $and: [rebuilding, indexFailedExpr] }]
    })
  };
};

const modelRebuildCounts = countRebuild(
  datasetDataRebuildIndexProcessingStatuses,
  DatasetDataIndexStatusEnum.rebuildIndexFailed
);
const synonymRebuildCounts = countRebuild(
  datasetDataRebuildSynonymProcessingStatuses,
  DatasetDataIndexStatusEnum.rebuildSynonymFailed
);

const countDocumentIndexStage = (
  stage:
    | DatasetDataIndexStageEnum.imageParse
    | DatasetDataIndexStageEnum.image
    | DatasetDataIndexStageEnum.auto
    | DatasetDataIndexStageEnum.index,
  failed: boolean
) =>
  sumCondition({
    $and: [{ $eq: ['$indexStatus', stage] }, { $eq: [{ $ifNull: ['$indexError', false] }, failed] }]
  });

const datasetDataTrainingStatusCountFields = {
  rebuildIndexActiveCount: modelRebuildCounts.active,
  rebuildIndexFailedCount: modelRebuildCounts.failed,
  rebuildSynonymActiveCount: synonymRebuildCounts.active,
  rebuildSynonymFailedCount: synonymRebuildCounts.failed,
  imageParseActiveCount: countDocumentIndexStage(DatasetDataIndexStageEnum.imageParse, false),
  imageParseErrorCount: countDocumentIndexStage(DatasetDataIndexStageEnum.imageParse, true),
  imageActiveCount: countDocumentIndexStage(DatasetDataIndexStageEnum.image, false),
  imageErrorCount: countDocumentIndexStage(DatasetDataIndexStageEnum.image, true),
  autoActiveCount: countDocumentIndexStage(DatasetDataIndexStageEnum.auto, false),
  autoErrorCount: countDocumentIndexStage(DatasetDataIndexStageEnum.auto, true),
  indexActiveCount: countDocumentIndexStage(DatasetDataIndexStageEnum.index, false),
  indexErrorCount: countDocumentIndexStage(DatasetDataIndexStageEnum.index, true)
};

const countRunningRebuild = (status: DatasetDataIndexStageEnum) =>
  sumCondition({ $and: [{ $eq: ['$indexStatus', status] }, { $not: [indexFailedExpr] }] });

const datasetDataRunningRebuildCountFields = {
  rebuildIndexRunningCount: countRunningRebuild(DatasetDataIndexStageEnum.rebuildIndexRunning),
  rebuildSynonymRunningCount: countRunningRebuild(DatasetDataIndexStageEnum.rebuildSynonymRunning)
};

/** 聚合中的已索引判断。读取原始文档，避免索引把缺失字段视为 null。 */
const indexedDatasetDataExpr = {
  $let: {
    vars: { data: '$$ROOT' },
    in: {
      $or: [
        { $eq: ['$$data.indexStatus', DatasetDataIndexStatusEnum.indexed] },
        { $eq: [{ $type: '$$data.indexStatus' }, 'missing'] }
      ]
    }
  }
};

const datasetDataStatusCountFields = {
  count: { $sum: 1 },
  trainedCount: sumCondition(indexedDatasetDataExpr),
  ...datasetDataTrainingStatusCountFields
};

const buildRunnableIndexMatch = (synonymEnabled: boolean): FilterQuery<DatasetDataMongoDoc> => ({
  indexStatus: {
    $in: synonymEnabled
      ? datasetDataDocumentWorkStatuses
      : datasetDataDocumentWorkStatuses.filter((status) => !isDatasetDataSynonymRebuild(status))
  },
  indexError: { $ne: true }
});

const buildRebuildableDataMatch = (synonymVersion?: number): FilterQuery<DatasetDataMongoDoc> => ({
  $or: [
    {
      indexStatus: {
        $in: [DatasetDataIndexStatusEnum.indexed, ...datasetDataRebuildFailedStatuses]
      }
    },
    { indexStatus: { $exists: false } },
    {
      indexStatus: {
        $in: [
          ...datasetDataRebuildIndexProcessingStatuses,
          ...datasetDataRebuildSynonymProcessingStatuses
        ]
      },
      indexError: true
    }
  ],
  ...(synonymVersion !== undefined ? { synonymVersion: { $ne: synonymVersion } } : {})
});

/* ===== Aggregation Output Parsers ===== */

const DatasetDataDatasetCountAggRowSchema = z.object({
  _id: EntityIdSchema,
  total: nullishToDefault(z.number(), 0)
});

const DatasetDataCollectionCountAggRowSchema = z.object({
  _id: EntityIdSchema,
  count: nullishToDefault(z.number(), 0)
});

const GroupIdAggRowSchema = z.object({
  _id: EntityIdSchema
});

const TrainingStatusCountFieldsSchema = z.object({
  rebuildIndexActiveCount: nullishToDefault(z.number(), 0),
  rebuildIndexFailedCount: nullishToDefault(z.number(), 0),
  rebuildSynonymActiveCount: nullishToDefault(z.number(), 0),
  rebuildSynonymFailedCount: nullishToDefault(z.number(), 0),
  imageParseActiveCount: nullishToDefault(z.number(), 0),
  imageParseErrorCount: nullishToDefault(z.number(), 0),
  imageActiveCount: nullishToDefault(z.number(), 0),
  imageErrorCount: nullishToDefault(z.number(), 0),
  autoActiveCount: nullishToDefault(z.number(), 0),
  autoErrorCount: nullishToDefault(z.number(), 0),
  indexActiveCount: nullishToDefault(z.number(), 0),
  indexErrorCount: nullishToDefault(z.number(), 0)
});

const CollectionTrainingStatusAggRowSchema = TrainingStatusCountFieldsSchema.extend({
  _id: EntityIdSchema
});

const CollectionDetailCountsAggRowSchema = TrainingStatusCountFieldsSchema.extend({
  count: nullishToDefault(z.number(), 0),
  trainedCount: nullishToDefault(z.number(), 0),
  rebuildIndexRunningCount: nullishToDefault(z.number(), 0),
  rebuildSynonymRunningCount: nullishToDefault(z.number(), 0)
});

const BackupExportSchemaAggRowSchema = z.object({
  maxIndexCount: nullishToDefault(z.number(), 0),
  hasMetadata: nullishToDefault(z.number(), 0)
});

const buildChatTimeWindowFilter = ({
  teamOid,
  datasetOid,
  collectionOid,
  beforeChatTime
}: {
  teamOid: Types.ObjectId;
  datasetOid: Types.ObjectId;
  collectionOid: Types.ObjectId;
  beforeChatTime: Date;
}): FilterQuery<DatasetDataMongoDoc> => ({
  teamId: teamOid,
  datasetId: datasetOid,
  collectionId: collectionOid,
  $or: [
    { updateTime: { $lt: beforeChatTime } },
    { history: { $elemMatch: { updateTime: { $lt: beforeChatTime } } } }
  ]
});

// 只依赖原始 dataId，不能因为历史条目缺少 text 而漏掉物理引用。保持顺序和重复项供 CAS 比较。
const validVectorId = /^\S+$/;
const readVectorIds = (indexes: DatasetDataMongoDoc['indexes'], systemOnly = false) => {
  if (!Array.isArray(indexes)) return [];
  return indexes.flatMap((index) => {
    const id = index?.dataId;
    if (typeof id !== 'string' || !validVectorId.test(id)) return [];
    if (systemOnly && !datasetDataSystemIndexTypes.some((type) => type === index.type)) return [];
    return [id];
  });
};

/** 将历史缺失、null 或非数组标量 `indexes` 统一归一为空数组，防止 `$filter` 抛出 Mongo 28651。 */
const SAFE_INDEXES_ARRAY_EXPR = {
  $cond: [{ $isArray: '$indexes' }, '$indexes', []]
} as const;

/**
 * 在 `$expr` 中 `$type` 会精确区分 `'array'` 与单文档 `'object'`（不同于顶层查询的 `$type: 'object'`）。
 * 单对象形态的 `indexes` 可能持有历史手工索引，CAS 与部分保留更新必须拒绝覆盖，防止静默丢失手工索引。
 */
const NOT_OBJECT_INDEXES_EXPR = {
  $ne: [{ $type: '$indexes' }, 'object']
} as const;

/* 同一毫秒内也可能先后替换索引。按原顺序比较真实引用，阻止旧快照重新挂回已退出的 ID。 */
const buildIndexSnapshotFilter = (expectedVectorIds?: readonly string[], systemOnly = false) => {
  if (!expectedVectorIds) return {};
  // 仅改系统索引时，更新管道会合并并发追加的手工索引，两边只比较本次将替换的部分。
  const validId = {
    $regexMatch: {
      input: { $cond: [{ $eq: [{ $type: '$$index.dataId' }, 'string'] }, '$$index.dataId', ''] },
      regex: validVectorId
    }
  };
  const indexes = {
    $filter: {
      input: SAFE_INDEXES_ARRAY_EXPR,
      as: 'index',
      cond: systemOnly
        ? { $and: [validId, { $in: ['$$index.type', [...datasetDataSystemIndexTypes]] }] }
        : validId
    }
  };
  return {
    $expr: {
      $and: [
        NOT_OBJECT_INDEXES_EXPR,
        {
          $eq: [
            { $map: { input: indexes, as: 'index', in: '$$index.dataId' } },
            { $literal: expectedVectorIds }
          ]
        }
      ]
    }
  };
};

/** 与基线 Mongoose `{ updateTime: expectedUpdateTime }` 保持 1:1 等价：null 同时匹配字段缺失与显式 null，Date 精确匹配 BSON Date。 */
const buildExpectedUpdateTimeFilter = (
  expectedUpdateTime: Date | null
): FilterQuery<DatasetDataMongoDoc> => ({
  updateTime: expectedUpdateTime === null ? null : PersistedDateSchema.parse(expectedUpdateTime)
});

/** DatasetData MongoDB 领域仓储实现（Phase 1A 单库实现）。 */
export class MongoDatasetDataRepository
  extends MongoRepositoryBase<DatasetDataMongoDoc, typeof DatasetDataReadSchema>
  implements DatasetDataRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetDataMongoCollection,
      readSchema: DatasetDataReadSchema,
      runtime
    });
  }

  /**
   * 构造支持副本 `readConcern: local` 的只读选项（1:1 对齐旧 `readFromSecondary`）：
   * - 活跃事务内仅透传 `session`；
   * - 非事务副本读下发 `readPreference: 'secondaryPreferred'` + `readConcern: { level: 'local' }`。
   */
  protected override readOpts({
    tx,
    useReadReplica = false,
    forcePrimary = false
  }: DbReadOptions & { forcePrimary?: boolean } = {}): MongoReadOpts {
    return withLocalReplicaReadOpts(
      super.readOpts({ tx, useReadReplica, forcePrimary }),
      useReadReplica
    );
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<DatasetDataDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) return null;

    const doc = await this.model
      .findOne({ _id: oid }, DATASET_DATA_FULL_PROJECTION, readOpts)
      .lean();
    return doc !== null ? this.parseRow(doc) : null;
  }

  /** 同一次读取给编辑用的容错 DTO 和物理引用快照，避免二次查询得到不同版本。 */
  async findEditSnapshotById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<DatasetDataEditSnapshotDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) return null;
    const doc = await this.model
      .findOne({ _id: oid }, DATASET_DATA_FULL_PROJECTION, readOpts)
      .lean();
    return doc === null
      ? null
      : {
          ...this.parseRow(doc),
          vectorIds: readVectorIds(doc.indexes),
          systemVectorIds: readVectorIds(doc.indexes, true)
        };
  }

  async findQuoteDetailById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<DatasetDataQuoteDetailDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) return null;

    const doc = await this.model
      .findOne({ _id: oid }, DATASET_DATA_QUOTE_DETAIL_PROJECTION, readOpts)
      .lean();
    return doc !== null ? this.parseRow(doc, DatasetDataQuoteDetailReadSchema) : null;
  }

  async findRebuildSnapshotById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<DatasetDataRebuildSnapshotDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) return null;

    const doc = await this.model
      .findOne({ _id: oid }, DATASET_DATA_REBUILD_SNAPSHOT_PROJECTION, readOpts)
      .lean();
    return doc !== null
      ? {
          ...this.parseRow(doc, DatasetDataRebuildSnapshotReadSchema),
          vectorIds: readVectorIds(doc.indexes)
        }
      : null;
  }

  async findRecallItemsByVectorIds({
    teamId,
    datasetIds,
    collectionIds,
    vectorIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetIds: readonly string[];
    collectionIds: readonly string[];
    vectorIds: readonly string[];
  } & DbReadOptions): Promise<DatasetDataRecallItemDTO[]> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const teamOid = this.tryOid(teamId);
    const datasetOids = this.validUniqueOids(datasetIds);
    const collectionOids = this.validUniqueOids(collectionIds);
    const uniqueVectorIds = dedupeNonEmptyStrings(vectorIds);

    if (
      teamOid === null ||
      datasetOids.length === 0 ||
      collectionOids.length === 0 ||
      uniqueVectorIds.length === 0
    ) {
      return [];
    }

    const datasetFilter = buildEqOrInFilter(datasetOids);
    const collectionFilter = buildEqOrInFilter(collectionOids);

    return this.findManyByInChunks({
      values: uniqueVectorIds,
      projection: DATASET_DATA_RECALL_PROJECTION,
      readSchema: DatasetDataRecallItemReadSchema,
      readOpts,
      buildFilter: (vectorIdFilter) => ({
        teamId: teamOid,
        datasetId: datasetFilter,
        collectionId: collectionFilter,
        'indexes.dataId': vectorIdFilter
      })
    });
  }

  async findQuoteItemsByIds({
    ids,
    collectionIds,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    collectionIds: readonly string[];
  } & DbReadOptions): Promise<DatasetDataQuoteItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    const collectionOids = this.validUniqueOids(collectionIds);
    if (idOids.length === 0 || collectionOids.length === 0) {
      return [];
    }

    const collectionFilter = buildEqOrInFilter(collectionOids);
    return this.findManyByInChunks({
      values: idOids,
      projection: DATASET_DATA_QUOTE_ITEM_PROJECTION,
      readSchema: DatasetDataQuoteItemReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        collectionId: collectionFilter
      })
    });
  }

  async findQuoteCenterById({
    teamId,
    datasetId,
    collectionId,
    id,
    beforeChatTime,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    beforeChatTime: Date;
  } & DbReadOptions): Promise<DatasetDataQuoteItemDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    const idOid = this.tryOid(id);
    if (teamOid === null || datasetOid === null || collectionOid === null || idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...buildChatTimeWindowFilter({ teamOid, datasetOid, collectionOid, beforeChatTime }),
          _id: idOid
        },
        DATASET_DATA_QUOTE_ITEM_PROJECTION,
        readOpts
      )
      .lean();
    return doc !== null ? this.parseRow(doc, DatasetDataQuoteItemReadSchema) : null;
  }

  async listInitialQuotes({
    teamId,
    datasetId,
    collectionId,
    beforeChatTime,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    beforeChatTime: Date;
    limit: number;
  } & DbReadOptions): Promise<DatasetDataQuoteItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_QUOTE_LIMIT,
      maxLimit: MAX_QUOTE_LIMIT
    });

    const docs = await this.model
      .find(
        buildChatTimeWindowFilter({ teamOid, datasetOid, collectionOid, beforeChatTime }),
        DATASET_DATA_QUOTE_ITEM_PROJECTION,
        {
          ...readOpts,
          sort: { chunkIndex: 1, _id: 1 },
          limit: safeLimit
        }
      )
      .lean();
    return this.parseList(docs, DatasetDataQuoteItemReadSchema);
  }

  async listAdjacentQuotes({
    teamId,
    datasetId,
    collectionId,
    direction,
    cursorId,
    cursorChunkIndex,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    direction: 'prev' | 'next';
    cursorId: string;
    cursorChunkIndex: number;
    limit: number;
  } & DbReadOptions): Promise<DatasetDataQuoteItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    const cursorOid = this.tryOid(cursorId);
    if (teamOid === null || datasetOid === null || collectionOid === null || cursorOid === null) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_QUOTE_LIMIT,
      maxLimit: MAX_QUOTE_LIMIT
    });
    const isPrev = direction === 'prev';
    // 与 $MERGE_BASE getPrevNodes/getNextNodes 保持 1:1：原实现以游标 $or 覆盖 baseMatch 时间过滤，
    // 由上层 processChatTimeFilter 对返回窗口统一裁剪历史版本。
    const filter: FilterQuery<DatasetDataMongoDoc> = {
      teamId: teamOid,
      datasetId: datasetOid,
      collectionId: collectionOid,
      $or: isPrev
        ? [
            { chunkIndex: { $lt: cursorChunkIndex } },
            { chunkIndex: cursorChunkIndex, _id: { $lt: cursorOid } }
          ]
        : [
            { chunkIndex: { $gt: cursorChunkIndex } },
            { chunkIndex: cursorChunkIndex, _id: { $gt: cursorOid } }
          ]
    };

    const docs = await this.model
      .find(filter, DATASET_DATA_QUOTE_ITEM_PROJECTION, {
        ...readOpts,
        sort: isPrev ? { chunkIndex: -1, _id: -1 } : { chunkIndex: 1, _id: 1 },
        limit: safeLimit
      })
      .lean();
    const parsed = this.parseList(docs, DatasetDataQuoteItemReadSchema);
    return isPrev ? parsed.reverse() : parsed;
  }

  async listPage({
    teamId,
    datasetId,
    collectionId,
    searchText,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    searchText?: string;
    offset?: number;
    limit?: number;
  } & DbReadOptions): Promise<{ total: number; list: DatasetDataListItemDTO[] }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null) {
      return { total: 0, list: [] };
    }

    const trimmed = searchText?.trim();
    const filter: FilterQuery<DatasetDataMongoDoc> = {
      teamId: teamOid,
      datasetId: datasetOid,
      collectionId: collectionOid,
      ...(trimmed
        ? (() => {
            const regex = new RegExp(replaceRegChars(searchText!), 'i');
            return { $or: [{ q: regex }, { a: regex }] };
          })()
        : {})
    };

    return this.findOffsetPage({
      filter,
      projection: DATASET_DATA_LIST_ITEM_PROJECTION,
      sort: { chunkIndex: 1, _id: -1 },
      offset,
      limit,
      defaultLimit: DEFAULT_LIST_PAGE_LIMIT,
      maxLimit: MAX_LIST_PAGE_LIMIT,
      readSchema: DatasetDataListItemReadSchema,
      readOpts
    });
  }

  async findSynonymSnapshotsByIds({
    teamId,
    datasetIds,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetIds: readonly string[];
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetDataSynonymSnapshotDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOids = this.validUniqueOids(datasetIds);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || datasetOids.length === 0 || idOids.length === 0) {
      return [];
    }

    const datasetFilter = buildEqOrInFilter(datasetOids);
    return this.findManyByInChunks({
      values: idOids,
      projection: DATASET_DATA_SYNONYM_SNAPSHOT_PROJECTION,
      readSchema: DatasetDataSynonymSnapshotReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        datasetId: datasetFilter,
        _id: idFilter
      })
    });
  }

  async listImageRefsByCollections({
    teamId,
    datasetIds,
    collectionIds,
    requireImageIdExists = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetIds: readonly string[];
    collectionIds?: readonly string[];
    requireImageIdExists?: boolean;
  } & DbReadOptions): Promise<DatasetDataImageRefDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOids = this.validUniqueOids(datasetIds);
    if (teamOid === null || datasetOids.length === 0) {
      return [];
    }

    const datasetFilter = buildEqOrInFilter(datasetOids);

    if (collectionIds !== undefined) {
      const collectionOids = this.validUniqueOids(collectionIds);
      if (collectionOids.length === 0) {
        return [];
      }
      return this.findManyByInChunks({
        values: collectionOids,
        projection: DATASET_DATA_IMAGE_REF_PROJECTION,
        readSchema: DatasetDataImageRefReadSchema,
        readOpts,
        buildFilter: (collectionFilter) => ({
          teamId: teamOid,
          datasetId: datasetFilter,
          collectionId: collectionFilter,
          ...(requireImageIdExists ? { imageId: { $exists: true } } : {})
        })
      });
    }

    return this.findManyByInChunks({
      values: datasetOids,
      projection: DATASET_DATA_IMAGE_REF_PROJECTION,
      readSchema: DatasetDataImageRefReadSchema,
      readOpts,
      buildFilter: (dsFilter) => ({
        teamId: teamOid,
        datasetId: dsFilter,
        ...(requireImageIdExists ? { imageId: { $exists: true } } : {})
      })
    });
  }

  async *iterateArchiveImageFilesByCollectionIds({
    teamId,
    datasetId,
    collectionIds,
    batchSize = DEFAULT_ARCHIVE_BATCH_SIZE,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    batchSize?: number;
  } & DbReadOptions): AsyncGenerator<DatasetDataArchiveImageDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOids = this.validUniqueOids(collectionIds);
    if (teamOid === null || datasetOid === null || collectionOids.length === 0) {
      return;
    }

    const safeBatchSize = clampQueryLimit(batchSize, {
      defaultLimit: DEFAULT_ARCHIVE_BATCH_SIZE,
      maxLimit: 2000
    });

    const cursor = this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: buildEqOrInFilter(collectionOids),
          imageId: { $type: 'string', $ne: '' }
        },
        DATASET_DATA_ARCHIVE_IMAGE_PROJECTION,
        {
          ...readOpts,
          sort: { collectionId: 1, chunkIndex: 1, _id: 1 }
        }
      )
      .lean()
      .cursor({ batchSize: safeBatchSize });

    try {
      for await (const doc of cursor) {
        if (typeof doc.imageId !== 'string' || !doc.imageId) continue;
        const parsed = this.parseList([doc], DatasetDataArchiveImageReadSchema);
        if (parsed[0] !== undefined) {
          yield parsed[0];
        }
      }
    } finally {
      await cursor.close().catch(() => undefined);
    }
  }

  async listUpdateTimeScopes({
    start,
    end,
    tx,
    useReadReplica
  }: { start: Date; end: Date } & DbReadOptions): Promise<DatasetDataScopeRefDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const docs = await this.model
      .find(
        {
          updateTime: {
            $gte: start,
            $lte: end
          }
        },
        DATASET_DATA_SCOPE_REF_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, DatasetDataScopeRefReadSchema);
  }

  async *iterateCollectionExportRows({
    teamId,
    datasetId,
    collectionId,
    beforeUpdateTime,
    limit = DEFAULT_COLLECTION_EXPORT_LIMIT,
    batchSize = DEFAULT_EXPORT_BATCH_SIZE,
    signal,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    beforeUpdateTime?: Date;
    limit?: number;
    batchSize?: number;
    signal?: AbortSignal;
  } & DbReadOptions): AsyncGenerator<DatasetDataCollectionExportRowDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null) {
      return;
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_COLLECTION_EXPORT_LIMIT,
      maxLimit: DEFAULT_COLLECTION_EXPORT_LIMIT
    });
    const safeBatchSize = clampQueryLimit(batchSize, {
      defaultLimit: DEFAULT_EXPORT_BATCH_SIZE,
      maxLimit: 5000
    });

    const filter: FilterQuery<DatasetDataMongoDoc> = {
      teamId: teamOid,
      datasetId: datasetOid,
      collectionId: collectionOid,
      ...(beforeUpdateTime !== undefined
        ? {
            $or: [
              { updateTime: { $lt: beforeUpdateTime } },
              { history: { $elemMatch: { updateTime: { $lt: beforeUpdateTime } } } }
            ]
          }
        : {})
    };

    signal?.throwIfAborted();
    const cursor = this.model
      .find(filter, DATASET_DATA_COLLECTION_EXPORT_PROJECTION, {
        ...readOpts,
        sort: { chunkIndex: 1 },
        limit: safeLimit
      })
      .lean()
      .cursor({ batchSize: safeBatchSize });

    const onAbort = () => void cursor.close().catch(() => undefined);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      signal?.throwIfAborted();
      for await (const doc of cursor) {
        signal?.throwIfAborted();
        yield DatasetDataCollectionExportRowReadSchema.parse({
          q: typeof doc.q === 'string' ? doc.q : undefined,
          a: typeof doc.a === 'string' ? doc.a : undefined
        });
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await cursor.close().catch(() => undefined);
    }
  }

  async getBackupExportSchema({
    teamId,
    datasetId,
    collectionIds,
    excludedCollectionIds,
    maxRows = DEFAULT_BACKUP_EXPORT_LIMIT,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds?: readonly string[];
    excludedCollectionIds?: readonly string[];
    maxRows?: number;
  } & DbReadOptions): Promise<DatasetDataBackupExportSchemaDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return { maxIndexCount: 0, hasMetadata: false };
    }

    let collectionFilter: Types.ObjectId | { $in: Types.ObjectId[] } | undefined;
    if (collectionIds !== undefined) {
      const collectionOids = this.validUniqueOids(collectionIds);
      if (collectionOids.length === 0) {
        return { maxIndexCount: 0, hasMetadata: false };
      }
      collectionFilter = buildEqOrInFilter(collectionOids);
    }

    const safeMaxRows = clampQueryLimit(maxRows, {
      defaultLimit: DEFAULT_BACKUP_EXPORT_LIMIT,
      maxLimit: DEFAULT_BACKUP_EXPORT_LIMIT
    });

    const agg = this.model.aggregate(
      [
        {
          $match: {
            teamId: teamOid,
            datasetId: datasetOid,
            ...(collectionFilter !== undefined ? { collectionId: collectionFilter } : {}),
            ...(excludedCollectionIds?.length
              ? { $and: [{ collectionId: { $nin: this.validUniqueOids(excludedCollectionIds) } }] }
              : {})
          }
        },
        { $sort: { _id: 1 } },
        { $limit: safeMaxRows },
        {
          $project: {
            indexCount: {
              $size: {
                $filter: {
                  input: SAFE_INDEXES_ARRAY_EXPR,
                  cond: { $not: { $in: ['$$this.type', [...datasetDataSystemIndexTypes]] } }
                }
              }
            },
            hasMetadata: {
              $cond: [{ $eq: [{ $type: '$metadata' }, 'object'] }, 1, 0]
            }
          }
        },
        {
          $group: {
            _id: null,
            maxIndexCount: { $max: '$indexCount' },
            hasMetadata: { $max: '$hasMetadata' }
          }
        }
      ],
      readOpts
    );
    const [row] = await agg;
    if (!row) {
      return { maxIndexCount: 0, hasMetadata: false };
    }
    const parsed = BackupExportSchemaAggRowSchema.parse(row);
    return {
      maxIndexCount: parsed.maxIndexCount,
      hasMetadata: parsed.hasMetadata === 1
    };
  }

  async *iterateBackupExportRows({
    teamId,
    datasetId,
    collectionIds,
    excludedCollectionIds,
    maxRows = DEFAULT_BACKUP_EXPORT_LIMIT,
    signal,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds?: readonly string[];
    excludedCollectionIds?: readonly string[];
    maxRows?: number;
    signal?: AbortSignal;
  } & DbReadOptions): AsyncGenerator<DatasetDataBackupExportRowDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return;
    }

    let collectionFilter: Types.ObjectId | { $in: Types.ObjectId[] } | undefined;
    if (collectionIds !== undefined) {
      const collectionOids = this.validUniqueOids(collectionIds);
      if (collectionOids.length === 0) {
        return;
      }
      collectionFilter = buildEqOrInFilter(collectionOids);
    }

    const safeMaxRows = clampQueryLimit(maxRows, {
      defaultLimit: DEFAULT_BACKUP_EXPORT_LIMIT,
      maxLimit: DEFAULT_BACKUP_EXPORT_LIMIT
    });

    signal?.throwIfAborted();
    const cursor = this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          ...(collectionFilter !== undefined ? { collectionId: collectionFilter } : {}),
          ...(excludedCollectionIds?.length
            ? { $and: [{ collectionId: { $nin: this.validUniqueOids(excludedCollectionIds) } }] }
            : {})
        },
        DATASET_DATA_BACKUP_EXPORT_PROJECTION,
        {
          ...readOpts,
          sort: { _id: 1 },
          limit: safeMaxRows
        }
      )
      .lean()
      .cursor();

    const onAbort = () => void cursor.close().catch(() => undefined);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      signal?.throwIfAborted();
      for await (const doc of cursor) {
        signal?.throwIfAborted();
        yield DatasetDataBackupExportRowReadSchema.parse({
          q: typeof doc.q === 'string' ? doc.q : undefined,
          a: typeof doc.a === 'string' ? doc.a : undefined,
          indexes: doc.indexes,
          metadata: doc.metadata
        });
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await cursor.close().catch(() => undefined);
    }
  }

  async existsExactContent({
    teamId,
    datasetId,
    collectionId,
    q,
    a = '',
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    q: string;
    a?: string;
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null) {
      return false;
    }

    const found = await this.model
      .findOne(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: collectionOid,
          q,
          a
        },
        { _id: 1 },
        readOpts
      )
      .lean();
    return found !== null;
  }

  /** 只从主库原始引用判断归属，不能把解析失败当作不存在。 */
  async listReferencedVectorIds({
    teamId,
    datasetId,
    collectionId,
    vectorIds
  }: Parameters<DatasetDataRepository['listReferencedVectorIds']>[0]) {
    const readOpts = this.readOpts({ forcePrimary: true });
    if (!vectorIds.length) return [];
    const rows = await this.model
      .find(
        {
          teamId: this.oid(teamId),
          datasetId: this.oid(datasetId),
          collectionId: this.oid(collectionId),
          'indexes.dataId': { $in: vectorIds }
        },
        { _id: 0, 'indexes.dataId': 1 },
        readOpts
      )
      .lean();
    return rows.flatMap((row) => readVectorIds(row.indexes));
  }

  /** 已删分块本身就是进度，不做偏移分页，也不能跳过没有向量的分块。 */
  async listDeletionBatch({
    teamId,
    datasetId,
    collectionIds,
    tx
  }: Parameters<DatasetDataRepository['listDeletionBatch']>[0]) {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    // 整库按集合索引顺序聚合向量登记，覆盖已失去集合记录的分块。图片由知识库前缀统一回收。
    const all = collectionIds === 'all';
    const docs = await this.model
      .find(
        {
          teamId: this.oid(teamId),
          datasetId: this.oid(datasetId),
          ...(all ? {} : { collectionId: { $in: this.validUniqueOids(collectionIds) } })
        },
        { _id: 1, collectionId: 1, 'indexes.dataId': 1, ...(all ? {} : { imageId: 1 }) },
        { ...readOpts, batchSize: 500, ...(all ? { sort: { collectionId: 1 } } : {}) }
      )
      .limit(500)
      .lean();
    return docs.map((row) => {
      try {
        return {
          ...this.parseRow(row, DatasetDataDeletionReadSchema),
          datasetId,
          vectorIds: readVectorIds(row.indexes)
        };
      } catch (error) {
        if (!(error instanceof DbRecordCorruptedError)) throw error;
        // 不能跳过损坏的分块，否则空批次会让 Worker 提前移除集合标记。
        return { invalidCollectionId: this.parseRow(row.collectionId, EntityIdSchema) };
      }
    });
  }

  async deleteBatch({
    teamId,
    datasetId,
    ids,
    tx
  }: Parameters<DatasetDataRepository['deleteBatch']>[0]) {
    // 按本批主键定位。仅用 teamId + datasetId 索引时，每一批都可能扫描全库剩余分块。
    const txOpts = { ...this.txOpts(tx), hint: { _id: 1 } };
    return this.deleteManyCount(
      {
        teamId: this.oid(teamId),
        datasetId: this.oid(datasetId),
        _id: { $in: this.validUniqueOids(ids) }
      },
      txOpts
    );
  }

  /** 批量删除前，按与 deleteByScope 相同的事务快照分页保存实际向量 ID。 */
  async listVectorTargets({
    teamId,
    datasetIds,
    collectionIds,
    afterId,
    tx
  }: Parameters<DatasetDataRepository['listVectorTargets']>[0]) {
    const readOpts = this.readOpts({ tx });
    const docs = await this.model
      .find(
        {
          teamId: this.oid(teamId),
          datasetId: { $in: datasetIds.map((id) => this.oid(id)) },
          ...(collectionIds
            ? { collectionId: { $in: collectionIds.map((id) => this.oid(id)) } }
            : {}),
          ...(afterId ? { _id: { $gt: this.oid(afterId) } } : {}),
          'indexes.dataId': { $exists: true }
        },
        { _id: 1, datasetId: 1, collectionId: 1, 'indexes.dataId': 1 },
        readOpts
      )
      .sort({ _id: 1 })
      .limit(200)
      .lean();
    return docs.map((row) => ({
      _id: String(row._id),
      datasetId: String(row.datasetId),
      collectionId: String(row.collectionId),
      vectorIds: readVectorIds(row.indexes)
    }));
  }

  async listBatchForClearing({
    teamId,
    datasetId,
    collectionId,
    limit,
    tx
  }: Parameters<DatasetDataRepository['listBatchForClearing']>[0]) {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const colOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || colOid === null) {
      return [];
    }
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 500,
      maxLimit: 2000
    });
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: colOid
        },
        { _id: 1, 'indexes.dataId': 1 },
        readOpts
      )
      .limit(safeLimit)
      .lean();
    return docs.map((row) => ({
      _id: String(row._id),
      vectorIds: readVectorIds(row.indexes)
    }));
  }

  async existsBySynonymVersionNotEqual({
    teamId,
    datasetId,
    version,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    version: number;
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return false;
    }

    const found = await this.model
      .findOne(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          synonymVersion: { $ne: version }
        },
        { _id: 1 },
        readOpts
      )
      .lean();
    return found !== null;
  }

  async countByDatasets({
    scopes,
    tx,
    useReadReplica
  }: {
    scopes: readonly { teamId: string; datasetId: string }[];
  } & DbReadOptions): Promise<DatasetDataDatasetCountDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validScopes: { teamId: Types.ObjectId; datasetId: Types.ObjectId }[] = [];
    for (const scope of scopes) {
      const teamOid = this.tryOid(scope.teamId);
      const datasetOid = this.tryOid(scope.datasetId);
      if (teamOid !== null && datasetOid !== null) {
        validScopes.push({ teamId: teamOid, datasetId: datasetOid });
      }
    }
    if (validScopes.length === 0) {
      return [];
    }

    const rows = await this.model.aggregate(
      [
        {
          $match: validScopes.length === 1 ? validScopes[0]! : { $or: validScopes }
        },
        {
          $group: {
            _id: '$datasetId',
            total: { $sum: 1 }
          }
        }
      ],
      readOpts
    );
    return this.parseList(rows, DatasetDataDatasetCountAggRowSchema).map((row) => ({
      datasetId: row._id,
      total: row.total
    }));
  }

  async countByCollections({
    teamId,
    datasetId,
    collectionIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
  } & DbReadOptions): Promise<DatasetDataCollectionCountDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOids = this.validUniqueOids(collectionIds);
    if (teamOid === null || datasetOid === null || collectionOids.length === 0) {
      return [];
    }

    const rows = await this.model.aggregate(
      [
        {
          $match: {
            teamId: teamOid,
            datasetId: datasetOid,
            collectionId: buildEqOrInFilter(collectionOids)
          }
        },
        {
          $group: {
            _id: '$collectionId',
            count: { $sum: 1 }
          }
        }
      ],
      readOpts
    );
    return this.parseList(rows, DatasetDataCollectionCountAggRowSchema).map((row) => ({
      collectionId: row._id,
      count: row.count
    }));
  }

  async countTrainingStatusByCollections({
    teamId,
    datasetId,
    collectionIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
  } & DbReadOptions): Promise<DatasetDataCollectionTrainingStatusCounts[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOids = this.validUniqueOids(collectionIds);
    if (teamOid === null || datasetOid === null || collectionOids.length === 0) {
      return [];
    }

    const rows = await this.model.aggregate(
      [
        {
          $match: {
            teamId: teamOid,
            datasetId: datasetOid,
            collectionId: buildEqOrInFilter(collectionOids),
            indexStatus: { $in: datasetDataTrainingStatuses }
          }
        },
        {
          $group: {
            _id: '$collectionId',
            ...datasetDataTrainingStatusCountFields
          }
        }
      ],
      readOpts
    );
    return this.parseList(rows, CollectionTrainingStatusAggRowSchema).map(({ _id, ...rest }) => ({
      collectionId: _id,
      ...rest
    }));
  }

  async getCollectionTrainingDetailCounts({
    teamId,
    datasetId,
    collectionId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbReadOptions): Promise<DatasetDataCollectionDetailCounts | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null) {
      return null;
    }

    const [row] = await this.model.aggregate(
      [
        {
          $match: {
            teamId: teamOid,
            datasetId: datasetOid,
            collectionId: collectionOid
          }
        },
        {
          $group: {
            _id: null,
            ...datasetDataStatusCountFields,
            ...datasetDataRunningRebuildCountFields
          }
        }
      ],
      readOpts
    );
    return row !== undefined ? this.parseRow(row, CollectionDetailCountsAggRowSchema) : null;
  }

  async existsTrainingWork({
    teamId,
    datasetId,
    collectionId,
    collectionIds,
    excludedCollectionIds,
    mode,
    synonymEnabled = false,
    tx,
    useReadReplica
  }: Parameters<DatasetDataRepository['existsTrainingWork']>[0]): Promise<boolean> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return false;
    }

    const collectionScope = this.buildEntityScopeFilter({
      singleId: collectionId,
      multiIds: collectionIds
    });
    if (collectionScope === null) {
      return false;
    }

    const statusFilter: FilterQuery<DatasetDataMongoDoc> =
      mode === 'allTraining'
        ? { indexStatus: { $in: datasetDataTrainingStatuses } }
        : mode === 'documentWork'
          ? { indexStatus: { $in: datasetDataDocumentWorkStatuses } }
          : buildRunnableIndexMatch(synonymEnabled);

    const found = await this.model
      .findOne(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          ...(collectionScope !== undefined ? { collectionId: collectionScope } : {}),
          ...(excludedCollectionIds?.length
            ? { $and: [{ collectionId: { $nin: this.validUniqueOids(excludedCollectionIds) } }] }
            : {}),
          ...statusFilter
        },
        { _id: 1 },
        readOpts
      )
      .lean();
    return found !== null;
  }

  async existsRunnableWorkItem({
    teamId,
    datasetId,
    collectionId,
    id,
    indexStatus,
    synonymEnabled,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    indexStatus?: string;
    synonymEnabled: boolean;
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    const idOid = this.tryOid(id);
    if (teamOid === null || datasetOid === null || collectionOid === null || idOid === null) {
      return false;
    }

    const found = await this.model
      .findOne(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: collectionOid,
          ...buildRunnableIndexMatch(synonymEnabled),
          _id: idOid,
          ...(indexStatus !== undefined ? { indexStatus } : {})
        },
        { _id: 1 },
        readOpts
      )
      .lean();
    return found !== null;
  }

  async findCollectionIdsWithRunnableIndex({
    teamId,
    datasetId,
    collectionIds,
    synonymEnabled,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    synonymEnabled: boolean;
  } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOids = this.validUniqueOids(collectionIds);
    if (teamOid === null || datasetOid === null || collectionOids.length === 0) {
      return [];
    }

    const rows = await this.model.aggregate(
      [
        {
          $match: {
            teamId: teamOid,
            datasetId: datasetOid,
            collectionId: buildEqOrInFilter(collectionOids),
            ...buildRunnableIndexMatch(synonymEnabled)
          }
        },
        { $group: { _id: '$collectionId' } }
      ],
      readOpts
    );
    return this.parseList(rows, GroupIdAggRowSchema).map((row) => row._id);
  }

  async findCollectionIdsWithRebuildableData({
    teamId,
    datasetId,
    synonymVersion,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    synonymVersion?: number;
  } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    const rows = await this.model.aggregate(
      [
        {
          $match: {
            teamId: teamOid,
            datasetId: datasetOid,
            ...buildRebuildableDataMatch(synonymVersion)
          }
        },
        { $group: { _id: '$collectionId' } }
      ],
      readOpts
    );
    return this.parseList(rows, GroupIdAggRowSchema).map((row) => row._id);
  }

  async listRunnableIndexWork({
    teamId,
    datasetId,
    collectionId,
    synonymEnabled,
    limit = DEFAULT_TRAINING_PAGE_SIZE,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    synonymEnabled: boolean;
    limit?: number;
  } & DbReadOptions): Promise<DatasetDataTrainingWorkItemDTO[]> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica !== true
    });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TRAINING_PAGE_SIZE,
      maxLimit: MAX_TRAINING_PAGE_SIZE
    });

    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: collectionOid,
          ...buildRunnableIndexMatch(synonymEnabled)
        },
        DATASET_DATA_TRAINING_WORK_PROJECTION,
        {
          ...readOpts,
          limit: safeLimit
        }
      )
      .lean();
    return this.parseList(docs, DatasetDataTrainingWorkItemReadSchema);
  }

  async findRunnableIndexWorkById({
    teamId,
    datasetId,
    collectionId,
    id,
    synonymEnabled,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    synonymEnabled: boolean;
  } & DbReadOptions): Promise<DatasetDataTrainingWorkItemDTO | null> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica !== true
    });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    const idOid = this.tryOid(id);
    if (teamOid === null || datasetOid === null || collectionOid === null || idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: collectionOid,
          ...buildRunnableIndexMatch(synonymEnabled),
          _id: idOid
        },
        DATASET_DATA_TRAINING_WORK_PROJECTION,
        readOpts
      )
      .lean();
    return doc !== null ? this.parseRow(doc, DatasetDataTrainingWorkItemReadSchema) : null;
  }

  async claimRebuildBatchRunning({
    teamId,
    datasetId,
    collectionId,
    synonymEnabled,
    claims,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    synonymEnabled: boolean;
    claims: readonly DatasetDataRebuildBatchClaim[];
    tx?: DbSession;
  }): Promise<DatasetDataTrainingWorkItemDTO[]> {
    const txOpts = this.txOpts(tx);
    if (txOpts.session === undefined) {
      throw new DbConfigurationError('Dataset training rebuild claim requires a Mongo transaction');
    }

    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null) {
      return [];
    }

    const resolvedClaims = claims
      .map((claim) => ({
        pending: claim.pending,
        running: claim.running,
        oids: this.validUniqueOids(claim.ids)
      }))
      .filter((claim) => claim.oids.length > 0);
    if (resolvedClaims.length === 0) {
      return [];
    }

    const pendingIndex: FilterQuery<DatasetDataMongoDoc> = {
      teamId: teamOid,
      datasetId: datasetOid,
      collectionId: collectionOid,
      ...buildRunnableIndexMatch(synonymEnabled)
    };

    const bulkOps: AnyBulkWriteOperation<DatasetDataMongoDoc>[] = resolvedClaims.map(
      ({ pending, running, oids }) => ({
        updateMany: {
          filter: { ...pendingIndex, _id: { $in: oids }, indexStatus: pending },
          update: { $set: { indexStatus: running } }
        }
      })
    );
    await this.model.bulkWrite(bulkOps, txOpts);

    const docs = await this.model
      .find(
        {
          ...pendingIndex,
          $or: resolvedClaims.map(({ running, oids }) => ({
            _id: { $in: oids },
            indexStatus: running
          }))
        },
        DATASET_DATA_TRAINING_WORK_PROJECTION,
        txOpts
      )
      .lean();
    return this.parseList(docs, DatasetDataTrainingWorkItemReadSchema);
  }

  async findTrainingTaskById({
    id,
    scope,
    tx,
    useReadReplica
  }: {
    id: string;
    scope?: { teamId: string; datasetId: string; collectionId: string };
  } & DbReadOptions): Promise<DatasetDataDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) return null;

    let scopeFilter: FilterQuery<DatasetDataMongoDoc> = {};
    if (scope !== undefined) {
      const teamOid = this.tryOid(scope.teamId);
      const datasetOid = this.tryOid(scope.datasetId);
      const collectionOid = this.tryOid(scope.collectionId);
      if (teamOid === null || datasetOid === null || collectionOid === null) {
        return null;
      }
      scopeFilter = {
        teamId: teamOid,
        datasetId: datasetOid,
        collectionId: collectionOid
      };
    }

    const doc = await this.model
      .findOne(
        {
          ...scopeFilter,
          _id: idOid,
          indexStatus: {
            $in: [...datasetDataDocumentWorkStatuses, ...datasetDataRebuildFailedStatuses]
          }
        },
        DATASET_DATA_FULL_PROJECTION,
        readOpts
      )
      .lean();
    return doc !== null ? this.parseRow(doc) : null;
  }

  async findEditableTrainingItem({
    teamId,
    datasetId,
    collectionId,
    taskId,
    onlyWithError,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId: string;
    onlyWithError: boolean;
  } & DbReadOptions): Promise<DatasetDataEditableTrainingItemDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    const taskOid = this.tryOid(taskId);
    if (teamOid === null || datasetOid === null || collectionOid === null || taskOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: collectionOid,
          _id: taskOid,
          ...(onlyWithError ? { indexError: true } : {}),
          indexStatus: { $in: [...datasetDataDocumentTrainingStatuses] }
        },
        DATASET_DATA_EDITABLE_TRAINING_PROJECTION,
        readOpts
      )
      .lean();
    return doc !== null ? this.parseRow(doc, DatasetDataEditableTrainingItemReadSchema) : null;
  }

  async findEnhancementStateById({
    id,
    teamId,
    datasetId,
    collectionId,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbReadOptions): Promise<DatasetDataEnhancementStateDTO | null> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica !== true
    });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (idOid === null || teamOid === null || datasetOid === null || collectionOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: idOid,
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: collectionOid
        },
        DATASET_DATA_ENHANCEMENT_STATE_PROJECTION,
        readOpts
      )
      .lean();
    return doc !== null ? this.parseRow(doc, DatasetDataEnhancementStateReadSchema) : null;
  }

  async commitEnhancementStage({
    id,
    teamId,
    datasetId,
    collectionId,
    expectedStatus,
    nextStatus,
    patch,
    draftIndexes,
    tx
  }: {
    id: string;
    teamId: string;
    datasetId: string;
    collectionId: string;
    expectedStatus: DatasetDataIndexStageEnum;
    nextStatus: DatasetDataIndexStageEnum;
    patch?: { q?: string; imageDescMap?: Record<string, string> };
    draftIndexes?: readonly DatasetDataDraftIndexWriteInput[];
  } & DbWriteOptions): Promise<'committed' | 'already_committed' | 'aborted'> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (idOid === null || teamOid === null || datasetOid === null || collectionOid === null) {
      return 'aborted';
    }

    const dataScope: FilterQuery<DatasetDataMongoDoc> = {
      _id: idOid,
      teamId: teamOid,
      datasetId: datasetOid,
      collectionId: collectionOid
    };

    const parsedDraftIndexes = draftIndexes?.map((item) =>
      DatasetDataDraftIndexWriteSchema.parse(item)
    );
    const setPayload: Record<string, unknown> = {
      indexStatus: nextStatus,
      ...(patch?.q !== undefined ? { q: patch.q } : {}),
      ...(patch?.imageDescMap !== undefined ? { imageDescMap: patch.imageDescMap } : {})
    };

    const res = await this.model.updateOne(
      { ...dataScope, indexStatus: expectedStatus, indexError: { $ne: true } },
      {
        $set: setPayload,
        ...(parsedDraftIndexes && parsedDraftIndexes.length > 0
          ? { $push: { draftIndexes: { $each: parsedDraftIndexes } } }
          : {})
      },
      txOpts
    );
    if ((res.matchedCount ?? 0) > 0) {
      return 'committed';
    }

    const latest = await this.model
      .findOne(dataScope, DATASET_DATA_ENHANCEMENT_STATE_PROJECTION, txOpts)
      .lean();
    if (latest === null) {
      return 'aborted';
    }
    const parsedLatest = this.parseRow(latest, DatasetDataEnhancementStateReadSchema);
    return parsedLatest.indexError !== true && parsedLatest.indexStatus !== expectedStatus
      ? 'already_committed'
      : 'aborted';
  }

  async markRunnableWorkItemFailed({
    teamId,
    datasetId,
    collectionId,
    id,
    expectedStatus,
    synonymEnabled,
    errorMsg,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    expectedStatus?: string;
    synonymEnabled: boolean;
    errorMsg: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    const idOid = this.tryOid(id);
    if (teamOid === null || datasetOid === null || collectionOid === null || idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        collectionId: collectionOid,
        ...buildRunnableIndexMatch(synonymEnabled),
        _id: idOid,
        ...(expectedStatus !== undefined ? { indexStatus: expectedStatus } : {})
      },
      { $set: { indexError: true, indexErrorMsg: errorMsg } },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async advanceRunnableWorkItemStage({
    teamId,
    datasetId,
    collectionId,
    id,
    expectedStatus,
    nextStatus,
    synonymEnabled,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    expectedStatus: DatasetDataIndexStageEnum;
    nextStatus: DatasetDataIndexStageEnum;
    synonymEnabled: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    const idOid = this.tryOid(id);
    if (teamOid === null || datasetOid === null || collectionOid === null || idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        collectionId: collectionOid,
        ...buildRunnableIndexMatch(synonymEnabled),
        _id: idOid,
        indexStatus: expectedStatus
      },
      { $set: { indexStatus: nextStatus } },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async markCollectionsRebuildPending({
    teamId,
    datasetId,
    collectionIds,
    indexStatus,
    synonymVersion,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    indexStatus:
      | DatasetDataIndexStageEnum.rebuildIndexPending
      | DatasetDataIndexStageEnum.rebuildSynonymPending;
    synonymVersion?: number;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOids = this.validUniqueOids(collectionIds);
    if (teamOid === null || datasetOid === null || collectionOids.length === 0) {
      return 0;
    }

    const res = await this.model.updateMany(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        collectionId: buildEqOrInFilter(collectionOids),
        ...buildRebuildableDataMatch(synonymVersion)
      },
      {
        $set: { indexStatus },
        $unset: {
          indexError: '',
          indexErrorMsg: '',
          trainingIndexSize: '',
          synonymRebuildingVersion: ''
        }
      },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async advanceImageParseWithEdit({
    teamId,
    datasetId,
    collectionId,
    taskId,
    onlyWithError,
    edit,
    nextStatus,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId?: string;
    onlyWithError: boolean;
    edit: { q?: string; a?: string; chunkIndex?: number };
    nextStatus: DatasetDataIndexStageEnum.auto | DatasetDataIndexStageEnum.index;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null) {
      return 0;
    }

    let taskOid: Types.ObjectId | undefined;
    if (taskId !== undefined) {
      const parsed = this.tryOid(taskId);
      if (parsed === null) return 0;
      taskOid = parsed;
    }

    const res = await this.model.updateOne(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        collectionId: collectionOid,
        ...(taskOid !== undefined ? { _id: taskOid } : {}),
        ...(onlyWithError ? { indexError: true } : {}),
        indexStatus: DatasetDataIndexStageEnum.imageParse
      },
      {
        $set: {
          ...omitUndefinedFields(edit),
          indexStatus: nextStatus
        },
        $unset: { indexError: '', indexErrorMsg: '' }
      },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async retryEditableDocumentTrainingItems({
    teamId,
    datasetId,
    collectionId,
    taskId,
    onlyWithError,
    edit,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId?: string;
    onlyWithError: boolean;
    edit: { q?: string; a?: string; chunkIndex?: number };
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null) {
      return 0;
    }

    let taskOid: Types.ObjectId | undefined;
    if (taskId !== undefined) {
      const parsed = this.tryOid(taskId);
      if (parsed === null) return 0;
      taskOid = parsed;
    }

    const res = await this.model.updateMany(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        collectionId: collectionOid,
        ...(taskOid !== undefined ? { _id: taskOid } : {}),
        ...(onlyWithError ? { indexError: true } : {}),
        indexStatus: { $in: [...datasetDataDocumentTrainingStatuses] }
      },
      {
        $set: omitUndefinedFields(edit),
        $unset: { indexError: '', indexErrorMsg: '' }
      },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async retryFailedTrainingItems({
    teamId,
    datasetId,
    collectionId,
    taskId,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId?: string;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null) {
      return 0;
    }

    let taskOid: Types.ObjectId | undefined;
    if (taskId !== undefined) {
      const parsed = this.tryOid(taskId);
      if (parsed === null) return 0;
      taskOid = parsed;
    }

    const res = await this.model.updateMany(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        collectionId: collectionOid,
        ...(taskOid !== undefined ? { _id: taskOid } : {}),
        $or: [
          { indexStatus: { $in: datasetDataDocumentWorkStatuses }, indexError: true },
          { indexStatus: { $in: datasetDataRebuildFailedStatuses } }
        ]
      },
      [
        {
          $set: {
            indexStatus: {
              $switch: {
                branches: [
                  {
                    case: {
                      $eq: ['$indexStatus', DatasetDataIndexStatusEnum.rebuildIndexFailed]
                    },
                    then: DatasetDataIndexStageEnum.rebuildIndexPending
                  },
                  {
                    case: {
                      $eq: ['$indexStatus', DatasetDataIndexStatusEnum.rebuildSynonymFailed]
                    },
                    then: DatasetDataIndexStageEnum.rebuildSynonymPending
                  }
                ],
                default: '$indexStatus'
              }
            },
            indexError: '$$REMOVE',
            indexErrorMsg: '$$REMOVE'
          }
        }
      ],
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async markCancelledInitialTrainingError({
    teamId,
    datasetId,
    collectionId,
    id,
    errorMsg,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    errorMsg: string;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    const idOid = this.tryOid(id);
    if (teamOid === null || datasetOid === null || collectionOid === null || idOid === null) {
      return 0;
    }

    const res = await this.model.updateOne(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        collectionId: collectionOid,
        _id: idOid,
        indexStatus: {
          $in: [...datasetDataDocumentWorkStatuses, ...datasetDataRebuildFailedStatuses]
        }
      },
      {
        $set: {
          indexStatus: DatasetDataIndexStatusEnum.error,
          indexErrorMsg: errorMsg
        },
        $unset: { indexError: '' }
      },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateDatasetDataWriteInput[];
  } & DbWriteOptions): Promise<DatasetDataDTO[]> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return [];
    }

    const now = new Date();
    const docsToInsert = items.map((item) => {
      const parsed = CreateDatasetDataWriteSchema.parse(item);
      return {
        _id: this.oid(parsed._id ?? createEntityId()),
        teamId: this.oid(parsed.teamId),
        tmbId: this.oid(parsed.tmbId),
        datasetId: this.oid(parsed.datasetId),
        collectionId: this.oid(parsed.collectionId),
        q: parsed.q ?? '',
        chunkIndex: parsed.chunkIndex ?? 0,
        indexes: parsed.indexes ?? [],
        createTime: parsed.createTime ?? now,
        updateTime: parsed.updateTime ?? now,
        ...omitUndefinedFields({
          a: parsed.a,
          imageId: parsed.imageId,
          imageDescMap: parsed.imageDescMap,
          metadata: parsed.metadata,
          history: parsed.history,
          draftIndexes: parsed.draftIndexes,
          indexStatus: parsed.indexStatus,
          indexError: parsed.indexError,
          indexErrorMsg: parsed.indexErrorMsg,
          trainingIndexSize: parsed.trainingIndexSize,
          synonymVersion: parsed.synonymVersion,
          synonymRebuildingVersion: parsed.synonymRebuildingVersion
        })
      };
    });

    return this.insertChunked({
      docs: docsToInsert,
      txOpts
    });
  }

  async updateContentAndIndexes({
    id,
    q,
    a,
    indexes,
    metadata,
    imageDescMap,
    history,
    expectedVectorIds,
    expectedUpdateTime,
    expectedIndexStatus,
    expectedIndexErrorMode,
    synonymVersion,
    clearSynonymRebuildingVersion = false,
    updateTime,
    tx
  }: {
    id: string;
    q: string;
    a: string;
    indexes: readonly DatasetDataIndexItemWriteInput[];
    metadata?: Record<string, unknown>;
    imageDescMap?: Record<string, string>;
    history?: readonly DatasetDataHistoryWriteInput[];
    expectedVectorIds?: readonly string[];
    expectedUpdateTime?: Date | null;
    expectedIndexStatus?: string;
    expectedIndexErrorMode?: 'error' | 'notError';
    synonymVersion?: number;
    clearSynonymRebuildingVersion?: boolean;
    updateTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) return 0;

    const parsedIndexes = indexes.map((item) => DatasetDataIndexItemWriteSchema.parse(item));
    const parsedHistory = history?.map((entry) => DatasetDataHistoryWriteSchema.parse(entry));

    const filter: FilterQuery<DatasetDataMongoDoc> = {
      _id: idOid,
      ...buildIndexSnapshotFilter(expectedVectorIds),
      ...(expectedUpdateTime !== undefined
        ? buildExpectedUpdateTimeFilter(expectedUpdateTime)
        : {}),
      ...(expectedIndexStatus !== undefined ? { indexStatus: expectedIndexStatus } : {}),
      ...(expectedIndexErrorMode === 'error'
        ? { indexError: true }
        : expectedIndexErrorMode === 'notError'
          ? { indexError: { $ne: true } }
          : {})
    };

    const setPayload: Record<string, unknown> = {
      q,
      a,
      indexes: parsedIndexes,
      updateTime: updateTime ?? new Date(),
      ...(parsedHistory !== undefined ? { history: parsedHistory } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(imageDescMap !== undefined ? { imageDescMap } : {}),
      ...(synonymVersion !== undefined ? { synonymVersion } : {})
    };

    const unsetPayload: Record<string, ''> = {
      draftIndexes: '',
      indexStatus: '',
      indexError: '',
      trainingIndexSize: '',
      indexErrorMsg: '',
      ...(clearSynonymRebuildingVersion ? { synonymRebuildingVersion: '' } : {})
    };

    const res = await this.model.updateOne(
      filter,
      { $set: setPayload, $unset: unsetPayload },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async updateRebuiltIndexes({
    id,
    expectedVectorIds,
    expectedUpdateTime,
    indexes,
    updateTime,
    synonymVersion,
    clearSynonymRebuildingVersion = false,
    tx
  }: {
    id: string;
    expectedVectorIds?: readonly string[];
    expectedUpdateTime: Date | null;
    indexes: readonly DatasetDataIndexItemWriteInput[];
    updateTime?: Date;
    synonymVersion?: number;
    clearSynonymRebuildingVersion?: boolean;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) return 0;

    const parsedIndexes = indexes.map((item) => DatasetDataIndexItemWriteSchema.parse(item));
    const setPayload: Record<string, unknown> = {
      indexes: parsedIndexes,
      ...(updateTime !== undefined ? { updateTime } : {}),
      ...(synonymVersion !== undefined ? { synonymVersion } : {})
    };
    const unsetPayload: Record<string, ''> = {
      indexStatus: '',
      indexError: '',
      trainingIndexSize: '',
      indexErrorMsg: '',
      ...(clearSynonymRebuildingVersion ? { synonymRebuildingVersion: '' } : {})
    };

    const res = await this.model.updateOne(
      {
        _id: idOid,
        ...buildIndexSnapshotFilter(expectedVectorIds),
        ...buildExpectedUpdateTimeFilter(expectedUpdateTime)
      },
      { $set: setPayload, $unset: unsetPayload },
      txOpts
    );
    return res.matchedCount ?? 0;
  }

  async updateSystemIndexesAndContent({
    id,
    q,
    a,
    history,
    replaceAllIndexes,
    nextIndexes,
    expectedVectorIds,
    expectedUpdateTime,
    expectedIndexStatus,
    requireIndexError = false,
    synonymVersion,
    clearSynonymRebuildingVersion = false,
    updateTime,
    tx
  }: {
    id: string;
    q: string;
    a: string;
    history?: readonly DatasetDataHistoryWriteInput[];
    replaceAllIndexes: boolean;
    nextIndexes: readonly DatasetDataIndexItemWriteInput[];
    expectedVectorIds?: readonly string[];
    expectedUpdateTime?: Date | null;
    expectedIndexStatus?: string;
    requireIndexError?: boolean;
    synonymVersion?: number;
    clearSynonymRebuildingVersion?: boolean;
    updateTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) return 0;

    const parsedIndexes = nextIndexes.map((item) => DatasetDataIndexItemWriteSchema.parse(item));
    const parsedHistory = history?.map((entry) => DatasetDataHistoryWriteSchema.parse(entry));

    const filter: FilterQuery<DatasetDataMongoDoc> = {
      _id: idOid,
      ...buildIndexSnapshotFilter(expectedVectorIds, !replaceAllIndexes),
      ...(expectedVectorIds === undefined && !replaceAllIndexes
        ? { $expr: NOT_OBJECT_INDEXES_EXPR }
        : {}),
      ...(expectedUpdateTime !== undefined
        ? buildExpectedUpdateTimeFilter(expectedUpdateTime)
        : {}),
      ...(expectedIndexStatus !== undefined ? { indexStatus: expectedIndexStatus } : {}),
      ...(requireIndexError ? { indexError: true } : {})
    };

    const pipelineSet: Record<string, unknown> = {
      ...(parsedHistory !== undefined ? { history: { $literal: parsedHistory } } : {}),
      q: { $literal: q },
      a: { $literal: a },
      indexes: replaceAllIndexes
        ? { $literal: parsedIndexes }
        : {
            $concatArrays: [
              {
                $filter: {
                  input: SAFE_INDEXES_ARRAY_EXPR,
                  as: 'index',
                  cond: {
                    $not: [{ $in: ['$$index.type', [...datasetDataSystemIndexTypes]] }]
                  }
                }
              },
              { $literal: parsedIndexes }
            ]
          },
      draftIndexes: '$$REMOVE',
      indexStatus: '$$REMOVE',
      indexError: '$$REMOVE',
      trainingIndexSize: '$$REMOVE',
      indexErrorMsg: '$$REMOVE',
      ...(synonymVersion !== undefined ? { synonymVersion: { $literal: synonymVersion } } : {}),
      ...(clearSynonymRebuildingVersion ? { synonymRebuildingVersion: '$$REMOVE' } : {}),
      updateTime: { $literal: updateTime ?? new Date() }
    };

    const res = await this.model.updateOne(filter, [{ $set: pipelineSet }], txOpts);
    return res.modifiedCount ?? 0;
  }

  async replaceCustomIndex({
    id,
    oldVectorId,
    newIndex,
    expectedUpdateTime,
    updateTime,
    tx
  }: {
    id: string;
    oldVectorId: string;
    newIndex: DatasetDataIndexItemWriteInput;
    expectedUpdateTime?: Date | null;
    updateTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) return 0;

    const parsedIndex = DatasetDataIndexItemWriteSchema.parse(newIndex);
    const res = await this.model.updateOne(
      {
        _id: idOid,
        ...(expectedUpdateTime !== undefined
          ? buildExpectedUpdateTimeFilter(expectedUpdateTime)
          : {}),
        'indexes.dataId': oldVectorId
      },
      {
        $set: {
          'indexes.$': parsedIndex,
          updateTime: updateTime ?? new Date()
        }
      },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async prependCustomIndex({
    id,
    newIndex,
    expectedUpdateTime,
    updateTime,
    tx
  }: {
    id: string;
    newIndex: DatasetDataIndexItemWriteInput;
    expectedUpdateTime?: Date | null;
    updateTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) return 0;

    const parsedIndex = DatasetDataIndexItemWriteSchema.parse(newIndex);
    const res = await this.model.updateOne(
      {
        _id: idOid,
        ...(expectedUpdateTime !== undefined
          ? buildExpectedUpdateTimeFilter(expectedUpdateTime)
          : {})
      },
      {
        $push: {
          indexes: {
            $each: [parsedIndex],
            $position: 0
          }
        },
        $set: {
          updateTime: updateTime ?? new Date()
        }
      },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async removeCustomIndex({
    id,
    vectorId,
    updateTime,
    tx
  }: {
    id: string;
    vectorId: string;
    updateTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) return 0;

    const update: UpdateQuery<DatasetDataMongoDoc> = {
      $pull: {
        indexes: { dataId: vectorId }
      },
      $set: {
        updateTime: updateTime ?? new Date()
      }
    };

    // 历史脏行 indexes 可能缺失或为 null；用 $type: 'array' 守卫避免 Mongo $pull 报错 16837。
    const res = await this.model.updateOne(
      {
        _id: idOid,
        indexes: { $type: 'array' }
      },
      update,
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async deleteById({ id, tx }: { id: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) return 0;

    const res = await this.model.deleteOne({ _id: idOid }, txOpts);
    return res.deletedCount ?? 0;
  }

  async deleteByIds({
    teamId,
    datasetId,
    collectionId,
    ids,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    ids: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const colOid = this.tryOid(collectionId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || datasetOid === null || colOid === null || idOids.length === 0) {
      return 0;
    }

    let deletedTotal = 0;
    for (const chunk of this.chunkBatch(idOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const res = await this.model.deleteMany(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: colOid,
          _id: buildEqOrInFilter(chunk)
        },
        txOpts
      );
      deletedTotal += res.deletedCount ?? 0;
    }
    return deletedTotal;
  }

  async deleteByScope({
    scope,
    maxTimeMs,
    tx
  }: {
    scope: DatasetDataDeleteScope;
    maxTimeMs?: number;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const filter: FilterQuery<DatasetDataMongoDoc> = {};

    if (scope.teamId !== undefined) {
      const teamOid = this.tryOid(scope.teamId);
      if (teamOid === null) return 0;
      filter.teamId = teamOid;
    }

    const datasetScope = this.buildEntityScopeFilter({
      singleId: scope.datasetId,
      multiIds: scope.datasetIds
    });
    if (datasetScope === null) return 0;
    if (datasetScope !== undefined) {
      filter.datasetId = datasetScope;
    }

    const collectionScope = this.buildEntityScopeFilter({
      singleId: scope.collectionId,
      multiIds: scope.collectionIds
    });
    if (collectionScope === null) return 0;
    if (collectionScope !== undefined) {
      filter.collectionId = collectionScope;
    }

    if (
      filter.teamId === undefined &&
      filter.datasetId === undefined &&
      filter.collectionId === undefined
    ) {
      return 0;
    }

    const res =
      maxTimeMs !== undefined && Number.isFinite(maxTimeMs) && maxTimeMs > 0
        ? await this.model.deleteMany(filter, txOpts).maxTimeMS(maxTimeMs)
        : await this.model.deleteMany(filter, txOpts);
    return res.deletedCount ?? 0;
  }
}
