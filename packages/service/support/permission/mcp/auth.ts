import { type PermissionValueType } from '@fastgpt/global/support/permission/type';
import { type AuthModeType, type AuthResponseType } from '../type';
import { type McpKeyType } from '@fastgpt/global/support/mcp/type';
import { authUserPer } from '../user/auth';
import { injectRepo } from '@fastgpt/dal/db/container';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';

export const authMcp = async ({
  mcpId,
  per,
  ...props
}: AuthModeType & {
  mcpId: string;
  per: PermissionValueType;
}): Promise<
  AuthResponseType & {
    mcp: McpKeyType;
  }
> => {
  const { userId, teamId, tmbId, permission, isRoot } = await authUserPer(props);

  const mcp = await injectRepo(McpKeyRepoToken).findById({ id: mcpId });

  if (!mcp) {
    return Promise.reject(CommonErrEnum.invalidResource);
  }

  if (teamId !== String(mcp.teamId)) {
    return Promise.reject(TeamErrEnum.unPermission);
  }

  // MCP 发布项默认只归创建成员管理；系统 root 代管该团队时允许统一维护。
  if (!isRoot && tmbId !== String(mcp.tmbId)) {
    return Promise.reject(TeamErrEnum.unPermission);
  }

  return {
    mcp,
    userId,
    teamId,
    tmbId,
    isRoot,
    permission
  };
};
