import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import type { AuthOutLinkChatProps } from '@fastgpt/global/support/outLink/api';
import { type ShareChatAuthProps } from '@fastgpt/global/support/permission/chat';
import { authOutLinkValid } from './authLink';
import { AuthUserTypeEnum, ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { type ShareOutLinkSchemaType } from '@fastgpt/global/support/outLink/type';
import { authOutLinkInit, authOutLinkLimit } from '../../outLink/runtime/auth';
import { isProVersion } from '../../../common/system/constants';
import { authAppByTmbId } from '../app/auth';
import type { NodeHttpRequest } from '../../../types/http';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { parseHeaderCert } from '../auth/common';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';

/** 受保护外链按链接所属团队解析登录成员，并校验应用读取权限。 */
const authOutLinkAppAccess = async ({
  req,
  outLinkConfig
}: {
  req: NodeHttpRequest;
  outLinkConfig: Pick<ShareOutLinkSchemaType, 'allowAnonymous' | 'appId' | 'teamId'>;
}) => {
  if (outLinkConfig.allowAnonymous) return;

  const { userId, tmbId, isRoot } = await parseHeaderCert({ req, authToken: true });

  // A protected link belongs to one team. Resolve the authenticated user in that team
  // instead of trusting the caller-provided outLinkUid as the chat identity.
  if (isRoot) {
    await authAppByTmbId({
      tmbId,
      appId: String(outLinkConfig.appId),
      per: ReadPermissionVal,
      isRoot
    });
    return { tmbId, isRoot: true };
  }

  const memberTmbId = await injectRepo(TeamMemberRepoToken).findActiveIdByTeamAndUser({
    teamId: String(outLinkConfig.teamId),
    userId: String(userId)
  });
  if (!memberTmbId) throw AppErrEnum.unAuthApp;

  await authAppByTmbId({
    tmbId: memberTmbId,
    appId: outLinkConfig.appId,
    per: ReadPermissionVal,
    isRoot
  });

  return { tmbId: memberTmbId, isRoot: false };
};

function checkShareExpiry(config: ShareOutLinkSchemaType) {
  const expiresAt = config.limit?.expiredTime;
  if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) throw OutLinkErrEnum.linkUnInvalid;
}

/** 仅接收已原子消费的导出票内身份，避免把访客钩子令牌保存下来再提交。 */
export async function recheckExportShare(
  req: NodeHttpRequest,
  share: { shareId: string; uid: string }
) {
  const result = await authOutLinkValid({ shareId: share.shareId });
  checkShareExpiry(result.outLinkConfig);
  const access = await authOutLinkAppAccess({ req, outLinkConfig: result.outLinkConfig });
  if (access && access.tmbId !== share.uid) throw OutLinkErrEnum.unAuthUser;
  return { ...result, uid: share.uid };
}
/** 校验外链及应用访问资格，再通过发布配置中的身份钩子解析可信会话 UID。 */
export const authOutLink = async ({
  shareId,
  outLinkUid,
  req,
  checkExpiry = false
}: ShareChatAuthProps & { req: NodeHttpRequest; checkExpiry?: boolean }): Promise<{
  uid: string;
  appId: string;
  outLinkConfig: ShareOutLinkSchemaType;
}> => {
  if (!outLinkUid) {
    return Promise.reject(OutLinkErrEnum.linkUnInvalid);
  }
  const result = await authOutLinkValid({ shareId });
  if (checkExpiry) checkShareExpiry(result.outLinkConfig);
  const appAccess = await authOutLinkAppAccess({ req, outLinkConfig: result.outLinkConfig });

  const { uid } = await authOutLinkInit({
    outLinkUid,
    tokenUrl: result.outLinkConfig.limit?.hookUrl
  });

  return {
    ...result,
    uid: appAccess?.tmbId ?? uid
  };
};

/** 外链对话鉴权后延迟构造脱敏 question 的可信上下文（供 /shareAuth/start Hook 共用）。 */
type OutLinkChatQuestionContext = {
  appId: string;
  teamId: string;
  publishSource: { type: ChatSourceEnum.share; id: string };
  outLinkUid: string;
  hasVerifiedMember: boolean;
};

export type ResolveOutLinkChatQuestionFn = (ctx: OutLinkChatQuestionContext) => Promise<string>;

/** 校验外链聊天请求并返回后续聊天鉴权所需的发布配置。 */
export async function authOutLinkChatStart({
  shareId,
  outLinkUid,
  question,
  resolveQuestion,
  req
}: AuthOutLinkChatProps & {
  shareId: string;
  /** 可选：仅在过期/配额/QPM 校验通过且配置了 hookUrl 时，按可信外链上下文延迟构造脱敏 question。 */
  resolveQuestion?: ResolveOutLinkChatQuestionFn;
  req: NodeHttpRequest;
}) {
  // get outLink and app
  const { outLinkConfig, appId } = await authOutLinkValid({ shareId });
  const appAccess = await authOutLinkAppAccess({ req, outLinkConfig });
  const publishSource = { type: ChatSourceEnum.share, id: String(outLinkConfig._id) } as const;

  // 社区版保持历史行为；商业版校验改为本地执行，不再依赖 Pro HTTP 接口。
  const { uid } = isProVersion()
    ? await authOutLinkLimit({
        outLink: outLinkConfig,
        outLinkUid,
        question,
        ...(resolveQuestion
          ? {
              resolveQuestion: () =>
                resolveQuestion({
                  appId: String(appId),
                  teamId: String(outLinkConfig.teamId),
                  publishSource,
                  outLinkUid: appAccess?.tmbId ?? outLinkUid,
                  hasVerifiedMember: Boolean(appAccess?.tmbId)
                })
            }
          : {})
      })
    : { uid: outLinkUid };

  // 需登录链接下 appAccess.tmbId 是校验过的访客，运行身份（runningUserInfo）与存档
  // 归属都取访客；免登录链接 appAccess 为 undefined，回退发布者但显式标记未校验成员身份。
  return {
    publishSource,
    sourceName: outLinkConfig.name,
    teamId: outLinkConfig.teamId,
    tmbId: appAccess?.tmbId ?? outLinkConfig.tmbId,
    hasVerifiedMember: Boolean(appAccess?.tmbId),
    isRoot: Boolean(appAccess?.isRoot),
    authType: AuthUserTypeEnum.token,
    showCite: outLinkConfig.showCite,
    showRunningStatus: outLinkConfig.showRunningStatus,
    showSkillReferences: outLinkConfig.showSkillReferences,
    showFullText: outLinkConfig.showFullText,
    canDownloadSource: outLinkConfig.canDownloadSource,
    appId,
    uid: appAccess?.tmbId ?? uid
  };
}
