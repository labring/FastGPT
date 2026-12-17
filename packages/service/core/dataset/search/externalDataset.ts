import { createHash, randomBytes } from 'node:crypto';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import {
  DatasetSearchModeEnum,
  DatasetTypeEnum,
  SearchScoreTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import type {
  ExternalDatasetConfigType,
  SearchDataResponseItemType
} from '@fastgpt/global/core/dataset/type';
import type { OpenaiAccountType } from '@fastgpt/global/support/user/team/type';
import type { ExternalDatasetChunkType } from '@fastgpt/global/sdk/fastgpt-plugin';
import { decryptSecret } from '../../../common/secret/aes256gcm';
import { countPromptTokens } from '../../../common/string/tiktoken';
import { queryExtension } from '../../ai/functions/queryExtension';
import {
  getExternalDatasetPluginDetail,
  searchExternalDatasetPlugin
} from '../../../thirdProvider/fastgptPlugin/externalDataset';
import {
  decryptExternalDatasetSecrets,
  getExternalDatasetSecretKeys,
  getExternalDatasetSupportedInputKeys
} from '../externalDataset/config';
import type { SearchDatasetDataResponse } from './type';

const DEFAULT_EXTERNAL_DATASET_SEARCH_TIMEOUT_MS = 30_000;

export type ExternalDatasetSearchTarget = {
  _id: string;
  teamId: string;
  name: string;
  type: DatasetTypeEnum;
  externalDatasetConfig?: ExternalDatasetConfigType;
};

/**
 * OD-1（方案 B）统一校验：v1 禁止将第三方知识库与原生知识库或其他第三方知识库混选。
 * 返回唯一的外部知识库目标；若全是原生库则返回 undefined。
 */
export const resolveSingleExternalDatasetTarget = <
  T extends Pick<ExternalDatasetSearchTarget, '_id' | 'type'>
>(
  datasets: readonly T[]
): T | undefined => {
  const externalDatasets = datasets.filter(
    (dataset) => dataset.type === DatasetTypeEnum.externalDataset
  );
  if (externalDatasets.length === 0) return undefined;

  if (datasets.length > 1) {
    throw new UserConfigError(
      'External datasets cannot be mixed with native datasets or other external datasets in a single search',
      i18nT('dataset:external_dataset_no_mix')
    );
  }

  return externalDatasets[0];
};

/** 过滤出需要本地向量/索引模型解析的原生知识库（供成员搜索与反向调用两个运行时共用）。 */
export const filterNativeSearchDatasets = <T extends { type: DatasetTypeEnum }>(
  datasets: readonly T[]
): T[] => datasets.filter((dataset) => dataset.type !== DatasetTypeEnum.externalDataset);

const isSafeHttpUrl = (value?: string): value is string =>
  typeof value === 'string' && /^https?:\/\//i.test(value.trim());

/**
 * 为外部知识库分块生成带知识库身份隔离、长度固定（29 字符）且对 Markdown `[id](CITE)` 安全的稳定引用 ID：
 * - 同一知识库内相同 `rawChunkId` 映射为同一 ID，保留库内去重语义；
 * - 不同外部知识库返回相同 `rawChunkId`（如 `"1"`）时互不冲突，避免多节点引用合并丢块或预览串台；
 * - 仅含 `[a-z0-9-]`，避免破坏 Markdown 语法并远低于流式引用缓冲上限（80 字符）。
 */
export const buildExternalDatasetChunkId = ({
  datasetId,
  rawChunkId
}: {
  datasetId: string;
  rawChunkId?: string;
}): string => {
  const datasetDigest = createHash('sha256').update(datasetId).digest('hex').slice(0, 8);
  const chunkDigest = rawChunkId
    ? createHash('sha256').update(`id:${rawChunkId}`).digest('hex').slice(0, 16)
    : randomBytes(8).toString('hex');
  return `ext-${datasetDigest}-${chunkDigest}`;
};

/** 将插件返回的标准化分块映射为 FastGPT `SearchDataResponseItemType`；上游无分时绝不伪造分数。 */
export const normalizeExternalDatasetChunks = ({
  chunks,
  datasetId,
  datasetName
}: {
  chunks: ExternalDatasetChunkType[];
  datasetId: string;
  datasetName: string;
}): SearchDataResponseItemType[] => {
  const now = new Date();
  return chunks
    .filter((chunk) => typeof chunk.content === 'string' && chunk.content.trim().length > 0)
    .map((chunk, idx) => {
      const rawChunkId = chunk.id?.trim() || undefined;
      const sourceName = chunk.sourceName?.trim() || chunk.title?.trim() || datasetName;
      const safeSourceUrl = isSafeHttpUrl(chunk.sourceUrl) ? chunk.sourceUrl.trim() : undefined;
      // 仅在上游返回正数有效分时透传（如 Dify 经济/倒排模式会返回 0，视为无分数不展示假 0.0000）
      const score =
        typeof chunk.score === 'number' && Number.isFinite(chunk.score) && chunk.score > 0
          ? [{ type: SearchScoreTypeEnum.embedding, value: chunk.score, index: idx }]
          : [];
      const mergedMetadata =
        chunk.metadata || rawChunkId
          ? {
              ...(chunk.metadata ?? {}),
              ...(rawChunkId ? { remoteChunkId: rawChunkId } : {})
            }
          : undefined;

      return {
        id: buildExternalDatasetChunkId({ datasetId, rawChunkId }),
        q: chunk.content,
        a: '',
        datasetId,
        collectionId: `external:${datasetId}:${sourceName}`,
        sourceName,
        ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
        chunkIndex: typeof chunk.chunkIndex === 'number' ? chunk.chunkIndex : idx,
        updateTime: now,
        score,
        isExternalDataset: true,
        ...(mergedMetadata ? { metadata: mergedMetadata } : {})
      };
    });
};

/** 二分截断超长文本，确保按实际 tokenizer 计数的 Token 不超过 `limit` 且不劈断代理对。 */
const truncateTextToTokenLimit = async (text: string, limit: number): Promise<string> => {
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  let best = 0;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = chars.slice(0, mid).join('');
    const candidateTokens = await countPromptTokens(candidate);
    if (candidateTokens <= limit) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return best > 0 ? chars.slice(0, best).join('') : '';
};

/** 本地 Token 预算兜底截断：保证返回总 Token 不超过 `limit`；首条即超预算时截断首条文本至预算内。 */
export const truncateExternalChunksByTokenLimit = async ({
  items,
  limit,
  topk
}: {
  items: SearchDataResponseItemType[];
  limit: number;
  topk?: number;
}): Promise<SearchDataResponseItemType[]> => {
  const slicedByTopK =
    typeof topk === 'number' && Number.isFinite(topk) && topk >= 1
      ? items.slice(0, Math.floor(topk))
      : items;
  if (!Number.isFinite(limit) || limit <= 0) return slicedByTopK;

  const kept: SearchDataResponseItemType[] = [];
  let usedTokens = 0;

  for (const item of slicedByTopK) {
    const tokens = await countPromptTokens(`${item.q}\n${item.a || ''}`);
    if (kept.length > 0 && usedTokens + tokens > limit) {
      break;
    }
    if (kept.length === 0 && tokens > limit) {
      // 单条即超预算时截断首条文本，避免上游明明命中却被静默清空为空数组
      const truncatedQ = await truncateTextToTokenLimit(item.q, Math.floor(limit));
      if (truncatedQ) {
        kept.push({ ...item, q: truncatedQ, a: '' });
      }
      break;
    }
    kept.push(item);
    usedTokens += tokens;
  }

  return kept;
};

/** 解析并规范化过滤条件对象（兼容结构化 filter 与序列化的 collectionFilterMatch 字符串）。 */
const parseFilterObject = (
  filter?: Record<string, unknown>,
  collectionFilterMatch?: string
): Record<string, unknown> | undefined => {
  if (filter && Object.keys(filter).length > 0) {
    return filter;
  }
  if (collectionFilterMatch && collectionFilterMatch.trim().length > 0) {
    try {
      const parsed = JSON.parse(collectionFilterMatch) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const entries = Object.entries(parsed as Record<string, unknown>).filter(
          ([, v]) => v !== undefined && v !== null
        );
        if (entries.length > 0) {
          return Object.fromEntries(entries);
        }
      }
    } catch {
      return { raw: collectionFilterMatch };
    }
  }
  return undefined;
};

/**
 * 第三方只读知识库统一检索执行器（供 search/service.ts、工作流节点、Agent 子工具共用）：
 * 1. 动态解析当前激活插件版本（停用/缺失时直接 fail-fast）；
 * 2. 依据插件 `inputSchema` 执行能力门禁（不支持 filter 时严格抛 UserConfigError 拒绝）；
 * 3. 可选执行 Query Extension 文本改写（不调用 embedding 模型）；
 * 4. 默认 30s 超时保护并严格 Fail-Fast，绝不静默返回空数组；
 * 5. 归一化结果（不伪造分数）并在本地严格执行 `limit` Token 截断。
 */
export const searchExternalDatasetCore = async ({
  dataset,
  teamId,
  tmbId,
  textQueries,
  imageQueries = [],
  limit,
  topk,
  similarity,
  filter,
  collectionFilterMatch,
  histories = [],
  userKey,
  datasetSearchUsingExtensionQuery,
  datasetSearchExtensionModel,
  datasetSearchExtensionBg,
  strictImageGate = true,
  onQueryExtensionComplete,
  stopSignal,
  timeoutMs = DEFAULT_EXTERNAL_DATASET_SEARCH_TIMEOUT_MS
}: {
  dataset: ExternalDatasetSearchTarget;
  teamId: string;
  tmbId?: string;
  textQueries: string[];
  imageQueries?: string[];
  limit: number;
  topk?: number;
  similarity?: number;
  filter?: Record<string, unknown>;
  collectionFilterMatch?: string;
  histories?: ChatItemMiniType[];
  userKey?: OpenaiAccountType;
  datasetSearchUsingExtensionQuery?: boolean;
  datasetSearchExtensionModel?: LLMModelDataType;
  datasetSearchExtensionBg?: string;
  /** true（默认，开放检索 API）：插件不支持图片时显式拒绝；false（对话/工作流多模态）：存在文本时忽略附图继续检索。 */
  strictImageGate?: boolean;
  /** 查询扩展一旦完成即刻交付用量结果，确保后续插件失败或请求取消时入口仍能准确结算一次。 */
  onQueryExtensionComplete?: (
    result: NonNullable<SearchDatasetDataResponse['queryExtensionResult']>
  ) => void | Promise<void>;
  stopSignal?: AbortSignal;
  timeoutMs?: number;
}): Promise<SearchDatasetDataResponse> => {
  const config = dataset.externalDatasetConfig;
  if (!config?.pluginId) {
    throw new UserConfigError(
      'External dataset is missing plugin configuration',
      i18nT('dataset:external_dataset_plugin_unavailable')
    );
  }

  const pluginSource = config.source || 'system';
  let pluginDetail;
  try {
    pluginDetail = await getExternalDatasetPluginDetail({
      pluginId: config.pluginId,
      source: pluginSource,
      fallbackLatestVersion: true
    });
  } catch (err) {
    throw new UserConfigError(
      `External dataset plugin "${config.pluginId}" is unavailable: ${err instanceof Error ? err.message : String(err)}`,
      i18nT('dataset:external_dataset_plugin_unavailable')
    );
  }

  const supportedKeys = getExternalDatasetSupportedInputKeys(pluginDetail.inputSchema);
  const resolvedFilter = parseFilterObject(filter, collectionFilterMatch);
  if (resolvedFilter && !supportedKeys.has('filter')) {
    throw new UserConfigError(
      `External dataset plugin "${config.pluginId}" does not support metadata filter`,
      i18nT('dataset:external_dataset_filter_unsupported')
    );
  }

  const rawQuery = textQueries
    .map((q) => q.trim())
    .filter(Boolean)
    .join('\n');

  const pluginSupportsImageUrls = supportedKeys.has('imageUrls');
  if (imageQueries.length > 0 && !pluginSupportsImageUrls && (strictImageGate || !rawQuery)) {
    throw new UserConfigError(
      `External dataset plugin "${config.pluginId}" does not support image queries`,
      i18nT('dataset:external_dataset_image_unsupported')
    );
  }
  // 外部知识库插件契约要求 `query` 非空，即使插件声明支持 `imageUrls`，缺文本的纯图请求也不能静默返回 0 命中。
  if (imageQueries.length > 0 && !rawQuery) {
    throw new UserConfigError(
      `External dataset plugin "${config.pluginId}" requires a non-empty text query even when imageUrls are provided`,
      i18nT('dataset:external_dataset_text_query_required')
    );
  }

  let finalQuery = rawQuery;
  let queryExtensionResult: SearchDatasetDataResponse['queryExtensionResult'];

  if (rawQuery && datasetSearchUsingExtensionQuery && datasetSearchExtensionModel) {
    const startExt = Date.now();
    const ext = await queryExtension({
      chatBg: datasetSearchExtensionBg,
      query: rawQuery,
      histories,
      llmModel: datasetSearchExtensionModel,
      userKey,
      teamId,
      generateCount: 3,
      signal: stopSignal
    });
    const rewritten = ext.extensionQueries.map((q) => q.trim()).filter(Boolean);
    if (rewritten.length > 0) {
      finalQuery = rewritten.join('\n');
    }
    // 严格复用 queryExtension 返回的实际模型名与 userKey 计费标记，避免空对象 userKey={} 造成 0 计费
    queryExtensionResult = {
      llmModel: ext.llmModel,
      embeddingModel: '',
      requestId: ext.requestId,
      seconds: (Date.now() - startExt) / 1000,
      inputTokens: ext.inputTokens,
      outputTokens: ext.outputTokens,
      cacheReadTokens: ext.cacheReadTokens,
      cacheCreationTokens: ext.cacheCreationTokens,
      usedUserOpenAIKey: ext.usedUserOpenAIKey,
      embeddingTokens: 0,
      query: finalQuery
    };
    await onQueryExtensionComplete?.(queryExtensionResult);
  }

  if (!finalQuery) {
    return {
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      searchMode: DatasetSearchModeEnum.embedding,
      limit,
      similarity: similarity ?? 0,
      usingReRank: false,
      usingSimilarityFilter: false,
      queryExtensionResult
    };
  }

  const secretKeys = getExternalDatasetSecretKeys(pluginDetail.secretSchema);
  const decryptedSecrets = decryptExternalDatasetSecrets({
    secrets: config.secrets,
    secretKeys,
    decrypt: decryptSecret
  });

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = stopSignal ? AbortSignal.any([stopSignal, timeoutSignal]) : timeoutSignal;

  const pluginInput: {
    query: string;
    topK?: number;
    maxTokens?: number;
    scoreThreshold?: number;
    filter?: Record<string, unknown>;
    imageUrls?: string[];
  } = {
    query: finalQuery
  };

  const suggestedTopK =
    typeof topk === 'number' && Number.isFinite(topk) && topk >= 1
      ? Math.min(200, Math.floor(topk))
      : Number.isFinite(limit) && limit > 0
        ? Math.min(50, Math.max(10, Math.ceil(limit / 200)))
        : 20;

  if (supportedKeys.has('topK')) {
    pluginInput.topK = suggestedTopK;
  }
  if (supportedKeys.has('maxTokens') && Number.isFinite(limit) && Math.floor(limit) > 0) {
    pluginInput.maxTokens = Math.floor(limit);
  }
  if (
    supportedKeys.has('scoreThreshold') &&
    typeof similarity === 'number' &&
    similarity > 0 &&
    similarity <= 1
  ) {
    pluginInput.scoreThreshold = similarity;
  }
  if (supportedKeys.has('filter') && resolvedFilter) {
    pluginInput.filter = resolvedFilter;
  }
  if (supportedKeys.has('imageUrls') && imageQueries.length > 0) {
    pluginInput.imageUrls = imageQueries;
  }

  const pluginResult = await searchExternalDatasetPlugin(
    {
      pluginId: config.pluginId,
      source: pluginSource,
      ...(config.remoteDatasetId ? { remoteDatasetId: config.remoteDatasetId } : {}),
      secrets: decryptedSecrets,
      input: pluginInput,
      systemVar: {
        app: { id: teamId, name: dataset.name },
        chat: { chatId: tmbId || teamId, uid: tmbId || teamId },
        invokeToken: '',
        time: new Date().toISOString()
      }
    },
    { signal }
  );

  const normalized = normalizeExternalDatasetChunks({
    chunks: pluginResult.chunks,
    datasetId: String(dataset._id),
    datasetName: dataset.name
  });

  const truncated = await truncateExternalChunksByTokenLimit({
    items: normalized,
    limit,
    topk
  });

  return {
    searchRes: truncated,
    embeddingTokens: 0,
    reRankInputTokens: 0,
    searchMode: DatasetSearchModeEnum.embedding,
    limit,
    similarity: similarity ?? 0,
    usingReRank: false,
    usingSimilarityFilter: Boolean(pluginInput.scoreThreshold !== undefined),
    queryExtensionResult
  };
};
