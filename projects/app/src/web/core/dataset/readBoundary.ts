import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import {
  normalizeFolderAccessModeItem,
  normalizeFolderListItem
} from '@/web/common/folder/readBoundary';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  ApiFileItemTypeReadSchema,
  type APIFileItemReadType
} from '@fastgpt/global/core/dataset/apiDataset/type';
import {
  ChunkSettingsReadSchema,
  CollectionTrainingStatusReadSchema,
  DatasetCollectionDataProcessModeOptionalReadSchema,
  DatasetCollectionSyncResultReadSchema,
  DatasetCollectionTrainingPausedStatusOptionalReadSchema,
  DatasetCollectionTypeReadSchema,
  DatasetDataIndexItemReadSchema,
  DatasetDataIndexStatusReadSchema,
  DatasetStatusReadSchema,
  DatasetTagSchema,
  DatasetTypeReadSchema,
  ExternalDatasetPluginEventsReadSchema,
  ExternalDatasetSupportedEventReadSchema,
  SearchScoreTypeReadSchema,
  TrainingModeReadSchema,
  type ChunkSettingsType,
  type CollectionTrainingStatusType,
  type DatasetCollectionItemType,
  type DatasetCollectionSyncResultRead,
  type DatasetDataItemType,
  type DatasetItemType,
  type DatasetListItemType,
  type DatasetTagType
} from '@fastgpt/global/core/dataset/type';
import type { ExternalDatasetPluginReadType } from '@fastgpt/global/openapi/core/dataset/api';
import type { GetApiDatasetSyncStateResponse } from '@fastgpt/global/openapi/core/dataset/apiDataset/api';
import {
  TrainingCountsSchema,
  type DatasetCollectionsListItemType,
  type GetCollectionTrainingDetailResponseType
} from '@fastgpt/global/openapi/core/dataset/collection/api';
import type {
  DatasetDataIndexResponse,
  GetDatasetDataListResponse,
  GetQuoteDataResponse
} from '@fastgpt/global/openapi/core/dataset/data/api';
import type { SearchDatasetResponse } from '@fastgpt/global/openapi/core/dataset/search/api';
import type {
  GetTrainingDataDetailResponse,
  TrainingErrorGroupType,
  TrainingErrorItemType
} from '@fastgpt/global/openapi/core/dataset/training/api';

const normalizeChunkSettingsFields = <T extends Partial<ChunkSettingsType>>(item: T): T => ({
  ...item,
  ...(item.trainingType !== undefined
    ? { trainingType: ChunkSettingsReadSchema.shape.trainingType.parse(item.trainingType) }
    : {}),
  ...(item.chunkTriggerType !== undefined
    ? {
        chunkTriggerType: ChunkSettingsReadSchema.shape.chunkTriggerType.parse(
          item.chunkTriggerType
        )
      }
    : {}),
  ...(item.chunkSettingMode !== undefined
    ? {
        chunkSettingMode: ChunkSettingsReadSchema.shape.chunkSettingMode.parse(
          item.chunkSettingMode
        )
      }
    : {}),
  ...(item.chunkSplitMode !== undefined
    ? { chunkSplitMode: ChunkSettingsReadSchema.shape.chunkSplitMode.parse(item.chunkSplitMode) }
    : {}),
  ...(item.paragraphChunkAIMode !== undefined
    ? {
        paragraphChunkAIMode: ChunkSettingsReadSchema.shape.paragraphChunkAIMode.parse(
          item.paragraphChunkAIMode
        )
      }
    : {})
});

const normalizeCollectionTrainingStatusFields = <T extends Partial<CollectionTrainingStatusType>>(
  item: T
): T => {
  const { slowestTrainingMode, slowestTrainingStatus, pausedStatus } = item;
  if (
    slowestTrainingMode === undefined &&
    slowestTrainingStatus === undefined &&
    pausedStatus === undefined
  ) {
    return item;
  }

  return {
    ...item,
    ...(slowestTrainingMode !== undefined
      ? { slowestTrainingMode: TrainingModeReadSchema.parse(slowestTrainingMode) }
      : {}),
    ...(slowestTrainingStatus !== undefined
      ? { slowestTrainingStatus: CollectionTrainingStatusReadSchema.parse(slowestTrainingStatus) }
      : {}),
    ...(pausedStatus !== undefined
      ? {
          pausedStatus: DatasetCollectionTrainingPausedStatusOptionalReadSchema.parse(pausedStatus)
        }
      : {})
  };
};

/** 归一化知识库列表条目（含目录权限、来源成员与知识库类型）。 */
export const normalizeDatasetListItem = (item: DatasetListItemType): DatasetListItemType => {
  const normalized = normalizeFolderListItem(item, 'dataset');
  return {
    ...normalized,
    type: DatasetTypeReadSchema.parse(normalized.type)
  };
};

export const normalizeExternalDatasetPlugin = (
  plugin: ExternalDatasetPluginReadType
): ExternalDatasetPluginReadType => ({
  ...assertResponseObject(plugin, 'external dataset plugin'),
  supportedEvents: ExternalDatasetPluginEventsReadSchema.parse(plugin.supportedEvents)
});

const normalizeExternalDatasetMeta = (
  meta: NonNullable<DatasetItemType['externalDatasetMeta']>
): NonNullable<DatasetItemType['externalDatasetMeta']> => {
  if (!Array.isArray(meta.supportedEvents)) {
    return meta;
  }
  return {
    ...meta,
    supportedEvents: meta.supportedEvents.map((event) =>
      ExternalDatasetSupportedEventReadSchema.parse(event)
    )
  };
};

/** 归一化知识库详情响应。 */
export const normalizeDatasetDetail = (item: DatasetItemType): DatasetItemType => {
  const valid = assertResponseObject(item, 'dataset detail');
  return {
    ...valid,
    type: DatasetTypeReadSchema.parse(valid.type),
    status: DatasetStatusReadSchema.parse(valid.status),
    ...(valid.permissionSyncStatus !== undefined
      ? { permissionSyncStatus: DatasetStatusReadSchema.parse(valid.permissionSyncStatus) }
      : {}),
    ...(isPlainRecord(valid.chunkSettings)
      ? {
          chunkSettings: normalizeChunkSettingsFields(valid.chunkSettings)
        }
      : {}),
    ...(isPlainRecord(valid.externalDatasetMeta)
      ? {
          externalDatasetMeta: normalizeExternalDatasetMeta(valid.externalDatasetMeta)
        }
      : {})
  };
};

/** 归一化集合列表条目（含目录权限、集合类型、训练类型与最慢训练状态）。 */
export const normalizeDatasetCollectionListItem = (
  item: DatasetCollectionsListItemType
): DatasetCollectionsListItemType => {
  const valid = normalizeFolderAccessModeItem(item, 'dataset collection item');
  return normalizeCollectionTrainingStatusFields({
    ...valid,
    type: DatasetCollectionTypeReadSchema.parse(valid.type),
    ...(valid.trainingType !== undefined
      ? {
          trainingType: DatasetCollectionDataProcessModeOptionalReadSchema.parse(valid.trainingType)
        }
      : {})
  });
};

/** 归一化集合详情响应（含分块配置、嵌套知识库类型及训练状态）。 */
export const normalizeDatasetCollectionDetail = (
  item: DatasetCollectionItemType
): DatasetCollectionItemType => {
  const valid = assertResponseObject(item, 'dataset collection detail');
  const normalizedChunkFields = normalizeChunkSettingsFields(valid);

  return normalizeCollectionTrainingStatusFields({
    ...normalizedChunkFields,
    type: DatasetCollectionTypeReadSchema.parse(valid.type),
    ...(isPlainRecord(valid.dataset)
      ? {
          dataset: {
            ...valid.dataset,
            type: DatasetTypeReadSchema.parse(valid.dataset.type),
            ...(isPlainRecord(valid.dataset.chunkSettings)
              ? {
                  chunkSettings: normalizeChunkSettingsFields(valid.dataset.chunkSettings)
                }
              : {})
          }
        }
      : {})
  });
};

/** 归一化集合训练详情响应（未知训练模式计数折叠到 unknown 桶）。 */
export const normalizeCollectionTrainingDetail = (
  response: GetCollectionTrainingDetailResponseType
): GetCollectionTrainingDetailResponseType => {
  const valid = assertResponseObject(response, 'dataset collection training detail');
  return {
    ...valid,
    ...(valid.trainingType !== undefined
      ? {
          trainingType: DatasetCollectionDataProcessModeOptionalReadSchema.parse(valid.trainingType)
        }
      : {}),
    queuedCounts: TrainingCountsSchema.parse(valid.queuedCounts),
    trainingCounts: TrainingCountsSchema.parse(valid.trainingCounts),
    errorCounts: TrainingCountsSchema.parse(valid.errorCounts)
  };
};

/** 归一化集合同步结果枚举响应。 */
export const normalizeCollectionSyncResult = (
  response: DatasetCollectionSyncResultRead
): DatasetCollectionSyncResultRead => {
  if (typeof response !== 'string') {
    throw new TypeError(i18nT('common:core.chat.error.data_error'), {
      cause: 'Invalid dataset collection sync response payload'
    });
  }
  return DatasetCollectionSyncResultReadSchema.parse(response);
};

/** 归一化集合标签定义响应条目（复用 DatasetTagSchema.shape.tagType：缺失/null 默认 string，显式未知值降级为 unknown）。 */
export const normalizeDatasetTagItem = (item: DatasetTagType): DatasetTagType => {
  const valid = assertResponseObject(item, 'dataset tag item');
  return {
    ...valid,
    tagType: DatasetTagSchema.shape.tagType.parse(valid.tagType)
  };
};

/** 归一化第三方 API 知识库目录/文件条目。 */
export const normalizeApiFileItem = (item: APIFileItemReadType): APIFileItemReadType => {
  const valid = assertResponseObject(item, 'api dataset file item');
  return {
    ...valid,
    type: ApiFileItemTypeReadSchema.parse(valid.type)
  };
};

/** 归一化第三方 API 知识库同步状态响应。 */
export const normalizeApiDatasetSyncState = (
  response: GetApiDatasetSyncStateResponse
): GetApiDatasetSyncStateResponse => {
  const valid = assertResponseObject(response, 'api dataset sync state');
  return {
    ...valid,
    collections: normalizeArrayResponse(valid.collections, (col) => {
      const validCol = assertResponseObject(col, 'api dataset sync state collection');
      return {
        ...validCol,
        type: DatasetCollectionTypeReadSchema.parse(validCol.type)
      };
    })
  };
};

const normalizeDatasetDataIndexRecord = <T extends { type?: unknown }>(
  index: T,
  context: string
) => {
  const validIndex = assertResponseObject(index, context);
  return {
    ...validIndex,
    type: DatasetDataIndexItemReadSchema.shape.type.parse(validIndex.type)
  };
};

/** 归一化知识库数据列表条目（保留缺失 indexStatus 的历史已完成语义，显式未知状态降级为 unknown）。 */
export const normalizeDatasetDataListItem = (
  item: GetDatasetDataListResponse['list'][number]
): GetDatasetDataListResponse['list'][number] => {
  const valid = assertResponseObject(item, 'dataset data list item');
  return {
    ...valid,
    ...(valid.indexStatus !== undefined
      ? { indexStatus: DatasetDataIndexStatusReadSchema.parse(valid.indexStatus) }
      : {})
  };
};

/** 归一化知识库数据详情响应（缺省/null 索引类型沿用 custom，显式未知索引类型及索引状态均降级为 unknown）。 */
export const normalizeDatasetDataItem = (item: DatasetDataItemType): DatasetDataItemType => {
  const valid = assertResponseObject(item, 'dataset data detail');
  return {
    ...valid,
    ...(Array.isArray(valid.indexes)
      ? {
          indexes: valid.indexes.map((index) =>
            normalizeDatasetDataIndexRecord(index, 'dataset data index')
          )
        }
      : {}),
    ...(valid.indexStatus !== undefined
      ? { indexStatus: DatasetDataIndexStatusReadSchema.parse(valid.indexStatus) }
      : {})
  };
};

/** 归一化单条数据索引写接口返回值，避免新服务端扩展索引类型穿透客户端读边界。 */
export const normalizeDatasetDataIndexResponse = (
  response: DatasetDataIndexResponse
): DatasetDataIndexResponse => {
  const valid = assertResponseObject(response, 'dataset data index response');
  return {
    ...valid,
    index: normalizeDatasetDataIndexRecord(valid.index, 'dataset data index')
  };
};

/** 归一化单条训练异常详情响应。 */
export const normalizeTrainingDataDetail = (
  item: GetTrainingDataDetailResponse
): GetTrainingDataDetailResponse => {
  if (item === null || item === undefined) return item;
  const valid = assertResponseObject(item, 'dataset training data detail');
  return {
    ...valid,
    mode: TrainingModeReadSchema.parse(valid.mode)
  };
};

/** 归一化单条训练异常记录（未知训练阶段模式及索引类型均在客户端读边界降级为 unknown）。 */
export const normalizeTrainingErrorItem = (item: TrainingErrorItemType): TrainingErrorItemType => {
  const valid = assertResponseObject(item, 'dataset training error item');
  return {
    ...valid,
    mode: TrainingModeReadSchema.parse(valid.mode),
    ...(Array.isArray(valid.indexes)
      ? {
          indexes: valid.indexes.map((index) =>
            normalizeDatasetDataIndexRecord(index, 'dataset training error index')
          )
        }
      : {})
  };
};

/** 归一化知识库级分组训练异常记录（同时归一化集合类型与分组内全部异常项）。 */
export const normalizeTrainingErrorGroup = (
  group: TrainingErrorGroupType
): TrainingErrorGroupType => {
  const valid = assertResponseObject(group, 'dataset training error group');
  const validCollection = assertResponseObject(
    valid.collection,
    'dataset training error collection'
  );
  return {
    ...valid,
    collection: {
      ...validCollection,
      type: DatasetCollectionTypeReadSchema.parse(validCollection.type)
    },
    items: normalizeArrayResponse(valid.items, normalizeTrainingErrorItem)
  };
};

/** 归一化单条引用详情响应（对所属集合类型执行读边界降级）。 */
export const normalizeQuoteDataResponse = (
  response: GetQuoteDataResponse
): GetQuoteDataResponse => {
  const valid = assertResponseObject(response, 'dataset quote data');
  const validCollection = assertResponseObject(valid.collection, 'dataset quote collection');
  return {
    ...valid,
    collection: {
      ...validCollection,
      type: DatasetCollectionTypeReadSchema.parse(validCollection.type)
    }
  };
};

/** 归一化统一检索响应（对命中项的评分类型与可选索引状态执行读边界降级）。 */
export const normalizeSearchDatasetResponse = (
  response: SearchDatasetResponse
): SearchDatasetResponse =>
  normalizeListResponse(response, (item) => ({
    ...item,
    ...(Array.isArray(item.score)
      ? {
          score: item.score.map((scoreItem) => {
            const validScore = assertResponseObject(scoreItem, 'dataset search score item');
            return {
              ...validScore,
              type: SearchScoreTypeReadSchema.parse(validScore.type)
            };
          })
        }
      : {}),
    ...(item.indexStatus !== undefined
      ? { indexStatus: DatasetDataIndexStatusReadSchema.parse(item.indexStatus) }
      : {})
  }));
