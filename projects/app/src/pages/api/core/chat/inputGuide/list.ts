import type { NextApiResponse } from 'next';
import { chatInputGuideService } from '@fastgpt/service/core/chat/inputGuide/service';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import {
  ChatInputGuideListBodySchema,
  ChatInputGuideListResponseSchema,
  type ChatInputGuideListResponseType
} from '@fastgpt/global/openapi/core/chat/inputGuide/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(
  req: ApiRequestProps,
  _res: NextApiResponse<any>
): Promise<ChatInputGuideListResponseType> {
  const body = parseApiInput({
    req,
    bodySchema: ChatInputGuideListBodySchema
  }).body;
  const { appId, searchKey } = body;
  const { offset, pageSize } = normalizePagination(body);

  await authApp({ req, appId, authToken: true, per: ReadPermissionVal });

  const { list, total } = await chatInputGuideService.list({
    appId,
    searchKey,
    offset,
    limit: pageSize
  });

  return ChatInputGuideListResponseSchema.parse({
    list,
    total
  });
}

export default NextAPI(handler);
