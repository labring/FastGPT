import { authPersonalModelReferences } from '@/service/core/ai/model/references/auth';
import { replacePersonalModelReferences } from '@/service/core/ai/model/references/replacePersonal';
import { NextAPI } from '@/service/middleware/entry';
import {
  ReplacePersonalModelReferencesBodySchema,
  ReplacePersonalModelReferencesResponseSchema,
  type ReplacePersonalModelReferencesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { MemberRateLimitPolicy } from '@fastgpt/service/common/rateLimit/interface/member';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

export async function handler(
  req: ApiRequestProps
): Promise<ReplacePersonalModelReferencesResponse> {
  if (req.method !== 'POST') throw new ApiHttpError(405, 'Method not allowed');
  const { body } = parseApiInput({ req, bodySchema: ReplacePersonalModelReferencesBodySchema });
  const actor = await authPersonalModelReferences(req, {
    rateLimitPolicy: MemberRateLimitPolicy.ModelManageMutate
  });
  return ReplacePersonalModelReferencesResponseSchema.parse(
    await replacePersonalModelReferences(actor, body)
  );
}

export default NextAPI(handler);
