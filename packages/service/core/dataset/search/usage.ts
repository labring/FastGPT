import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type {
  EmbeddingModelDataType,
  LLMModelDataType,
  RerankModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { modelCallCharges } from '@fastgpt/global/support/wallet/usage/tools';
import { formatModelChars2Points } from '../../../support/wallet/usage/utils';
import type {
  DatasetSearchCollectionFilterUsage,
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
  let collectionFilterUsage: DatasetSearchCollectionFilterUsage | undefined;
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

  /**
   * 登记自动标签过滤抽取的模型用量。
   * 模型返回即登记：条件解析失败、用户取消或后续召回失败时，异常出口也从同一账源结算该次抽取消耗，且只登记一次。
   */
  const recordCollectionFilterUsage = (usage: DatasetSearchCollectionFilterUsage) => {
    if (collectionFilterUsage) return;
    collectionFilterUsage = usage;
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

  /** Agent 还会在检索结果后追加选段等其他节点用量。 */
  const toChatNodeBilling = ({
    embeddingModuleName
  }: {
    embeddingModuleName: string;
  }): {
    usages: ChatNodeUsageType[];
    queryExtensionUsage?: ChatNodeUsageType;
    imageCaptionUsage?: ChatNodeUsageType;
  } => {
    const billing = getDatasetSearchBilling(toUsageItems(), { datasetId, embeddingModuleName });
    // 显式标注为 ChatNodeUsageType[]：自动标签过滤是一次独立的模型调用，没有对应的账单分类。
    const usages: ChatNodeUsageType[] = [...billing.usages];

    // 自动标签过滤抽取是一次独立的计费模型调用：与检索阶段共用同一账源，
    // 成功、失败、取消任一出口都恰好结算一次。
    if (collectionFilterUsage) {
      const { totalPoints } = formatModelChars2Points({
        model: collectionFilterUsage.model,
        inputTokens: collectionFilterUsage.inputTokens,
        outputTokens: collectionFilterUsage.outputTokens,
        cacheReadTokens: collectionFilterUsage.cacheReadTokens,
        cacheCreationTokens: collectionFilterUsage.cacheCreationTokens
      });
      const stage = {
        moduleName: i18nT('workflow:collection_filter_model'),
        modelId: collectionFilterUsage.model.modelId
      };
      // 与检索阶段一致：按上游调用明细展开账单行，保留上游明确给出的总 token，
      // 不再用输入输出重算总量（用户 Key 时积分仍为 0）。
      usages.push(
        ...modelCallCharges(
          {
            inputTokens: collectionFilterUsage.inputTokens,
            outputTokens: collectionFilterUsage.outputTokens,
            cacheReadTokens: collectionFilterUsage.cacheReadTokens,
            cacheCreationTokens: collectionFilterUsage.cacheCreationTokens,
            ...(collectionFilterUsage.calls?.length ? { calls: collectionFilterUsage.calls } : {})
          },
          collectionFilterUsage.usedUserOpenAIKey ? 0 : totalPoints
        ).map((call) => ({ ...stage, ...call }))
      );
    }

    return {
      usages,
      queryExtensionUsage: billing.queryExtensionUsage,
      imageCaptionUsage: billing.imageCaptionUsage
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
    recordCollectionFilterUsage,
    toUsageItems,
    toChatNodeBilling,
    toChatNodeUsages,
    getQueryExtensionResult: () => queryExtensionResult
  };
};

/** 每个检索阶段只计价一次。节点展示阶段汇总，工作流、API 和工具按实际调用写入明细。 */
export const getDatasetSearchBilling = (
  items: DatasetSearchUsage['items'],
  { datasetId, embeddingModuleName }: { datasetId?: string; embeddingModuleName?: string } = {}
) => {
  const moduleNames = {
    embedding: embeddingModuleName ?? i18nT('account_usage:embedding_index'),
    rerank: i18nT('account_usage:rerank'),
    queryExtension: i18nT('common:core.module.template.Query extension'),
    queryExtensionEmbedding: i18nT('account_usage:ai.query_extension_embedding'),
    imageCaption: i18nT('account_usage:image_parse')
  };
  let queryExtensionUsage: ChatNodeUsageType | undefined;
  let imageCaptionUsage: ChatNodeUsageType | undefined;

  const usages = items.flatMap((item) => {
    const totalPoints = item.usedUserOpenAIKey ? 0 : formatModelChars2Points(item).totalPoints;
    const stage = {
      itemType: UsageItemTypeEnum[item.phase],
      moduleName: moduleNames[item.phase],
      modelId: item.model.modelId,
      ...(datasetId ? { datasetId } : {})
    } as const;

    if (item.phase === 'queryExtension' || item.phase === 'imageCaption') {
      const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = item;
      const summary = {
        ...stage,
        totalPoints,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens
      };
      if (item.phase === 'queryExtension') queryExtensionUsage = summary;
      else imageCaptionUsage = summary;
    }

    return modelCallCharges(item, totalPoints).map((call) => ({ ...stage, ...call }));
  });

  return { usages, queryExtensionUsage, imageCaptionUsage };
};
