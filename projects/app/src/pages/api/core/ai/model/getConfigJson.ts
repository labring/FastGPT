import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import {
  GetSystemModelConfigJsonResponseSchema,
  ImportedSystemModelSchema,
  type GetSystemModelConfigJsonResponse
} from '@fastgpt/global/openapi/core/ai/model/api';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { formatDbModelToDocumentData } from '@fastgpt/service/core/ai/model/transform';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';

async function handler(req: ApiRequestProps): Promise<GetSystemModelConfigJsonResponse> {
  const actor = await authUserPer({ req, authToken: true });
  if (!actor.isRoot) throw ModelErrEnum.rootOnlyPermit;

  const models = await injectRepo(AIModelRepoToken).listByScope({
    scope: { scope: ModelScopeEnum.system },
    sortBy: 'none'
  });

  return GetSystemModelConfigJsonResponseSchema.parse(
    JSON.stringify(
      models.map((model) =>
        ImportedSystemModelSchema.parse({
          ...formatDbModelToDocumentData(model),
          // 无日期的旧预警应可直接回导，保留 null 给管理员显式清空。
          plannedDeprecationAt: model.plannedDeprecationAt ?? undefined,
          modelId: model._id
        })
      ),
      null,
      2
    )
  );
}

export default NextAPI(handler);
