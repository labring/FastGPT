import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { withTeamLock } from '@fastgpt/service/support/user/lock';
import {
  assertActiveMemberInTx,
  resolveMemberWriteCheckModeFromAuthType,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  McpCreateBodySchema,
  McpCreateResponseSchema,
  type McpCreateResponseType
} from '@fastgpt/global/openapi/support/mcpServer/api';

async function handler(req: ApiRequestProps): Promise<McpCreateResponseType> {
  const { teamId, tmbId: certTmbId } = await parseHeaderCert({
    req,
    authToken: true,
    authApiKey: true
  });
  const { name, apps, authProxy } = parseApiInput({ req, bodySchema: McpCreateBodySchema }).body;

  // 锁顺序严格固定为：成员写屏障 → 团队锁；在锁内复核成员活跃态、权限与额度并落库，防止并发离职后残留旧 MCP 凭证。
  return withMemberResourceWriteBarrier({
    teamId,
    tmbId: certTmbId,
    fn: (barrier) =>
      withTeamLock(teamId, async () => {
        const {
          teamId: lockedTeamId,
          tmbId,
          authType,
          permission
        } = await authUserPer({
          req,
          authToken: true,
          authApiKey: true
        });

        if (String(lockedTeamId) !== String(teamId) || String(tmbId) !== String(certTmbId)) {
          return Promise.reject(ERROR_ENUM.unAuthorization);
        }

        if (!permission.hasApikeyCreatePer) {
          return Promise.reject(TeamErrEnum.unPermission);
        }

        if (authProxy && !permission.isOwner) {
          return Promise.reject(TeamErrEnum.unPermission);
        }

        const mcpKeyRepo = injectRepo(McpKeyRepoToken);

        // Count mcp length
        const totalMcp = await mcpKeyRepo.countByMember({ teamId: lockedTeamId, tmbId });
        if (totalMcp >= 100) {
          return Promise.reject('暂时只支持100个MCP服务');
        }

        // 对 apps 中的 id 进行去重，确保每个应用只出现一次
        const uniqueAppIds = new Set<string>();
        const uniqueApps = apps.filter((app) => {
          if (uniqueAppIds.has(app.appId)) {
            return false;
          }
          uniqueAppIds.add(app.appId);
          return true;
        });

        // Check app read permission
        await Promise.all(
          uniqueApps.map((app) =>
            authAppByTmbId({
              tmbId,
              appId: app.appId,
              per: ReadPermissionVal
            })
          )
        );

        await assertActiveMemberInTx({
          teamId: lockedTeamId,
          tmbId,
          mode: resolveMemberWriteCheckModeFromAuthType(authType)
        });
        await barrier.verifyValid();

        await mcpKeyRepo.create({
          data: {
            teamId: lockedTeamId,
            tmbId,
            name,
            authProxy,
            apps: uniqueApps
          }
        });

        return McpCreateResponseSchema.parse(undefined);
      })
  });
}

export default NextAPI(handler);
