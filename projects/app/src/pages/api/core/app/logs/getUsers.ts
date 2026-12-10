import { injectRepo } from '@fastgpt/dal/db/container';
import { AppChatLogRepoToken } from '@fastgpt/dal/db/repos/appChatLog/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { NextAPI } from '@/service/middleware/entry';
import { getTeamMemberMap } from '@fastgpt/service/support/user/team/utils';
import { MongoUser } from '@fastgpt/service/support/user/schema';
import { AppReadChatLogPerVal } from '@fastgpt/global/support/permission/app/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import {
  GetLogUsersBodySchema,
  GetLogUsersResponseSchema,
  type LogUserType,
  type GetLogUsersResponse
} from '@fastgpt/global/openapi/core/app/log/api';
import { DEFAULT_USER_AVATAR } from '@fastgpt/global/common/system/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';

/**
 * 从应用聚合日志中按用户统计会话数；用户名搜索先转换为团队成员 ID，再执行聚合和分页。
 */
async function handler(req: ApiRequestProps): Promise<GetLogUsersResponse> {
  const { body } = parseApiInput({
    req,
    bodySchema: GetLogUsersBodySchema
  });
  const { appId: requestedAppId, dateStart, dateEnd, searchKey, sources } = body;
  const { pageSize: resolvedPageSize, offset: resolvedOffset } = normalizePagination(body);

  const { teamId, appId } = await authApp({
    req,
    authToken: true,
    authApiKey: true,
    authAppApiKey: true,
    appId: requestedAppId,
    per: AppReadChatLogPerVal
  });

  const normalizedTeamId = String(teamId);
  const trimmedSearchKey = searchKey?.trim();
  const searchPattern = trimmedSearchKey
    ? new RegExp(replaceRegChars(trimmedSearchKey), 'i')
    : undefined;

  // 成员名可能是待补齐占位值；用户名和联系方式保存在 users，需要先限定当前团队成员，再解析回 tmbId，避免扫描全局 users 集合。
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  const matchedTeamMemberIds =
    searchPattern && trimmedSearchKey
      ? await (async () => {
          const teamUserIds = await teamMemberRepo.listUserIdsByTeam({ teamId: normalizedTeamId });
          const matchedUsers = teamUserIds.length
            ? await MongoUser.find(
                {
                  _id: { $in: teamUserIds },
                  $or: [{ username: searchPattern }, { contact: searchPattern }]
                },
                '_id'
              ).lean()
            : [];
          return teamMemberRepo.listIdsByTeamAndNameOrUsers({
            teamId: normalizedTeamId,
            searchKey: trimmedSearchKey,
            userIds: matchedUsers.map((user) => String(user._id))
          });
        })()
      : [];
  const { list: userGroups, total } = await injectRepo(AppChatLogRepoToken).aggregateUsers({
    teamId: normalizedTeamId,
    appId: String(appId),
    dateStart: new Date(dateStart),
    dateEnd: new Date(dateEnd),
    sources,
    userIdSearch: trimmedSearchKey || undefined,
    ...(searchPattern ? { matchedUserIds: matchedTeamMemberIds } : {}),
    offset: resolvedOffset,
    limit: resolvedPageSize,
    useReadReplica: true
  });

  const userIds = userGroups.map((item) => item.userId);
  const teamMembers = await getTeamMemberMap({
    teamId: normalizedTeamId,
    memberIds: userIds,
    fields: '_id name avatar'
  });
  const tmbMap = teamMembers;

  const list = userGroups.map((item): LogUserType => {
    const userId = item.userId;
    const member = tmbMap.get(userId);
    const isShareUser = item.source === ChatSourceEnum.share;
    return {
      outLinkUid: isShareUser || !member ? userId : null,
      tmbId: !isShareUser && member ? userId : null,
      name: member?.name || userId,
      avatar: member?.avatar || DEFAULT_USER_AVATAR,
      count: item.count
    };
  });

  return GetLogUsersResponseSchema.parse({
    list,
    total
  });
}

export default NextAPI(handler);
