import type { PipelineStage, Types } from 'mongoose';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum,
  trainingModeRankMap
} from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStatusEnum } from '@fastgpt/global/core/dataset/data/constants';
import {
  datasetDataRebuildFailedStatuses,
  datasetDataRebuildIndexProcessingStatuses,
  datasetDataRebuildSynonymProcessingStatuses,
  datasetDataTrainingStatuses
} from '@fastgpt/global/core/dataset/data/utils';
import {
  TrainingErrorItemSchema,
  type TrainingErrorItemType
} from '@fastgpt/global/openapi/core/dataset/training/api';
import { MongoRepositoryBase } from '../../../mongo/base';
import { DatasetQaTrainingCollectionName } from '../../../mongo/datasetQaTrainingCollectionName';
import type { DbRuntime } from '../../../runtime';
import {
  DatasetTrainingErrorCollectionReadSchema,
  type DatasetTrainingErrorCollectionPage,
  type DatasetTrainingErrorCollectionPageInput,
  type DatasetTrainingErrorPageInput,
  type DatasetTrainingErrorRepository,
  type DatasetTrainingErrorScope
} from '../repo.type';
import {
  datasetCollectionApiSyncMongoCollection,
  type DatasetCollectionApiSyncMongoDoc
} from './schema';

// 分块写入沿用存量模型，聚合使用其现有物理集合。
const DatasetDataCollectionName = 'dataset_datas';
const readFromSecondary = {
  readPreference: 'secondaryPreferred',
  readConcern: { level: 'local' }
} as const;
const epoch = new Date(0);
const BLOCKED_LOCK_TIME = new Date('2050-01-01');
const unpaidError = i18nT('common:code_error.team_error.ai_points_not_enough');

/** 在同一个 Mongo 业务库读取文档轮次、QA 工作项和分块异常。 */
export class MongoDatasetTrainingErrorRepository
  extends MongoRepositoryBase<DatasetCollectionApiSyncMongoDoc, typeof TrainingErrorItemSchema>
  implements DatasetTrainingErrorRepository
{
  constructor(runtime: DbRuntime) {
    // 共用存量集合的 DAL Model 绑定，读取字段由查询投影指定。
    super({
      collection: datasetCollectionApiSyncMongoCollection,
      readSchema: TrainingErrorItemSchema,
      runtime
    });
  }

  /** 检查授权范围内是否有最终失败或欠费阻塞的工作项。 */
  async hasErrors(scope: DatasetTrainingErrorScope): Promise<boolean> {
    const [result] = await this.model.aggregate(
      [...(await this.getTrainingErrorPipeline(scope, { summaryOnly: true })), { $limit: 1 }],
      readFromSecondary
    );
    return result !== undefined;
  }

  /** 页内 ID 和总数在同次聚合中读取，正文逐条返回以避免整页触及 BSON 大小上限。 */
  async getItemPage({
    scope,
    offset,
    limit
  }: DatasetTrainingErrorPageInput): Promise<{ items: TrainingErrorItemType[]; total: number }> {
    const [result] = await this.model.aggregate<{
      items: { _id: Types.ObjectId }[];
      counts: { total: number }[];
    }>(
      [
        ...(await this.getTrainingErrorPipeline(scope, { summaryOnly: true })),
        {
          $facet: {
            items: [...pageTrainingErrors(offset, limit), { $project: { _id: 1 } }],
            counts: [{ $count: 'total' }]
          }
        }
      ],
      readFromSecondary
    );
    const total = result?.counts[0]?.total ?? 0;
    const itemIds = result?.items.map(({ _id }) => _id) ?? [];
    const items = itemIds.length ? await this.listTrainingErrors({ scope, limit, itemIds }) : [];
    return { items, total };
  }

  /** 在数据库分页选出有异常的集合，再分别读取每个集合的预览。 */
  async getCollectionPage({
    scope,
    offset,
    limit,
    itemLimit
  }: DatasetTrainingErrorCollectionPageInput): Promise<DatasetTrainingErrorCollectionPage> {
    const [result] = await this.model.aggregate<{
      list: { _id: Types.ObjectId; errorCount: number }[];
      counts: { total: number }[];
    }>(
      [
        ...(await this.getTrainingErrorPipeline(scope, { summaryOnly: true })),
        { $group: { _id: '$collectionId', errorCount: { $sum: 1 } } },
        {
          $facet: {
            list: [{ $sort: { _id: 1 } }, { $skip: offset }, { $limit: limit }],
            counts: [{ $count: 'total' }]
          }
        }
      ],
      readFromSecondary
    );
    const total = result?.counts[0]?.total ?? 0;
    const stats = result?.list ?? [];
    if (stats.length === 0) return { list: [], total };

    const [collections, previews] = await Promise.all([
      this.model
        .find(
          {
            teamId: scope.teamId,
            datasetId: scope.datasetId,
            _id: { $in: stats.map(({ _id }) => _id) },
            type: { $ne: DatasetCollectionTypeEnum.folder }
          },
          'name type fileId rawLink externalFileId externalFileUrl apiFileId',
          readFromSecondary
        )
        .lean(),
      Promise.all(
        stats.map(({ _id }) =>
          this.listTrainingErrors({
            scope: { ...scope, collectionId: String(_id) },
            limit: itemLimit
          })
        )
      )
    ]);
    const collectionMap = new Map(
      this.parseList(collections, DatasetTrainingErrorCollectionReadSchema).map((collection) => [
        collection._id,
        collection
      ])
    );
    const list = stats.flatMap(({ _id, errorCount }, index) => {
      const collection = collectionMap.get(String(_id));
      const items = previews[index];
      if (!collection || items.length === 0) return [];

      return [{ collection, items, errorCount }];
    });
    return { list, total };
  }

  private async listTrainingErrors({
    scope,
    limit,
    itemIds
  }: {
    scope: DatasetTrainingErrorScope;
    limit: number;
    itemIds?: Types.ObjectId[];
  }): Promise<TrainingErrorItemType[]> {
    const rows = await this.model.aggregate(
      [
        ...(await this.getTrainingErrorPipeline(scope, { itemIds })),
        ...pageTrainingErrors(0, limit)
      ],
      readFromSecondary
    );
    return this.parseList(rows);
  }

  /** 解析、QA 原文和分块在同一条聚合管道内合并后排序和分页。 */
  private async getTrainingErrorPipeline(
    { teamId, datasetId, collectionId, collectionIds }: DatasetTrainingErrorScope,
    { summaryOnly = false, itemIds }: { summaryOnly?: boolean; itemIds?: Types.ObjectId[] }
  ): Promise<PipelineStage[]> {
    const datasetScope = {
      teamId: this.oid(teamId),
      datasetId: this.oid(datasetId)
    };
    const collectionMatch =
      collectionId !== undefined || collectionIds !== undefined
        ? {
            ...(collectionId !== undefined && { $eq: this.oid(collectionId) }),
            ...(collectionIds !== undefined && {
              $in: this.oids(collectionIds)
            })
          }
        : undefined;
    const scope = {
      ...datasetScope,
      ...(collectionMatch && { collectionId: collectionMatch }),
      ...(itemIds && { _id: { $in: itemIds } })
    };
    const collectionScope = { ...datasetScope, ...(collectionMatch && { _id: collectionMatch }) };
    const pausedCollections = await this.model.aggregate<{ _id: Types.ObjectId }>(
      [
        { $match: { ...collectionScope, 'training.status': 'paused_unpaid' } },
        { $project: { _id: 1 } }
      ],
      readFromSecondary
    );
    const pausedIds = pausedCollections.map(({ _id }) => _id);
    const paused = { $in: ['$collectionId', pausedIds] };

    // 旧队列的调度字段继续以固定值返回，欠费沿用原暂停标记。
    const compatibilityFields = {
      teamId: 1,
      tmbId: 1,
      datasetId: 1,
      collectionId: 1,
      q: { $ifNull: ['$q', ''] },
      a: { $ifNull: ['$a', ''] },
      chunkIndex: { $ifNull: ['$chunkIndex', 0] },
      expireAt: { $literal: epoch },
      lockTime: { $cond: [paused, BLOCKED_LOCK_TIME, epoch] },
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
          ...(itemIds && { $and: [{ _id: { $in: itemIds } }] }),
          $or: [
            { 'training.parse.status': 'error' },
            { 'training.status': 'paused_unpaid', 'training.parse.status': 'active' }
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
                $cond: [{ $eq: ['$training.status', 'paused_unpaid'] }, BLOCKED_LOCK_TIME, epoch]
              },
              errorMsg: {
                $cond: [
                  { $eq: ['$training.parse.status', 'error'] },
                  '$training.parse.errorMsg',
                  unpaidError
                ]
              }
            }
      },
      {
        $unionWith: {
          coll: DatasetQaTrainingCollectionName,
          pipeline: [
            {
              $match: {
                ...scope,
                $or: [{ status: 'error' }, { collectionId: { $in: pausedIds }, status: 'active' }]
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
                    errorMsg: { $cond: [{ $eq: ['$status', 'error'] }, '$errorMsg', unpaidError] }
                  }
            }
          ]
        }
      },
      {
        $unionWith: {
          coll: DatasetDataCollectionName,
          pipeline: [
            {
              $match: {
                ...scope,
                indexStatus: { $in: datasetDataTrainingStatuses },
                $or: [
                  { indexError: true },
                  { indexStatus: { $in: datasetDataRebuildFailedStatuses } },
                  { collectionId: { $in: pausedIds } }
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
                    errorMsg: {
                      $cond: [
                        {
                          $or: [
                            { $eq: ['$indexError', true] },
                            { $in: ['$indexStatus', datasetDataRebuildFailedStatuses] }
                          ]
                        },
                        { $ifNull: ['$indexErrorMsg', ''] },
                        unpaidError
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
