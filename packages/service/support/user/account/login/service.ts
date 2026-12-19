import { getSystemInstanceConfig } from '../../../../common/system/systemInstanceConfig/runtime';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { LangEnum } from '@fastgpt/global/common/i18n/type';
import type { FastGPTSemType } from '@fastgpt/global/support/marketing/type';
import { isUserStatusAllowedForAuth } from '@fastgpt/global/support/user/utils';
import { getUserDetail } from '../../controller';
import { createUserLoginTeam } from '../../team/controller';
import { assertUserCanLogin } from '../cancellation/guard';
import { injectRepo } from '@fastgpt/dal/db/container';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { PasswordVerificationUser } from '../verification/password/type';
import { reportCRMVisitorIdentity, resolveCRMVisitorId } from '../../../marketing/attribution';
import { createUserSession } from '../../session';
import { setCookie } from '../../../permission/auth/common';
import { getClientIpFromRequest } from '../../../../common/security/clientIp';
import { pushTrack } from '../../../../common/middle/tracks/utils';
import { addAuditLog } from '../../audit/util';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import type { NodeHttpRequest, NodeHttpResponse } from '../../../../types/http';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import { getPublicSessionCredentials } from '../../session/http';
import { parseSessionDeviceInfo } from '../../session/device';
import { isWecomExternalAccount } from '../password/service';

/**
 * 密码登录与登录二次验证回调共同触及的仓储 Token 清单。
 * 由登录编排入口统一传给验证码消费事务，确保混合模式下在开启事务与进入回调前 fail-closed。
 */
export const PASSWORD_LOGIN_TX_REPOS = [
  UserRepoToken,
  UserAccountRepoToken,
  TeamRepoToken,
  TeamMemberRepoToken,
  MemberGroupRepoToken,
  GroupMemberRepoToken,
  OrgRepoToken,
  OrgMemberRepoToken,
  ResourcePermissionRepoToken,
  TeamSubscriptionRepoToken
] as const;

/**
 * 登录流程内部传递的用户文档类型。
 * 密码比对只发生在 passwordVerificationService 内部（由 Mongo 查询直接匹配散列），
 * 登录策略校验、团队加载和 Session 创建都不需要密码，因此显式排除 password，
 * 避免调用方误以为这里能读到密码散列。
 */
export type PasswordLoginUser = Omit<PasswordVerificationUser, 'password'>;

/**
 * 完整密码登录事务（含 `assertPasswordLoginUser`、`getUserDetail`、`createUserLoginTeam`、`getTmbPermission` 与用户回写）
 * 实际通过 `tx` 访问的全部仓储；供 `loginByPassword` 与二次验证 `verify` 共享声明，确保混合模式在回调前 fail-closed。
 */
export const COMPLETE_PASSWORD_LOGIN_TX_REPOS = [
  UserRepoToken,
  UserAccountRepoToken,
  TeamRepoToken,
  TeamMemberRepoToken,
  MemberGroupRepoToken,
  GroupMemberRepoToken,
  OrgRepoToken,
  OrgMemberRepoToken,
  ResourcePermissionRepoToken,
  TeamSubscriptionRepoToken
] as const;

/**
 * 校验密码登录用户是否可以继续进入普通登录或二次验证阶段。
 * 该检查必须发生在创建登录 Challenge 之前，避免禁用账号获得可继续使用的 Challenge。
 */
export const assertPasswordLoginUser = async ({
  user,
  tx
}: {
  user: PasswordLoginUser;
  tx?: DbSession;
}) => {
  if (!isUserStatusAllowedForAuth(user.status)) {
    return Promise.reject('Invalid account!');
  }

  // 复用统一的 SaaS 企业微信判定（绑定表优先，避免把自建 wecom- SSO 用户误判为 SaaS 企微；未迁移存量回退 wecom- 前缀）。
  const bindings = await injectRepo(UserAccountRepoToken).listByUserId({
    userId: String(user._id),
    tx
  });
  if (isWecomExternalAccount({ username: user.username, bindings })) {
    return Promise.reject(new UserError('Wecom user can not login with password'));
  }

  await assertUserCanLogin(String(user._id));
};

/**
 * 根据登录 Challenge 中的用户 ID 加载用户，并把不存在的用户按失效验证材料处理。
 * 用户名不会从浏览器请求恢复，调用方必须使用 Challenge 内保存的用户名继续登录。
 *
 * 二次验证通过时密码早已校验完毕，这里不再 select('+password')，
 * 避免把密码散列无谓地载入内存。
 */
export const getPasswordLoginUser = async ({
  userId,
  tx
}: {
  userId: string;
  tx: DbSession;
}): Promise<PasswordLoginUser> => {
  const user = await injectRepo(UserRepoToken).findLoginById({
    id: userId,
    tx
  });
  if (!user) {
    throw new UserError(UserErrEnum.invalidVerificationCode);
  }
  return user;
};

/**
 * 在登录事务中加载用户团队、更新登录偏好和 CRM 访客归属。
 * 不创建 Session 或 Cookie，调用方可在 Challenge 验证成功后复用该事务逻辑。
 */
export const completePasswordLogin = async ({
  user,
  username,
  language,
  fastgpt_sem,
  tx
}: {
  user: PasswordLoginUser;
  username: string;
  language: `${LangEnum}`;
  fastgpt_sem?: FastGPTSemType;
  tx: DbSession;
}) => {
  await assertPasswordLoginUser({ user, tx });

  const userDetail = await getUserDetail({
    tmbId: user.lastLoginTmbId,
    userId: user._id,
    isRoot: username === 'root',
    tx,
    createTeamIfUnavailable:
      username !== 'root' && getSystemInstanceConfig().proEnv.teamMode === 'multi'
        ? ({ userId, tx: fallbackTx }) =>
            createUserLoginTeam({
              userId,
              username: user.username,
              tx: fallbackTx ?? tx
            })
        : undefined
  });

  const visitorIdentity = resolveCRMVisitorId({
    storedFastgptSem: user.fastgpt_sem,
    incomingVisitorId: fastgpt_sem?.visitor_id
  });
  await injectRepo(UserRepoToken).updateProfileById({
    id: user._id,
    data: {
      lastLoginTmbId: userDetail.team.tmbId,
      language,
      ...(visitorIdentity.shouldPersist ? { fastgpt_sem: visitorIdentity.fastgptSem } : {})
    },
    tx
  });

  const updatedUser: PasswordLoginUser = {
    ...user,
    lastLoginTmbId: userDetail.team.tmbId,
    language,
    ...(visitorIdentity.shouldPersist ? { fastgpt_sem: visitorIdentity.fastgptSem } : {})
  };

  return { user: updatedUser, userDetail, visitorIdentity };
};

/**
 * 在登录事务提交后创建 Session、写入 Cookie 并执行登录相关外部副作用。
 * 外部副作用不参与 Challenge 或验证码材料事务，避免事务重试造成重复上报。
 */
export const finishPasswordLogin = async ({
  user,
  userDetail,
  visitorIdentity,
  username,
  req,
  res
}: {
  user: PasswordLoginUser;
  userDetail: Awaited<ReturnType<typeof getUserDetail>>;
  visitorIdentity: ReturnType<typeof resolveCRMVisitorId>;
  username: string;
  req: NodeHttpRequest;
  res: NodeHttpResponse;
}) => {
  const clientIp = getClientIpFromRequest(req);
  const token = await createUserSession({
    userId: user._id,
    teamId: userDetail.team.teamId,
    tmbId: userDetail.team.tmbId,
    isRoot: username === 'root',
    ip: clientIp,
    device: parseSessionDeviceInfo(req)
  });

  setCookie({ res, credentials: token, req });

  void reportCRMVisitorIdentity({
    visitorId: visitorIdentity.visitorId,
    userId: String(user._id),
    username: user.username,
    contact: user.contact ?? undefined
  });

  pushTrack.login({
    type: 'password',
    uid: String(user._id)
  });
  void addAuditLog({
    tmbId: userDetail.team.tmbId,
    teamId: userDetail.team.teamId,
    event: AuditEventEnum.LOGIN,
    ...(clientIp ? { params: { ip: clientIp } } : {})
  });

  return {
    user: userDetail,
    ...getPublicSessionCredentials(token, req)
  };
};
