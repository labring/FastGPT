import { authTeamModelReferences } from '@/service/core/ai/model/references/auth';
import { getTeamModelImpactSummary } from '@/service/core/ai/model/references/impact';
import { NextAPI } from '@/service/middleware/entry';
import {
  ModelImpactQuerySchema,
  ModelImpactSummaryResponseSchema,
  type ModelImpactSummaryResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

export async function handler(req: ApiRequestProps): Promise<ModelImpactSummaryResponse> {
  if (req.method !== 'GET') throw new ApiHttpError(405, 'Method not allowed');
  const { modelIds } = parseApiInput({ req, querySchema: ModelImpactQuerySchema }).query;
  const { teamId } = await authTeamModelReferences(req);
  return ModelImpactSummaryResponseSchema.parse(
    await getTeamModelImpactSummary({ teamId, modelIds })
  );
}

export default NextAPI(handler);
