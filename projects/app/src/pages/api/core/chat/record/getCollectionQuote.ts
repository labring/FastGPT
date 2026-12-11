import { NextAPI } from '@/service/middleware/entry';
import { authCollectionInChat } from '@/service/support/permission/auth/chat';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { processChatTimeFilter } from '@/service/core/chat/utils';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getCollectionWithDataset } from '@fastgpt/service/core/dataset/controller';
import { getFormatDatasetCiteList } from '@fastgpt/service/core/dataset/data/controller';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type { DatasetDataQuoteItemDTO } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import {
  GetCollectionQuoteBodySchema,
  type GetCollectionQuoteResType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';

type CollectionQuoteScope = {
  teamId: string;
  datasetId: string;
  collectionId: string;
  beforeChatTime: Date;
};

async function handler(req: ApiRequestProps): Promise<GetCollectionQuoteResType> {
  const {
    customUid,
    authProxy,
    initialId,
    prevId,
    nextId,
    anchor: initialAnchor,

    collectionId,
    chatItemDataId,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData,
    pageSize
  } = parseApiInput({ req, bodySchema: GetCollectionQuoteBodySchema }).body;

  const limitedPageSize = pageSize;

  const authRes = await authChatTargetCrud({
    customUid,
    authProxy,
    req,
    authToken: true,
    authApiKey: true,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData
  });
  const resolvedSourceId = authRes.sourceId;

  const [collection, chatItem] = await Promise.all([
    getCollectionWithDataset(collectionId),
    injectRepo(ChatItemRepoToken).findTimeByDataId({
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      dataId: chatItemDataId
    }),
    authCollectionInChat({
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      collectionIds: [collectionId]
    })
  ]);

  if (!authRes.showFullText || !authRes.chat || !chatItem || initialAnchor === undefined) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const chatTime = chatItem.time ?? new Date(Number.NaN);
  const scope: CollectionQuoteScope = {
    teamId: String(collection.teamId),
    datasetId: String(collection.datasetId),
    collectionId: String(collectionId),
    beforeChatTime: new Date(chatTime)
  };

  if (initialId) {
    return await handleInitialLoad({
      initialId,
      initialIndex: initialAnchor,
      pageSize: limitedPageSize,
      chatTime,
      scope
    });
  }

  if (prevId || nextId) {
    return await handlePaginatedLoad({
      prevId,
      nextId,
      nextAnchor: initialAnchor,
      pageSize: limitedPageSize,
      chatTime,
      scope
    });
  }

  return { list: [], hasMorePrev: false, hasMoreNext: false };
}

export default NextAPI(handler);

async function handleInitialLoad({
  initialId,
  initialIndex,
  pageSize,
  chatTime,
  scope
}: {
  initialId: string;
  initialIndex: number;
  pageSize: number;
  chatTime: Date;
  scope: CollectionQuoteScope;
}): Promise<GetCollectionQuoteResType> {
  if (!isValidEntityId(initialId)) {
    throw new Error('Invalid initialId');
  }

  const datasetDataRepo = injectRepo(DatasetDataRepoToken);
  const centerNode = await datasetDataRepo.findQuoteCenterById({
    ...scope,
    id: initialId
  });

  if (!centerNode) {
    const list = await datasetDataRepo.listInitialQuotes({
      ...scope,
      limit: pageSize
    });

    const hasMoreNext = list.length === pageSize;
    const citeList = await getFormatDatasetCiteList(list, {
      datasetIds: [scope.datasetId]
    });

    return {
      list: processChatTimeFilter(citeList, chatTime).map((item) => ({
        ...item,
        id: item._id,
        anchor: item.index
      })),
      hasMorePrev: false,
      hasMoreNext
    };
  }

  const { list: prevList, hasMore: hasMorePrev } = await getPrevNodes(
    initialId,
    initialIndex,
    pageSize,
    scope
  );
  const { list: nextList, hasMore: hasMoreNext } = await getNextNodes(
    initialId,
    initialIndex,
    pageSize,
    scope
  );

  const resultList = [...prevList, centerNode, ...nextList];
  const citeList = await getFormatDatasetCiteList(resultList, {
    datasetIds: [scope.datasetId]
  });

  return {
    list: processChatTimeFilter(citeList, chatTime).map((item) => ({
      ...item,
      id: item._id,
      anchor: item.index
    })),
    hasMorePrev,
    hasMoreNext
  };
}

async function handlePaginatedLoad({
  prevId,
  nextId,
  nextAnchor,
  pageSize,
  chatTime,
  scope
}: {
  prevId: string | undefined;
  nextId: string | undefined;
  nextAnchor: number;
  pageSize: number;
  chatTime: Date;
  scope: CollectionQuoteScope;
}): Promise<GetCollectionQuoteResType> {
  const { list, hasMore } = prevId
    ? await getPrevNodes(prevId, nextAnchor, pageSize, scope)
    : await getNextNodes(nextId!, nextAnchor, pageSize, scope);

  const citeList = await getFormatDatasetCiteList(list, {
    datasetIds: [scope.datasetId]
  });
  const processedList = processChatTimeFilter(citeList, chatTime);

  return {
    list: processedList.map((item) => ({ ...item, id: item._id, anchor: item.index })),
    hasMorePrev: !!prevId && hasMore,
    hasMoreNext: !!nextId && hasMore
  };
}

async function getPrevNodes(
  initialId: string,
  initialIndex: number,
  limit: number,
  scope: CollectionQuoteScope
): Promise<{
  list: DatasetDataQuoteItemDTO[];
  hasMore: boolean;
}> {
  if (!isValidEntityId(initialId)) {
    throw new Error('Invalid cursorId');
  }

  const list = await injectRepo(DatasetDataRepoToken).listAdjacentQuotes({
    teamId: scope.teamId,
    datasetId: scope.datasetId,
    collectionId: scope.collectionId,
    direction: 'prev',
    cursorId: initialId,
    cursorChunkIndex: initialIndex,
    limit
  });

  return {
    list,
    hasMore: list.length === limit
  };
}

async function getNextNodes(
  initialId: string,
  initialIndex: number,
  limit: number,
  scope: CollectionQuoteScope
): Promise<{
  list: DatasetDataQuoteItemDTO[];
  hasMore: boolean;
}> {
  if (!isValidEntityId(initialId)) {
    throw new Error('Invalid cursorId');
  }

  const list = await injectRepo(DatasetDataRepoToken).listAdjacentQuotes({
    teamId: scope.teamId,
    datasetId: scope.datasetId,
    collectionId: scope.collectionId,
    direction: 'next',
    cursorId: initialId,
    cursorChunkIndex: initialIndex,
    limit
  });

  return {
    list,
    hasMore: list.length === limit
  };
}
