import type { ApiRequestProps } from '@fastgpt/next/type';
import { AppFolderTypeList, AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { OwnerPermissionVal } from '@fastgpt/global/support/permission/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { findAppAndAllChildren, deleteAppsImmediate } from '@fastgpt/service/core/app/controller';
import { addAppDeleteJob } from '@fastgpt/service/core/app/delete';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { revokeMcpOAuthForApp } from '@fastgpt/service/core/app/mcpOAuth/runtime';

/**
 * 删除单个应用或文件夹及其子树，同步停用即时任务，投递异步清理队列，并记录审计与埋点。
 * 返回被删除的非文件夹应用 ID 列表（用于 DeleteAppResponseSchema 与前端本地缓存清理）。
 */
export const deleteApp = async ({
  req,
  appId
}: {
  req: ApiRequestProps;
  appId: string;
}): Promise<string[]> => {
  const { teamId, tmbId, app } = await authApp({
    req,
    authToken: true,
    appId,
    per: OwnerPermissionVal
  });
  const deleteAppsList = await findAppAndAllChildren({ teamId, appId });
  const deleteIds = deleteAppsList.map((item) => item._id);

  await mongoSessionRun(async (session) => {
    await MongoApp.updateMany({ _id: deleteIds, teamId }, { deleteTime: new Date() }, { session });
    await deleteAppsImmediate({ teamId, appIds: deleteIds, session });
    await addAppDeleteJob({ teamId, appId });
  });

  // Commit local deletion first so a transaction rollback never leaves a usable app
  // whose remote OAuth credentials were already revoked.
  for (const item of deleteAppsList) {
    if (item.type !== AppTypeEnum.mcpToolSet) continue;
    await revokeMcpOAuthForApp(String(item._id)).catch(() => undefined);
  }

  addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.DELETE_APP,
    resources: [
      buildAppAuditResource(
        { _id: appId, name: app.name, avatar: app.avatar, type: app.type },
        { deleted: true }
      )
    ],
    params: {
      appName: app.name,
      appType: getI18nAppType(app.type)
    }
  });
  pushTrack.countAppNodes({ teamId, tmbId, appId });

  return deleteAppsList
    .filter((item) => !AppFolderTypeList.includes(item.type))
    .map((item) => String(item._id));
};
