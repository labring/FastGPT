import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  McpAuthProxySchema,
  type McpAuthProxyType
} from '@fastgpt/global/openapi/support/mcpServer/api';
import { McpAuthProxyHeader, type McpKeyType } from '@fastgpt/global/support/mcp/type';

type HeaderValue = string | string[] | undefined;

/** 从 MCP transport 请求头中解析可选的身份代理参数。 */
export const getMcpAuthProxyFromHeaders = (
  headers: Record<string, HeaderValue>
): McpAuthProxyType | undefined => {
  const getHeader = (name: string) => {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
  };

  const username = getHeader(McpAuthProxyHeader.username);
  const tmbId = getHeader(McpAuthProxyHeader.tmbId);
  if (!username && !tmbId) return undefined;

  return McpAuthProxySchema.parse({ username, tmbId });
};

/**
 * 解析 MCP 工具调用最终应归属的团队成员。
 *
 * 未提供代理身份时使用发布者；提供代理身份时要求发布项已开启 authProxy，且目标成员
 * 仍在发布项所属团队。username 与 tmbId 同时存在时必须指向同一成员。
 */
export const resolveMcpEffectiveTmbId = async ({
  mcp,
  authProxy
}: {
  mcp: Pick<McpKeyType, 'teamId' | 'tmbId' | 'authProxy'>;
  authProxy?: McpAuthProxyType;
}) => {
  if (!authProxy) {
    return String(mcp.tmbId);
  }

  if (!mcp.authProxy) {
    return Promise.reject(ERROR_ENUM.unAuthorization);
  }

  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  const username = authProxy.username?.trim();
  const [memberIdByTmbId, memberIdByUsername] = await Promise.all([
    authProxy.tmbId
      ? teamMemberRepo.findActiveIdByIdAndTeam({
          id: String(authProxy.tmbId),
          teamId: String(mcp.teamId)
        })
      : null,
    username
      ? (async () => {
          const userId = await injectRepo(UserRepoToken).findIdByUsername({ username });
          if (!userId) return null;

          return teamMemberRepo.findActiveIdByTeamAndUser({
            teamId: String(mcp.teamId),
            userId
          });
        })()
      : null
  ]);

  if ((authProxy.tmbId && !memberIdByTmbId) || (username && !memberIdByUsername)) {
    return Promise.reject(ERROR_ENUM.unAuthorization);
  }

  if (memberIdByTmbId && memberIdByUsername && memberIdByTmbId !== memberIdByUsername) {
    return Promise.reject(ERROR_ENUM.unAuthorization);
  }

  const resolvedTmbId = memberIdByTmbId || memberIdByUsername;
  if (!resolvedTmbId) {
    return Promise.reject(ERROR_ENUM.unAuthorization);
  }

  return resolvedTmbId;
};
