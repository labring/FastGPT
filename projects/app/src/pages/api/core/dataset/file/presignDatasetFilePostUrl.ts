import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { isProVersion } from '@fastgpt/service/common/system/constants';
import { isDatasetMediaParseInlineMode } from '@fastgpt/service/core/dataset/mediaParse';
import {
  getDatasetMediaUploadLimits,
  getFileUploadLimits
} from '@fastgpt/global/common/file/limit';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import { assertUploadRateLimit } from '@fastgpt/service/common/rateLimit/interface/upload';
import { assertDatasetMediaModelAvailable } from '@fastgpt/service/core/dataset/model';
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
  const {
    filename,
    datasetId,
    size,
    fileCategory = 'document'
  } = parseApiInput({
    req,
    bodySchema: PresignDatasetFilePostUrlBodySchema
  }).body;

  const { teamId, tmbId, userId, isRoot, dataset } = await authDataset({
    datasetId,
    per: WritePermissionVal,
    req,
    authToken: true,
    authApiKey: true
  });
  assertWritableDataset(dataset);

  if (fileCategory === 'audio' || fileCategory === 'video') {
    if (!isProVersion()) {
      return Promise.reject(CommonErrEnum.unAuthFile);
    }
    if (dataset.type !== DatasetTypeEnum.dataset) {
      return Promise.reject(CommonErrEnum.invalidParams);
    }
    await assertDatasetMediaModelAvailable({
      dataset,
      mediaType: fileCategory,
      actor: { teamId, tmbId, isRoot }
    });
  }

  const uploadLimits =
    fileCategory === 'audio' || fileCategory === 'video'
      ? getDatasetMediaUploadLimits(fileCategory, {
          inlineBase64: isDatasetMediaParseInlineMode()
        })
      : getFileUploadLimits({
          teamPlan: (await getTeamPlanStatus({ teamId })).standard,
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
    fileCategory,
    maxFileSize: uploadLimits.maxUploadFileSize
  });

  return PresignDatasetFilePostUrlResponseSchema.parse(result);
}

export default NextAPI(handler);
