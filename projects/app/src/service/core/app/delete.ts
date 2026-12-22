import type { ApiRequestProps } from '@fastgpt/next/type';
import { AppFolderTypeList } from '@fastgpt/global/core/app/constants';
import { OwnerPermissionVal } from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppRecordRepoToken } from '@fastgpt/dal/db/repos/appRecord/repo';
import { ChatFavouriteAppRepoToken } from '@fastgpt/dal/db/repos/chatFavouriteApp/repo';
import { ChatSettingRepoToken } from '@fastgpt/dal/db/repos/chatSetting/repo';
import { EvaluationRepoToken } from '@fastgpt/dal/db/repos/evaluation/repo';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { findAppAndAllChildren, deleteAppsImmediate } from '@fastgpt/service/core/app/controller';
import { addAppDeleteJob } from '@fastgpt/service/core/app/delete';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';

/**
 * 应用软删除与即时引用清理事务参与的仓储集合（含 `deleteAppsImmediate` / `cleanupAppDirectRefs` 访问的全部仓储）。
 */
const DELETE_APP_TX_REPOS = [
  AppRepoToken,
  SystemPluginToolRepoToken,
  AppRecordRepoToken,
  OpenApiRepoToken,
  OutLinkRepoToken,
  ChatFavouriteAppRepoToken,
  ChatSettingRepoToken,
  McpKeyRepoToken,
  EvaluationRepoToken
] as const;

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
  const deleteAppsList = await findAppAndAllChildren({
    teamId,
    appId,
    fields: '_id type avatar'
  });
  const deleteIds = deleteAppsList.map((item) => item._id);

  await runInTransaction(
    async (tx) => {
      // 先执行写前限额预检与即时引用清理，确保超限时在任何写入（含 deleteTime 标记）前拒绝；两者同事务提交，原子性不变。
      await deleteAppsImmediate({ teamId, appIds: deleteIds, tx });
      await injectRepo(AppRepoToken).markDeleted({
        teamId: String(teamId),
        appIds: deleteIds.map(String),
        deleteTime: new Date(),
        tx
      });
      // 事务回滚不投递。提交后的队列故障由统一补建按 deleteTime 恢复。
      tx.afterCommit(async () => {
        await addAppDeleteJob({ teamId, appId });
      });
    },
    { repos: DELETE_APP_TX_REPOS, timeoutScope: 'commit' }
  );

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
    .filter((item) => !AppFolderTypeList.some((folderType) => folderType === item.type))
    .map((item) => String(item._id));
};
