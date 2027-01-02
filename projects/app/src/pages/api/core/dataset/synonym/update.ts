import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  DatasetSynonymMutationResponseSchema,
  UpdateDatasetSynonymBodySchema,
  type DatasetSynonymMutationResponse
} from '@fastgpt/global/openapi/core/dataset/synonym/api';
import { DatasetSynonymMutationTypeEnum } from '@fastgpt/global/core/dataset/synonym';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import {
  normalizeSynonymInputMappings,
  serializeSynonymMappingsToCsv
} from '@fastgpt/service/core/dataset/synonym/utils';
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
    datasetId,
    mappings: inputMappings,
    fileName = 'synonyms.csv',
    oldSynonymId,
    oldFileVersion
  } = parseApiInput({
    req,
    bodySchema: UpdateDatasetSynonymBodySchema
  }).body;
  const mappings = normalizeSynonymInputMappings(inputMappings);
  const csv = serializeSynonymMappingsToCsv(mappings);
  const result = await createDatasetSynonymMutation({
    req,
    datasetId,
    mappings,
    fileName,
    size: Buffer.byteLength(csv),
    expectedSynonymId: oldSynonymId,
    expectedFileVersion: oldFileVersion,
    type: DatasetSynonymMutationTypeEnum.update
  });
  return DatasetSynonymMutationResponseSchema.parse(result);
}

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '10mb'
    }
  }
};

export default NextAPI(handler);
