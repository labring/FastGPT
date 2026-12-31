import {
  GetResDataNodeQuerySchema,
  type GetResDataNodeResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getChatItemResponseNode } from '@fastgpt/service/core/chat/nodeResponseLazyRead';
import { NextAPI } from '@/service/middleware/entry';
import { handleResDataRequest } from '@/service/core/chat/resData';

export async function handler(req: ApiRequestProps): Promise<GetResDataNodeResponseType> {
  return handleResDataRequest({
    req,
    querySchema: GetResDataNodeQuerySchema,
    mode: 'node',
    load: ({ scope, locatorContext }, { nodeResponseId, parentId, locator }) =>
      getChatItemResponseNode({ ...scope, nodeResponseId, parentId, locator, locatorContext })
  });
}

export default NextAPI(handler);
