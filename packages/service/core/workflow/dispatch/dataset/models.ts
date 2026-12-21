import type {
  EmbeddingModelDataType,
  LLMModelDataType,
  RerankModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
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
  '_id' | 'vectorModelId' | 'vectorModel' | 'vlmModelId' | 'vlmModel'
>;

export type ResolvedWorkflowDatasetSearchModels = {
  vectorModel: EmbeddingModelDataType;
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
 * 统一解析工作流知识库搜索节点与 Agent 知识库子工具所需的模型集合：
 *
 * 1. `fullTextRecall` 纯全文检索不依赖第 2+ 个库的向量模型：与历史基线一致仅解析首库 Embedding 模型
 *    供响应展示与问题优化路径复用，避免已发布多库应用中未使用的停用向量模型阻断纯全文召回；
 * 2. `embedding` / `mixedRecall` 严格校验全部目标知识库的 Embedding 模型并校验异构模型数量上限；
 * 3. 统一处理显式重排、跨模型自动默认重排（快照优先 + 成员 ACL 回退）、VLM 与问题优化模型解析。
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
  const isFullTextRecall = searchMode === DatasetSearchModeEnum.fullTextRecall;

  // 纯全文检索提前分支：只解析原路径依赖的首库模型，保持老版本多库应用 100% 兼容；
  // 语义或混合检索对全部目标知识库执行严格 Embedding 校验与去重分组。
  const datasetModels: DatasetSearchModelTarget[] | undefined = isFullTextRecall
    ? undefined
    : datasets.map((dataset) => ({
        datasetId: String(dataset._id),
        model: modelHandle.getModelData(getDatasetModelReference(dataset, 'embedding'), {
          type: 'embedding'
        })
      }));
  const vectorModel = isFullTextRecall
    ? modelHandle.getModelData(getDatasetModelReference(datasets[0], 'embedding'), {
        type: 'embedding'
      })
    : datasetModels![0].model;
  const uniqueVectorModels = isFullTextRecall
    ? [vectorModel]
    : Array.from(new Map(datasetModels!.map((item) => [item.model.modelId, item.model])).values());
  assertSearchEmbeddingModelLimit(uniqueVectorModels.length);

  const isMultiEmbeddingSearch = !isFullTextRecall && uniqueVectorModels.length >= 2;
  const vlmModel = findFirstDatasetSearchVlmModel([...datasets], modelHandle);
  const rerankModel = usingReRank
    ? await loadWorkflowModelResource({
        appTeamId,
        userInfo,
        modelId: rerankModelId,
        type: 'rerank',
        fallbackToDefault: true,
        modelHandle
      })
    : isMultiEmbeddingSearch && hasTextQueries
      ? await loadWorkflowAutoRerankModelResource({
          appTeamId,
          userInfo,
          modelHandle
        })
      : undefined;
  // 跨模型非全文文本检索强制要求最终可用重排模型（包括显式开启重排但模型已停用且无可回退默认模型的场景）。
  if (isMultiEmbeddingSearch && hasTextQueries && !rerankModel) {
    throw createMultiEmbeddingRerankError('unconfigured');
  }
  const isAutoReRank = !usingReRank && Boolean(rerankModel);
  const effectiveUsingReRank = Boolean(usingReRank || rerankModel);
  // 跨模型未显式开启重排时，自动使用系统默认 Rerank 并以重排分为主导（weight = 1），忽略隐藏的旧重排参数。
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
