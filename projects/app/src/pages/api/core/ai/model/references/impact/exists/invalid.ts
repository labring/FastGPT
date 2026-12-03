import { authTeamModelReferences } from '@/service/core/ai/model/references/auth';
import { hasTeamModelImpact } from '@/service/core/ai/model/references/impact';
import { NextAPI } from '@/service/middleware/entry';
import {
  ModelImpactExistsResponseSchema,
  type ModelImpactExistsResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';

export async function handler(req: ApiRequestProps): Promise<ModelImpactExistsResponse> {
  if (req.method !== 'GET') throw new ApiHttpError(405, 'Method not allowed');
  const { teamId } = await authTeamModelReferences(req);
  return ModelImpactExistsResponseSchema.parse(await hasTeamModelImpact({ teamId }));
}

export default NextAPI(handler);
