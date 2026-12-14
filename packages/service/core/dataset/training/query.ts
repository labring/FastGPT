import {
  CollectionTrainingStatusEnum,
  TrainingModeEnum,
  trainingModeRankMap
} from '@fastgpt/global/core/dataset/constants';
import type {
  CollectionTrainingStatusType,
  DatasetCollectionTrainingPausedStatus
} from '@fastgpt/global/core/dataset/type';
import type { DatasetQaTrainingCounts } from '@fastgpt/dal/db/repos/datasetQaTraining/repo.type';
import {
  documentIndexTrainingModes,
  type DatasetDataTrainingStatusCounts
} from '@fastgpt/dal/db/repos/datasetData/repo.type';

type TrainingStatusCount = {
  activeCount: number;
  finalErrorCount: number;
};

/**
 * rank 越小表示流程越早；collection 的“最慢阶段”就是剩余任务里流程最早的阶段。
 */
export const getTrainingModeRank = (mode?: TrainingModeEnum) => {
  if (!mode) return Number.MAX_SAFE_INTEGER;
  return trainingModeRankMap[mode] ?? Number.MAX_SAFE_INTEGER;
};

/**
 * 返回流程中更早的训练阶段，用于计算用户感知上的“最慢阶段”。
 */
export const compareTrainingModeBySlowest = (a?: TrainingModeEnum, b?: TrainingModeEnum) => {
  return getTrainingModeRank(a) - getTrainingModeRank(b);
};

export const getSlowestTrainingMode = (modes: Array<TrainingModeEnum | undefined>) => {
  return modes.filter(Boolean).sort((a, b) => compareTrainingModeBySlowest(a, b))[0] as
    | TrainingModeEnum
    | undefined;
};

/**
 * 根据各阶段 active/final error 数量计算 collection 级最慢阶段状态。
 * 最慢阶段只有最终异常时才展示 error。
 */
export const getSlowestTrainingStatus = (
  modeCounts: Partial<Record<TrainingModeEnum, TrainingStatusCount>>
) => {
  const slowestTrainingMode = getSlowestTrainingMode(
    Object.entries(modeCounts)
      .filter(([, count]) => (count?.activeCount ?? 0) + (count?.finalErrorCount ?? 0) > 0)
      .map(([mode]) => mode as TrainingModeEnum)
  );

  if (!slowestTrainingMode) {
    return {
      slowestTrainingStatus: CollectionTrainingStatusEnum.ready
    };
  }

  const slowestCounts = modeCounts[slowestTrainingMode];
  return {
    slowestTrainingMode,
    slowestTrainingStatus:
      (slowestCounts?.activeCount ?? 0) > 0
        ? CollectionTrainingStatusEnum.running
        : CollectionTrainingStatusEnum.error
  };
};

/**
 * 合并普通训练阶段与 data 的重建状态，统一集合列表和详情的数量及最慢阶段。
 * 重建以 data 为唯一统计来源；覆盖 training 的 rebuild 数量，避免排队、执行或残留任务重复计数。
 */
export const getCollectionTrainingStatusByMode = ({
  modeCounts,
  rebuildIndexCounts = { activeCount: 0, finalErrorCount: 0 },
  rebuildSynonymCounts = { activeCount: 0, finalErrorCount: 0 }
}: {
  modeCounts: Partial<Record<TrainingModeEnum, TrainingStatusCount>>;
  rebuildIndexCounts?: TrainingStatusCount;
  rebuildSynonymCounts?: TrainingStatusCount;
}): CollectionTrainingStatusType => {
  const counts = {
    ...modeCounts,
    [TrainingModeEnum.rebuildIndex]: rebuildIndexCounts,
    [TrainingModeEnum.rebuildSynonym]: rebuildSynonymCounts
  };
  const activeTrainingAmount = Object.values(counts).reduce(
    (sum, count) => sum + (count?.activeCount ?? 0),
    0
  );
  const finalErrorAmount = Object.values(counts).reduce(
    (sum, count) => sum + (count?.finalErrorCount ?? 0),
    0
  );
  return {
    trainingAmount: activeTrainingAmount + finalErrorAmount,
    activeTrainingAmount,
    finalErrorAmount,
    hasError: finalErrorAmount > 0,
    ...getSlowestTrainingStatus(counts)
  };
};

/**
 * 合并文档训练和重建计数，供列表和详情共用。
 * 文档因额度不足暂停时，待索引项在接口上计为阻塞异常，并在存在暂停待办时透出 pausedStatus。
 */
export const getCollectionTrainingStatusFromCounts = ({
  dataCounts,
  qaCounts,
  parseStatus,
  pausedStatus
}: {
  dataCounts?: DatasetDataTrainingStatusCounts;
  qaCounts?: DatasetQaTrainingCounts;
  parseStatus?: 'active' | 'error';
  pausedStatus?: DatasetCollectionTrainingPausedStatus;
}): CollectionTrainingStatusType => {
  const paused = pausedStatus !== undefined;
  let hasPausedPendingWork = false;
  const counts: Partial<Record<TrainingModeEnum, TrainingStatusCount>> = {};
  const addDocumentCounts = ({
    mode,
    pending,
    failed
  }: {
    mode: TrainingModeEnum;
    pending: number;
    failed: number;
  }) => {
    if (paused && pending > 0) hasPausedPendingWork = true;
    counts[mode] = {
      activeCount: paused ? 0 : pending,
      finalErrorCount: failed + (paused ? pending : 0)
    };
  };
  for (const mode of documentIndexTrainingModes) {
    addDocumentCounts({
      mode,
      pending: dataCounts?.[`${mode}ActiveCount`] ?? 0,
      failed: dataCounts?.[`${mode}ErrorCount`] ?? 0
    });
  }
  addDocumentCounts({
    mode: TrainingModeEnum.qa,
    pending: qaCounts?.activeCount ?? 0,
    failed: qaCounts?.finalErrorCount ?? 0
  });
  addDocumentCounts({
    mode: TrainingModeEnum.parse,
    pending: parseStatus === 'active' ? 1 : 0,
    failed: parseStatus === 'error' ? 1 : 0
  });

  const rebuildCounts = (pending = 0, failed = 0) => {
    if (paused && pending > 0) hasPausedPendingWork = true;
    return {
      activeCount: paused ? 0 : pending,
      finalErrorCount: failed + (paused ? pending : 0)
    };
  };

  const status = getCollectionTrainingStatusByMode({
    modeCounts: counts,
    rebuildIndexCounts: rebuildCounts(
      dataCounts?.rebuildIndexActiveCount,
      dataCounts?.rebuildIndexFailedCount
    ),
    rebuildSynonymCounts: rebuildCounts(
      dataCounts?.rebuildSynonymActiveCount,
      dataCounts?.rebuildSynonymFailedCount
    )
  });

  return {
    ...status,
    ...(pausedStatus && hasPausedPendingWork ? { pausedStatus } : {})
  };
};
