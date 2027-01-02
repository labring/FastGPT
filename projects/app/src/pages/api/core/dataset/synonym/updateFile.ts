import path from 'node:path';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  DatasetSynonymMutationResponseSchema,
  UpdateDatasetSynonymFileBodySchema,
  type DatasetSynonymMutationResponse
} from '@fastgpt/global/openapi/core/dataset/synonym/api';
import {
  DatasetSynonymMutationTypeEnum,
  DatasetSynonymLimits
} from '@fastgpt/global/core/dataset/synonym';
import { multer } from '@fastgpt/service/common/file/multer';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { decodeMultipartFilename } from '@fastgpt/service/common/s3/filename';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { parseSynonymFile } from '@fastgpt/service/core/dataset/synonym/utils';
import { createDatasetSynonymMutation } from '@/service/core/dataset/synonym/mutation';
import { assertDatasetSynonymEnabled } from '@fastgpt/service/core/dataset/synonym/service';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';

async function handler(req: ApiRequestProps): Promise<DatasetSynonymMutationResponse> {
  if (req.method !== 'POST') {
    throw new ApiHttpError(405, 'Method not allowed');
  }
  assertDatasetSynonymEnabled();
  const cert = await parseHeaderCert({
    req,
    authToken: true,
    authApiKey: true
  });

  const filepaths: string[] = [];
  try {
    const result = await multer.resolveFormData({
      request: req,
      maxFileSize: DatasetSynonymLimits.maxFileSize / 1024 / 1024,
      allowedExtensions: ['csv', 'xls', 'xlsx']
    });
    filepaths.push(result.fileMetadata.path);
    req.body = result.data;
    const { datasetId, oldSynonymId, oldFileVersion } = parseApiInput({
      req,
      bodySchema: UpdateDatasetSynonymFileBodySchema
    }).body;
    const fileName = path.basename(decodeMultipartFilename(result.fileMetadata.originalname));
    const extension = path.extname(fileName).toLowerCase();
    const mappings = parseSynonymFile({
      buffer: result.getBuffer(),
      extension
    });
    return DatasetSynonymMutationResponseSchema.parse(
      await createDatasetSynonymMutation({
        req,
        datasetId,
        mappings,
        fileName,
        size: result.fileMetadata.size,
        expectedSynonymId: oldSynonymId,
        expectedFileVersion: oldFileVersion,
        cert,
        type: DatasetSynonymMutationTypeEnum.update
      })
    );
  } finally {
    multer.clearDiskTempFiles(filepaths);
  }
}

export const config = {
  api: {
    bodyParser: false
  }
};

export default NextAPI(handler);
