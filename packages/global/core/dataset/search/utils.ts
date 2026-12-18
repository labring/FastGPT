import { ModelErrEnum } from '../../../common/error/code/model';
import { TeamErrEnum } from '../../../common/error/code/team';
import { UserConfigError, UserError } from '../../../common/error/utils';
import { i18nT } from '../../../common/i18n/utils';
import { SearchScoreTypeEnum } from '../constants';
import { type SearchDataResponseItemType } from '../type';

/** 单次知识库联合检索允许的最大异构 Embedding 模型分组数上限。 */
export const MAX_SEARCH_EMBEDDING_MODEL_GROUPS = 10;

/** 校验单次检索去重后的异构 Embedding 模型数不超过上限，超限时抛出明确配置错误。 */
export const assertSearchEmbeddingModelLimit = (distinctModelCount: number): void => {
  if (distinctModelCount > MAX_SEARCH_EMBEDDING_MODEL_GROUPS) {
    throw new UserConfigError(
      `At most ${MAX_SEARCH_EMBEDDING_MODEL_GROUPS} distinct embedding models are supported in a single search`,
      i18nT('dataset:search_embedding_models_exceed_limit')
    );
  }
};

/** 重排候选数的边界、步长与默认值；UI 与服务端共用，避免两处漂移。 */
export const rerankCandidateNumRange = {
  min: 10,
  max: 100,
  step: 10,
  default: 100
} as const;

/** 仅接受范围内的整数；缺失、非有限数、小数和越界值统一回退默认值，避免中断检索。 */
export const normalizeRerankCandidateNum = (value?: number | null) => {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < rerankCandidateNumRange.min ||
    value > rerankCandidateNumRange.max
  ) {
    return rerankCandidateNumRange.default;
  }
  return value;
};

/**
 * 判断已选有效知识库是否包含 2 个及以上不同的 Embedding 模型。
 * 忽略已失效/异常（error）条目；`modelId` 缺失时回退兼容历史 `vectorModel.model`；前后端共用同一口径。
 */
export const hasMultipleDatasetEmbeddingModels = (
  datasets?: ReadonlyArray<{ error?: unknown; vectorModel?: { modelId?: string; model?: string } }>
): boolean => {
  if (!datasets || datasets.length < 2) return false;
  const modelKeys = new Set<string>();
  for (const dataset of datasets) {
    if (dataset.error) continue;
    const modelKey = dataset.vectorModel?.modelId?.trim() || dataset.vectorModel?.model?.trim();
    if (!modelKey) continue;
    modelKeys.add(modelKey);
    if (modelKeys.size >= 2) return true;
  }
  return false;
};

/**
 * 判断自动默认重排解析阶段抛出的异常是否属于可优雅降级为 RRF 的成员/模型权限异常。
 * 识别 UserError、权限错误枚举字符串以及 `{ statusText / message }` 形态的权限错误对象；
 * 数据库/Redis 等基础设施异常返回 false，由调用方继续上抛。
 */
export const isAutoRerankAuthFallbackError = (error: unknown): boolean => {
  if (error instanceof UserError) return true;
  if (error === TeamErrEnum.unAuthTeam || error === ModelErrEnum.unAuthModel) return true;
  if (typeof error === 'object' && error !== null) {
    const statusText = 'statusText' in error ? error.statusText : undefined;
    const message = 'message' in error ? error.message : undefined;
    if (
      statusText === TeamErrEnum.unAuthTeam ||
      statusText === ModelErrEnum.unAuthModel ||
      message === TeamErrEnum.unAuthTeam ||
      message === ModelErrEnum.unAuthModel
    ) {
      return true;
    }
  }
  return false;
};

/* dataset search result concat */
export const datasetSearchResultConcat = (
  arr: { weight: number; list: SearchDataResponseItemType[] }[]
): SearchDataResponseItemType[] => {
  arr = arr.filter((item) => item.list.length > 0);

  if (arr.length === 0) return [];
  if (arr.length === 1) return arr[0].list;

  const map = new Map<string, SearchDataResponseItemType & { rrfScore: number }>();

  // rrf
  arr.forEach((item) => {
    const weight = item.weight;

    item.list.forEach((data, index) => {
      const rank = index + 1;
      const score = weight * (1 / (60 + rank));
      const record = map.get(data.id);
      if (record) {
        // 合并两个score,有相同type的score,取最大值
        const concatScore = [...record.score];
        for (const dataItem of data.score) {
          const sameScore = concatScore.find((item) => item.type === dataItem.type);
          if (sameScore) {
            sameScore.value = Math.max(sameScore.value, dataItem.value);
          } else {
            concatScore.push({ ...dataItem });
          }
        }

        map.set(data.id, {
          ...record,
          score: concatScore,
          rrfScore: record.rrfScore + score
        });
      } else {
        map.set(data.id, {
          ...data,
          // score 逐项复制：下面合并取最大值、回写 rrf 分数和名次都只改结果自己的对象，
          // 不能改到调用方传入的列表（重排前的召回快照会和它共用同一批 score 对象）
          score: data.score.map((item) => ({ ...item })),
          rrfScore: score
        });
      }
    });
  });

  // sort
  const mapArray = Array.from(map.values());
  const results = mapArray.sort((a, b) => b.rrfScore - a.rrfScore);

  return results.map((item, index) => {
    // if SearchScoreTypeEnum.rrf exist, reset score
    const rrfScore = item.score.find((item) => item.type === SearchScoreTypeEnum.rrf);
    if (rrfScore) {
      rrfScore.value = item.rrfScore;
      rrfScore.index = index;
    } else {
      item.score.push({
        type: SearchScoreTypeEnum.rrf,
        value: item.rrfScore,
        index
      });
    }

    const { rrfScore: _, ...result } = item;
    return result;
  });
};
