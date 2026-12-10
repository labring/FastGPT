import { authTeamModelReferences } from '@/service/core/ai/model/references/auth';
import { getTeamModelImpactResources } from '@/service/core/ai/model/references/impact';
import { NextAPI } from '@/service/middleware/entry';
import {
  ModelImpactResourcesQuerySchema,
  ModelImpactResourcesResponseSchema,
  type ModelImpactResourcesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<ModelImpactResourcesResponse> {
  const { query } = parseApiInput({ req, querySchema: ModelImpactResourcesQuerySchema });
  const { teamId } = await authTeamModelReferences(req);
  return ModelImpactResourcesResponseSchema.parse(
    await getTeamModelImpactResources({
      teamId,
      modelId: query.modelId,
      resourceType: query.resourceType,
      ...normalizePagination(query)
    })
  );
}

export default NextAPI(handler);
