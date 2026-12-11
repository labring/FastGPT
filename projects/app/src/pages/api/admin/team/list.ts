import { injectRepo } from '@fastgpt/dal/db/container';
import { AdminTeamSelectorRepoToken } from '@fastgpt/dal/db/repos/adminTeamSelector/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import {
  AdminTeamSelectorQuerySchema,
  AdminTeamSelectorResponseSchema,
  type AdminTeamSelectorQueryType,
  type AdminTeamSelectorResponseType
} from '@fastgpt/global/openapi/admin/team/api';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/**
 * 供系统超级管理员（root）在全局团队切换器中分页检索全站可用团队。
 * 排序优先级：自有团队（Owner）置顶 → 无搜索词时的当前所处团队 → 最近切换过的团队（lastSwitchTime 倒序）→ 其余全站团队（创建时间倒序）。
 * 各分段均在数据库内完成排序、计数与 skip/limit 切片，避免把历史访问记录全量拉入 Node.js。
 */
async function handler(
  req: ApiRequestProps<Record<string, never>, AdminTeamSelectorQueryType>
): Promise<AdminTeamSelectorResponseType> {
  if (req.method !== 'GET') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  // 1. 校验 root 管理员权限并归一化分页与检索参数。
  const { query } = parseApiInput({
    req,
    querySchema: AdminTeamSelectorQuerySchema
  });
  const { userId: currentUserId, teamId: currentTeamId } = await authSystemAdmin({ req });
  const { search } = query;
  const { offset, pageSize } = normalizePagination(query);

  const normalizedCurrentTeamId =
    !search && currentTeamId && isValidEntityId(currentTeamId) ? currentTeamId : undefined;
  const adminTeamSelectorRepo = injectRepo(AdminTeamSelectorRepoToken);
  const teamRepo = injectRepo(TeamRepoToken);

  // 2. 在数据库内分页统计并查询“自有团队”分段、当前非自有团队及全站总数。
  const [ownedResult, currentTeamDoc, total] = await Promise.all([
    adminTeamSelectorRepo.findOwnedTeamsPage({
      userId: String(currentUserId),
      ...(normalizedCurrentTeamId ? { currentTeamId: normalizedCurrentTeamId } : {}),
      ...(search ? { searchKey: search } : {}),
      offset,
      limit: pageSize
    }),
    normalizedCurrentTeamId
      ? teamRepo.findActiveSelectorByIdExcludingOwner({
          id: normalizedCurrentTeamId,
          excludeOwnerId: String(currentUserId),
          ...(search ? { searchKey: search } : {})
        })
      : Promise.resolve(null),
    teamRepo.countActive({
      ...(search ? { searchKey: search } : {})
    })
  ]);

  const ownedCount = ownedResult.total;
  const ownedSlice = ownedResult.list;

  const currentCount = currentTeamDoc ? 1 : 0;
  const includeCurrent = Boolean(
    currentTeamDoc && offset <= ownedCount && ownedSlice.length < pageSize
  );
  const currentSlice = includeCurrent && currentTeamDoc ? [currentTeamDoc] : [];

  // 3. 当当前页未填满时，在数据库内对“最近切换过的非自有团队”分页并统计分段总数。
  const visitedLimit = pageSize - ownedSlice.length - currentSlice.length;
  const visitedSkip = Math.max(0, offset - ownedCount - currentCount);
  const { total: visitedCount, list: visitedSlice } =
    visitedLimit > 0
      ? await adminTeamSelectorRepo.findSwitchedNonOwnedTeamsPage({
          userId: String(currentUserId),
          ...(normalizedCurrentTeamId ? { excludeTeamId: normalizedCurrentTeamId } : {}),
          ...(search ? { searchKey: search } : {}),
          offset: visitedSkip,
          limit: visitedLimit
        })
      : { total: 0, list: [] };

  // 4. 若仍未填满当前页，按创建时间倒序补齐剩余未切换团队（同样在数据库内完成过滤与 skip/limit）。
  const restLimit = visitedLimit - visitedSlice.length;
  const restSkip = Math.max(0, offset - ownedCount - currentCount - visitedCount);
  const restTeams =
    restLimit > 0
      ? await adminTeamSelectorRepo.findUnswitchedNonOwnedTeamsPage({
          userId: String(currentUserId),
          ...(normalizedCurrentTeamId ? { excludeTeamId: normalizedCurrentTeamId } : {}),
          ...(search ? { searchKey: search } : {}),
          offset: restSkip,
          limit: restLimit
        })
      : [];

  return AdminTeamSelectorResponseSchema.parse({
    total,
    list: [
      ...ownedSlice.map((team) => ({
        teamId: String(team._id),
        teamName: team.name,
        avatar: team.avatar,
        isOwner: true
      })),
      ...[...currentSlice, ...visitedSlice, ...restTeams].map((team) => ({
        teamId: String(team._id),
        teamName: team.name,
        avatar: team.avatar,
        isOwner: false
      }))
    ]
  });
}

export default NextAPI(handler);
