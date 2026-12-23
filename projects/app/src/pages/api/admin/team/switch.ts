import type { NextApiResponse } from 'next';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  AdminSwitchTeamBodySchema,
  AdminSwitchTeamResponseSchema,
  type AdminSwitchTeamBodyType,
  type AdminSwitchTeamResponseType
} from '@fastgpt/global/openapi/admin/team/api';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  AuditResourceTypeEnum,
  buildEntityAuditResource
} from '@fastgpt/global/support/user/audit/type';
import { getClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { setCookie } from '@fastgpt/service/support/permission/auth/common';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { getTeamSwitchSession, rekeyUserSession } from '@fastgpt/service/support/user/session';
import { withUserLock } from '@fastgpt/service/support/user/lock';
import { getPublicSessionCredentials } from '@fastgpt/service/support/user/session/http';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { ensureRootTeamMember } from '@fastgpt/service/support/user/team/controller';

/**
 * 系统超级管理员（root）切换到指定目标团队。
 *
 * 切换过程按需在目标团队创建或恢复 root 专属成员锚点，签发保持 `isRoot: true` 的新会话并清理当前旧会话，
 * 同时写入 `ADMIN_SWITCH_TEAM` 审计日志留痕。
 */
async function handler(
  req: ApiRequestProps<AdminSwitchTeamBodyType>,
  res: NextApiResponse
): Promise<AdminSwitchTeamResponseType> {
  if (req.method !== 'PUT') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  // 1. 严格校验系统超级管理员（root）身份与目标团队入参。
  const { body } = parseApiInput({
    req,
    bodySchema: AdminSwitchTeamBodySchema
  });
  const { userId, teamId: sourceTeamId, sessionId } = await authSystemAdmin({ req });

  // 2. 先在用户锁内复核会话，再创建或恢复目标团队成员、写入偏好并换签。
  if (!sessionId) throw new Error(ERROR_ENUM.unAuthorization);
  const { team, targetTeamId, targetTmbId, credentials } = await withUserLock(userId, async () => {
    const data = await getTeamSwitchSession({ userId, sessionId });
    const { team, tmb } = await ensureRootTeamMember({
      targetTeamId: body.teamId,
      rootUserId: userId
    });
    const targetTeamId = String(team._id);
    const targetTmbId = String(tmb._id);
    await injectRepo(UserRepoToken).updateProfileById({
      id: userId,
      data: { lastLoginTmbId: tmb._id }
    });
    const credentials = await rekeyUserSession({
      sessionId,
      data,
      teamId: targetTeamId,
      tmbId: targetTmbId
    });
    return { team, targetTeamId, targetTmbId, credentials };
  });
  setCookie({ res, credentials, req });

  const ip = getClientIpFromRequest(req);
  // 3. 异步记录跨团队切换审计日志（附源团队名称与目标团队资源快照，补充查询失败不阻塞主流程）。
  const targetTeamResource = buildEntityAuditResource({
    type: AuditResourceTypeEnum.team,
    id: targetTeamId,
    name: team.name,
    avatar: team.avatar
  });
  void injectRepo(TeamRepoToken)
    .findNameById({ id: sourceTeamId })
    .catch(() => null)
    .then((sourceTeam) =>
      addAuditLog({
        tmbId: targetTmbId,
        teamId: targetTeamId,
        event: AdminAuditEventEnum.ADMIN_SWITCH_TEAM,
        ...(targetTeamResource ? { resources: [targetTeamResource] } : {}),
        params: {
          name: 'root',
          sourceTeamId,
          ...(sourceTeam?.name ? { sourceTeamName: sourceTeam.name } : {}),
          targetTeamId,
          targetTeamName: team.name,
          ip
        }
      })
    )
    .catch(() => {});

  return AdminSwitchTeamResponseSchema.parse({
    ...getPublicSessionCredentials(credentials, req),
    teamId: targetTeamId,
    tmbId: targetTmbId
  });
}

export default NextAPI(handler);
