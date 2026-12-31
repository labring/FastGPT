import { authTeamModelReferences } from '@/service/core/ai/model/references/auth';
import { readTeamModelReplacementSources } from '@/service/core/ai/model/references/sources';
import { NextAPI } from '@/service/middleware/entry';
import {
  ModelReferenceSourcesResponseSchema,
  type ModelReferenceSourcesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getModelProviderMetadata } from '@fastgpt/service/core/ai/model/provider/controller';
import { ensureFreshModelProviders } from '@fastgpt/service/core/ai/model/provider/version';

/** 返回当前团队的候选源模型，包含停用与软删除模型。 */
export async function handler(req: ApiRequestProps): Promise<ModelReferenceSourcesResponse> {
  if (req.method !== 'GET') throw new ApiHttpError(405, 'Method not allowed');
  const { teamId } = await authTeamModelReferences(req);
  const [handle] = await Promise.all([
    getTeamModelHandle({ teamId }),
    ensureFreshModelProviders()
  ]);
  return ModelReferenceSourcesResponseSchema.parse({
    models: await readTeamModelReplacementSources({ teamId, handle }),
    providers: getModelProviderMetadata().providers
  });
}

export default NextAPI(handler);
