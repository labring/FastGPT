import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { appRecordService } from '@fastgpt/service/core/app/record/service';
import type { GetRecentlyUsedAppsResponseType } from '@fastgpt/global/openapi/core/chat/api';

async function handler(
  req: ApiRequestProps<Record<string, never>, Record<string, never>>,
  _res: ApiResponseType
): Promise<GetRecentlyUsedAppsResponseType> {
  const { tmbId } = await authUserPer({
    req,
    authToken: true,
    authApiKey: true
  });

  const recentRecords = await appRecordService.findRecentByMember({
    tmbId,
    limit: 20
  });

  if (!recentRecords.length) return [];

  const apps = await injectRepo(AppRepoToken).listBasicInfoByIds({
    ids: recentRecords.map((record) => record.appId)
  });

  const appMap = new Map(apps.map((app) => [String(app._id), app]));

  return recentRecords
    .map((record) => appMap.get(String(record.appId)))
    .filter((app) => app !== null && app !== undefined)
    .map((app) => ({
      appId: String(app._id),
      name: app.name,
      avatar: app.avatar
    }));
}

export default NextAPI(handler);
