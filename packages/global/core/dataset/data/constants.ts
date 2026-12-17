import { i18nT } from '../../../common/i18n/utils';
import { UNKNOWN_ENUM_VALUE, type UnknownEnumValue } from '../../../common/zod/enum';

export enum DatasetDataIndexTypeEnum {
  default = 'default', // 默认文本索引
  imageEmbedding = 'imageEmbedding', // 默认图片向量

  summary = 'summary', // 摘要，系统生成
  question = 'question', // 补全问题，系统生成
  image = 'image', // 图片描述，系统生成
  custom = 'custom'
}

/** 文档训练写入 Mongo 的工作阶段。完成后移除字段，失败时保留阶段。 */
export enum DatasetDataIndexStageEnum {
  imageParse = 'imageParse',
  image = 'image',
  auto = 'auto',
  /** 文档 Worker 的最终写入阶段，生成向量与全文索引。 */
  index = 'index',
  rebuildIndexPending = 'rebuildIndexPending',
  rebuildIndexRunning = 'rebuildIndexRunning',
  rebuildSynonymPending = 'rebuildSynonymPending',
  rebuildSynonymRunning = 'rebuildSynonymRunning'
}

/** @deprecated 兼容现有分块 API 和前端。新训练流程使用 DatasetDataIndexStageEnum。 */
export enum DatasetDataIndexStatusEnum {
  indexing = 'indexing',
  indexed = 'indexed',
  error = 'error',
  rebuildIndexPending = 'rebuildIndexPending',
  rebuildIndexRunning = 'rebuildIndexRunning',
  rebuildIndexFailed = 'rebuildIndexFailed',
  rebuildSynonymPending = 'rebuildSynonymPending',
  rebuildSynonymRunning = 'rebuildSynonymRunning',
  rebuildSynonymFailed = 'rebuildSynonymFailed'
}

/** 已完成索引和迁移前的历史记录保留旧值。 */
export type DatasetDataStoredIndexStatus = DatasetDataIndexStageEnum | DatasetDataIndexStatusEnum;
/** 读取持久化索引状态时保留显式未知高版本阶段（`unknown`），与历史缺省（`undefined`）区分。 */
export type DatasetDataStoredIndexStatusRead = DatasetDataStoredIndexStatus | UnknownEnumValue;

/** 持久化索引状态全集（工作阶段 + 历史兼容状态），供 global 与 DAL 读写契约共用单一来源。 */
export const DATASET_DATA_STORED_INDEX_STATUS_VALUES = Array.from(
  new Set<DatasetDataStoredIndexStatus>([
    ...Object.values(DatasetDataIndexStageEnum),
    ...Object.values(DatasetDataIndexStatusEnum)
  ])
) as [DatasetDataStoredIndexStatus, ...DatasetDataStoredIndexStatus[]];

export const DatasetDataIndexMap: Record<
  `${DatasetDataIndexTypeEnum}`,
  {
    label: any;
    color: string;
  }
> = {
  [DatasetDataIndexTypeEnum.default]: {
    label: i18nT('common:data_index_default'),
    color: 'gray'
  },
  [DatasetDataIndexTypeEnum.custom]: {
    label: i18nT('common:data_index_custom'),
    color: 'blue'
  },
  [DatasetDataIndexTypeEnum.summary]: {
    label: i18nT('common:data_index_summary'),
    color: 'green'
  },
  [DatasetDataIndexTypeEnum.question]: {
    label: i18nT('common:data_index_question'),
    color: 'red'
  },
  [DatasetDataIndexTypeEnum.image]: {
    label: i18nT('dataset:data_index_image'),
    color: 'purple'
  },
  [DatasetDataIndexTypeEnum.imageEmbedding]: {
    label: i18nT('dataset:data_index_image_embedding'),
    color: 'purple'
  }
};
export const defaultDatasetIndexData = DatasetDataIndexMap[DatasetDataIndexTypeEnum.custom];

const UNKNOWN_DATASET_INDEX_DATA = {
  label: i18nT('common:UnKnow'),
  color: 'gray'
};

/** 获取数据索引类型的展示标签和颜色；显式未知高版本索引返回中性“未知”，不伪装为自定义索引。 */
export const getDatasetIndexMapData = (type: `${DatasetDataIndexTypeEnum}` | UnknownEnumValue) => {
  if (type === UNKNOWN_ENUM_VALUE) {
    return UNKNOWN_DATASET_INDEX_DATA;
  }
  return DatasetDataIndexMap[type] ?? UNKNOWN_DATASET_INDEX_DATA;
};

/** 数据索引状态的展示信息。字段缺失的历史数据按 indexed 展示。 */
export const DatasetDataIndexStatusMap: Record<
  `${DatasetDataIndexStatusEnum}`,
  {
    label:
      | 'dataset:data_index_status_indexing'
      | 'dataset:data_index_status_indexed'
      | 'dataset:data_index_status_error'
      | 'dataset:data_index_status_waiting_rebuild'
      | 'dataset:data_index_status_rebuilding'
      | 'dataset:data_index_status_rebuild_error'
      | 'dataset:data_index_status_synonym_pending'
      | 'dataset:data_index_status_synonym_running'
      | 'dataset:data_index_status_synonym_failed';
    colorSchema: 'red' | 'blue' | 'green';
  }
> = {
  [DatasetDataIndexStatusEnum.indexing]: {
    label: i18nT('dataset:data_index_status_indexing'),
    colorSchema: 'blue'
  },
  [DatasetDataIndexStatusEnum.indexed]: {
    label: i18nT('dataset:data_index_status_indexed'),
    colorSchema: 'green'
  },
  [DatasetDataIndexStatusEnum.rebuildIndexPending]: {
    label: i18nT('dataset:data_index_status_waiting_rebuild'),
    colorSchema: 'blue'
  },
  [DatasetDataIndexStatusEnum.rebuildIndexRunning]: {
    label: i18nT('dataset:data_index_status_rebuilding'),
    colorSchema: 'blue'
  },
  [DatasetDataIndexStatusEnum.rebuildIndexFailed]: {
    label: i18nT('dataset:data_index_status_rebuild_error'),
    colorSchema: 'red'
  },
  [DatasetDataIndexStatusEnum.rebuildSynonymPending]: {
    label: i18nT('dataset:data_index_status_synonym_pending'),
    colorSchema: 'blue'
  },
  [DatasetDataIndexStatusEnum.rebuildSynonymRunning]: {
    label: i18nT('dataset:data_index_status_synonym_running'),
    colorSchema: 'blue'
  },
  [DatasetDataIndexStatusEnum.rebuildSynonymFailed]: {
    label: i18nT('dataset:data_index_status_synonym_failed'),
    colorSchema: 'red'
  },
  [DatasetDataIndexStatusEnum.error]: {
    label: i18nT('dataset:data_index_status_error'),
    colorSchema: 'red'
  }
};

const UNKNOWN_DATASET_DATA_INDEX_STATUS_DATA = {
  label: i18nT('common:UnKnow'),
  colorSchema: 'gray' as const
};

/**
 * 获取数据索引状态的展示标签和颜色：
 * - `undefined` 表示未写入该字段的历史已索引记录，仍展示绿色 indexed；
 * - 显式未知状态返回中性灰色 unknown，避免误判为已索引完成。
 */
export const getDatasetDataIndexStatusMapData = (
  status?: DatasetDataIndexStatusEnum | UnknownEnumValue
): {
  label:
    | (typeof DatasetDataIndexStatusMap)[`${DatasetDataIndexStatusEnum}`]['label']
    | 'common:UnKnow';
  colorSchema: 'red' | 'blue' | 'green' | 'gray';
} => {
  if (status === undefined) {
    return DatasetDataIndexStatusMap[DatasetDataIndexStatusEnum.indexed];
  }
  if (status === UNKNOWN_ENUM_VALUE) {
    return UNKNOWN_DATASET_DATA_INDEX_STATUS_DATA;
  }
  return DatasetDataIndexStatusMap[status] ?? UNKNOWN_DATASET_DATA_INDEX_STATUS_DATA;
};
