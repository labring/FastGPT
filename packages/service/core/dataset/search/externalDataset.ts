import { createHash, randomBytes } from 'node:crypto';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import { DatasetTypeEnum, SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  ExternalDatasetConfigType,
  InternalSearchDataResponseItemType,
  SearchDataResponseItemType
} from '@fastgpt/global/core/dataset/type';
import { DatasetSearchFilterSchema } from '@fastgpt/global/core/dataset/search/type';
import type { ExternalDatasetChunkType } from '@fastgpt/global/sdk/fastgpt-plugin';
import { decryptSecret } from '../../../common/secret/aes256gcm';
import { countPromptTokens } from '../../../common/string/tiktoken';
import {
  getExternalDatasetPluginDetail,
  searchExternalDatasetPlugin
} from '../../../thirdProvider/fastgptPlugin/externalDataset';
import {
  buildExternalDatasetTargetFingerprint,
  decryptExternalDatasetSecrets,
  getExternalDatasetSecretKeys,
  getExternalDatasetSupportedInputKeys
} from '../externalDataset/config';

const DEFAULT_EXTERNAL_DATASET_SEARCH_TIMEOUT_MS = 30_000;
const MAX_EXTERNAL_RECALL_CONCURRENCY = 4;

export type ExternalDatasetSearchTarget = {
  _id: string;
  teamId: string;
  name: string;
  type: DatasetTypeEnum;
  externalDatasetConfig?: ExternalDatasetConfigType;
};

export type PreparedExternalDatasetTarget = {
  dataset: ExternalDatasetSearchTarget;
  pluginId: string;
  pluginName?: unknown;
  pluginSource: string;
  remoteDatasetId?: string;
  decryptedSecrets?: Record<string, unknown>;
  supportedKeys: Set<string>;
  supportsGetDocument: boolean;
  supportsGetChunk: boolean;
  supportsDownloadDocument: boolean;
  targetFingerprint: string;
  resolvedFilter?: Record<string, unknown>;
};

/** 过滤出需要本地向量/索引模型解析的原生知识库（供成员搜索与反向调用两个运行时共用）。 */
export const filterNativeSearchDatasets = <T extends { type: DatasetTypeEnum }>(
  datasets: readonly T[]
): T[] => datasets.filter((dataset) => dataset.type !== DatasetTypeEnum.externalDataset);

/** 过滤出参与联合召回的外部只读知识库列表。 */
export const filterExternalSearchDatasets = <T extends { type: DatasetTypeEnum }>(
  datasets: readonly T[]
): T[] => datasets.filter((dataset) => dataset.type === DatasetTypeEnum.externalDataset);

/**
 * 为外部知识库分块生成带知识库身份隔离、长度固定（29 字符）且对 Markdown `[id](CITE)` 安全的稳定引用 ID：
 * - 同一知识库内相同 `rawChunkId` 映射为同一 ID，保留库内去重语义；
 * - 不同外部知识库返回相同 `rawChunkId`（如 `"1"`）时互不冲突，避免多节点引用合并丢块或预览串台；
 * - 仅含 `[a-z0-9-]`，避免破坏 Markdown 语法并可由流式引用过滤器完整识别。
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
  datasetName,
  supportsGetDocument = false,
  supportsGetChunk = false,
  supportsDownloadDocument = false,
  pluginName,
  externalTargetFingerprint
}: {
  chunks: ExternalDatasetChunkType[];
  datasetId: string;
  datasetName: string;
  supportsGetDocument?: boolean;
  supportsGetChunk?: boolean;
  supportsDownloadDocument?: boolean;
  pluginName?: unknown;
  externalTargetFingerprint?: string;
}): InternalSearchDataResponseItemType[] => {
  const now = new Date();
  return chunks
    .filter((chunk) => typeof chunk.content === 'string' && chunk.content.trim().length > 0)
    .map((chunk, idx) => {
      const rawChunkId = chunk.id?.trim() || undefined;
      const remoteDocumentId = chunk.documentId?.trim() || undefined;
      const canReadExternalSource = Boolean(supportsGetDocument && remoteDocumentId);
      const canReadExternalChunk = Boolean(supportsGetChunk && rawChunkId && remoteDocumentId);
      const canDownloadExternalSource = Boolean(supportsDownloadDocument && remoteDocumentId);
      const sourceName = chunk.sourceName?.trim() || chunk.title?.trim() || datasetName;
      const safeSourceUrl =
        chunk.sourceUrl && isValidHttpUrl(chunk.sourceUrl) ? chunk.sourceUrl.trim() : undefined;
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
        collectionId: `external:${datasetId}:${remoteDocumentId ?? sourceName}`,
        sourceName,
        ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
        ...(remoteDocumentId ? { remoteDocumentId } : {}),
        ...(canReadExternalSource ? { canReadExternalSource: true } : {}),
        ...(canReadExternalChunk ? { canReadExternalChunk: true } : {}),
        ...(canDownloadExternalSource ? { canDownloadExternalSource: true } : {}),
        chunkIndex: typeof chunk.chunkIndex === 'number' ? chunk.chunkIndex : idx,
        updateTime: now,
        score,
        isExternalDataset: true,
        ...(pluginName ? { externalDatasetPluginName: pluginName } : {}),
        ...(externalTargetFingerprint ? { externalTargetFingerprint } : {}),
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
      // 单条即超预算时截断首条文本至预算内，避免跨源首块突破 maxTokens 或被静默清空。
      const tokenBudget = Math.floor(limit);
      if (item.q) {
        const truncatedQ = await truncateTextToTokenLimit(item.q, tokenBudget);
        if (truncatedQ) {
          kept.push({ ...item, q: truncatedQ, a: '' });
        }
      } else if (item.a) {
        const truncatedA = await truncateTextToTokenLimit(item.a, tokenBudget);
        if (truncatedA) {
          kept.push({ ...item, q: '', a: truncatedA });
        }
      }
      break;
    }
    kept.push(item);
    usedTokens += tokens;
  }

  return kept;
};

// 公开过滤协议仅允许透传可跨库表达的条件，拒绝本地集合和迁移标记。
const resolveExternalFilter = (filter?: Record<string, unknown>) => {
  if (!filter) return;
  const parsed = DatasetSearchFilterSchema.safeParse(filter);
  if (
    !parsed.success ||
    parsed.data.collectionIds ||
    parsed.data.tags?.and?.some(({ tag }) => tag === '$fromMigration') ||
    parsed.data.tags?.or?.some(({ tag }) => tag === '$fromMigration')
  ) {
    throw new UserConfigError(
      'Unsupported external dataset filter',
      i18nT('dataset:external_dataset_filter_unsupported')
    );
  }
  const { tags, createTime } = parsed.data;
  if (tags || createTime) return parsed.data;
};

/**
 * 召回前置校验与插件凭据准备（在 Query Extension 和原生向量化之前执行，确保停用插件或不支持显式 filter 立即 fail-fast）：
 * 1. 并行解析每个外部知识库当前激活的插件详情并检查可用性；
 * 2. 按各插件 `inputSchema` 校验显式 `filter` / `imageUrls` 能力门禁；
 * 3. 解密对应密钥凭据，供后续单路或多路并发召回直接复用。
 */
export const prepareExternalDatasetSearchTargets = async ({
  datasets,
  textQueries,
  imageQueries = [],
  filter,
  strictImageGate = true,
  hasNativeDatasets = false
}: {
  datasets: readonly ExternalDatasetSearchTarget[];
  textQueries: readonly string[];
  imageQueries?: readonly string[];
  filter?: Record<string, unknown>;
  strictImageGate?: boolean;
  /** 存在原生库且 `strictImageGate === false` 时，纯图查询允许跳过外部库而由原生库继续完成图片检索。 */
  hasNativeDatasets?: boolean;
}): Promise<PreparedExternalDatasetTarget[]> => {
  if (datasets.length === 0) return [];

  const resolvedFilter = resolveExternalFilter(filter);
  // 同次检索复用同源插件的在途详情请求，密钥、目标与引用指纹仍按库解析。
  const details = new Map<string, ReturnType<typeof getExternalDatasetPluginDetail>>();
  const rawQuery = textQueries
    .map((q) => q.trim())
    .filter(Boolean)
    .join('\n');

  return Promise.all(
    datasets.map(async (dataset) => {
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
        const key = JSON.stringify([pluginSource, config.pluginId]);
        const pending =
          details.get(key) ??
          getExternalDatasetPluginDetail({
            pluginId: config.pluginId,
            source: pluginSource,
            fallbackLatestVersion: true
          });
        details.set(key, pending);
        pluginDetail = await pending;
      } catch (err) {
        throw new UserConfigError(
          `External dataset plugin "${config.pluginId}" is unavailable: ${err instanceof Error ? err.message : String(err)}`,
          i18nT('dataset:external_dataset_plugin_unavailable')
        );
      }

      const supportedKeys = getExternalDatasetSupportedInputKeys(pluginDetail.inputSchema);
      if (resolvedFilter && !supportedKeys.has('filter')) {
        throw new UserConfigError(
          `External dataset plugin "${config.pluginId}" does not support metadata filter`,
          i18nT('dataset:external_dataset_filter_unsupported')
        );
      }

      const pluginSupportsImageUrls = supportedKeys.has('imageUrls');
      const allowSkipExternalForPureImage = !strictImageGate && hasNativeDatasets && !rawQuery;
      if (
        !allowSkipExternalForPureImage &&
        imageQueries.length > 0 &&
        !pluginSupportsImageUrls &&
        (strictImageGate || !rawQuery)
      ) {
        throw new UserConfigError(
          `External dataset plugin "${config.pluginId}" does not support image queries`,
          i18nT('dataset:external_dataset_image_unsupported')
        );
      }
      // 外部知识库插件契约要求 `query` 非空，即使插件声明支持 `imageUrls`，纯外库缺文本请求也不能静默返回 0 命中。
      if (!allowSkipExternalForPureImage && imageQueries.length > 0 && !rawQuery) {
        throw new UserConfigError(
          `External dataset plugin "${config.pluginId}" requires a non-empty text query even when imageUrls are provided`,
          i18nT('dataset:external_dataset_text_query_required')
        );
      }

      const secretKeys = getExternalDatasetSecretKeys(pluginDetail.secretSchema);
      const decryptedSecrets = decryptExternalDatasetSecrets({
        secrets: config.secrets,
        secretKeys,
        decrypt: decryptSecret
      });

      const supportedEvents = Array.isArray(pluginDetail.supportedEvents)
        ? (pluginDetail.supportedEvents as string[])
        : [];

      const targetFingerprint = buildExternalDatasetTargetFingerprint({
        config,
        secretSchema: pluginDetail.secretSchema
      });

      return {
        dataset,
        pluginId: config.pluginId,
        pluginName: pluginDetail.name,
        pluginSource,
        remoteDatasetId: config.remoteDatasetId,
        decryptedSecrets,
        supportedKeys,
        supportsGetDocument: supportedEvents.includes('getDocument'),
        supportsGetChunk: supportedEvents.includes('getChunk'),
        supportsDownloadDocument: supportedEvents.includes('downloadDocument'),
        targetFingerprint,
        resolvedFilter
      };
    })
  );
};

/**
 * 在共享取消域下按有界并发执行多个已校验外部知识库的插件检索：
 * - 单外部库且未开启多源重排时透传 `scoreThreshold` 与 `maxTokens`；
 * - 多源联合检索（>=2 路）时按候选数拉取，交由统一 Rerank 与预算截断处理，不透传异构裸相似度阈值；
 * - 任一外部插件返回非取消错误立即中止其余并发分支并抛出首错（严格 fail-fast）。
 */
export const recallPreparedExternalDatasets = async ({
  targets,
  teamId,
  tmbId,
  query,
  imageQueries = [],
  limit,
  topk,
  similarity,
  rerankCandidateNum,
  isMultiSource,
  stopSignal,
  timeoutMs = DEFAULT_EXTERNAL_DATASET_SEARCH_TIMEOUT_MS
}: {
  targets: readonly PreparedExternalDatasetTarget[];
  teamId: string;
  tmbId?: string;
  query: string;
  imageQueries?: readonly string[];
  limit: number;
  topk?: number;
  similarity?: number;
  rerankCandidateNum?: number;
  isMultiSource: boolean;
  stopSignal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{
  lists: InternalSearchDataResponseItemType[][];
  usingPluginScoreThreshold: boolean;
}> => {
  const finalQuery = query.trim();
  if (targets.length === 0 || !finalQuery || stopSignal?.aborted) {
    return { lists: [], usingPluginScoreThreshold: false };
  }

  const stageAbortController = targets.length > 1 ? new AbortController() : undefined;
  const effectiveSignal = stageAbortController?.signal ?? stopSignal;
  const onExternalAbort = () => stageAbortController?.abort(stopSignal?.reason);
  if (stageAbortController && stopSignal) {
    if (stopSignal.aborted) {
      stageAbortController.abort(stopSignal.reason);
      return { lists: [], usingPluginScoreThreshold: false };
    }
    stopSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let hasError = false;
  let firstError: unknown;
  const recordError = (error: unknown) => {
    if (stopSignal?.aborted) return;
    if (!hasError) {
      hasError = true;
      firstError = error;
      stageAbortController?.abort(error);
    }
  };

  const lists: InternalSearchDataResponseItemType[][] = new Array(targets.length);
  let usingPluginScoreThreshold = false;
  let nextIndex = 0;

  const suggestedTopK = isMultiSource
    ? Math.min(100, Math.max(20, rerankCandidateNum ?? 50))
    : typeof topk === 'number' && Number.isFinite(topk) && topk >= 1
      ? Math.min(200, Math.floor(topk))
      : Number.isFinite(limit) && limit > 0
        ? Math.min(50, Math.max(10, Math.ceil(limit / 200)))
        : 20;

  const runWorker = async () => {
    while (!hasError && !effectiveSignal?.aborted) {
      const currentIndex = nextIndex++;
      if (currentIndex >= targets.length) return;

      const target = targets[currentIndex];
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = effectiveSignal
        ? AbortSignal.any([effectiveSignal, timeoutSignal])
        : timeoutSignal;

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

      if (target.supportedKeys.has('topK')) {
        pluginInput.topK = suggestedTopK;
      }
      if (
        !isMultiSource &&
        target.supportedKeys.has('maxTokens') &&
        Number.isFinite(limit) &&
        Math.floor(limit) > 0
      ) {
        pluginInput.maxTokens = Math.floor(limit);
      }
      if (
        !isMultiSource &&
        target.supportedKeys.has('scoreThreshold') &&
        typeof similarity === 'number' &&
        similarity > 0 &&
        similarity <= 1
      ) {
        pluginInput.scoreThreshold = similarity;
        usingPluginScoreThreshold = true;
      }
      if (target.supportedKeys.has('filter') && target.resolvedFilter) {
        pluginInput.filter = target.resolvedFilter;
      }
      if (target.supportedKeys.has('imageUrls') && imageQueries.length > 0) {
        pluginInput.imageUrls = [...imageQueries];
      }

      try {
        const pluginResult = await searchExternalDatasetPlugin(
          {
            pluginId: target.pluginId,
            source: target.pluginSource,
            ...(target.remoteDatasetId ? { remoteDatasetId: target.remoteDatasetId } : {}),
            secrets: target.decryptedSecrets,
            input: pluginInput,
            systemVar: {
              app: { id: teamId, name: target.dataset.name },
              chat: { chatId: tmbId || teamId, uid: tmbId || teamId },
              invokeToken: '',
              time: new Date().toISOString()
            }
          },
          { signal }
        );

        lists[currentIndex] = normalizeExternalDatasetChunks({
          chunks: pluginResult.chunks,
          datasetId: String(target.dataset._id),
          datasetName: target.dataset.name,
          supportsGetDocument: target.supportsGetDocument,
          supportsGetChunk: target.supportsGetChunk,
          supportsDownloadDocument: target.supportsDownloadDocument,
          pluginName: target.pluginName,
          externalTargetFingerprint: target.targetFingerprint
        });
      } catch (error) {
        if (stopSignal?.aborted || stageAbortController?.signal.aborted) {
          return;
        }
        recordError(error);
        return;
      }
    }
  };

  const workerCount = Math.min(MAX_EXTERNAL_RECALL_CONCURRENCY, targets.length);
  const workers = Array.from({ length: workerCount }, () => runWorker());
  try {
    await Promise.all(workers);
  } finally {
    if (stageAbortController) {
      stopSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  if (hasError) {
    throw firstError;
  }

  return {
    lists: lists.map((list) => list ?? []),
    usingPluginScoreThreshold
  };
};
