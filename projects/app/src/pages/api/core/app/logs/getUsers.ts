import { injectRepo } from '@fastgpt/dal/db/container';
import { AppChatLogRepoToken } from '@fastgpt/dal/db/repos/appChatLog/repo';
import { Types } from '@fastgpt/service/common/mongo';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { NextAPI } from '@/service/middleware/entry';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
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

  const teamObjectId = new Types.ObjectId(teamId);
  const searchPattern = searchKey?.trim()
    ? new RegExp(replaceRegChars(searchKey.trim()), 'i')
    : undefined;

  // 成员名可能是待补齐占位值；用户名和联系方式保存在 users，需要先限定当前团队成员，再解析回 tmbId，避免扫描全局 users 集合。
  const matchedTeamMemberIds = searchPattern
    ? await (async () => {
        const teamMemberUsers = await MongoTeamMember.find(
          { teamId: teamObjectId },
          'userId'
        ).lean();
        const teamUserIds = teamMemberUsers.map((member) => member.userId);
        const matchedUsers = teamUserIds.length
          ? await MongoUser.find(
              {
                _id: { $in: teamUserIds },
                $or: [{ username: searchPattern }, { contact: searchPattern }]
              },
              '_id'
            ).lean()
          : [];
        return MongoTeamMember.find(
          {
            teamId: teamObjectId,
            $or: [
              { name: searchPattern },
              ...(matchedUsers.length
                ? [{ userId: { $in: matchedUsers.map((user) => user._id) } }]
                : [])
            ]
          },
          '_id'
        ).lean();
      })()
    : [];
  const { list: userGroups, total } = await injectRepo(AppChatLogRepoToken).aggregateUsers({
    teamId: String(teamId),
    appId: String(appId),
    dateStart: new Date(dateStart),
    dateEnd: new Date(dateEnd),
    sources,
    userIdSearch: searchKey?.trim() || undefined,
    ...(searchPattern
      ? { matchedUserIds: matchedTeamMemberIds.map((item) => String(item._id)) }
      : {}),
    offset: resolvedOffset,
    limit: resolvedPageSize,
    useReadReplica: true
  });

  const userIds = userGroups.map((item) => item.userId);
  const teamMembers = await getTeamMemberMap({
    teamId: teamObjectId,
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
