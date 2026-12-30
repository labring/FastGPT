import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type {
  EmbeddingModelDataType,
  LLMModelDataType,
  RerankModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { expandUsageCalls, modelCallCharges } from '@fastgpt/global/support/wallet/usage/tools';
import { formatModelChars2Points } from '../../../support/wallet/usage/utils';
import type {
  DatasetSearchCompletedStageUsage,
  DatasetSearchEmbeddingUsage,
  DatasetSearchUsage,
  SearchDatasetDataResponse
} from './type';

/**
 * 知识库检索全链路阶段用量归集器（唯一账源）：
 * - 在查询扩展、图片描述、原生向量分组、重排等底层模型响应返回的第一时间实时登记已消耗用量；
 * - 供 `search/service.ts`、工作流节点与 Agent 工具在成功、失败或取消任一出口共享同一账源恰好结算一次，既不漏计也不重复计费。
 */
export const createDatasetSearchUsageCollector = ({
  datasetId,
  embeddingModel,
  rerankModel,
  extensionModel,
  vlmModel
}: {
  datasetId?: string;
  embeddingModel?: EmbeddingModelDataType;
  rerankModel?: RerankModelDataType;
  extensionModel?: LLMModelDataType;
  vlmModel?: LLMModelDataType;
}) => {
  let queryExtensionResult: SearchDatasetDataResponse['queryExtensionResult'];
  let imageCaptionResult: SearchDatasetDataResponse['imageCaptionResult'];
  let hasReRank = false;
  let reRankInputTokens = 0;
  const embeddingUsageMap = new Map<string, DatasetSearchEmbeddingUsage>();

  const addEmbeddingUsage = (usage: DatasetSearchEmbeddingUsage) => {
    if (usage.inputTokens < 0) return;
    const existing = embeddingUsageMap.get(usage.model.modelId);
    if (existing) {
      existing.inputTokens += usage.inputTokens;
    } else {
      embeddingUsageMap.set(usage.model.modelId, {
        model: usage.model,
        inputTokens: usage.inputTokens
      });
    }
  };

  const recordStageUsage = (stage: DatasetSearchCompletedStageUsage) => {
    if (stage.queryExtensionResult) {
      queryExtensionResult = stage.queryExtensionResult;
    }
    if (stage.imageCaptionResult) {
      imageCaptionResult = stage.imageCaptionResult;
    }
    if (stage.embeddingUsages && stage.embeddingUsages.length > 0) {
      for (const usage of stage.embeddingUsages) {
        addEmbeddingUsage(usage);
      }
    }
    if (typeof stage.reRankInputTokens === 'number') {
      hasReRank = true;
      if (stage.reRankInputTokens > reRankInputTokens) {
        reRankInputTokens = stage.reRankInputTokens;
      }
    }
  };

  /** 导出 `DatasetSearchUsage['items']` 供公开搜索 API 与反向调用入口统一结算。 */
  const toUsageItems = (): DatasetSearchUsage['items'] => {
    const items: DatasetSearchUsage['items'] = [];
    const pushItem = ({
      phase,
      model,
      calls,
      inputTokens,
      outputTokens,
      usedUserOpenAIKey = false,
      cacheReadTokens,
      cacheCreationTokens
    }: Omit<DatasetSearchUsage['items'][number], 'usedUserOpenAIKey'> &
      Partial<Pick<DatasetSearchUsage['items'][number], 'usedUserOpenAIKey'>>) => {
      items.push({
        phase,
        model,
        ...(calls?.length ? { calls } : {}),
        inputTokens,
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        usedUserOpenAIKey,
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {})
      });
    };

    for (const usage of embeddingUsageMap.values()) {
      pushItem({
        phase: 'embedding',
        model: usage.model,
        inputTokens: usage.inputTokens
      });
    }
    if (rerankModel && hasReRank) {
      pushItem({
        phase: 'rerank',
        model: rerankModel,
        inputTokens: reRankInputTokens
      });
    }
    if (queryExtensionResult && extensionModel) {
      pushItem({
        phase: 'queryExtension',
        model: extensionModel,
        calls: queryExtensionResult.calls,
        inputTokens: queryExtensionResult.inputTokens,
        outputTokens: queryExtensionResult.outputTokens,
        cacheReadTokens: queryExtensionResult.cacheReadTokens,
        cacheCreationTokens: queryExtensionResult.cacheCreationTokens,
        usedUserOpenAIKey: queryExtensionResult.usedUserOpenAIKey
      });
      if (
        embeddingModel &&
        (queryExtensionResult.embeddingCalled || queryExtensionResult.embeddingTokens > 0)
      ) {
        pushItem({
          phase: 'queryExtensionEmbedding',
          model: embeddingModel,
          inputTokens: queryExtensionResult.embeddingTokens
        });
      }
    }
    if (imageCaptionResult && vlmModel) {
      pushItem({
        phase: 'imageCaption',
        model: vlmModel,
        calls: imageCaptionResult.calls,
        inputTokens: imageCaptionResult.inputTokens,
        outputTokens: imageCaptionResult.outputTokens,
        cacheReadTokens: imageCaptionResult.cacheReadTokens,
        cacheCreationTokens: imageCaptionResult.cacheCreationTokens,
        usedUserOpenAIKey: imageCaptionResult.usedUserOpenAIKey
      });
    }

    return items;
  };

  /**
   * 从唯一阶段账源导出工作流/Agent 节点账单及子调用用量引用，
   * 确保正常完成、主动停止、异常中断三条出口完全共用同一份计费明细。
   */
  const toChatNodeBilling = ({
    embeddingModuleName
  }: {
    embeddingModuleName: string;
  }): {
    usages: ChatNodeUsageType[];
    queryExtensionUsage?: ChatNodeUsageType;
    imageCaptionUsage?: ChatNodeUsageType;
  } => {
    const usages: ChatNodeUsageType[] = [];
    let queryExtensionUsage: ChatNodeUsageType | undefined;
    let imageCaptionUsage: ChatNodeUsageType | undefined;

    for (const item of toUsageItems()) {
      const { totalPoints } = formatModelChars2Points({
        model: item.model,
        inputTokens: item.inputTokens,
        ...(item.phase === 'queryExtension' || item.phase === 'imageCaption'
          ? {
              outputTokens: item.outputTokens,
              cacheReadTokens: item.cacheReadTokens,
              cacheCreationTokens: item.cacheCreationTokens
            }
          : {})
      });

      if (item.phase === 'embedding' || item.phase === 'rerank') {
        usages.push({
          itemType:
            item.phase === 'embedding' ? UsageItemTypeEnum.embedding : UsageItemTypeEnum.rerank,
          datasetId,
          totalPoints,
          moduleName:
            item.phase === 'embedding' ? embeddingModuleName : i18nT('account_usage:rerank'),
          modelId: item.model.modelId,
          inputTokens: item.inputTokens
        });
        continue;
      }

      if (item.phase === 'queryExtensionEmbedding') {
        usages.push({
          itemType: UsageItemTypeEnum.queryExtensionEmbedding,
          datasetId,
          totalPoints,
          moduleName: `${i18nT('account_usage:ai.query_extension_embedding')}`,
          modelId: item.model.modelId,
          inputTokens: item.inputTokens
        });
        continue;
      }

      const llmUsage: ChatNodeUsageType = {
        itemType:
          item.phase === 'queryExtension'
            ? UsageItemTypeEnum.queryExtension
            : UsageItemTypeEnum.imageCaption,
        datasetId,
        totalPoints: item.usedUserOpenAIKey ? 0 : totalPoints,
        moduleName:
          item.phase === 'queryExtension'
            ? i18nT('common:core.module.template.Query extension')
            : i18nT('account_usage:image_parse'),
        modelId: item.model.modelId,
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        cacheReadTokens: item.cacheReadTokens,
        cacheCreationTokens: item.cacheCreationTokens
      };
      if (item.phase === 'queryExtension') {
        queryExtensionUsage = llmUsage;
      } else {
        imageCaptionUsage = llmUsage;
      }
      usages.push(
        ...expandUsageCalls({
          ...llmUsage,
          calls: modelCallCharges(item, llmUsage.totalPoints)
        })
      );
    }

    return {
      usages,
      queryExtensionUsage,
      imageCaptionUsage
    };
  };

  /** 导出 `ChatNodeUsageType[]` 供工作流与 Agent 在异常/中断出口一次性结算全部已完成阶段用量。 */
  const toChatNodeUsages = ({
    embeddingModuleName
  }: {
    embeddingModuleName: string;
  }): ChatNodeUsageType[] => toChatNodeBilling({ embeddingModuleName }).usages;

  return {
    recordStageUsage,
    toUsageItems,
    toChatNodeBilling,
    toChatNodeUsages,
    getQueryExtensionResult: () => queryExtensionResult
  };
};
