import { authPersonalModelReferences } from '@/service/core/ai/model/references/auth';
import { getPersonalModelIssues } from '@/service/core/ai/model/references/issues';
import { NextAPI } from '@/service/middleware/entry';
import {
  GetModelIssuesQuerySchema,
  GetModelIssuesResponseSchema,
  type GetModelIssuesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

export async function handler(req: ApiRequestProps): Promise<GetModelIssuesResponse> {
  if (req.method !== 'GET') throw new ApiHttpError(405, 'Method not allowed');
  const { query } = parseApiInput({ req, querySchema: GetModelIssuesQuerySchema });
  const actor = await authPersonalModelReferences(req);
  return GetModelIssuesResponseSchema.parse(await getPersonalModelIssues(actor, query));
}

export default NextAPI(handler);
