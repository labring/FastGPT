import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  DatasetSynonymMutationResponseSchema,
  UploadDatasetSynonymFileBodySchema,
  type DatasetSynonymMutationResponse
} from '@fastgpt/global/openapi/core/dataset/synonym/api';
import { DatasetSynonymMutationTypeEnum } from '@fastgpt/global/core/dataset/synonym';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { resolveSynonymFileUpload } from '@/service/core/dataset/synonym/fileUpload';
import { createDatasetSynonymMutation } from '@/service/core/dataset/synonym/mutation';
import { assertDatasetSynonymEnabled } from '@fastgpt/service/core/dataset/synonym/service';

async function handler(req: ApiRequestProps): Promise<DatasetSynonymMutationResponse> {
  if (req.method !== 'POST') throw new ApiHttpError(405, 'Method not allowed');
  assertDatasetSynonymEnabled();
  await authCert({
    req,
    authToken: true,
    authApiKey: true
  });

  const {
    body: { datasetId },
    fileName,
    size,
    mappings
  } = await resolveSynonymFileUpload({
    req,
    bodySchema: UploadDatasetSynonymFileBodySchema
  });

  return DatasetSynonymMutationResponseSchema.parse(
    await createDatasetSynonymMutation({
      req,
      datasetId,
      mappings,
      fileName,
      size,
      type: DatasetSynonymMutationTypeEnum.upload
    })
  );
}

export const config = {
  api: {
    bodyParser: false
  }
};

export default NextAPI(handler);
