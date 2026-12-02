import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { chatInputGuideService } from '@fastgpt/service/core/chat/inputGuide/service';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  UpdateChatInputGuideBodySchema,
  UpdateChatInputGuideResponseSchema,
  type UpdateChatInputGuideResponseType
} from '@fastgpt/global/openapi/core/chat/inputGuide/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<UpdateChatInputGuideResponseType> {
  const { appId, dataId, text } = parseApiInput({
    req,
    bodySchema: UpdateChatInputGuideBodySchema
  }).body;
  await authApp({ req, appId, authToken: true, per: WritePermissionVal });

  await chatInputGuideService.updateText({
    id: dataId,
    appId,
    text
  });

  return UpdateChatInputGuideResponseSchema.parse(undefined);
}

export default NextAPI(handler);
