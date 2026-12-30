import type {
  EmbeddingModelDataType,
  LLMModelDataType,
  RerankModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import { DatasetSearchModeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  assertSearchEmbeddingModelLimit,
  createMultiEmbeddingRerankError
} from '@fastgpt/global/core/dataset/search/utils';
import type { DatasetEntityType } from '@fastgpt/global/core/dataset/type';
import { getTeamModelHandle } from '../../../ai/model/catalog/service';
import { getDatasetModelReference } from '../../../dataset/model';
import type { DatasetSearchModelTarget } from '../../../dataset/search/type';
import { findFirstDatasetSearchVlmModel } from '../../../dataset/search/vlm';
import {
  loadWorkflowAutoRerankModelResource,
  loadWorkflowModelResource,
  type WorkflowResourceUserInfo
} from '../../resource/service';

export type WorkflowDatasetSearchModelSource = Pick<
  DatasetEntityType,
  '_id' | 'type' | 'vectorModelId' | 'vectorModel' | 'vlmModelId' | 'vlmModel'
>;

export type ResolvedWorkflowDatasetSearchModels = {
  vectorModel?: EmbeddingModelDataType;
  datasetModels?: DatasetSearchModelTarget[];
  uniqueVectorModels: EmbeddingModelDataType[];
  vlmModel?: LLMModelDataType;
  rerankModel?: RerankModelDataType;
  isAutoReRank: boolean;
  effectiveUsingReRank: boolean;
  effectiveRerankWeight?: number;
  effectiveRerankCandidateNum?: number;
  extensionModel?: LLMModelDataType;
};

/**
 * 统一解析工作流知识库搜索节点与 Agent 知识库子工具所需的模型集合（统一支持原生单/多 Embedding、单/多外部库及混合库）：
 *
 * 1. `fullTextRecall` 纯原生全文检索不依赖第 2+ 个库的向量模型：与历史基线一致仅解析首原生库 Embedding 模型
 *    供响应展示与问题优化路径复用，避免已发布多库应用中未使用的停用向量模型阻断纯全文召回；
 * 2. `embedding` / `mixedRecall` 严格校验全部原生知识库的 Embedding 模型并校验异构模型数量上限；外部只读库不解析本地向量模型；
 * 3. 当总召回源数（原生不同 Embedding 分组数 + 外部知识库数）>= 2 且存在文本查询时，触发系统默认 Rerank 自动精排。
 */
export const resolveWorkflowDatasetSearchModels = async ({
  appTeamId,
  userInfo,
  datasets,
  searchMode,
  hasTextQueries,
  usingReRank,
  rerankModelId,
  rerankWeight,
  rerankCandidateNum,
  usingExtensionQuery,
  extensionModelId
}: {
  appTeamId: string;
  userInfo: WorkflowResourceUserInfo;
  datasets: readonly WorkflowDatasetSearchModelSource[];
  searchMode: DatasetSearchModeEnum;
  hasTextQueries: boolean;
  usingReRank?: boolean;
  rerankModelId?: string;
  rerankWeight?: number;
  rerankCandidateNum?: number;
  usingExtensionQuery?: boolean;
  extensionModelId?: string;
}): Promise<ResolvedWorkflowDatasetSearchModels> => {
  const modelHandle = await getTeamModelHandle({ teamId: appTeamId });
  const nativeDatasets = datasets.filter(
    (dataset) => dataset.type !== DatasetTypeEnum.externalDataset
  );
  const externalDatasetCount = datasets.length - nativeDatasets.length;
  const isFullTextRecall = searchMode === DatasetSearchModeEnum.fullTextRecall;

  // 纯全文检索提前分支：只解析原路径依赖的首原生库模型，保持老版本多库应用 100% 兼容；
  // 语义或混合检索对全部原生知识库执行严格 Embedding 校验与去重分组；纯外部库跳过本地向量模型解析。
  const datasetModels: DatasetSearchModelTarget[] | undefined =
    nativeDatasets.length === 0 || isFullTextRecall
      ? undefined
      : nativeDatasets.map((dataset) => ({
          datasetId: String(dataset._id),
          model: modelHandle.getModelData(getDatasetModelReference(dataset, 'embedding'), {
            type: 'embedding'
          })
        }));
  const vectorModel =
    nativeDatasets.length === 0
      ? undefined
      : isFullTextRecall
        ? modelHandle.getModelData(getDatasetModelReference(nativeDatasets[0], 'embedding'), {
            type: 'embedding'
          })
        : datasetModels![0].model;
  const uniqueVectorModels =
    nativeDatasets.length === 0
      ? []
      : isFullTextRecall
        ? [vectorModel!]
        : Array.from(
            new Map(datasetModels!.map((item) => [item.model.modelId, item.model])).values()
          );
  assertSearchEmbeddingModelLimit(uniqueVectorModels.length);

  const distinctNativeSourceCount =
    nativeDatasets.length === 0 ? 0 : isFullTextRecall ? 1 : uniqueVectorModels.length;
  const totalSourceCount = distinctNativeSourceCount + externalDatasetCount;
  const isMultiSourceSearch =
    totalSourceCount >= 2 && (externalDatasetCount > 0 || !isFullTextRecall);
  const vlmModel = findFirstDatasetSearchVlmModel(nativeDatasets, modelHandle);
  const rerankModel = usingReRank
    ? await loadWorkflowModelResource({
        appTeamId,
        userInfo,
        modelId: rerankModelId,
        type: 'rerank',
        fallbackToDefault: true,
        modelHandle
      })
    : isMultiSourceSearch && hasTextQueries
      ? await loadWorkflowAutoRerankModelResource({
          appTeamId,
          userInfo,
          modelHandle
        })
      : undefined;
  // 多源文本检索强制要求最终可用重排模型（包括显式开启重排但模型已停用且无可回退默认模型的场景）。
  if (isMultiSourceSearch && hasTextQueries && !rerankModel) {
    throw createMultiEmbeddingRerankError('unconfigured');
  }
  const isAutoReRank = !usingReRank && Boolean(rerankModel);
  const effectiveUsingReRank = Boolean(usingReRank || rerankModel);
  // 多源未显式开启重排时，自动使用系统默认 Rerank 并以重排分为主导（weight = 1），忽略隐藏的旧重排参数。
  const effectiveRerankWeight = usingReRank ? rerankWeight : isAutoReRank ? 1 : rerankWeight;
  const effectiveRerankCandidateNum = isAutoReRank ? undefined : rerankCandidateNum;
  const extensionModel = usingExtensionQuery
    ? await loadWorkflowModelResource({
        appTeamId,
        userInfo,
        modelId: extensionModelId,
        fallbackToDefault: true,
        modelHandle
      })
    : undefined;

  return {
    vectorModel,
    datasetModels,
    uniqueVectorModels,
    vlmModel,
    rerankModel,
    isAutoReRank,
    effectiveUsingReRank,
    effectiveRerankWeight,
    effectiveRerankCandidateNum,
    extensionModel
  };
};
