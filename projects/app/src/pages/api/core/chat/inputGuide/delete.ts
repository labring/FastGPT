import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { chatInputGuideService } from '@fastgpt/service/core/chat/inputGuide/service';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  DeleteChatInputGuideBodySchema,
  DeleteChatInputGuideResponseSchema,
  type DeleteChatInputGuideResponseType
} from '@fastgpt/global/openapi/core/chat/inputGuide/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<DeleteChatInputGuideResponseType> {
  const { appId, dataIdList } = parseApiInput({
    req,
    bodySchema: DeleteChatInputGuideBodySchema
  }).body;
  await authApp({ req, appId, authToken: true, per: WritePermissionVal });

  await chatInputGuideService.deleteByIds({
    appId,
    ids: dataIdList
  });

  return DeleteChatInputGuideResponseSchema.parse(undefined);
}

export default NextAPI(handler);
