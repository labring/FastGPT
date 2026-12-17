import {
  CollectionTrainingStatusEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import type {
  CollectionTrainingStatusRead,
  DatasetCollectionTrainingPausedStatus,
  TrainingModeRead
} from '@fastgpt/global/core/dataset/type';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { TFunction } from 'next-i18next';
import type { ColorSchemaType } from '@fastgpt/web/components/common/Tag';

/**
 * 根据训练模式获取对应的阶段文本描述
 * @param mode - 训练模式枚举，若未提供则返回“等待中”，未知模式返回“未知”
 * @returns 国际化后的阶段文本字符串
 */
export const getTrainingStageText = (mode?: TrainingModeRead) => {
  if (!mode) {
    return i18nT('dataset:process.Waiting');
  }
  if (mode === UNKNOWN_ENUM_VALUE) {
    return i18nT('common:UnKnow');
  }

  const textMap = {
    // 旧任务在迁移前仍需展示；该映射不代表存在 chunk 消费者。
    [TrainingModeEnum.chunk]: i18nT('dataset:process.Vectorizing'),
    [TrainingModeEnum.parse]: i18nT('dataset:process.Parsing'),
    [TrainingModeEnum.imageParse]: i18nT('dataset:process.Parse_Image'),
    [TrainingModeEnum.qa]: i18nT('dataset:process.Get QA'),
    [TrainingModeEnum.image]: i18nT('dataset:process.Image_Index'),
    [TrainingModeEnum.auto]: i18nT('dataset:process.Auto_Index'),
    [TrainingModeEnum.rebuildIndex]: i18nT('dataset:process.Index_Rebuild'),
    [TrainingModeEnum.rebuildSynonym]: i18nT('dataset:process.Synonym_Rebuild'),
    [TrainingModeEnum.index]: i18nT('dataset:process.Vectorizing')
  } as const;

  return textMap[mode] ?? i18nT('common:UnKnow');
};

const pausedStatusTextMap: Record<DatasetCollectionTrainingPausedStatus, string> = {
  paused_capacity: i18nT('dataset:training.status_paused_capacity'),
  paused_unpaid: i18nT('dataset:training.status_paused_unpaid')
};

/**
 * 根据集合中最慢的训练任务和状态，获取整体训练状态文本
 * @param params.slowestTrainingMode - 最慢任务的训练模式
 * @param params.slowestTrainingStatus - 最慢任务的训练状态
 * @param params.pausedStatus - 团队额度不足暂停原因
 * @returns 国际化后的状态文本（暂停原因/错误/进行中具体阶段/等待中/已就绪/未知）
 */
export const getCollectionTrainingStatusText = ({
  slowestTrainingMode,
  slowestTrainingStatus,
  pausedStatus
}: {
  slowestTrainingMode?: TrainingModeRead;
  slowestTrainingStatus?: CollectionTrainingStatusRead;
  pausedStatus?: DatasetCollectionTrainingPausedStatus;
}) => {
  if (slowestTrainingStatus === UNKNOWN_ENUM_VALUE) {
    return i18nT('common:UnKnow');
  }

  if (slowestTrainingStatus === CollectionTrainingStatusEnum.error) {
    return pausedStatus
      ? pausedStatusTextMap[pausedStatus]
      : i18nT('dataset:training.status_error');
  }

  if (slowestTrainingStatus === CollectionTrainingStatusEnum.running && slowestTrainingMode) {
    return getTrainingStageText(slowestTrainingMode);
  }

  if (slowestTrainingStatus === CollectionTrainingStatusEnum.running) {
    return i18nT('dataset:process.Waiting');
  }

  return i18nT('dataset:process.Is_Ready');
};

/**
 * 使用传入的翻译函数格式化训练阶段文本
 * @param mode - 训练模式枚举
 * @param t - i18next 翻译函数实例
 * @returns 国际化后的阶段文本字符串
 */
export const formatTrainingStageText = (mode: TrainingModeRead | undefined, t: TFunction) => {
  return t(getTrainingStageText(mode));
};

/**
 * 根据集合中最慢的训练任务和状态，获取状态标签的颜色主题
 * @param params.slowestTrainingMode - 最慢任务的训练模式
 * @param params.slowestTrainingStatus - 最慢任务的训练状态
 * @param params.pausedStatus - 团队额度不足暂停原因
 * @returns MyTag 可消费的颜色主题名
 */
export const getCollectionTrainingStatusColorSchema = ({
  slowestTrainingMode,
  slowestTrainingStatus,
  pausedStatus
}: {
  slowestTrainingMode?: TrainingModeRead;
  slowestTrainingStatus?: CollectionTrainingStatusRead;
  pausedStatus?: DatasetCollectionTrainingPausedStatus;
}): ColorSchemaType => {
  if (slowestTrainingStatus === UNKNOWN_ENUM_VALUE) {
    return 'lightGray';
  }

  if (slowestTrainingStatus === CollectionTrainingStatusEnum.error) {
    return pausedStatus ? 'yellow' : 'lightRed';
  }

  if (slowestTrainingStatus !== CollectionTrainingStatusEnum.running) {
    return 'green';
  }

  switch (slowestTrainingMode) {
    case TrainingModeEnum.parse:
    case TrainingModeEnum.imageParse:
      return 'blue';
    case TrainingModeEnum.qa:
    case TrainingModeEnum.image:
    case TrainingModeEnum.auto:
      return 'cyan';
    case TrainingModeEnum.chunk:
    case TrainingModeEnum.rebuildIndex:
    case TrainingModeEnum.rebuildSynonym:
    case TrainingModeEnum.index:
      return 'adora';
    default:
      return 'lightGray';
  }
};

/** 仅处理中或异常的集合允许打开进度弹窗；已就绪、未知及尚未加载状态时不提供入口。 */
export const canOpenCollectionTrainingStates = ({
  slowestTrainingStatus
}: {
  slowestTrainingStatus?: CollectionTrainingStatusRead;
}) =>
  slowestTrainingStatus === CollectionTrainingStatusEnum.running ||
  slowestTrainingStatus === CollectionTrainingStatusEnum.error;
