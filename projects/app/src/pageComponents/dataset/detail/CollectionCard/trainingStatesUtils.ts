import { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { GetCollectionTrainingDetailResponseType } from '@fastgpt/global/openapi/core/dataset/collection/api';

export enum TrainingStatus {
  NotStart = 'NotStart',
  Queued = 'Queued',
  Running = 'Running',
  Ready = 'Ready',
  Error = 'Error'
}

const KNOWN_TRAINING_MODES = Object.values(TrainingModeEnum);
const REBUILD_TRAINING_MODE_SET = new Set<TrainingModeEnum>([
  TrainingModeEnum.rebuildIndex,
  TrainingModeEnum.rebuildSynonym
]);

const isRebuildOnlyModes = (modes?: TrainingModeEnum[]) =>
  Boolean(modes && modes.length > 0 && modes.every((mode) => REBUILD_TRAINING_MODE_SET.has(mode)));

/**
 * 训练进度弹窗只有未开始阶段置灰；已完成、排队中、处理中和异常阶段都需要保持视觉激活。
 */
export const isTrainingStepHighlighted = (status: TrainingStatus) =>
  status !== TrainingStatus.NotStart;

/** 读取折叠后的未知阶段任务计数（排队、处理中、异常及总计）。 */
export const getUnknownTrainingCounts = (
  trainingDetail: GetCollectionTrainingDetailResponseType
) => {
  const queued = trainingDetail.queuedCounts[UNKNOWN_ENUM_VALUE] ?? 0;
  const training = trainingDetail.trainingCounts[UNKNOWN_ENUM_VALUE] ?? 0;
  const error = trainingDetail.errorCounts[UNKNOWN_ENUM_VALUE] ?? 0;
  return {
    queued,
    training,
    error,
    total: queued + training + error
  };
};

/** 计算未知阶段在进度弹窗中的展示状态。 */
export const getUnknownTrainingStatus = (
  trainingDetail: GetCollectionTrainingDetailResponseType
): TrainingStatus => {
  const { queued, training, error } = getUnknownTrainingCounts(trainingDetail);
  if (error > 0) return TrainingStatus.Error;
  if (training > 0) return TrainingStatus.Running;
  if (queued > 0) return TrainingStatus.Queued;
  return TrainingStatus.Ready;
};

/** 按实际任务与失败记录判定当前活跃链路（导入、索引重建、同义词重建、未知高版本阶段）。 */
export const getTrainingFlows = (detail: GetCollectionTrainingDetailResponseType) => {
  const hasMode = (mode: TrainingModeEnum) =>
    detail.queuedCounts[mode] + detail.trainingCounts[mode] + detail.errorCounts[mode] > 0;
  return {
    import: KNOWN_TRAINING_MODES.some(
      (mode) => !REBUILD_TRAINING_MODE_SET.has(mode) && hasMode(mode)
    ),
    rebuildIndex: hasMode(TrainingModeEnum.rebuildIndex),
    rebuildSynonym: hasMode(TrainingModeEnum.rebuildSynonym),
    unknown: getUnknownTrainingCounts(detail).total > 0
  };
};

/**
 * 判断集合训练详情中是否仍有当前版本可跟踪的已知阶段待处理/处理中任务。
 * 仅统计已知 TrainingModeEnum 的 queuedCounts 与 trainingCounts（排除 unknown 桶），
 * 无已知任务可跟踪时停止进度弹窗轮询。
 */
export const hasTrackableKnownTrainingTasks = (
  trainingDetail: GetCollectionTrainingDetailResponseType
) =>
  KNOWN_TRAINING_MODES.some(
    (mode) => trainingDetail.queuedCounts[mode] > 0 || trainingDetail.trainingCounts[mode] > 0
  );

/**
 * 判断指定模式的链路是否已无剩余训练或最终异常：
 * - 仅包含重建模式（rebuildIndex / rebuildSynonym）时保持独立判断，互不阻塞；
 * - 默认（未传 modes）与导入链路同时纳入折叠后的 unknown 计数，避免仅有未知阶段任务时误报就绪。
 */
export const isTrainingDetailReady = (
  trainingDetail: GetCollectionTrainingDetailResponseType,
  modes?: TrainingModeEnum[]
) => {
  const targetModes = modes ?? KNOWN_TRAINING_MODES;
  const allKnownReady = targetModes.every(
    (mode) =>
      trainingDetail.queuedCounts[mode] === 0 &&
      trainingDetail.trainingCounts[mode] === 0 &&
      trainingDetail.errorCounts[mode] === 0
  );
  if (!allKnownReady) return false;
  if (isRebuildOnlyModes(modes)) return true;

  return getUnknownTrainingCounts(trainingDetail).total === 0;
};

/**
 * 根据当前集合各训练阶段的计数计算单个阶段的展示状态。
 * 已进入后续阶段时，前序阶段展示为完成；仍被前序阶段阻塞时，后续阶段保持未开始。
 */
export const getTrainingStepStatus = ({
  trainingDetail,
  mode,
  modeOrder
}: {
  trainingDetail: GetCollectionTrainingDetailResponseType;
  mode: TrainingModeEnum;
  modeOrder: TrainingModeEnum[];
}) => {
  if (isTrainingDetailReady(trainingDetail, modeOrder)) return TrainingStatus.Ready;
  if (trainingDetail.errorCounts[mode] > 0) return TrainingStatus.Error;
  if (trainingDetail.trainingCounts[mode] > 0) return TrainingStatus.Running;
  if (trainingDetail.queuedCounts[mode] > 0) return TrainingStatus.Queued;

  const modeIndex = modeOrder.indexOf(mode);
  if (modeIndex === -1) return TrainingStatus.NotStart;

  const hasLaterProgress = modeOrder.slice(modeIndex + 1).some((nextMode) => {
    return (
      trainingDetail.queuedCounts[nextMode] > 0 ||
      trainingDetail.trainingCounts[nextMode] > 0 ||
      trainingDetail.errorCounts[nextMode] > 0
    );
  });

  return hasLaterProgress ? TrainingStatus.Ready : TrainingStatus.NotStart;
};
