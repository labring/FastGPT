import type { PipelineStage, Types } from 'mongoose';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum,
  trainingModeRankMap
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetCollectionTrainingPausedStatusSchema,
  type DatasetCollectionTrainingPausedStatus
} from '@fastgpt/global/core/dataset/type';
import { DatasetDataIndexStatusEnum } from '@fastgpt/global/core/dataset/data/constants';
import {
  datasetDataRebuildFailedStatuses,
  datasetDataRebuildIndexProcessingStatuses,
  datasetDataRebuildSynonymProcessingStatuses,
  datasetDataTrainingStatuses
} from '@fastgpt/global/core/dataset/data/utils';
import { MongoRepositoryBase, type MongoReadOpts } from '../../../mongo/base';
import { clampQueryLimit, clampQueryOffset } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';
import {
  DatasetTrainingErrorCollectionReadSchema,
  DatasetTrainingErrorItemReadSchema,
  type DatasetTrainingErrorCollectionPage,
  type DatasetTrainingErrorCollectionPageInput,
  type DatasetTrainingErrorItemDTO,
  type DatasetTrainingErrorPageInput,
  type DatasetTrainingErrorRepository,
  type DatasetTrainingErrorScope
} from '../repo.type';
import {
  datasetTrainingErrorMongoCollection,
  type DatasetTrainingErrorCollectionMongoDoc
} from './schema';

const DATASET_TRAINING_ERROR_COLLECTION_PROJECTION = {
  _id: 1,
  name: 1,
  type: 1,
  fileId: 1,
  rawLink: 1,
  externalFileId: 1,
  externalFileUrl: 1,
  apiFileId: 1
} as const;

const MAX_PAGE_LIMIT = 500;
const EPOCH = new Date(0);
const BLOCKED_LOCK_TIME = new Date('2050-01-01');
const PAUSED_TRAINING_STATUSES = [...DatasetCollectionTrainingPausedStatusSchema.options];

type PausedCollections = {
  unpaidIds: Types.ObjectId[];
  capacityIds: Types.ObjectId[];
  allIds: Types.ObjectId[];
  statusById: Map<string, DatasetCollectionTrainingPausedStatus>;
};

/** 集合错误与知识库错误统一排序，详情和翻页使用同一个顺序。 */
const pageTrainingErrors = (offset: number, limit: number): PipelineStage.FacetPipelineStage[] => [
  {
    $addFields: {
      modeRank: {
        $switch: {
          branches: Object.values(TrainingModeEnum).map((mode) => ({
            case: { $eq: ['$mode', mode] },
            then: trainingModeRankMap[mode]
          })),
          default: 999
        }
      }
    }
  },
  { $sort: { modeRank: 1, chunkIndex: 1, _id: 1 } },
  { $skip: offset },
  { $limit: limit },
  { $project: { modeRank: 0 } }
];

/** 在同一个 Mongo 业务库读取文档解析、QA 原文和分块的训练异常（跨集合只读 CQRS 视图）。 */
export class MongoDatasetTrainingErrorRepository
  extends MongoRepositoryBase<
    DatasetTrainingErrorCollectionMongoDoc,
    typeof DatasetTrainingErrorItemReadSchema
  >
  implements DatasetTrainingErrorRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetTrainingErrorMongoCollection,
      readSchema: DatasetTrainingErrorItemReadSchema,
      runtime
    });
  }

  private resolveScopeIds(scope: DatasetTrainingErrorScope): {
    teamOid: Types.ObjectId;
    datasetOid: Types.ObjectId;
    collectionMatch?: Record<string, unknown>;
  } | null {
    const teamOid = this.tryOid(scope.teamId);
    const datasetOid = this.tryOid(scope.datasetId);
    if (teamOid === null || datasetOid === null) {
      return null;
    }

    let collectionMatch: Record<string, unknown> | undefined;
    if (scope.collectionId !== undefined) {
      const collectionOid = this.tryOid(scope.collectionId);
      if (collectionOid === null) {
        return null;
      }
      collectionMatch = { $eq: collectionOid };
    }
    if (scope.collectionIds !== undefined) {
      const validIds = this.validUniqueOids(scope.collectionIds);
      if (validIds.length === 0) {
        return null;
      }
      collectionMatch = {
        ...(collectionMatch ?? {}),
        $in: validIds
      };
    }

    return { teamOid, datasetOid, collectionMatch };
  }

  private buildReadOptions({
    useReadReplica = true
  }: {
    useReadReplica?: boolean;
  } = {}): MongoReadOpts & { readConcern: { level: 'local' } } {
    return {
      ...this.readOpts({ useReadReplica }),
      readConcern: { level: 'local' }
    };
  }

  private async findPausedCollections({
    teamOid,
    datasetOid,
    collectionMatch,
    readOpts
  }: {
    teamOid: Types.ObjectId;
    datasetOid: Types.ObjectId;
    collectionMatch?: Record<string, unknown>;
    readOpts: MongoReadOpts & { readConcern: { level: 'local' } };
  }): Promise<PausedCollections> {
    const pausedCollections = await this.model.aggregate<{
      _id: Types.ObjectId;
      status: DatasetCollectionTrainingPausedStatus;
    }>(
      [
        {
          $match: {
            teamId: teamOid,
            datasetId: datasetOid,
            ...(collectionMatch !== undefined ? { _id: collectionMatch } : {}),
            'training.status': { $in: PAUSED_TRAINING_STATUSES }
          }
        },
        { $project: { _id: 1, status: '$training.status' } }
      ],
      readOpts
    );
    const unpaidIds: Types.ObjectId[] = [];
    const capacityIds: Types.ObjectId[] = [];
    const allIds: Types.ObjectId[] = [];
    const statusById = new Map<string, DatasetCollectionTrainingPausedStatus>();
    for (const { _id, status } of pausedCollections) {
      allIds.push(_id);
      statusById.set(_id.toHexString(), status);
      if (status === 'paused_unpaid') unpaidIds.push(_id);
      else if (status === 'paused_capacity') capacityIds.push(_id);
    }
    return { unpaidIds, capacityIds, allIds, statusById };
  }

  /** 检查授权范围内是否有最终失败或额度暂停阻塞的工作项。 */
  async hasErrors(
    scope: DatasetTrainingErrorScope,
    options?: { useReadReplica?: boolean }
  ): Promise<boolean> {
    const readOpts = this.buildReadOptions(options);
    const resolved = this.resolveScopeIds(scope);
    if (resolved === null) {
      return false;
    }

    const paused = await this.findPausedCollections({ ...resolved, readOpts });
    const [result] = await this.model.aggregate(
      [
        ...this.buildTrainingErrorPipeline({ ...resolved, paused, summaryOnly: true }),
        { $limit: 1 }
      ],
      readOpts
    );
    return result !== undefined;
  }

  /** 页内 ID 和总数在同次聚合中读取，正文逐条返回以避免整页触及 BSON 大小上限。 */
  async getItemPage({
    scope,
    offset,
    limit,
    useReadReplica = true
  }: DatasetTrainingErrorPageInput): Promise<{
    items: DatasetTrainingErrorItemDTO[];
    total: number;
  }> {
    const readOpts = this.buildReadOptions({ useReadReplica });
    const resolved = this.resolveScopeIds(scope);
    if (resolved === null) {
      return { items: [], total: 0 };
    }
    if (!Number.isFinite(limit) || limit <= 0) {
      return { items: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, { defaultLimit: 20, maxLimit: MAX_PAGE_LIMIT });
    const paused = await this.findPausedCollections({ ...resolved, readOpts });

    const [result] = await this.model.aggregate<{
      items: { _id: Types.ObjectId }[];
      counts: { total: number }[];
    }>(
      [
        ...this.buildTrainingErrorPipeline({ ...resolved, paused, summaryOnly: true }),
        {
          $facet: {
            items: [...pageTrainingErrors(safeOffset, safeLimit), { $project: { _id: 1 } }],
            counts: [{ $count: 'total' }]
          }
        }
      ],
      readOpts
    );
    const total = result?.counts[0]?.total ?? 0;
    const itemIds = result?.items.map(({ _id }) => _id) ?? [];
    const items =
      itemIds.length > 0
        ? await this.listTrainingErrors({
            ...resolved,
            paused,
            limit: safeLimit,
            itemIds,
            readOpts
          })
        : [];
    return { items, total };
  }

  /** 在数据库分页选出有异常的集合，再分别读取每个集合的预览（复用同一次暂停集合查询消除 N+1 聚合）。 */
  async getCollectionPage({
    scope,
    offset,
    limit,
    itemLimit,
    useReadReplica = true
  }: DatasetTrainingErrorCollectionPageInput): Promise<DatasetTrainingErrorCollectionPage> {
    const readOpts = this.buildReadOptions({ useReadReplica });
    const resolved = this.resolveScopeIds(scope);
    if (resolved === null) {
      return { list: [], total: 0 };
    }
    if (!Number.isFinite(limit) || limit <= 0) {
      return { list: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, { defaultLimit: 20, maxLimit: MAX_PAGE_LIMIT });
    const safeItemLimit =
      Number.isFinite(itemLimit) && itemLimit > 0
        ? clampQueryLimit(itemLimit, { defaultLimit: 10, maxLimit: MAX_PAGE_LIMIT })
        : 0;

    // 一次查出暂停集合，后续集合预览直接复用，避免 N+1 次重复聚合。
    const paused = await this.findPausedCollections({ ...resolved, readOpts });

    const [result] = await this.model.aggregate<{
      list: { _id: Types.ObjectId; errorCount: number }[];
      counts: { total: number }[];
    }>(
      [
        ...this.buildTrainingErrorPipeline({ ...resolved, paused, summaryOnly: true }),
        { $group: { _id: '$collectionId', errorCount: { $sum: 1 } } },
        {
          $facet: {
            list: [{ $sort: { _id: 1 } }, { $skip: safeOffset }, { $limit: safeLimit }],
            counts: [{ $count: 'total' }]
          }
        }
      ],
      readOpts
    );
    const total = result?.counts[0]?.total ?? 0;
    const stats = result?.list ?? [];
    if (stats.length === 0 || safeItemLimit === 0) {
      return { list: [], total };
    }

    const fetchCollections = () =>
      this.model
        .find(
          {
            teamId: resolved.teamOid,
            datasetId: resolved.datasetOid,
            _id: { $in: stats.map(({ _id }) => _id) },
            type: { $ne: DatasetCollectionTypeEnum.folder }
          },
          DATASET_TRAINING_ERROR_COLLECTION_PROJECTION,
          readOpts
        )
        .lean();

    const fetchPreviews = (): Promise<DatasetTrainingErrorItemDTO[][]> =>
      Promise.all(
        stats.map(({ _id: colOid }) => {
          const status = paused.statusById.get(colOid.toHexString());
          const colPaused: PausedCollections = status
            ? {
                unpaidIds: status === 'paused_unpaid' ? [colOid] : [],
                capacityIds: status === 'paused_capacity' ? [colOid] : [],
                allIds: [colOid],
                statusById: new Map([[colOid.toHexString(), status]])
              }
            : { unpaidIds: [], capacityIds: [], allIds: [], statusById: new Map() };
          return this.listTrainingErrors({
            teamOid: resolved.teamOid,
            datasetOid: resolved.datasetOid,
            collectionMatch: { $eq: colOid },
            paused: colPaused,
            limit: safeItemLimit,
            readOpts
          });
        })
      );

    const [collections, previews] = await Promise.all([fetchCollections(), fetchPreviews()]);

    const collectionMap = new Map(
      this.parseList(collections, DatasetTrainingErrorCollectionReadSchema).map((collection) => [
        collection._id,
        collection
      ])
    );
    const list = stats.flatMap(({ _id, errorCount }, index) => {
      const collection = collectionMap.get(_id.toHexString());
      const items = previews[index];
      if (!collection || items.length === 0) return [];

      return [{ collection, items, errorCount }];
    });
    return { list, total };
  }

  private async listTrainingErrors({
    teamOid,
    datasetOid,
    collectionMatch,
    paused,
    limit,
    itemIds,
    readOpts
  }: {
    teamOid: Types.ObjectId;
    datasetOid: Types.ObjectId;
    collectionMatch?: Record<string, unknown>;
    paused: PausedCollections;
    limit: number;
    itemIds?: Types.ObjectId[];
    readOpts: MongoReadOpts & { readConcern?: { level: 'local' } };
  }): Promise<DatasetTrainingErrorItemDTO[]> {
    const rows = await this.model.aggregate(
      [
        ...this.buildTrainingErrorPipeline({
          teamOid,
          datasetOid,
          collectionMatch,
          paused,
          itemIds
        }),
        ...pageTrainingErrors(0, limit)
      ],
      readOpts
    );
    return this.parseList(rows);
  }

  /** 解析、QA 原文和分块在同一条聚合管道内合并后排序和分页（DAL 仅输出结构化 `pausedStatus`，不含 UI 文案）。 */
  private buildTrainingErrorPipeline({
    teamOid,
    datasetOid,
    collectionMatch,
    paused,
    summaryOnly = false,
    itemIds
  }: {
    teamOid: Types.ObjectId;
    datasetOid: Types.ObjectId;
    collectionMatch?: Record<string, unknown>;
    paused: PausedCollections;
    summaryOnly?: boolean;
    itemIds?: Types.ObjectId[];
  }): PipelineStage[] {
    const datasetScope = {
      teamId: teamOid,
      datasetId: datasetOid
    };
    const scope = {
      ...datasetScope,
      ...(collectionMatch !== undefined ? { collectionId: collectionMatch } : {}),
      ...(itemIds !== undefined ? { _id: { $in: itemIds } } : {})
    };
    const collectionScope = {
      ...datasetScope,
      ...(collectionMatch !== undefined ? { _id: collectionMatch } : {})
    };
    const isPausedCollection = { $in: ['$collectionId', paused.allIds] };
    const collectionPausedStatusExpr = {
      $cond: [
        { $in: ['$collectionId', paused.unpaidIds] },
        'paused_unpaid',
        {
          $cond: [{ $in: ['$collectionId', paused.capacityIds] }, 'paused_capacity', '$$REMOVE']
        }
      ]
    };

    // 旧队列的调度字段继续以固定值返回，额度暂停沿用原阻塞标记。
    const compatibilityFields = {
      teamId: 1,
      tmbId: 1,
      datasetId: 1,
      collectionId: 1,
      q: { $ifNull: ['$q', ''] },
      a: { $ifNull: ['$a', ''] },
      chunkIndex: { $ifNull: ['$chunkIndex', 0] },
      expireAt: { $literal: EPOCH },
      lockTime: { $cond: [isPausedCollection, BLOCKED_LOCK_TIME, EPOCH] },
      retryCount: { $literal: 0 },
      weight: { $literal: 0 }
    };

    const dataModeExpr = {
      $switch: {
        branches: [
          {
            case: {
              $in: [
                '$indexStatus',
                [
                  ...datasetDataRebuildIndexProcessingStatuses,
                  DatasetDataIndexStatusEnum.rebuildIndexFailed
                ]
              ]
            },
            then: TrainingModeEnum.rebuildIndex
          },
          {
            case: {
              $in: [
                '$indexStatus',
                [
                  ...datasetDataRebuildSynonymProcessingStatuses,
                  DatasetDataIndexStatusEnum.rebuildSynonymFailed
                ]
              ]
            },
            then: TrainingModeEnum.rebuildSynonym
          }
        ],
        default: '$indexStatus'
      }
    };

    return [
      {
        $match: {
          ...collectionScope,
          ...(itemIds !== undefined ? { $and: [{ _id: { $in: itemIds } }] } : {}),
          $or: [
            { 'training.parse.status': 'error' },
            {
              'training.status': { $in: PAUSED_TRAINING_STATUSES },
              'training.parse.status': 'active'
            }
          ]
        }
      },
      {
        $project: summaryOnly
          ? {
              collectionId: '$_id',
              mode: { $literal: TrainingModeEnum.parse },
              chunkIndex: { $literal: 0 }
            }
          : {
              ...compatibilityFields,
              collectionId: '$_id',
              mode: { $literal: TrainingModeEnum.parse },
              indexes: { $literal: [] },
              lockTime: {
                $cond: [
                  { $in: ['$training.status', PAUSED_TRAINING_STATUSES] },
                  BLOCKED_LOCK_TIME,
                  EPOCH
                ]
              },
              pausedStatus: {
                $cond: [
                  { $ne: ['$training.parse.status', 'error'] },
                  '$training.status',
                  '$$REMOVE'
                ]
              },
              errorMsg: {
                $cond: [
                  { $eq: ['$training.parse.status', 'error'] },
                  '$training.parse.errorMsg',
                  '$$REMOVE'
                ]
              }
            }
      },
      {
        $unionWith: {
          coll: DAL_MONGO_COLLECTION_NAMES.datasetQaTrainings,
          pipeline: [
            {
              $match: {
                ...scope,
                $or: [
                  { status: 'error' },
                  { collectionId: { $in: paused.allIds }, status: 'active' }
                ]
              }
            },
            {
              $project: summaryOnly
                ? {
                    collectionId: 1,
                    mode: { $literal: TrainingModeEnum.qa },
                    chunkIndex: { $ifNull: ['$chunkIndex', 0] }
                  }
                : {
                    ...compatibilityFields,
                    mode: { $literal: TrainingModeEnum.qa },
                    dataMetadata: 1,
                    indexes: { $literal: [] },
                    pausedStatus: {
                      $cond: [{ $ne: ['$status', 'error'] }, collectionPausedStatusExpr, '$$REMOVE']
                    },
                    errorMsg: {
                      $cond: [{ $eq: ['$status', 'error'] }, '$errorMsg', '$$REMOVE']
                    }
                  }
            }
          ]
        }
      },
      {
        $unionWith: {
          coll: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
          pipeline: [
            {
              $match: {
                ...scope,
                indexStatus: { $in: datasetDataTrainingStatuses },
                $or: [
                  { indexError: true },
                  { indexStatus: { $in: datasetDataRebuildFailedStatuses } },
                  { collectionId: { $in: paused.allIds } }
                ]
              }
            },
            {
              $project: summaryOnly
                ? {
                    collectionId: 1,
                    mode: dataModeExpr,
                    chunkIndex: { $ifNull: ['$chunkIndex', 0] }
                  }
                : {
                    ...compatibilityFields,
                    mode: dataModeExpr,
                    dataId: '$_id',
                    imageId: 1,
                    imageDescMap: 1,
                    dataMetadata: '$metadata',
                    indexSize: '$trainingIndexSize',
                    indexes: { $ifNull: ['$draftIndexes', { $ifNull: ['$indexes', []] }] },
                    pausedStatus: {
                      $cond: [
                        {
                          $or: [
                            { $eq: ['$indexError', true] },
                            { $in: ['$indexStatus', datasetDataRebuildFailedStatuses] }
                          ]
                        },
                        '$$REMOVE',
                        collectionPausedStatusExpr
                      ]
                    },
                    errorMsg: {
                      $cond: [
                        {
                          $or: [
                            { $eq: ['$indexError', true] },
                            { $in: ['$indexStatus', datasetDataRebuildFailedStatuses] }
                          ]
                        },
                        { $ifNull: ['$indexErrorMsg', ''] },
                        '$$REMOVE'
                      ]
                    }
                  }
            }
          ]
        }
      }
    ];
  }
}
