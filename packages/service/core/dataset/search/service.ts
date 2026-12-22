import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import type {
  DatasetSearchTagCondition,
  DatasetSearchResult
} from '@fastgpt/global/core/dataset/search/type';
import {
  assertSearchEmbeddingModelLimit,
  createMultiEmbeddingRerankError
} from '@fastgpt/global/core/dataset/search/utils';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { DatasetSearchModeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { resolveSingleExternalDatasetTarget } from './externalDataset';
import type { DatasetSearchProps, DatasetSearchUsage, SearchDatasetDataResponse } from './type';

/**
 * 执行成员身份下的完整知识库搜索。参数由入口校验并补齐默认值，HTTP 凭证在入口层解析；余额、限流、账单和审计
 * 及基础设施由调用方注入。资源与集合权限固定在召回前验证，任何不可读目标都会使请求失败；
 * 业务异常保留英文 message，displayMessage 只提供静态翻译 key；
 * 回调异常原样传出，调用方负责确定哪些外部副作用允许降级。
 */
export const search = async ({
  params: input,
  context,
  deps
}: DatasetSearchProps): Promise<DatasetSearchResult> => {
  const start = Date.now();
  const { actor, capabilities } = context;
  const normalizedTeamId = normalizeEntityId(String(actor.teamId));
  const datasetIds = [
    ...new Set(input.scope.datasetIds.map((id) => normalizeEntityId(String(id).trim())))
  ].filter(Boolean);
  if (datasetIds.length === 0)
    throw new UserConfigError(
      'At least one dataset is required',
      i18nT('dataset:search_targets_required')
    );

  // 1. 对全部目标做资源鉴权；root 也只能在本次请求明确的团队范围内搜索。
  const datasets = await Promise.all(
    datasetIds.map(async (datasetId) => {
      const dataset = await deps.permissions.loadReadableDataset({ actor, datasetId });
      if (normalizeEntityId(String(dataset.teamId)) !== normalizedTeamId)
        throw DatasetErrEnum.unAuthDataset;
      if (dataset.type === DatasetTypeEnum.folder) {
        throw new UserConfigError(
          'Search targets must be datasets, not folders',
          i18nT('dataset:search_targets_must_be_datasets')
        );
      }
      return dataset;
    })
  );
  // OD-1（方案 B）：v1 禁止第三方知识库与原生库或其他第三方库混选。
  const externalDataset = resolveSingleExternalDatasetTarget(datasets);
  const imageKeys = [...new Set(input.query.imageKeys)];
  if (imageKeys.some((key) => !deps.images.isAuthorizedKey({ key, teamId: normalizedTeamId }))) {
    throw new UserConfigError(
      'Query images must be temporary files uploaded by the current team',
      i18nT('dataset:search_query_images_must_belong_to_team')
    );
  }

  // 第三方知识库：不依赖本地 vectorModel / Rerank，按插件 inputSchema 执行过滤门禁与只读召回。
  const filter = input.scope.filter;
  if (externalDataset) {
    const extension = input.queryExtension;
    const models = extension.enabled
      ? await deps.resolveModels({
          actor,
          datasets,
          rerank: { enabled: false },
          queryExtension: extension
        })
      : undefined;
    const extensionModel = models?.queryExtension;

    await deps.beforeSearch();
    const imageQueries = await Promise.all(
      imageKeys.map((key) => deps.images.createQueryUrl({ key }))
    );

    let completedExtensionResult: SearchDatasetDataResponse['queryExtensionResult'];
    let settledUsage = false;
    const buildExtensionUsageItems = (
      usage?: SearchDatasetDataResponse['queryExtensionResult']
    ): DatasetSearchUsage['items'] => {
      if (!usage || !extensionModel || (usage.inputTokens <= 0 && usage.outputTokens <= 0)) {
        return [];
      }
      return [
        {
          phase: 'queryExtension',
          model: extensionModel,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          usedUserOpenAIKey: usage.usedUserOpenAIKey
        }
      ];
    };
    const settleUsageOnce = async (
      usage: SearchDatasetDataResponse['queryExtensionResult'],
      emitWhenEmpty: boolean
    ) => {
      if (settledUsage) return;
      const items = buildExtensionUsageItems(usage);
      if (!emitWhenEmpty && items.length === 0) return;
      settledUsage = true;
      await deps.onUsage({ items });
    };

    let result: SearchDatasetDataResponse;
    try {
      result = await deps.externalRecall({
        dataset: externalDataset,
        teamId: actor.teamId,
        tmbId: actor.tmbId,
        textQueries: input.query.text ? [input.query.text] : [],
        imageQueries,
        limit: input.result.topk === undefined ? input.result.maxTokens : Infinity,
        ...(input.result.topk === undefined ? {} : { topk: input.result.topk }),
        similarity: input.result.similarity,
        filter:
          filter && Object.keys(filter).length > 0
            ? (filter as Record<string, unknown>)
            : undefined,
        histories: context.histories ?? [],
        userKey: context.userKey,
        datasetSearchUsingExtensionQuery: extension.enabled,
        datasetSearchExtensionModel: extensionModel,
        datasetSearchExtensionBg: extension.enabled ? extension.background : undefined,
        onQueryExtensionComplete: (extResult) => {
          completedExtensionResult = extResult;
        }
      });
    } catch (error) {
      // 查询扩展已经消耗模型 token，即使后续远端插件检索抛错或取消也要结算一次。
      await settleUsageOnce(completedExtensionResult, false);
      throw error;
    }

    await settleUsageOnce(result.queryExtensionResult ?? completedExtensionResult, true);

    const response = {
      list: result.searchRes,
      meta: {
        durationMs: Date.now() - start,
        searchMode: input.retrieval.mode,
        maxTokens: Number.isFinite(result.limit) ? result.limit : undefined,
        similarity: result.similarity,
        usingSimilarityFilter: result.usingSimilarityFilter,
        usingReRank: false,
        queryExtensionModelId: result.queryExtensionResult ? extensionModel?.modelId : undefined
      }
    };
    await deps.onSearched?.({
      datasets,
      resultCount: response.list.length,
      durationMs: response.meta.durationMs
    });
    return response;
  }

  // 现有元数据过滤器在非商业版本会忽略配置，新入口明确拒绝，避免无声扩大召回范围。
  if (filter && Object.keys(filter).length > 0 && !capabilities.metadataFilter) {
    throw new UserConfigError(
      'Dataset search filters are not supported in this edition',
      i18nT('dataset:search_filters_unsupported')
    );
  }

  // 2. 解析本次模型快照：校验全部知识库 Embedding 模型；
  // 跨不同 Embedding 模型的非全文文本检索强制要求重排模型（不再降级 RRF）：
  // - 显式开启 rerank → 使用指定或默认重排模型；
  // - 省略 rerank → 自动解析全局系统默认重排模型（未配置或无权使用直接报错）；
  // - 显式传 rerank: { enabled: false } → 跨模型场景下直接报错拒绝。
  const rerank = input.rerank ?? { enabled: false as const };
  const isExplicitRerankDisabled = input.rerank?.enabled === false;
  const extension = input.queryExtension;
  const hasTextQuery = Boolean(input.query.text.trim());
  const requiresRerankWhenMultiEmbedding =
    input.retrieval.mode !== DatasetSearchModeEnum.fullTextRecall && hasTextQuery;
  const allowAutoRerank =
    !rerank.enabled && !isExplicitRerankDisabled && requiresRerankWhenMultiEmbedding;
  const models = await deps.resolveModels({
    actor,
    datasets,
    rerank,
    queryExtension: extension,
    allowAutoRerank
  });
  const vectorModels = models.embeddings;
  const vectorModel = vectorModels[0];
  if (!vectorModel || vectorModels.length !== datasets.length) {
    throw new Error('The search model adapter must resolve one embedding model for each dataset');
  }
  const resolvedDatasetIds = datasets.map((dataset) => String(dataset._id));
  const datasetModels = datasets.map((dataset, index) => ({
    datasetId: String(dataset._id),
    model: vectorModels[index]
  }));
  const distinctEmbeddingModelCount =
    input.retrieval.mode === DatasetSearchModeEnum.fullTextRecall
      ? 1
      : new Set(vectorModels.map((model) => normalizeEntityId(model.modelId))).size;
  assertSearchEmbeddingModelLimit(distinctEmbeddingModelCount);
  const isMultiEmbeddingSearch = distinctEmbeddingModelCount >= 2;
  if (isMultiEmbeddingSearch && requiresRerankWhenMultiEmbedding) {
    if (isExplicitRerankDisabled) {
      throw createMultiEmbeddingRerankError('disabled');
    }
    if (!models.rerank) {
      throw createMultiEmbeddingRerankError('unconfigured');
    }
  }
  const rerankModel = models.rerank;
  const isAutoReRank = allowAutoRerank && isMultiEmbeddingSearch && Boolean(rerankModel);
  const effectiveUsingReRank = rerank.enabled || isAutoReRank;
  // 自动触发默认 Rerank 时以重排分为主导（weight = 1），避免跨模型 RRF 排序干扰语义重排结果。
  const effectiveRerankWeight = rerank.enabled ? rerank.weight : isAutoReRank ? 1 : undefined;
  const extensionModel = models.queryExtension;
  const vlmModel = models.imageCaption;
  const readableCollectionIdList = await deps.permissions.resolveReadableCollectionIds({
    actor,
    datasetIds: resolvedDatasetIds
  });

  // 3. 外部业务策略在任何模型调用前完成；回调不可获取或修改检索权限范围。
  await deps.beforeSearch();
  const imageQueries = await Promise.all(
    imageKeys.map((key) => deps.images.createQueryUrl({ key }))
  );
  /** 只序列化已校验的结构化条件，复用既有过滤执行器和集合权限交集。 */
  const serializeFilter = () => {
    if (!filter) return undefined;
    const toCondition = (condition: DatasetSearchTagCondition) => ({
      [condition.tag]: {
        [condition.op]: 'value' in condition ? condition.value : true
      }
    });
    return JSON.stringify({
      collectionIds: filter.collectionIds,
      createTime: filter.createTime
        ? { $gte: filter.createTime.gte, $lte: filter.createTime.lte }
        : undefined,
      tags: filter.tags
        ? { $and: filter.tags.and?.map(toCondition), $or: filter.tags.or?.map(toCondition) }
        : undefined
    });
  };
  const topk = input.result.topk;
  const result = await deps.recall({
    teamId: normalizedTeamId,
    tmbId: normalizeEntityId(String(actor.tmbId)),
    histories: context.histories ?? [],
    userKey: context.userKey,
    datasetIds: resolvedDatasetIds,
    datasetModels,
    textQueries: input.query.text ? [input.query.text] : [],
    imageQueries,
    model: vectorModel,
    vlmModel,
    searchMode: input.retrieval.mode,
    embeddingWeight: input.retrieval.embeddingWeight,
    limit: input.result.topk === undefined ? input.result.maxTokens : Infinity,
    ...(topk === undefined ? {} : { topk }),
    similarity: input.result.similarity,
    usingReRank: effectiveUsingReRank,
    isAutoReRank,
    rerankModel,
    rerankWeight: effectiveRerankWeight,
    rerankCandidateNum: rerank.enabled ? rerank.candidateNum : undefined,
    datasetSearchUsingExtensionQuery: extension.enabled,
    datasetSearchExtensionModel: extensionModel,
    datasetSearchExtensionBg: extension.enabled ? extension.background : undefined,
    collectionFilterMatch: serializeFilter(),
    metadataFilterEnabled: capabilities.metadataFilter,
    readableCollectionIdList
  });

  // 4. 仅上报实际用量事实；按模型精确拆分 Embedding 消耗，扩展产生的 embedding 独立统计，避免重复计费。
  const items: DatasetSearchUsage['items'] = [];
  const recordUsage = ({
    phase,
    model,
    inputTokens,
    outputTokens = 0,
    usedUserOpenAIKey = false,
    ...cacheUsage
  }: Omit<DatasetSearchUsage['items'][number], 'outputTokens' | 'usedUserOpenAIKey'> &
    Partial<Pick<DatasetSearchUsage['items'][number], 'outputTokens' | 'usedUserOpenAIKey'>>) => {
    if (inputTokens > 0 || outputTokens > 0) {
      items.push({ phase, model, inputTokens, outputTokens, usedUserOpenAIKey, ...cacheUsage });
    }
  };
  const embeddingUsages =
    result.embeddingUsages ??
    (result.embeddingTokens > 0
      ? [{ model: vectorModel, inputTokens: result.embeddingTokens }]
      : []);
  for (const usage of embeddingUsages) {
    recordUsage({ phase: 'embedding', model: usage.model, inputTokens: usage.inputTokens });
  }
  if (rerankModel)
    recordUsage({ phase: 'rerank', model: rerankModel, inputTokens: result.reRankInputTokens });
  if (result.queryExtensionResult && extensionModel) {
    const usage = result.queryExtensionResult;
    recordUsage({
      phase: 'queryExtension',
      model: extensionModel,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      usedUserOpenAIKey: usage.usedUserOpenAIKey
    });
    recordUsage({
      phase: 'queryExtensionEmbedding',
      model: vectorModel,
      inputTokens: usage.embeddingTokens
    });
  }
  if (result.imageCaptionResult && vlmModel) {
    const usage = result.imageCaptionResult;
    recordUsage({
      phase: 'imageCaption',
      model: vlmModel,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      usedUserOpenAIKey: usage.usedUserOpenAIKey
    });
  }
  await deps.onUsage({ items });
  const response = {
    list: result.searchRes,
    meta: {
      durationMs: Date.now() - start,
      searchMode: input.retrieval.mode,
      maxTokens: Number.isFinite(result.limit) ? result.limit : undefined,
      similarity: result.similarity,
      usingSimilarityFilter: result.usingSimilarityFilter,
      usingReRank: result.usingReRank,
      queryExtensionModelId: result.queryExtensionResult ? extensionModel?.modelId : undefined
    }
  };
  await deps.onSearched?.({
    datasets,
    resultCount: response.list.length,
    durationMs: response.meta.durationMs
  });
  return response;
};
