import { authTeamModelReferences } from '@/service/core/ai/model/references/auth';
import { NextAPI } from '@/service/middleware/entry';
import {
  ModelReferenceSourcesResponseSchema,
  ReplaceableModelTypeSchema,
  type ModelReferenceSourcesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getModelProviderMetadata } from '@fastgpt/service/core/ai/model/provider/controller';
import { desensitizeModel } from '@fastgpt/service/core/ai/model/transform';

/** 返回当前团队用于引用替换的源模型目录（含停用模型），仅团队 owner 或 root 可访问。 */
export async function handler(req: ApiRequestProps): Promise<ModelReferenceSourcesResponse> {
  if (req.method !== 'GET') throw new ApiHttpError(405, 'Method not allowed');
  const { teamId } = await authTeamModelReferences(req);
  const handle = await getTeamModelHandle({ teamId });
  return ModelReferenceSourcesResponseSchema.parse({
    models: handle
      .getAllModels()
      .filter((model) => ReplaceableModelTypeSchema.safeParse(model.type).success)
      .map(desensitizeModel),
    providers: getModelProviderMetadata().providers
  });
}

export default NextAPI(handler);
