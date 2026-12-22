import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getDatasetTrainingStatus } from '@fastgpt/service/core/dataset/training/orchestration';
import {
  GetDatasetTrainingQueueQuerySchema,
  GetDatasetTrainingQueueResponseSchema,
  type GetDatasetTrainingQueueResponse
} from '@fastgpt/global/openapi/core/dataset/training/api';

async function handler(req: ApiRequestProps): Promise<GetDatasetTrainingQueueResponse> {
  const { datasetId } = parseApiInput({
    req,
    querySchema: GetDatasetTrainingQueueQuerySchema
  }).query;

  const { dataset } = await authDataset({
    req,
    authToken: true,
    authApiKey: true,
    datasetId,
    per: ReadPermissionVal
  });

  return GetDatasetTrainingQueueResponseSchema.parse({
    ...(dataset.collectionPermissionTask && {
      collectionPermissionTask: dataset.collectionPermissionTask
    }),
    ...(dataset.collectionPermissionEnabled && { collectionPermissionEnabled: true }),
    ...(await getDatasetTrainingStatus({ teamId: dataset.teamId, datasetId: dataset._id }))
  });
}

export default NextAPI(handler);
