import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  GetResDataSkeletonQuerySchema,
  type GetResDataSkeletonResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { getChatItemResponseSkeleton } from '@fastgpt/service/core/chat/nodeResponseLazyRead';
import { handleResDataRequest } from '@/service/core/chat/resData';

export async function handler(req: ApiRequestProps): Promise<GetResDataSkeletonResponseType> {
  return handleResDataRequest({
    req,
    querySchema: GetResDataSkeletonQuerySchema,
    mode: 'skeleton',
    load: ({ scope, locatorContext }, { hydratePluginOutput }) =>
      getChatItemResponseSkeleton({
        ...scope,
        hydratePluginOutput: hydratePluginOutput === true,
        locatorContext
      })
  });
}

export default NextAPI(handler);
