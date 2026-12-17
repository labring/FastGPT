import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { getFileUploadLimits } from '@fastgpt/global/common/file/limit';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import { assertUploadRateLimit } from '@fastgpt/service/common/rateLimit/interface/upload';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { getTeamPlanStatus } from '@fastgpt/service/support/wallet/sub/utils';
import {
  PresignDatasetFilePostUrlBodySchema,
  type PresignDatasetFilePostUrlBody,
  PresignDatasetFilePostUrlResponseSchema,
  type PresignDatasetFilePostUrlResponse
} from '@fastgpt/global/openapi/core/dataset/file/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { assertWritableDataset } from '@fastgpt/service/core/dataset/externalDataset/service';

async function handler(
  req: ApiRequestProps<PresignDatasetFilePostUrlBody>
): Promise<PresignDatasetFilePostUrlResponse> {
  const { filename, datasetId, size } = parseApiInput({
    req,
    bodySchema: PresignDatasetFilePostUrlBodySchema
  }).body;

  const { teamId, userId, dataset } = await authDataset({
    datasetId,
    per: WritePermissionVal,
    req,
    authToken: true,
    authApiKey: true
  });
  assertWritableDataset(dataset);

  const planStatus = await getTeamPlanStatus({ teamId });
  const uploadLimits = getFileUploadLimits({
    teamPlan: planStatus.standard,
    systemLimit: getSystemInstanceConfig().resource
  });
  await assertUploadRateLimit({
    identity: String(userId),
    limit: uploadLimits.maxUploadFileCount
  });

  const result = await getS3DatasetSource().createUploadDatasetFileURL({
    datasetId,
    filename,
    size,
    maxFileSize: uploadLimits.maxUploadFileSize
  });

  return PresignDatasetFilePostUrlResponseSchema.parse(result);
}

export default NextAPI(handler);
