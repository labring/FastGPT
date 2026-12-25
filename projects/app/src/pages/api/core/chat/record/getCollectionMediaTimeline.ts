import { NextAPI } from '@/service/middleware/entry';
import { authCollectionInChat } from '@/service/support/permission/auth/chat';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import {
  isMediaCollectionType,
  parseDatasetDataMediaMeta
} from '@fastgpt/global/core/dataset/utils';
import {
  GetCollectionMediaTimelineBodySchema,
  type GetCollectionMediaTimelineResType
} from '@fastgpt/global/openapi/core/chat/record/api';
import {
  GetDatasetDataMediaTimelineResponseSchema,
  MAX_DATASET_MEDIA_TIMELINE_SEGMENTS
} from '@fastgpt/global/openapi/core/dataset/data/api';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { getCollectionWithDataset } from '@fastgpt/service/core/dataset/controller';

async function handler(req: ApiRequestProps): Promise<GetCollectionMediaTimelineResType> {
  const {
    customUid,
    authProxy,
    collectionId,
    chatItemDataId,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData
  } = parseApiInput({ req, bodySchema: GetCollectionMediaTimelineBodySchema }).body;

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

  if (!authRes.showFullText || !authRes.chat || !chatItem) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  if (!isMediaCollectionType(collection.type)) {
    return GetDatasetDataMediaTimelineResponseSchema.parse({
      list: [],
      total: 0,
      truncated: false
    });
  }

  const datasetDataRepo = injectRepo(DatasetDataRepoToken);
  if (!datasetDataRepo.listCollectionMediaTimeline) {
    return GetDatasetDataMediaTimelineResponseSchema.parse({
      list: [],
      total: 0,
      truncated: false
    });
  }

  const chatTime = chatItem.time ?? new Date(Number.NaN);
  const { list, total, truncated } = await datasetDataRepo.listCollectionMediaTimeline({
    teamId: String(collection.teamId),
    datasetId: String(collection.datasetId),
    collectionId: String(collectionId),
    beforeChatTime: new Date(chatTime),
    limit: MAX_DATASET_MEDIA_TIMELINE_SEGMENTS
  });

  const formattedList = list.flatMap((item, idx) => {
    const metadata = parseDatasetDataMediaMeta(item.metadata);
    if (!metadata) return [];
    return [
      {
        _id: item._id,
        chunkIndex: typeof item.chunkIndex === 'number' ? item.chunkIndex : idx,
        metadata
      }
    ];
  });

  return GetDatasetDataMediaTimelineResponseSchema.parse({
    list: formattedList,
    total,
    truncated
  });
}

export default NextAPI(handler);
