import { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import { isKnownTrainingMode } from '@fastgpt/global/core/dataset/utils';
import type {
  TrainingErrorGroupType,
  TrainingErrorItemType
} from '@fastgpt/global/openapi/core/dataset/training/api';

/** 判断是否为索引/同义词重建阶段的训练模式。 */
export const isRebuildTrainingMode = (mode: unknown): boolean =>
  mode === TrainingModeEnum.rebuildIndex || mode === TrainingModeEnum.rebuildSynonym;

/** 判断训练异常项是否允许编辑正文：仅已知且非重建阶段允许编辑。 */
export const canEditTrainingErrorItem = (mode: unknown): boolean =>
  isKnownTrainingMode(mode) && !isRebuildTrainingMode(mode);

/**
 * 判断训练异常列表是否允许执行批量“全部重试”：
 * - 存在已知或服务端汇总的未知高版本阶段异常时禁用；
 * - 存在尚未加载完的分页或分组内剩余项、无法确认整批范围是否全为已知阶段时禁用
 *   （collection 作用域在父级提供完整 errorCounts 且未知异常计数为 0 时除外）。
 */
export const canRetryAllTrainingErrors = (
  params:
    | {
        scopeType: 'collection';
        items: Pick<TrainingErrorItemType, 'mode'>[];
        total: number;
        unknownErrorCount?: number;
      }
    | {
        scopeType: 'dataset';
        groups: Array<
          Pick<TrainingErrorGroupType, 'errorCount' | 'hasMoreItems'> & {
            items: Pick<TrainingErrorItemType, 'mode'>[];
          }
        >;
        total: number;
      }
): boolean => {
  if (params.total <= 0) return false;

  if (params.scopeType === 'collection') {
    if ((params.unknownErrorCount ?? 0) > 0) return false;
    if (params.items.length === 0) return false;
    if (params.items.some((item) => !isKnownTrainingMode(item.mode))) return false;
    if (params.unknownErrorCount === undefined && params.items.length < params.total) {
      return false;
    }
    return true;
  }

  if (params.groups.length === 0 || params.groups.length < params.total) return false;
  return params.groups.every(
    (group) =>
      !group.hasMoreItems &&
      group.items.length >= group.errorCount &&
      group.items.every((item) => isKnownTrainingMode(item.mode))
  );
};
