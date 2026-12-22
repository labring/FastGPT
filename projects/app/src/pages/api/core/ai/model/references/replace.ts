import { authTeamModelReferences } from '@/service/core/ai/model/references/auth';
import { replaceTeamModelReferences } from '@/service/core/ai/model/references/replace';
import { NextAPI } from '@/service/middleware/entry';
import {
  ReplaceModelReferencesBodySchema,
  ReplaceModelReferencesResponseSchema,
  type ReplaceModelReferencesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { MemberRateLimitPolicy } from '@fastgpt/service/common/rateLimit/interface/member';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

export async function handler(req: ApiRequestProps): Promise<ReplaceModelReferencesResponse> {
  if (req.method !== 'POST') throw new ApiHttpError(405, 'Method not allowed');
  const { body } = parseApiInput({ req, bodySchema: ReplaceModelReferencesBodySchema });
  const actor = await authTeamModelReferences(req, {
    rateLimitPolicy: MemberRateLimitPolicy.ModelManageMutate
  });
  return ReplaceModelReferencesResponseSchema.parse(await replaceTeamModelReferences(actor, body));
}

export default NextAPI(handler);
