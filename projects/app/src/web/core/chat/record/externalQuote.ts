import type { ExternalSourceType } from '@fastgpt/global/core/dataset/type';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import { MAX_EXTERNAL_QUOTE_CHUNKS } from '@fastgpt/global/core/chat/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId, toUniqueNormalizedIds } from '@fastgpt/global/common/string/entityId';
import type { ExternalQuoteChunkItemType } from '@fastgpt/global/openapi/core/chat/record/api';
import type { ResolvedChatAuthTargetInput } from '../type';
import { getExternalQuoteChunks } from './api';

// 能预览时先打开文档。只有链接的来源可以由浏览器直接访问。
export const getExternalQuoteAction = ({
  source,
  showFullText,
  canDownloadSource
}: {
  source?: ExternalSourceType;
  showFullText: boolean;
  canDownloadSource: boolean;
}) => {
  if (!showFullText || !source) return;
  if (source.capabilities?.getDocument && source.documentId) {
    return { type: 'preview', source: { ...source, documentId: source.documentId } } as const;
  }
  if (canDownloadSource && source.sourceUrl && isValidHttpUrl(source.sourceUrl)) {
    return { type: 'link', url: source.sourceUrl.trim() } as const;
  }
};

/** 分批拉取外部知识库分块正文，并按规范化 quoteId 建索引返回。 */
export const fetchExternalQuoteChunkMap = async ({
  quoteIds,
  chatAuthTarget,
  chatId,
  chatItemDataId
}: {
  quoteIds: readonly string[];
  chatAuthTarget: ResolvedChatAuthTargetInput;
  chatId: string;
  chatItemDataId: string;
}): Promise<Map<string, ExternalQuoteChunkItemType>> => {
  const uniqueIds = toUniqueNormalizedIds(quoteIds);
  const resultMap = new Map<string, ExternalQuoteChunkItemType>();
  if (uniqueIds.length === 0) return resultMap;

  const batches: string[][] = [];
  for (let i = 0; i < uniqueIds.length; i += MAX_EXTERNAL_QUOTE_CHUNKS) {
    batches.push(uniqueIds.slice(i, i + MAX_EXTERNAL_QUOTE_CHUNKS));
  }

  const responses = await Promise.allSettled(
    batches.map((batch) =>
      getExternalQuoteChunks({
        ...chatAuthTarget,
        chatId,
        chatItemDataId,
        quoteIds: batch
      })
    )
  );

  for (const [index, response] of responses.entries()) {
    if (response.status === 'rejected') {
      for (const quoteId of batches[index]) {
        resultMap.set(quoteId, { quoteId, status: 'error' });
      }
      continue;
    }
    for (const item of response.value.items) {
      resultMap.set(normalizeEntityId(item.quoteId), item);
    }
  }
  return resultMap;
};

/**
 * 统一将外部知识库单块透传结果映射为展示正文与静态注册的状态提示 key：
 * - 加载中时不返回旧错误文案，避免重试态闪烁；
 * - 命中 `status === 'ok'` 且正文非空时返回 `{ content }`，其余状态统一返回 `{ content: '', statusTipKey }`。
 */
export const resolveExternalQuoteChunkDisplay = ({
  canReadExternalChunk,
  fetchedChunk,
  hasError = false,
  hasAuth = true,
  isLoading = false,
  fallbackWhenIdle = false
}: {
  canReadExternalChunk?: boolean;
  fetchedChunk?: ExternalQuoteChunkItemType;
  hasError?: boolean;
  hasAuth?: boolean;
  isLoading?: boolean;
  /** 列表/抽屉等自动拉取场景在无数据时展示空态提示；悬浮窗未触发前保持空。 */
  fallbackWhenIdle?: boolean;
}) => {
  if (isLoading) {
    return { content: '', statusTipKey: undefined };
  }
  if (!canReadExternalChunk || fetchedChunk?.status === 'unsupported') {
    return { content: '', statusTipKey: i18nT('chat:external_chunk_read_unsupported') };
  }
  if (!hasAuth) {
    return { content: '', statusTipKey: i18nT('chat:external_chunk_unavailable') };
  }
  if (fetchedChunk) {
    if (fetchedChunk.status === 'ok') {
      return fetchedChunk.q
        ? { content: fetchedChunk.q, statusTipKey: undefined }
        : { content: '', statusTipKey: i18nT('chat:chat.quote.No Data') };
    }
    if (fetchedChunk.status === 'not_found') {
      return { content: '', statusTipKey: i18nT('chat:external_chunk_not_found') };
    }
    if (fetchedChunk.status === 'unavailable') {
      return { content: '', statusTipKey: i18nT('chat:external_chunk_unavailable') };
    }
    return { content: '', statusTipKey: i18nT('chat:external_chunk_load_failed') };
  }
  if (hasError) {
    return { content: '', statusTipKey: i18nT('chat:external_chunk_load_failed') };
  }
  return {
    content: '',
    statusTipKey: fallbackWhenIdle ? i18nT('chat:chat.quote.No Data') : undefined
  };
};
