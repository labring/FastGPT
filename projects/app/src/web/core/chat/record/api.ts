import { GetCollectionQuoteBodyRawSchema } from '@fastgpt/global/openapi/core/chat/record/api';
import type { LinkedPaginationParams } from '@fastgpt/global/openapi/api';
import type {
  DeleteChatRecordBodyType,
  GetQuoteBodyType,
  GetQuoteResponseType,
  GetCollectionQuoteBodyType,
  GetCollectionQuoteResType,
  GetExternalQuoteSourceBodyType,
  GetExternalQuoteSourceResponseType,
  GetExternalQuoteChunksBodyType,
  GetExternalQuoteChunksResponseType,
  GetCollectionMediaTimelineBodyType,
  GetCollectionMediaTimelineResType,
  GetRecordsV2BodyType,
  GetRecordsV2ResponseType,
  GetResDataNodeQueryType,
  GetResDataSkeletonQueryType,
  GetSubAgentItemsQueryType,
  GetSubAgentItemsResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { GET, POST, DELETE } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import type {
  ChatHistoryItemResSkeletonType,
  ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import {
  normalizeChatHistoryItemRes,
  normalizeChatRecordFileTypes,
  toChatAuthQueryInput
} from '@/web/core/chat/utils';

type CancelConfig = { cancelToken?: AbortController };
const fetchNormalizedNodeResponses = async <T extends ChatHistoryItemResSkeletonType>(
  req: { url: string; data: GetResDataSkeletonQueryType | GetResDataNodeQueryType; label: string },
  config?: CancelConfig
): Promise<T[]> =>
  normalizeArrayResponse(
    await GET<T[]>({
      url: req.url,
      params: toChatAuthQueryInput(req.data),
      ...(config ? { config } : {})
    }),
    (item) => normalizeChatHistoryItemRes(assertResponseObject(item, req.label))
  );

/** 0-S3 拉取对话响应轻量骨架树（可选同程仅水合顶层 pluginOutput 节点）。 */
export const getChatResDataSkeleton = (data: GetResDataSkeletonQueryType, config?: CancelConfig) =>
  fetchNormalizedNodeResponses<ChatHistoryItemResSkeletonType>(
    { url: '/core/chat/record/getResDataSkeleton', data, label: 'chat response skeleton' },
    config
  );

/** 按逻辑节点身份 `(nodeResponseId, parentId?)` 定向水合单节点（或外置内联宿主子树）。 */
export const getChatResDataNode = (data: GetResDataNodeQueryType, config?: CancelConfig) =>
  fetchNormalizedNodeResponses<ChatHistoryItemResType>(
    { url: '/core/chat/record/getResDataNode', data, label: 'chat response node' },
    config
  );

/** 分页读取对话记录，并在读边界把跨版本未知用户附件类型降级为 unknown 通用附件。 */
export const getChatRecords = async (
  data: GetRecordsV2BodyType,
  cancelToken?: AbortController
): Promise<GetRecordsV2ResponseType> => {
  const response = await POST<GetRecordsV2ResponseType>({
    config: { cancelToken },
    url: '/core/chat/record/getRecords_v2',
    data
  });
  return normalizeListResponse(response, normalizeChatRecordFileTypes);
};

/** 删除消息使用 JSON Body，外链鉴权数据保持对象形态。 */
export const delChatRecordById = (data: DeleteChatRecordBodyType) =>
  DELETE({ url: `/core/chat/record/delete`, data, config: { dataAsBody: true } });

export const getQuoteDataList = (data: GetQuoteBodyType) =>
  POST<GetQuoteResponseType>({ url: `/core/chat/record/getQuote`, data });

export const getCollectionQuote = (
  data: GetCollectionQuoteBodyType,
  cancelToken?: AbortController
) =>
  POST<GetCollectionQuoteResType>({
    config: { cancelToken },
    url: `/core/chat/record/getCollectionQuote`,
    data
  });

export const getExternalQuoteSource = (data: GetExternalQuoteSourceBodyType) =>
  POST<GetExternalQuoteSourceResponseType>({
    url: `/core/chat/record/getExternalQuoteSource`,
    data
  });

export const getExternalQuoteChunks = (data: GetExternalQuoteChunksBodyType) =>
  POST<GetExternalQuoteChunksResponseType>({
    url: `/core/chat/record/getExternalQuoteChunks`,
    data
  });

export const getCollectionMediaTimeline = (data: GetCollectionMediaTimelineBodyType) =>
  POST<GetCollectionMediaTimelineResType>({
    url: `/core/chat/record/getCollectionMediaTimeline`,
    data
  });

/** 按根会话权限懒加载指定子 Agent 单轮执行步骤。 */
export const getSubAgentItems = (data: GetSubAgentItemsQueryType) =>
  GET<GetSubAgentItemsResponseType>({
    url: '/core/chat/subagent/items',
    params: toChatAuthQueryInput(data)
  });

/** 将单一方向翻译为原有 HTTP 字段，保留 System OpenAPI 的调用协议。 */
export function getRecordPosition({ direction, cursor, pageSize }: LinkedPaginationParams<string>) {
  if (direction === 'prev') return { pageSize, prevId: cursor };
  if (direction === 'next') return { pageSize, nextId: cursor };
  return { pageSize, initialId: cursor };
}

type QuoteCursor = { id: string; anchor: number };
export async function getCollectionQuotePage(
  {
    params,
    position
  }: {
    params: Omit<GetCollectionQuoteBodyType, 'pageSize'>;
    position: LinkedPaginationParams<QuoteCursor>;
  },
  controller: AbortController
) {
  const { cursor, direction, pageSize } = position;
  if (!cursor) throw new Error('Missing quote cursor');
  const location =
    direction === 'initial'
      ? { initialId: cursor.id }
      : direction === 'prev'
        ? { prevId: cursor.id }
        : { nextId: cursor.id };
  const data = GetCollectionQuoteBodyRawSchema.parse({
    ...params,
    ...location,
    pageSize,
    anchor: cursor.anchor
  });
  const { list, hasMorePrev, hasMoreNext } = await getCollectionQuote(data, controller);
  const toCursor = (item?: GetCollectionQuoteResType['list'][number]) =>
    item ? { id: item.id, anchor: item.anchor ?? item.index } : null;
  return {
    list,
    prevCursor: hasMorePrev ? toCursor(list[0]) : null,
    nextCursor: hasMoreNext ? toCursor(list.at(-1)) : null
  };
}
