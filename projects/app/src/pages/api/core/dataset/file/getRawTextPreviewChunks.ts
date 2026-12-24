import { NextAPI } from '@/service/middleware/entry';
import {
  computedCollectionChunkSettings,
  getLLMMaxChunkSize,
  maxPreviewChunkCount
} from '@fastgpt/global/core/dataset/training/utils';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { rawText2Chunks } from '@fastgpt/service/core/dataset/read';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';

import {
  GetPreviewChunksResponseSchema,
  GetRawTextPreviewChunksBodySchema,
  type GetRawTextPreviewChunksBody,
  type GetRawTextPreviewChunksResponse
} from '@fastgpt/global/openapi/core/dataset/file/api';
import { createDatasetFileS3KeyFilter } from '@fastgpt/service/common/s3/sources/dataset/key';
import { replaceS3KeysToPreviewUrls } from '@fastgpt/service/common/s3/utils/preview';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(
  req: ApiRequestProps<GetRawTextPreviewChunksBody>
): Promise<GetRawTextPreviewChunksResponse> {
  const { datasetId, rawText, overlapRatio, ...chunkSettings } = parseApiInput({
    req,
    bodySchema: GetRawTextPreviewChunksBodySchema
  }).body;

  const { dataset } = await authDataset({
    req,
    authApiKey: true,
    authToken: true,
    datasetId,
    per: WritePermissionVal
  });
  const modelHandle = await getTeamModelHandle({ teamId: dataset.teamId });
  const agentModelData = modelHandle.getModelData(getDatasetModelReference(dataset, 'agent'), {
    type: 'llm'
  });
  const formatChunkSettings = computedCollectionChunkSettings({
    ...chunkSettings,
    llmModel: agentModelData,
    vectorModel: modelHandle.getModelData(getDatasetModelReference(dataset, 'embedding'), {
      type: 'embedding'
    })
  });

  const chunks = await rawText2Chunks({
    rawText,
    chunkTriggerType: formatChunkSettings.chunkTriggerType,
    chunkTriggerMinSize: formatChunkSettings.chunkTriggerMinSize,
    chunkSize: formatChunkSettings.chunkSize,
    paragraphChunkDeep: formatChunkSettings.paragraphChunkDeep,
    paragraphChunkMinSize: formatChunkSettings.paragraphChunkMinSize,
    maxSize: getLLMMaxChunkSize(agentModelData),
    overlapRatio,
    customReg: formatChunkSettings.chunkSplitter ? [formatChunkSettings.chunkSplitter] : [],
    chunkSettingMode: formatChunkSettings.chunkSettingMode,
    trainingType: formatChunkSettings.trainingType,
    maxChunks: maxPreviewChunkCount
  });

  const previewChunks = chunks.slice(0, 10);
  const previewTexts = previewChunks.flatMap(({ q, a }): string[] => [q ?? '', a ?? '']);
  const previewTextsWithUrls = await replaceS3KeysToPreviewUrls({
    documentQuoteTexts: previewTexts,
    expiry: { ttlMs: 24 * 60 * 60 * 1000 },
    options: {
      filter: createDatasetFileS3KeyFilter(datasetId)
    }
  });
  const chunksWithPreviewUrls = previewChunks.map((chunk, index) => ({
    q: previewTextsWithUrls[index * 2] ?? chunk.q,
    a: previewTextsWithUrls[index * 2 + 1] ?? chunk.a
  }));

  return GetPreviewChunksResponseSchema.parse({
    chunks: chunksWithPreviewUrls,
    total: chunks.length
  });
}

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '10mb'
    }
  }
};

export default NextAPI(handler);
