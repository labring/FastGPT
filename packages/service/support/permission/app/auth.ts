/* Auth app permission */
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { type AppWithPermissionType } from '@fastgpt/global/core/app/type';
import {
  AuthUserTypeEnum,
  PerResourceTypeEnum,
  ReadPermissionVal,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { getTmbInfoByTmbId } from '../../user/team/controller';
import { getTmbPermission } from '../controller';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
import { type PermissionValueType } from '@fastgpt/global/support/permission/type';
import { AppFolderTypeList, AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { type ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { type AuthModeType, type AuthResponseType } from '../type';
import {
  AppReadChatLogPerVal,
  AppReadChatLogRoleVal
} from '@fastgpt/global/support/permission/app/constant';
import { parseHeaderCert } from '../auth/common';
import { sumPer } from '@fastgpt/global/support/permission/utils';
import {
  shouldInheritResourcePermission,
  toInheritedPermissionValue
} from '../resourcePermissionPolicy';
import { checkIsAgentUser } from '../../user/systemUser';
import type { TeamTmbItemType } from '@fastgpt/global/support/user/team/type';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { getAppByApiKey } from '../../openapi/auth';

export const authWorkflowToolByTmbId = async ({
  tmbId,
  appId,
  per
}: {
  tmbId: string;
  appId: string;
  per: PermissionValueType;
}) => {
  const { app } = await authAppByTmbId({
    appId,
    tmbId,
    per
  });
  return app;
};

/**
 * 校验成员的应用权限并返回实际有效权限，供下游会话等资源继续鉴权。
 * hidden 应用允许同团队成员读取，但仅团队管理员拥有日志权限；返回权限不随本次请求权限变化。
 */
export const authAppByTmbId = async ({
  tmbId,
  appId,
  per,
  isRoot,
  tmbInfo,
  allowPendingLeave = true
}: {
  tmbId: string;
  appId: string;
  per: PermissionValueType;
  isRoot?: boolean;
  tmbInfo?: Pick<TeamTmbItemType, 'teamId' | 'permission'>;
  allowPendingLeave?: boolean;
}): Promise<{
  app: AppWithPermissionType;
}> => {
  const { teamId, permission: tmbPer } =
    tmbInfo ?? (await getTmbInfoByTmbId({ tmbId, allowPendingLeave }));

  const app = await (async () => {
    const app = await injectRepo(AppRepoToken).findActiveById({ id: appId });

    if (!app) {
      return Promise.reject(AppErrEnum.unExist);
    }

    const isAgentApp = checkIsAgentUser(app.tmbId);

    // 页面 root 访问 Agent 用户创建的应用时继续走 ACL，避免 root 绕过应用级授权。
    if (isRoot && !isAgentApp) {
      return {
        ...app,
        permission: new AppPermission({ isOwner: true })
      };
    }

    if (String(app.teamId) !== teamId) {
      return Promise.reject(AppErrEnum.unAuthApp);
    }

    if (app.type === AppTypeEnum.hidden) {
      if (per === AppReadChatLogPerVal) {
        if (!tmbPer.hasManagePer) {
          return Promise.reject(AppErrEnum.unAuthApp);
        }
      } else if (per !== ReadPermissionVal) {
        return Promise.reject(AppErrEnum.unAuthApp);
      }

      return {
        ...app,
        permission: new AppPermission({
          isOwner: false,
          // Read 调用也会消费日志权限位，不能向普通成员附带授予日志权限。
          role: tmbPer.hasManagePer ? sumPer(ReadRoleVal, AppReadChatLogRoleVal) : ReadRoleVal
        })
      };
    }

    // 防止团队 owner 访问（app owner 肯定是 agentUser 的）
    const isOwner = String(app.tmbId) === String(tmbId) || (tmbPer.isOwner && !isAgentApp);

    const isGetParentClb =
      shouldInheritResourcePermission(app.inheritPermission) &&
      !AppFolderTypeList.includes(app.type) &&
      !!app.parentId;
    const [folderPer = 0, myPer = 0] = await Promise.all([
      isGetParentClb
        ? getTmbPermission({
            teamId,
            tmbId,
            resourceId: app.parentId!,
            resourceType: PerResourceTypeEnum.app
          })
        : 0,
      getTmbPermission({
        teamId,
        tmbId,
        resourceId: appId,
        resourceType: PerResourceTypeEnum.app
      })
    ]);

    // 父级 owner 在子级只能是 manage；物化快照已含父级贡献，这里只兜底历史缺失快照。
    const Per = new AppPermission({
      role: sumPer(toInheritedPermissionValue(folderPer), myPer),
      isOwner
    });

    if (app.favourite || app.quick) {
      Per.addRole(ReadRoleVal);
    }

    if (!Per.checkPer(per)) {
      return Promise.reject(AppErrEnum.unAuthApp);
    }

    return {
      ...app,
      permission: Per
    };
  })();

  return { app };
};

/**
 * 校验凭证及应用访问权限，返回应用详情和规范化的字符串 appId。
 * appId 始终取已鉴权应用的实际 ID；应用 Key 使用绑定应用，不回传请求中的目标或凭证解析值。
 */
export const authApp = async ({
  appId,
  per,
  ...props
}: AuthModeType & {
  appId?: ParentIdType;
  per: PermissionValueType;
}): Promise<
  AuthResponseType<AppPermission> & {
    app: AppWithPermissionType;
    appId: string;
  }
> => {
  const result = await parseHeaderCert(props);
  const { tmbId } = result;

  const app = await (async () => {
    if (result.apiKeyType === ApiKeyTypeEnum.app) {
      const app = await getAppByApiKey(result);
      // 应用 Key 仅授予绑定应用的基础读与对话日志权限，绝不放行写/管理/所有者权限，且不伪装归属成员为 owner。
      const permission = new AppPermission({
        role: sumPer(ReadRoleVal, AppReadChatLogRoleVal)
      });
      if (!permission.checkPer(per)) {
        return Promise.reject(AppErrEnum.unAuthApp);
      }
      return { ...app, permission };
    }
    if (!appId) throw AppErrEnum.unExist;
    return (
      await authAppByTmbId({
        tmbId,
        appId,
        per,
        isRoot: result.isRoot,
        allowPendingLeave: result.authType === AuthUserTypeEnum.apikey
      })
    ).app;
  })();

  return {
    ...result,
    permission: app.permission,
    app,
    appId: String(app._id)
  };
};
