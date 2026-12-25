import type {
  ImportFromChannelBody,
  ImportFromChannelResponse
} from '@fastgpt/global/openapi/core/ai/model/api';
import {
  ImportFromChannelBodySchema,
  ImportFromChannelResponseSchema
} from '@fastgpt/global/openapi/core/ai/model/api';
import { MemberRateLimitPolicy } from '@fastgpt/service/common/rateLimit/interface/member';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authModelScope } from '@/service/core/ai/model/auth';
import { importFromChannel } from '@fastgpt/service/core/ai/model/importFromChannel';

async function handler(
  req: ApiRequestProps<ImportFromChannelBody>
): Promise<ImportFromChannelResponse> {
  const { body } = parseApiInput({
    req,
    bodySchema: ImportFromChannelBodySchema
  });
  const { userId, teamId, tmbId } = await authModelScope({
    req,
    channelType: body.channelType,
    rateLimitPolicy: MemberRateLimitPolicy.ModelManageMutate,
    requirePlanSupport: true
  });
  const result = await importFromChannel({
    ...body,
    teamId,
    tmbId,
    audit: { userId, teamId, tmbId }
  });

  return ImportFromChannelResponseSchema.parse(result);
}

export default NextAPI(handler);
