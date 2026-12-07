import type { NextApiResponse } from 'next';
import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { chatInputGuideService } from '@fastgpt/service/core/chat/inputGuide/service';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  CreateChatInputGuideBodySchema,
  CreateChatInputGuideResponseSchema,
  type CreateChatInputGuideResponseType
} from '@fastgpt/global/openapi/core/chat/inputGuide/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(
  req: ApiRequestProps,
  _res: NextApiResponse
): Promise<CreateChatInputGuideResponseType> {
  const { appId, textList } = parseApiInput({
    req,
    bodySchema: CreateChatInputGuideBodySchema
  }).body;
  await authApp({ req, appId, authToken: true, per: WritePermissionVal });

  const insertLength = await chatInputGuideService.createMany({
    appId,
    textList
  });

  return CreateChatInputGuideResponseSchema.parse({ insertLength });
}

export default NextAPI(handler);
