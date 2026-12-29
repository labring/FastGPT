import { authExternalDatasetConnection } from '@/service/core/dataset/auth';
import { NextAPI } from '@/service/middleware/entry';
import {
  ListRemoteExternalDatasetsBodySchema,
  ListRemoteExternalDatasetsResponseSchema,
  type ListRemoteExternalDatasetsResponse
} from '@fastgpt/global/openapi/core/dataset/external/api';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { listRemoteExternalDatasetsForConfig } from '@fastgpt/service/core/dataset/externalDataset/plugins';

export async function handler(req: ApiRequestProps): Promise<ListRemoteExternalDatasetsResponse> {
  const { datasetId, parentId, pluginId, source, secrets, input } = parseApiInput({
    req,
    bodySchema: ListRemoteExternalDatasetsBodySchema
  }).body;

  const auth = await authExternalDatasetConnection({
    req,
    authToken: true,
    authApiKey: true,
    datasetId,
    parentId
  });
  const result = await listRemoteExternalDatasetsForConfig({
    pluginId,
    source,
    secrets,
    input,
    ...auth
  });

  return ListRemoteExternalDatasetsResponseSchema.parse(result);
}

export default NextAPI(handler);
