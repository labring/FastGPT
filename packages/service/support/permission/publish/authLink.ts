import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import type { OutLinkDTO } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { type AppWithPermissionType } from '@fastgpt/global/core/app/type';
import {
  type OutlinkAppType,
  type OutLinkSchemaType,
  type ShareOutLinkSchemaType
} from '@fastgpt/global/support/outLink/type';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { AuthUserTypeEnum, ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import { authAppByTmbId } from '../app/auth';
import { type AuthModeType, type AuthResponseType } from '../type';
import { parseHeaderCert } from '../auth/common';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import type { z } from 'zod';
import { getLogger, LogCategories } from '../../../common/logger';

const logger = getLogger(LogCategories.MODULE.OUTLINK);
import { assertCancellation } from '../../user/account/cancellation/guard';
import { getUserIdByTmbId } from '../../user/team/utils';
import { normalizeShareOutLinkAllowAnonymous } from '../../outLink/compatibility';

/* crud outlink permission */
export async function authOutLinkCrud({
  outLinkId,
  per = ManagePermissionVal,
  ...props
}: AuthModeType & {
  outLinkId: string;
}): Promise<
  AuthResponseType & {
    app: AppWithPermissionType;
    outLink: Omit<OutLinkDTO, 'type'> & { type: PublishChannelEnum };
  }
> {
  const result = await parseHeaderCert(props);
  const { tmbId, teamId } = result;

  const { app, outLink } = await (async () => {
    const outLink = await injectRepo(OutLinkRepoToken).findByIdInTeam({
      id: outLinkId,
      teamId
    });
    if (!outLink) {
      return Promise.reject(OutLinkErrEnum.unExist);
    }

    if (normalizeEntityId(outLink.teamId) !== normalizeEntityId(teamId)) {
      return Promise.reject(OutLinkErrEnum.unAuthLink);
    }

    // 鉴权边界对未知历史渠道类型 fail-closed，收窄为已注册 PublishChannelEnum 后再交给上层业务处理。
    if (outLink.type === UNKNOWN_ENUM_VALUE) {
      return Promise.reject(OutLinkErrEnum.linkUnInvalid);
    }

    const { app } = await authAppByTmbId({
      tmbId,
      appId: outLink.appId,
      per,
      isRoot: result.isRoot,
      allowPendingLeave: result.authType === AuthUserTypeEnum.apikey
    });

    return {
      outLink: {
        ...outLink,
        type: outLink.type
      },
      app
    };
  })();

  return {
    ...result,
    permission: app.permission,
    app,
    outLink
  };
}

/* outLink exist and it app exist */
export async function authOutLinkValid({ shareId }: { shareId?: string }): Promise<{
  appId: string;
  outLinkConfig: ShareOutLinkSchemaType;
}> {
  if (!shareId) {
    return Promise.reject(OutLinkErrEnum.linkUnInvalid);
  }
  const storedOutLinkConfig = await injectRepo(OutLinkRepoToken).findByShareIdAndType({
    shareId,
    type: PublishChannelEnum.share
  });

  if (!storedOutLinkConfig || storedOutLinkConfig.type !== PublishChannelEnum.share) {
    return Promise.reject(OutLinkErrEnum.linkUnInvalid);
  }
  const normalizedOutLink = normalizeShareOutLinkAllowAnonymous(storedOutLinkConfig);
  const outLinkConfig: ShareOutLinkSchemaType = {
    ...normalizedOutLink,
    type: PublishChannelEnum.share,
    app: undefined
  };

  // 分享链接没有用户 Session，使用发布链接绑定的 tmb/team 校验账号可用性
  await assertCancellation({
    teamId: String(outLinkConfig.teamId),
    userId: await getUserIdByTmbId(String(outLinkConfig.tmbId))
  });

  return {
    appId: outLinkConfig.appId,
    outLinkConfig: outLinkConfig
  };
}

/**
 * Loads provider config by channel and validates the stored app payload instead of trusting the
 * TypeScript generic.
 */
export async function loadOutlinkProviderConfig<T extends OutlinkAppType>({
  shareId,
  channel,
  appSchema
}: {
  shareId?: string;
  channel: PublishChannelEnum;
  appSchema: z.ZodType<T>;
}): Promise<OutLinkSchemaType<T>> {
  if (!shareId) return Promise.reject(OutLinkErrEnum.linkUnInvalid);

  const outLinkConfig = await injectRepo(OutLinkRepoToken).findByShareIdAndType({
    shareId,
    type: channel
  });
  if (
    !outLinkConfig ||
    outLinkConfig.type === UNKNOWN_ENUM_VALUE ||
    outLinkConfig.type !== channel
  ) {
    return Promise.reject(OutLinkErrEnum.linkUnInvalid);
  }

  const appResult = appSchema.safeParse(outLinkConfig.app);
  if (!appResult.success) {
    logger.warn('Invalid outlink provider config', {
      outLinkId: String(outLinkConfig._id),
      channel,
      issues: appResult.error.issues.map(({ code, path }) => ({ code, path }))
    });
    return Promise.reject(OutLinkErrEnum.linkUnInvalid);
  }

  return {
    ...outLinkConfig,
    type: outLinkConfig.type,
    app: appResult.data
  };
}
