import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import type { CreateCollectionWithResultResponseType } from '@fastgpt/global/openapi/core/dataset/collection/createApi';
import { handleLegacySyncDatasetImport } from '@/service/core/dataset/collection/importCollection';

async function handler(req: ApiRequestProps): Promise<CreateCollectionWithResultResponseType> {
  return handleLegacySyncDatasetImport(req, 'template');
}

export default NextAPI(handler);

export const config = {
  api: {
    bodyParser: false
  }
};
