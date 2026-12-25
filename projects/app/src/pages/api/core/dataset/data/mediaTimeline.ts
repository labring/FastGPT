import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import {
  isMediaCollectionType,
  parseDatasetDataMediaMeta
} from '@fastgpt/global/core/dataset/utils';
import {
  GetDatasetDataMediaTimelineBodySchema,
  GetDatasetDataMediaTimelineResponseSchema,
  MAX_DATASET_MEDIA_TIMELINE_SEGMENTS,
  type GetDatasetDataMediaTimelineResponse
} from '@fastgpt/global/openapi/core/dataset/data/api';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authDatasetCollection } from '@fastgpt/service/support/permission/dataset/auth';

async function handler(req: ApiRequestProps): Promise<GetDatasetDataMediaTimelineResponse> {
  const { collectionId } = parseApiInput({
    req,
    bodySchema: GetDatasetDataMediaTimelineBodySchema
  }).body;

  const { teamId, collection } = await authDatasetCollection({
    req,
    authToken: true,
    authApiKey: true,
    collectionId,
    per: ReadPermissionVal
  });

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

  const { list, total, truncated } = await datasetDataRepo.listCollectionMediaTimeline({
    teamId: String(teamId),
    datasetId: String(collection.datasetId),
    collectionId: String(collection._id),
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
