import { TrainingModeEnum } from '../constants';
import { UNKNOWN_ENUM_VALUE, type UnknownEnumValue } from '../../../common/zod/enum';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum,
  type DatasetDataStoredIndexStatusRead
} from './constants';

export const datasetDataDocumentTrainingStatuses = [
  DatasetDataIndexStageEnum.imageParse,
  DatasetDataIndexStageEnum.image,
  DatasetDataIndexStageEnum.auto,
  DatasetDataIndexStageEnum.index
] as const;

export type DatasetDataDocumentTrainingStatus =
  (typeof datasetDataDocumentTrainingStatuses)[number];

/** 初次训练入口按既有训练模式决定文档内首个分块阶段。 */
export const datasetDataDocumentTrainingStatusByMode: Partial<
  Record<TrainingModeEnum, DatasetDataDocumentTrainingStatus>
> = {
  [TrainingModeEnum.imageParse]: DatasetDataIndexStageEnum.imageParse,
  [TrainingModeEnum.image]: DatasetDataIndexStageEnum.image,
  [TrainingModeEnum.auto]: DatasetDataIndexStageEnum.auto,
  [TrainingModeEnum.index]: DatasetDataIndexStageEnum.index
};

/** 识别新建分块处于文档训练的增强阶段或最终索引阶段。 */
export const isDatasetDataDocumentTrainingStatus = (
  status?: DatasetDataStoredIndexStatusRead
): status is DatasetDataDocumentTrainingStatus =>
  datasetDataDocumentTrainingStatuses.some((value) => value === status);

export const datasetDataSystemIndexTypes = [
  DatasetDataIndexTypeEnum.default,
  DatasetDataIndexTypeEnum.imageEmbedding
] as const;

const datasetDataSystemIndexTypeSet = new Set<DatasetDataIndexTypeEnum>(
  datasetDataSystemIndexTypes
);

const datasetDataEditableIndexTypeSet = new Set<string>([
  DatasetDataIndexTypeEnum.summary,
  DatasetDataIndexTypeEnum.question,
  DatasetDataIndexTypeEnum.image,
  DatasetDataIndexTypeEnum.custom
]);

export type DatasetDataEditableIndexType = Exclude<
  DatasetDataIndexTypeEnum,
  DatasetDataIndexTypeEnum.default | DatasetDataIndexTypeEnum.imageEmbedding
>;

/**
 * 判断索引类型是否允许用户手工编辑、删除或提交。
 * 采用白名单判定：仅已知人工/可编辑索引放行，系统索引及未知高版本索引（含未归一化字符串）一律只读。
 */
export const isDatasetDataEditableIndexType = (
  type?: unknown
): type is DatasetDataEditableIndexType =>
  typeof type === 'string' && datasetDataEditableIndexTypeSet.has(type);

/**
 * 判断索引类型是否由数据内容自动生成和维护。
 *
 * 系统索引会随 data 的 q/a/imageId/markdown 图片重新生成，前端和后端都不应把它当作
 * 用户可手动编辑的外部索引处理。
 */
export const isDatasetDataSystemIndexType = (type?: DatasetDataIndexTypeEnum | UnknownEnumValue) =>
  type !== UNKNOWN_ENUM_VALUE &&
  datasetDataSystemIndexTypeSet.has(type || DatasetDataIndexTypeEnum.custom);

/**
 * 用户可手动编辑的索引，排除系统索引与高版本未知只读索引。
 *
 * 系统索引的文本就是 q/a 或图片描述，原样导出会在回导时被当成用户索引重新写入；
 * 未知高版本索引同样禁止按人工索引导出或重算。
 */
export const getDatasetDataExternalIndexes = <
  T extends { type?: DatasetDataIndexTypeEnum | UnknownEnumValue }
>(
  indexes?: T[] | null
): Array<T & { type?: DatasetDataEditableIndexType }> =>
  (indexes || []).filter(
    (index): index is T & { type?: DatasetDataEditableIndexType } =>
      index.type === undefined || isDatasetDataEditableIndexType(index.type)
  );

/**
 * 数据是否已完成索引。
 *
 * 历史记录可带 indexed，文档训练在提交向量和全文索引后移除状态。
 * 字段缺失的更早数据也是先写向量再写主数据，因此沿用相同完成语义。
 */
export const isDatasetDataIndexed = (indexStatus?: DatasetDataStoredIndexStatusRead) =>
  indexStatus === undefined || indexStatus === DatasetDataIndexStatusEnum.indexed;

export const datasetDataRebuildIndexProcessingStatuses = [
  DatasetDataIndexStageEnum.rebuildIndexPending,
  DatasetDataIndexStageEnum.rebuildIndexRunning
];
export const datasetDataRebuildSynonymProcessingStatuses = [
  DatasetDataIndexStageEnum.rebuildSynonymPending,
  DatasetDataIndexStageEnum.rebuildSynonymRunning
];

export const isDatasetDataModelRebuild = (status?: DatasetDataStoredIndexStatusRead) =>
  datasetDataRebuildIndexProcessingStatuses.some((stage) => stage === status);

export const isDatasetDataSynonymRebuild = (status?: DatasetDataStoredIndexStatusRead) =>
  datasetDataRebuildSynonymProcessingStatuses.some((stage) => stage === status);

export const datasetDataRebuildFailedStatuses = [
  DatasetDataIndexStatusEnum.rebuildIndexFailed,
  DatasetDataIndexStatusEnum.rebuildSynonymFailed
];

/** 文档 Worker 能处理的阶段。 */
export const datasetDataDocumentWorkStatuses = Object.values(DatasetDataIndexStageEnum);

/** 训练状态统计和异常查询共用的分块阶段，含历史重建失败状态。 */
export const datasetDataTrainingStatuses = [
  ...datasetDataDocumentWorkStatuses,
  ...datasetDataRebuildFailedStatuses
];

/** 判断分块是否归文档 Worker 调度。 */
export const isDatasetDataDocumentWorkStatus = (
  status?: DatasetDataStoredIndexStatusRead
): status is DatasetDataIndexStageEnum =>
  datasetDataDocumentWorkStatuses.some((stage) => stage === status);

type DatasetDataIndexState = {
  indexStatus?: DatasetDataStoredIndexStatusRead;
  indexError?: boolean;
};

/** 分块 API 的等待与进行中状态，供前端轮询使用；未知高版本状态返回 false。 */
export const isDatasetDataProcessing = (
  indexStatus?: DatasetDataIndexStatusEnum | UnknownEnumValue
) =>
  indexStatus !== undefined &&
  indexStatus !== UNKNOWN_ENUM_VALUE &&
  (indexStatus === DatasetDataIndexStatusEnum.indexing ||
    isDatasetDataModelRebuild(indexStatus) ||
    isDatasetDataSynonymRebuild(indexStatus));

const datasetDataEditableStatusSet = new Set<string>([
  DatasetDataIndexStatusEnum.indexed,
  DatasetDataIndexStatusEnum.error,
  DatasetDataIndexStatusEnum.rebuildIndexFailed,
  DatasetDataIndexStatusEnum.rebuildSynonymFailed
]);

/** 判断分块在列表页是否允许编辑或删除：仅缺省（历史已索引）和已知可编辑终态放行，处理中及未知状态一律只读。 */
export const isDatasetDataEditableStatus = (indexStatus?: unknown) =>
  indexStatus === undefined ||
  (typeof indexStatus === 'string' && datasetDataEditableStatusSet.has(indexStatus));

/** 服务端从持久化阶段和错误标记判断写保护；显式未知高版本阶段一律受写保护。 */
export const isDatasetDataIndexActive = ({ indexStatus, indexError }: DatasetDataIndexState) =>
  indexStatus === UNKNOWN_ENUM_VALUE ||
  (!indexError &&
    (isDatasetDataDocumentWorkStatus(indexStatus) || isDatasetDataProcessing(indexStatus)));

/** 分块读 API 将新阶段投影为仍由前端使用的兼容状态；显式未知高版本阶段透传为 unknown。 */
export const getPublicDatasetDataIndexStatus = ({
  indexStatus,
  indexError
}: DatasetDataIndexState): DatasetDataIndexStatusEnum | UnknownEnumValue | undefined => {
  if (indexStatus === UNKNOWN_ENUM_VALUE) {
    return UNKNOWN_ENUM_VALUE;
  }
  if (isDatasetDataDocumentTrainingStatus(indexStatus)) {
    return indexError ? DatasetDataIndexStatusEnum.error : DatasetDataIndexStatusEnum.indexing;
  }
  if (indexError) {
    if (isDatasetDataModelRebuild(indexStatus))
      return DatasetDataIndexStatusEnum.rebuildIndexFailed;
    if (isDatasetDataSynonymRebuild(indexStatus))
      return DatasetDataIndexStatusEnum.rebuildSynonymFailed;
  }
  return indexStatus === undefined ? undefined : DatasetDataIndexStatusEnum[indexStatus];
};

/** 失败数据手动保存时需要完整重算索引。旧任务按原记录状态识别。 */
export const isDatasetDataFailed = ({ indexStatus, indexError }: DatasetDataIndexState) =>
  indexError === true ||
  indexStatus === DatasetDataIndexStatusEnum.error ||
  (indexStatus !== undefined &&
    datasetDataRebuildFailedStatuses.some((status) => status === indexStatus));
