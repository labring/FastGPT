import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId, toUniqueNormalizedIds } from '@fastgpt/global/common/string/entityId';
import type { ExternalQuoteChunkItemType } from '@fastgpt/global/openapi/core/chat/record/api';
import type { ResolvedChatAuthTargetInput } from '../type';
import { getExternalQuoteChunks } from './api';

const EXTERNAL_CHUNK_BATCH_SIZE = 30;

/** 按单批上限（30 条）并发透传拉取外部知识库分块正文，并按规范化 quoteId 建索引返回。 */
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
  for (let i = 0; i < uniqueIds.length; i += EXTERNAL_CHUNK_BATCH_SIZE) {
    batches.push(uniqueIds.slice(i, i + EXTERNAL_CHUNK_BATCH_SIZE));
  }

  const responses = await Promise.all(
    batches.map((batch) =>
      getExternalQuoteChunks({
        ...chatAuthTarget,
        chatId,
        chatItemDataId,
        quoteIds: batch
      })
    )
  );

  for (const res of responses) {
    for (const item of res.items) {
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
