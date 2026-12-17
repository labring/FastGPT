import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import type { CreateAsyncCollectionResponseType } from '@fastgpt/global/openapi/core/dataset/collection/createApi';
import { handleAsyncDatasetImportV2 } from '@/service/core/dataset/collection/importCollection';

async function handler(req: ApiRequestProps): Promise<CreateAsyncCollectionResponseType> {
  return handleAsyncDatasetImportV2(req, 'template');
}

export default NextAPI(handler);

export const config = {
  api: {
    bodyParser: false
  }
};
