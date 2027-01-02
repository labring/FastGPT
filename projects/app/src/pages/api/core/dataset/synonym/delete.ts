import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  DeleteDatasetSynonymQuerySchema,
  DeleteDatasetSynonymResponseSchema,
  type DeleteDatasetSynonymResponse
} from '@fastgpt/global/openapi/core/dataset/synonym/api';
import { DatasetSynonymMutationTypeEnum } from '@fastgpt/global/core/dataset/synonym';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { assertWritableDataset } from '@fastgpt/service/core/dataset/externalDataset/service';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  assertDatasetSynonymEnabled,
  datasetSynonymService
} from '@fastgpt/service/core/dataset/synonym/service';
import { createDatasetSynonymMutation } from '@/service/core/dataset/synonym/mutation';

async function handler(req: ApiRequestProps): Promise<DeleteDatasetSynonymResponse> {
  if (req.method !== 'DELETE') throw new ApiHttpError(405, 'Method not allowed');
  assertDatasetSynonymEnabled();

  const { teamId: authTeamId } = await authCert({
    req,
    authToken: true,
    authApiKey: true
  });
  const { id, oldFileVersion } = parseApiInput({
    req,
    querySchema: DeleteDatasetSynonymQuerySchema
  }).query;
  const config = await datasetSynonymService.getConfigById({ id });
  // 跨团队配置与不存在统一返回 404，避免在权限校验前泄露其他团队配置存在性。
  if (!config || config.teamId !== authTeamId) {
    throw new ApiHttpError(404, '同义词配置不存在');
  }
  const datasetId = config.datasetId;
  const { teamId, tmbId, dataset } = await authDataset({
    req,
    authToken: true,
    authApiKey: true,
    datasetId,
    per: WritePermissionVal
  });
  assertWritableDataset(dataset);
  if (config.teamId !== teamId) throw new ApiHttpError(404, '同义词配置不存在');
  const result = await createDatasetSynonymMutation({
    req,
    datasetId,
    mappings: [],
    fileName: '',
    size: 0,
    expectedSynonymId: id,
    expectedFileVersion: oldFileVersion,
    type: DatasetSynonymMutationTypeEnum.delete,
    auth: { teamId, tmbId },
    current: config
  });
  return DeleteDatasetSynonymResponseSchema.parse(result);
}

export default NextAPI(handler);
