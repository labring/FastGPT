import { DatasetSearchModeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';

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
