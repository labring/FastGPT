import { NextAPI } from '@/service/middleware/entry';
import { rebuildDatasetEmbedding } from '@/service/core/dataset/training/rebuildDatasetEmbedding';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { assertWritableDataset } from '@fastgpt/service/core/dataset/externalDataset/service';
import { assertAuthModels } from '@fastgpt/service/support/permission/model/auth';

import {
  RebuildEmbeddingBodySchema,
  RebuildEmbeddingResponseSchema,
  type RebuildEmbeddingResponse
} from '@fastgpt/global/openapi/core/dataset/training/api';
import { OwnerPermissionVal } from '@fastgpt/global/support/permission/constant';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<RebuildEmbeddingResponse> {
  const { datasetId, vectorModelId } = parseApiInput({
    req,
    bodySchema: RebuildEmbeddingBodySchema
  }).body;

  const { teamId, tmbId, isRoot, dataset } = await authDataset({
    req,
    authToken: true,
    authApiKey: true,
    datasetId,
    per: OwnerPermissionVal
  });
  assertWritableDataset(dataset);
  const {
    handle: modelHandle,
    models: [vectorModelData]
  } = await assertAuthModels({
    actor: { teamId, tmbId, isRoot },
    modelIds: [vectorModelId],
    type: ModelTypeEnum.embedding
  });

  await rebuildDatasetEmbedding({
    teamId,
    tmbId,
    datasetId,
    vectorModel: vectorModelData,
    modelHandle
  });

  return RebuildEmbeddingResponseSchema.parse(undefined);
}

export default NextAPI(handler);
