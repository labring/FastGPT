import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { NextAPI } from '@/service/middleware/entry';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { updateParentFoldersUpdateTime } from '@fastgpt/service/core/app/controller';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  UpdateAppBodySchema,
  UpdateAppQuerySchema,
  type UpdateAppBodyType,
  type UpdateAppQueryType
} from '@fastgpt/global/openapi/core/app/common/api';
import { moveApp } from '@/service/core/app/move';

/**
 * 更新应用接口
 * 1. 若包含 parentId，则复用 moveApp 服务完成鉴权、层级检查、权限继承与移动操作；
 * 2. 若包含基础信息（名称、类型、头像、介绍等），则校验写权限并更新。
 */
async function handler(req: ApiRequestProps<UpdateAppBodyType, UpdateAppQueryType>): Promise<void> {
  const {
    query: { appId },
    body: { parentId, name, avatar, type, intro }
  } = parseApiInput({
    req,
    querySchema: UpdateAppQuerySchema,
    bodySchema: UpdateAppBodySchema
  });

  if (!appId) {
    return Promise.reject(CommonErrEnum.missingParams);
  }

  // 1. 移动分支：直接调用 moveApp 统一服务
  if (parentId !== undefined) {
    await moveApp({ req, appId, parentId });
  }

  const hasOtherFields =
    name !== undefined || type !== undefined || avatar !== undefined || intro !== undefined;

  // 纯移动操作，无需执行后续属性更新
  if (!hasOtherFields) {
    return;
  }

  // 2. 基础属性更新
  const { app, permission, teamId, tmbId } = await authApp({
    req,
    authToken: true,
    appId,
    per: ReadPermissionVal
  });

  if (!app) {
    return Promise.reject(AppErrEnum.unExist);
  }

  if (!permission.hasWritePer) {
    return Promise.reject(AppErrEnum.unAuthApp);
  }

  // 持久化与 TTL 共用同一更新判断：avatar 为 null / 空串 / undefined 时均保留原头像，不修改引用也不触发回收。
  const nextAvatar = avatar || undefined;

  await runInTransaction(
    async (tx) => {
      const session = bridgeDbSessionToClientSession(tx, 'main');
      const appRepo = injectRepo(AppRepoToken);
      const previousApp = await appRepo.updateMetadataAndReturnPreviousAvatar({
        id: appId,
        data: {
          ...(name && { name }),
          ...(type && { type }),
          ...(nextAvatar && { avatar: nextAvatar }),
          ...(intro !== undefined && intro !== null && { intro }),
          updateTime: new Date()
        },
        tx
      });

      if (!previousApp) {
        return Promise.reject(AppErrEnum.unExist);
      }

      if (app.type === AppTypeEnum.mcpToolSet && nextAvatar) {
        await appRepo.updateAvatarByParent({
          teamId: String(app.teamId),
          parentId: appId,
          avatar: nextAvatar,
          tx
        });
      }

      if (nextAvatar) {
        await getS3AvatarSource().refreshAvatar(nextAvatar, previousApp.previousAvatar, session);
      }
    },
    { dialect: 'mongo' }
  );

  updateParentFoldersUpdateTime({
    parentId: app.parentId
  });

  logAppUpdate({
    tmbId,
    teamId,
    app,
    name,
    avatar: avatar ?? undefined,
    type,
    intro: intro ?? undefined
  });
}

export default NextAPI(handler);

const logAppUpdate = ({
  tmbId,
  teamId,
  app,
  name,
  avatar,
  type,
  intro
}: {
  tmbId: string;
  teamId: string;
  app: any;
  name?: string;
  avatar?: string;
  type?: AppTypeEnum;
  intro?: string;
}) => {
  const getUpdateItems = () => {
    const names: string[] = [];
    const values: string[] = [];

    if (name && name !== app.name) {
      names.push(i18nT('common:name'));
      values.push(name);
    }

    if (intro !== undefined && intro !== (app.intro ?? '')) {
      names.push(i18nT('common:Intro'));
      values.push(intro);
    }

    if (avatar && avatar !== (app.avatar ?? '')) {
      names.push(i18nT('account_team:dataset_config_item_avatar'));
      values.push('');
    }

    return {
      names,
      values
    };
  };

  const { names: newItemNames, values: newItemValues } = getUpdateItems();

  addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.UPDATE_APP_INFO,
    resources: [
      buildAppAuditResource({
        _id: app._id,
        name: name ?? app.name,
        avatar: avatar ?? app.avatar,
        type: type ?? app.type
      })
    ],
    params: {
      appName: app.name,
      newItemNames: newItemNames,
      newItemValues: newItemValues,
      appType: getI18nAppType(app.type)
    }
  });
};
