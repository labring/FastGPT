import { NextAPI } from '@/service/middleware/entry';
import {
  ValidateExternalDatasetBodySchema,
  ValidateExternalDatasetResponseSchema,
  type ValidateExternalDatasetResponse
} from '@fastgpt/global/openapi/core/dataset/external/api';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { validateExternalDatasetConfig } from '@fastgpt/service/core/dataset/externalDataset/plugins';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';

export async function handler(req: ApiRequestProps): Promise<ValidateExternalDatasetResponse> {
  const { datasetId, pluginId, source, remoteDatasetId, secrets } = parseApiInput({
    req,
    bodySchema: ValidateExternalDatasetBodySchema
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

  const result = await validateExternalDatasetConfig({
    pluginId,
    source,
    remoteDatasetId,
    secrets,
    existingConfig,
    teamId: auth.teamId,
    tmbId: auth.tmbId
  });

  return ValidateExternalDatasetResponseSchema.parse(result);
}

export default NextAPI(handler);
