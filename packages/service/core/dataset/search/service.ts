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
import { stripExternalTargetFingerprint } from '../../../common/response/externalQuote';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { DatasetSearchModeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { filterExternalSearchDatasets, filterNativeSearchDatasets } from './externalDataset';
import { createDatasetSearchUsageCollector } from './usage';
import type { DatasetSearchProps, SearchDatasetDataResponse } from './type';

/**
 * 执行成员身份下的完整知识库搜索（统一支持原生单/多 Embedding、单/多外部知识库及原生+外部混合联合检索）。
 * 参数由入口校验并补齐默认值，HTTP 凭证在入口层解析；余额、限流、账单和审计及基础设施由调用方注入。
 * 资源与集合权限固定在召回前验证，任何不可读目标都会使请求失败；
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
  const nativeDatasets = filterNativeSearchDatasets(datasets);
  const externalDatasets = filterExternalSearchDatasets(datasets);

  const imageKeys = [...new Set(input.query.imageKeys)];
  if (imageKeys.some((key) => !deps.images.isAuthorizedKey({ key, teamId: normalizedTeamId }))) {
    throw new UserConfigError(
      'Query images must be temporary files uploaded by the current team',
      i18nT('dataset:search_query_images_must_belong_to_team')
    );
  }

  // 原生元数据过滤器在非商业版本会忽略配置，新入口明确拒绝；纯外部知识库按插件 inputSchema 校验 filter 能力。
  const filter = input.scope.filter;
  const hasFilter = Boolean(filter && Object.keys(filter).length > 0);
  if (nativeDatasets.length > 0 && hasFilter && !capabilities.metadataFilter) {
    throw new UserConfigError(
      'Dataset search filters are not supported in this edition',
      i18nT('dataset:search_filters_unsupported')
    );
  }

  // 2. 解析本次模型快照：校验全部原生知识库 Embedding 模型；
  // 多源（多 Embedding / 多外部库 / 原生 + 外部）文本检索强制要求重排模型（不再降级 RRF）：
  // - 显式开启 rerank → 使用指定或默认重排模型；
  // - 省略 rerank → 自动解析全局系统默认重排模型（未配置或无权使用直接报错）；
  // - 显式传 rerank: { enabled: false } → 多源场景下直接报错拒绝。
  const rerank = input.rerank ?? { enabled: false as const };
  const isExplicitRerankDisabled = input.rerank?.enabled === false;
  const extension = input.queryExtension;
  const hasTextQuery = Boolean(input.query.text.trim());
  const requiresRerankWhenMultiSource =
    hasTextQuery &&
    (externalDatasets.length > 0 || input.retrieval.mode !== DatasetSearchModeEnum.fullTextRecall);
  const allowAutoRerank =
    !rerank.enabled && !isExplicitRerankDisabled && requiresRerankWhenMultiSource;
  const models = await deps.resolveModels({
    actor,
    datasets,
    rerank,
    queryExtension: extension,
    allowAutoRerank
  });
  const vectorModels = models.embeddings;
  const vectorModel = vectorModels[0];
  if (
    nativeDatasets.length > 0 &&
    (!vectorModel || vectorModels.length !== nativeDatasets.length)
  ) {
    throw new Error('The search model adapter must resolve one embedding model for each dataset');
  }
  const nativeDatasetIds = nativeDatasets.map((dataset) => String(dataset._id));
  const datasetModels = nativeDatasets.map((dataset, index) => ({
    datasetId: String(dataset._id),
    model: vectorModels[index]
  }));
  const distinctNativeGroupCount =
    nativeDatasets.length === 0
      ? 0
      : input.retrieval.mode === DatasetSearchModeEnum.fullTextRecall
        ? 1
        : new Set(vectorModels.map((model) => normalizeEntityId(model.modelId))).size;
  assertSearchEmbeddingModelLimit(distinctNativeGroupCount);
  const totalSourceCount = distinctNativeGroupCount + externalDatasets.length;
  const isMultiSourceSearch = totalSourceCount >= 2;
  if (isMultiSourceSearch && requiresRerankWhenMultiSource) {
    if (isExplicitRerankDisabled) {
      throw createMultiEmbeddingRerankError('disabled');
    }
    if (!models.rerank) {
      throw createMultiEmbeddingRerankError('unconfigured');
    }
  }
  const rerankModel = models.rerank;
  const isAutoReRank = allowAutoRerank && isMultiSourceSearch && Boolean(rerankModel);
  const effectiveUsingReRank = rerank.enabled || isAutoReRank;
  // 自动触发默认 Rerank 时以重排分为主导（weight = 1），避免跨源 RRF 排序干扰语义重排结果。
  const effectiveRerankWeight = rerank.enabled ? rerank.weight : isAutoReRank ? 1 : undefined;
  const extensionModel = models.queryExtension;
  const vlmModel = models.imageCaption;
  const readableCollectionIdList =
    nativeDatasetIds.length > 0
      ? await deps.permissions.resolveReadableCollectionIds({
          actor,
          datasetIds: nativeDatasetIds
        })
      : undefined;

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

  const usageCollector = createDatasetSearchUsageCollector({
    datasetId: datasetIds.length === 1 ? datasetIds[0] : undefined,
    embeddingModel: vectorModel,
    rerankModel,
    extensionModel,
    vlmModel
  });
  let settledUsage = false;
  const settleUsageOnce = async ({ requireNonEmpty }: { requireNonEmpty: boolean }) => {
    if (settledUsage) return;
    const items = usageCollector.toUsageItems();
    if (requireNonEmpty && items.length === 0) return;
    settledUsage = true;
    await deps.onUsage({
      items,
      ...(datasets.length === 1
        ? { datasetName: datasets[0]?.name, datasetId: datasetIds[0] }
        : {})
    });
  };

  let result: SearchDatasetDataResponse;
  try {
    result = await deps.recall({
      teamId: normalizedTeamId,
      tmbId: normalizeEntityId(String(actor.tmbId)),
      histories: context.histories ?? [],
      userKey: context.userKey,
      datasetIds: nativeDatasetIds,
      datasetModels,
      externalDatasets,
      externalFilter: hasFilter ? filter : undefined,
      externalSimilarity: input.result.similarity,
      strictExternalImageGate: true,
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
      onStageUsage: usageCollector.recordStageUsage,
      collectionFilterMatch: nativeDatasetIds.length > 0 ? serializeFilter() : undefined,
      metadataFilterEnabled: capabilities.metadataFilter,
      readableCollectionIdList
    });
  } catch (error) {
    // 混合召回、图片描述、查询扩展或重排任一前置阶段已消耗模型 token，即使后续失败或取消也要恰好结算一次。
    await settleUsageOnce({ requireNonEmpty: true });
    throw error;
  }

  // 4. 仅从唯一阶段账源结算实际用量；按模型精确拆分 Embedding 消耗，扩展产生的 embedding 独立统计，避免重复计费。
  await settleUsageOnce({ requireNonEmpty: false });
  const finalExtensionResult =
    result.queryExtensionResult ?? usageCollector.getQueryExtensionResult();
  const response = {
    list: result.searchRes.map((item) => stripExternalTargetFingerprint(item)),
    meta: {
      durationMs: Date.now() - start,
      searchMode: input.retrieval.mode,
      maxTokens: Number.isFinite(result.limit) ? result.limit : undefined,
      similarity: result.similarity,
      usingSimilarityFilter: result.usingSimilarityFilter,
      usingReRank: result.usingReRank,
      queryExtensionModelId: finalExtensionResult ? extensionModel?.modelId : undefined
    }
  };
  await deps.onSearched?.({
    datasets,
    resultCount: response.list.length,
    durationMs: response.meta.durationMs
  });
  return response;
};
