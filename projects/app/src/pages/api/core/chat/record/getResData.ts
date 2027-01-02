import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { GetResDataQuerySchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { getChatItemResponseData } from '@fastgpt/service/core/chat/nodeResponseStorage';
import { handleResDataRequest } from '@/service/core/chat/resData';

export async function handler(req: ApiRequestProps): Promise<ChatHistoryItemResType[]> {
  return handleResDataRequest({
    req,
    querySchema: GetResDataQuerySchema,
    mode: 'legacy',
    authApiKey: true,
    load: (ctx) => getChatItemResponseData(ctx.scope)
  });
}

export default NextAPI(handler);
