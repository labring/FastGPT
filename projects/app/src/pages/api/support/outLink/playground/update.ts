import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  PlaygroundUpdateResponseSchema,
  UpdatePlaygroundVisibilityConfigParamsSchema,
  type UpdatePlaygroundVisibilityConfigParamsType,
  type PlaygroundUpdateResponseType
} from '@fastgpt/global/openapi/core/app/publishChannel/playground/api';

async function handler(
  req: ApiRequestProps<UpdatePlaygroundVisibilityConfigParamsType, Record<string, never>>
): Promise<PlaygroundUpdateResponseType> {
  const {
    appId,
    showRunningStatus,
    showSkillReferences,
    showCite,
    showFullText,
    canDownloadSource,
    showWholeResponse
  } = parseApiInput({
    req,
    bodySchema: UpdatePlaygroundVisibilityConfigParamsSchema
  }).body;

  const { teamId, tmbId, app } = await authApp({
    req,
    authToken: true,
    appId,
    per: WritePermissionVal
  });
  // root 跨团队代管应用时，资源归属必须以目标应用所属团队为准，避免在登录团队下写出重复配置。
  const resourceTeamId = String(app.teamId);
  const resourceTmbId = resourceTeamId === String(teamId) ? tmbId : String(app.tmbId);

  await injectRepo(OutLinkRepoToken).upsertPlaygroundConfig({
    data: {
      teamId: resourceTeamId,
      tmbId: resourceTmbId,
      appId,
      showRunningStatus,
      showSkillReferences,
      showCite,
      showFullText,
      canDownloadSource,
      showWholeResponse
    }
  });

  return PlaygroundUpdateResponseSchema.parse(undefined);
}

export default NextAPI(handler);
