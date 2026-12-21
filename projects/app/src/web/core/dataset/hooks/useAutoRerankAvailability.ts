import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import type { AutoRerankStatus } from '@fastgpt/global/core/dataset/search/utils';
import { getAutoRerankStatus, peekAutoRerankStatus } from '@/web/core/ai/model/modelData';
import { useModelQuery } from '@/web/core/ai/model/useModelQuery';

/**
 * 统一判断跨 Embedding 模型知识库检索时系统默认重排模型的可用状态。
 *
 * `DatasetSelectModal`、`DatasetParamsModal` 与 `SearchParamsTip` 共用同一口径：
 * - 仅在启用展示、未显式开启重排、存在 >=2 种不同 Embedding 模型且非 `fullTextRecall` 时按需查模型目录；
 * - 消费服务端按「全局系统默认 Rerank 权限」计算的 `autoRerankStatus`（`available` / `unconfigured` / `unauthorized`），
 *   不把成员次选重排模型的默认回退结果误判为可自动重排。
 */
export const useAutoRerankAvailability = ({
  hasMultiEmbeddingModels,
  searchMode,
  usingReRank = false,
  enabled = true
}: {
  hasMultiEmbeddingModels: boolean;
  searchMode?: `${DatasetSearchModeEnum}`;
  usingReRank?: boolean;
  /** 上层是否满足展示自动重排的前置条件（如非空目录或存在重排开关区域）。 */
  enabled?: boolean;
}) => {
  const isCandidate =
    enabled &&
    !usingReRank &&
    hasMultiEmbeddingModels &&
    searchMode !== DatasetSearchModeEnum.fullTextRecall;

  const {
    data: queriedAutoRerankStatus,
    error,
    loading
  } = useModelQuery({
    enabled: isCandidate,
    queryKey: 'autoRerankStatus',
    read: getAutoRerankStatus
  });

  const autoRerankStatus: AutoRerankStatus | undefined = !error
    ? (queriedAutoRerankStatus ?? (isCandidate ? peekAutoRerankStatus() : undefined))
    : undefined;

  const hasDefaultRerankModel = autoRerankStatus === 'available';
  const autoRerankBlockReason: Exclude<AutoRerankStatus, 'available'> | undefined =
    isCandidate && (autoRerankStatus === 'unconfigured' || autoRerankStatus === 'unauthorized')
      ? autoRerankStatus
      : undefined;

  return {
    isCandidate,
    isLoading: isCandidate && loading && autoRerankStatus === undefined,
    autoRerankStatus,
    hasDefaultRerankModel,
    isAutoReRank: isCandidate && hasDefaultRerankModel,
    autoRerankBlockReason
  };
};
