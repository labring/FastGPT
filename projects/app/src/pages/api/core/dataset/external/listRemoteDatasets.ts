import { NextAPI } from '@/service/middleware/entry';
import {
  ListRemoteExternalDatasetsBodySchema,
  ListRemoteExternalDatasetsResponseSchema,
  type ListRemoteExternalDatasetsResponse
} from '@fastgpt/global/openapi/core/dataset/external/api';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { listRemoteExternalDatasetsForConfig } from '@fastgpt/service/core/dataset/externalDataset/plugins';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';

export async function handler(req: ApiRequestProps): Promise<ListRemoteExternalDatasetsResponse> {
  const { datasetId, pluginId, source, secrets, input } = parseApiInput({
    req,
    bodySchema: ListRemoteExternalDatasetsBodySchema
  }).body;

  const auth = datasetId
    ? await authDataset({
        req,
        datasetId,
        authToken: true,
        authApiKey: true,
        per: ManagePermissionVal
      })
    : await authUserPer({
        req,
        authToken: true,
        authApiKey: true,
        per: TeamDatasetCreatePermissionVal
      });

  const existingConfig = 'dataset' in auth ? auth.dataset.externalDatasetConfig : undefined;

  const result = await listRemoteExternalDatasetsForConfig({
    pluginId,
    source,
    secrets,
    existingConfig,
    input,
    teamId: auth.teamId,
    tmbId: auth.tmbId
  });

  return ListRemoteExternalDatasetsResponseSchema.parse(result);
}

export default NextAPI(handler);
