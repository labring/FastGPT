import { authExternalDatasetConnection } from '@/service/core/dataset/auth';
import { NextAPI } from '@/service/middleware/entry';
import {
  ValidateExternalDatasetBodySchema,
  ValidateExternalDatasetResponseSchema,
  type ValidateExternalDatasetResponse
} from '@fastgpt/global/openapi/core/dataset/external/api';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { validateExternalDatasetConfig } from '@fastgpt/service/core/dataset/externalDataset/plugins';

export async function handler(req: ApiRequestProps): Promise<ValidateExternalDatasetResponse> {
  const { datasetId, parentId, pluginId, source, remoteDatasetId, secrets } = parseApiInput({
    req,
    bodySchema: ValidateExternalDatasetBodySchema
  }).body;

  const auth = await authExternalDatasetConnection({
    req,
    authToken: true,
    authApiKey: true,
    datasetId,
    parentId
  });
  const result = await validateExternalDatasetConfig({
    pluginId,
    source,
    remoteDatasetId,
    secrets,
    ...auth
  });

  return ValidateExternalDatasetResponseSchema.parse(result);
}

export default NextAPI(handler);
