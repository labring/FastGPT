import type z from 'zod';
import { ModelErrEnum } from '../../../common/error/code/model';
import { UserConfigError, UserError } from '../../../common/error/utils';
import { i18nT } from '../../../common/i18n/utils';
import { optionalFallbackEnum } from '../../../common/zod/enum';
import { DatasetSearchModeEnum, DatasetTypeEnum, SearchScoreTypeEnum } from '../constants';
import { type SearchDataResponseItemType } from '../type';

/** 跨 Embedding 联合检索时系统默认重排模型的可用状态读契约（目录响应与业务状态单一来源，兼容旧目录缺字段与未知值）。 */
export const AutoRerankStatusReadSchema = optionalFallbackEnum([
  'available',
  'unconfigured',
  'unauthorized'
] as const);

/** 跨 Embedding 联合检索时系统默认重排模型的可用状态。 */
export type AutoRerankStatus = NonNullable<z.infer<typeof AutoRerankStatusReadSchema>>;

export type MultiEmbeddingRerankErrorReason = 'unconfigured' | 'unauthorized' | 'disabled';

/**
 * 构造跨 Embedding 知识库检索缺少可用重排模型时的明确业务错误：
 * - `unconfigured`：系统未配置全局默认重排模型（HTTP 400）；
 * - `unauthorized`：系统已配置默认重排模型但当前身份无权使用且未命中应用快照（HTTP 403，保留 ModelErrEnum.unAuthModel）；
 * - `disabled`：调用方显式禁用了重排（HTTP 400）。
 */
export const createMultiEmbeddingRerankError = (
  reason: MultiEmbeddingRerankErrorReason
): UserError => {
  if (reason === 'unauthorized') {
    return new UserError(
      ModelErrEnum.unAuthModel,
      i18nT('dataset:search_default_rerank_unauthorized')
    );
  }
  if (reason === 'disabled') {
    return new UserConfigError(
      'Rerank model is required when searching across datasets with different embedding models',
      i18nT('dataset:search_multi_embedding_rerank_required')
    );
  }
  return new UserConfigError(
    'System default rerank model is not configured',
    i18nT('dataset:search_default_rerank_not_configured')
  );
};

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
 * 判断当前所选知识库集合是否仅包含单个第三方只读外部知识库。
 * 单外部库时检索参数由上游控制，SimpleApp / ChatAgent / 工作流共用此单一事实源隐藏参数按钮、摘要与弹窗；
 * 原生库、多外部库或原生+外部混选时均允许编辑共享检索参数。
 */
export const isSingleExternalDatasetOnly = (
  datasets?: ReadonlyArray<{ type?: string } | null | undefined>
): boolean =>
  Boolean(
    datasets && datasets.length === 1 && datasets[0]?.type === DatasetTypeEnum.externalDataset
  );

/**
 * 判断已选有效知识库是否包含 2 个及以上不同的召回源：
 * - 同种 Embedding 模型的原生知识库合并为 1 个召回源；
 * - 每个外部知识库（`externalDataset`）独立作为 1 个召回源（跨外部库或原生 + 外部库均需重排统一打分）；
 * - 忽略已失效/异常（error）条目；`modelId` 缺失时回退兼容历史 `vectorModel.model`；前后端共用同一口径。
 */
export const hasMultipleDatasetEmbeddingModels = (
  datasets?: ReadonlyArray<{
    datasetId?: string;
    _id?: string;
    type?: string;
    error?: unknown;
    vectorModel?: { modelId?: string; model?: string };
  }>
): boolean => {
  if (!datasets || datasets.length < 2) return false;
  const sourceKeys = new Set<string>();
  let externalIndex = 0;
  for (const dataset of datasets) {
    if (dataset.error) continue;
    if (dataset.type === DatasetTypeEnum.externalDataset) {
      const externalId = dataset.datasetId?.trim() || dataset._id?.trim() || `${externalIndex++}`;
      sourceKeys.add(`external:${externalId}`);
    } else {
      const modelKey = dataset.vectorModel?.modelId?.trim() || dataset.vectorModel?.model?.trim();
      if (!modelKey) continue;
      sourceKeys.add(`embedding:${modelKey}`);
    }
    if (sourceKeys.size >= 2) return true;
  }
  return false;
};

/**
 * 判断知识库检索是否会触发自动重排（未手动开启重排且存在多个异构召回源）：
 * - 纯原生知识库在 `fullTextRecall`（全文检索）下不走向量空间对齐，不触发自动重排；
 * - 包含外部知识库时，即使选择了全文检索，外部库仍按独立召回源返回异构分值，需自动重排统一打分。
 */
export const isAutoDatasetReRank = ({
  usingReRank = false,
  hasMultiEmbeddingModels = false,
  hasExternalDataset = false,
  searchMode
}: {
  usingReRank?: boolean;
  hasMultiEmbeddingModels?: boolean;
  hasExternalDataset?: boolean;
  searchMode?: `${DatasetSearchModeEnum}`;
}): boolean =>
  !usingReRank &&
  hasMultiEmbeddingModels &&
  (hasExternalDataset || searchMode !== DatasetSearchModeEnum.fullTextRecall);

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

/** 剥离仅限服务端使用的外部目标身份指纹字段，避免经出站响应或客户端 DTO 泄露。 */
export function stripExternalTargetFingerprint<T extends Record<string, unknown>>(
  item: T
): T extends unknown ? Omit<T, 'externalTargetFingerprint'> : never;
export function stripExternalTargetFingerprint(item: Record<string, unknown>) {
  if (!('externalTargetFingerprint' in item)) {
    return item;
  }
  const { externalTargetFingerprint: _fingerprint, ...rest } = item;
  return rest;
}

/** 从服务端持久化引用记录中读取内部外部目标指纹，仅用于后端鉴权校验。 */
export const getExternalTargetFingerprint = (item: unknown): string | undefined => {
  if (!item || typeof item !== 'object') {
    return undefined;
  }
  const value = Reflect.get(item, 'externalTargetFingerprint');
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
};
