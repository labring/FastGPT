import type {
  UsageSubjectFilter,
  UsageFilterOption
} from '@fastgpt/global/support/wallet/usage/filter';
import type { UsageFilterOptionsResponse } from '@fastgpt/global/openapi/support/wallet/usage/api';
import { UsageFilterContextSchema } from '@fastgpt/global/support/wallet/usage/filter';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { ApiHttpError } from '../../../../common/http/apiError';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { getTeamMemberMap } from '../../../user/team/utils';
import { formatSourceMember } from '../../../user/utils';
import {
  buildUsageTeamFilter,
  getUsageDepartmentSubtreeIds,
  isUsageDepartmentDescendant,
  type ResolvedUsageScope,
  type UsageScopeResult
} from './utils';

/** 列表、看板和导出共用同一查询能力。旧仓储只能执行不带分类条件的查询。 */
export const resolveUsageTeamQuery = (params: Parameters<typeof buildUsageTeamFilter>[0]) => {
  const { categoryFilter, filter } = buildUsageTeamFilter(params);
  const repo = injectRepo(UsageRepoToken);
  if (!categoryFilter) return { repo, filter };
  if (!repo.withCategoryFilter) throw new ApiHttpError(501, 'USAGE_FILTER_UNSUPPORTED');
  return { repo: repo.withCategoryFilter(categoryFilter), filter };
};

export type ResolveUsageScopeParams = {
  teamId: string;
  tmbId: string;
  canManageMembers: boolean;
  subjectFilter?: UsageSubjectFilter;
  teamMemberIds?: string[];
  expectedScope?: 'team' | 'self';
  departmentDirectoryId?: string;
};

/** 每次操作读取主库的当前关系和资料；普通成员在读取任何团队选项前收敛到本人。 */
export const resolveUsageScope = async ({
  teamId,
  tmbId,
  canManageMembers,
  subjectFilter: rawSubjectFilter,
  teamMemberIds,
  expectedScope,
  departmentDirectoryId
}: ResolveUsageScopeParams): Promise<UsageScopeResult> => {
  const requestedFilter: UsageSubjectFilter = rawSubjectFilter ?? {
    type: 'member',
    ids: teamMemberIds ?? []
  };
  const scopeChanged =
    expectedScope !== undefined && expectedScope !== (canManageMembers ? 'team' : 'self');
  const context = UsageFilterContextSchema.parse({
    canManageMembers,
    scope: canManageMembers ? 'team' : 'self',
    subjectFilter: canManageMembers ? requestedFilter : { type: 'member', ids: [] },
    selectedItems: [],
    notices: scopeChanged ? ['PERMISSION_CHANGED'] : [],
    selectionChanged: false,
    scopeChanged,
    resetPagination: scopeChanged
  });
  if (!canManageMembers) {
    return { scope: { kind: 'self', tmbId }, context, departments: [] };
  }
  const subjectFilter = context.subjectFilter;

  /** 先按团队交集确认关系中的成员，防止脏数据或跨团队关系扩大范围。 */
  const memberScope = async (ids: string[]): Promise<ResolvedUsageScope> => {
    if (ids.length === 0) return { kind: 'none' };
    const members = await getTeamMemberMap({ teamId, memberIds: ids, fields: '_id' });
    const memberIds = [...members.keys()];
    return memberIds.length
      ? { kind: 'members', ids: memberIds as [string, ...string[]] }
      : { kind: 'none' };
  };

  if (subjectFilter.type === 'member') {
    const members = await getTeamMemberMap({
      teamId,
      memberIds: subjectFilter.ids,
      fields: '_id name avatar status'
    });
    context.selectedItems = subjectFilter.ids.map((id) => {
      const member = members.get(id);
      return {
        id,
        ...formatSourceMember(member ?? { name: 'unknown', status: TeamMemberStatusEnum.leave }),
        ...(!member ? { unavailable: true } : {})
      };
    });
    const ids = [...members.keys()];
    const scope: ResolvedUsageScope =
      rawSubjectFilter === undefined && teamMemberIds?.length === 0
        ? { kind: 'none' }
        : subjectFilter.ids.length === 0
          ? { kind: 'all' }
          : ids.length
            ? { kind: 'members', ids: ids as [string, ...string[]] }
            : { kind: 'none' };
    return { scope, context, departments: [] };
  }

  if (subjectFilter.type === 'group') {
    if (subjectFilter.ids.length === 0) {
      return { scope: { kind: 'all' }, context, departments: [] };
    }
    const groups = await injectRepo(MemberGroupRepoToken).listDisplaysByIds({
      teamId: String(teamId),
      groupIds: subjectFilter.ids,
      useReadReplica: false
    });
    const map = new Map(groups.map((group) => [group._id, group]));
    const ids = subjectFilter.ids.filter((id) => map.has(id));
    if (ids.length !== subjectFilter.ids.length) {
      context.notices.push('GROUP_INVALID');
      context.selectionChanged = true;
      context.resetPagination = true;
    }
    context.subjectFilter = { type: 'group', ids };
    context.selectedItems = ids.map((id) => {
      const group = map.get(id)!;
      return {
        id,
        ...formatSourceMember(group),
        isDefault: group.name === DefaultGroupName
      };
    });
    const scope = await (async (): Promise<ResolvedUsageScope> => {
      if (!ids.length) return { kind: 'all' };
      if (groups.some((group) => group.name === DefaultGroupName)) {
        const members = await getTeamMemberMap({ teamId, fields: '_id' });
        const allIds = [...members.keys()];
        return allIds.length
          ? { kind: 'members', ids: allIds as [string, ...string[]] }
          : { kind: 'none' };
      }
      const relations = await injectRepo(GroupMemberRepoToken).listByGroupIds({
        groupIds: ids,
        useReadReplica: false
      });
      return memberScope([...new Set(relations.map((item) => item.tmbId))]);
    })();
    return { scope, context, departments: [] };
  }

  // 1. 读取当前团队全部部门，并校验浏览目录与已选部门有效性。
  const departments = await injectRepo(OrgRepoToken).listTreeDisplaysByTeam({
    teamId: String(teamId),
    useReadReplica: false
  });
  const departmentMap = new Map(departments.map((item) => [item._id, item]));
  const directoryId = departmentDirectoryId?.toLowerCase();
  const pathReset =
    directoryId !== undefined && directoryId !== '' && !departmentMap.has(directoryId);
  const ids = (() => {
    if (pathReset) {
      context.notices.push('ORG_PATH_RESET');
      context.selectionChanged = true;
      context.resetPagination = true;
      return [];
    }
    const validIds = subjectFilter.ids.filter((id) => departmentMap.has(id));
    if (validIds.length !== subjectFilter.ids.length) {
      context.notices.push('DEPARTMENT_INVALID');
      context.selectionChanged = true;
      context.resetPagination = true;
    }
    return validIds;
  })();

  // 2. 回填已选部门展示资料；未勾选任何有效部门时回到全团队范围。
  context.subjectFilter = { type: 'department', ids };
  context.selectedItems = ids.map((id) => ({
    id,
    ...formatSourceMember(departmentMap.get(id)!)
  }));
  const nextDirectoryId = pathReset ? '' : directoryId;
  if (ids.length === 0) {
    return {
      scope: { kind: 'all' },
      context,
      departments,
      directoryId: nextDirectoryId
    };
  }

  // 3. 将所选部门展开为包含下属子部门的完整集合，再按团队交集解析成员范围。
  const subtreeIds = getUsageDepartmentSubtreeIds({ departments, ids });
  const relationTmbIds = await injectRepo(OrgMemberRepoToken).listTmbIdsByTeamAndOrgIds({
    teamId: String(teamId),
    orgIds: [...subtreeIds],
    useReadReplica: false
  });
  return {
    scope: await memberScope([...new Set(relationTmbIds)]),
    context,
    departments,
    directoryId: nextDirectoryId
  };
};

/** 分页选项只读，不调用创建根组织或默认群组的管理函数；已选资料由解析器独立回填。 */
export const getUsageFilterOptions = async ({
  result,
  teamId,
  searchKey = '',
  defaultGroupName = DefaultGroupName,
  offset,
  pageSize
}: {
  result: UsageScopeResult;
  teamId: string;
  searchKey?: string;
  defaultGroupName?: string;
  offset: number;
  pageSize: number;
}): Promise<UsageFilterOptionsResponse> => {
  const { context, departments, directoryId } = result;
  const empty: UsageFilterOptionsResponse = {
    context,
    list: [],
    total: 0,
    hasMore: false,
    breadcrumbs: []
  };
  if (!context.canManageMembers) return empty;
  const effectiveSearchKey = context.notices.includes('ORG_PATH_RESET') ? '' : searchKey;
  const effectiveOffset = context.notices.includes('ORG_PATH_RESET') ? 0 : offset;
  const regex = new RegExp(replaceRegChars(effectiveSearchKey), 'i');

  if (context.subjectFilter.type === 'member') {
    const { list: members, total } = await injectRepo(
      TeamMemberRepoToken
    ).findUsageFilterPageByTeam({
      teamId: String(teamId),
      searchKey: effectiveSearchKey,
      offset: effectiveOffset,
      pageSize,
      useReadReplica: false
    });
    return {
      ...empty,
      total,
      hasMore: effectiveOffset + members.length < total,
      list: members.map((item) => ({
        id: item._id,
        ...formatSourceMember({
          name: item.name,
          avatar: item.avatar,
          status: item.status
        })
      }))
    };
  }

  if (context.subjectFilter.type === 'group') {
    const { list: groups, total } = await injectRepo(MemberGroupRepoToken).findDisplayPageByTeam({
      teamId: String(teamId),
      ...(effectiveSearchKey
        ? {
            searchKey: effectiveSearchKey,
            ...(regex.test(defaultGroupName) ? { includeExactNames: [DefaultGroupName] } : {})
          }
        : {}),
      offset: effectiveOffset,
      limit: pageSize,
      useReadReplica: false
    });
    return {
      ...empty,
      total,
      hasMore: effectiveOffset + groups.length < total,
      list: groups.map((item) => ({
        id: item._id,
        ...formatSourceMember(item),
        isDefault: item.name === DefaultGroupName
      }))
    };
  }

  const team = await injectRepo(TeamRepoToken).findNameById({
    id: String(teamId),
    useReadReplica: false
  });
  const root = departments.find((item) => item.path === '');
  const directory = directoryId ? departments.find((item) => item._id === directoryId) : root;
  const path = directory
    ? departments
        .filter((item) => item._id !== root?._id && isUsageDepartmentDescendant(directory, item))
        .sort((a, b) => a.path.length - b.path.length)
        .map((item) => ({ id: item._id, name: item.name }))
    : [];
  const childrenPath = directory
    ? directory.path === '' && directory.pathId === ''
      ? ''
      : `${directory.path}/${directory.pathId}`
    : '';
  const matches = departments
    .filter((item) => {
      if (item._id === root?._id) return false;
      return effectiveSearchKey
        ? regex.test(item.name) && (!directory || isUsageDepartmentDescendant(item, directory))
        : item.path === childrenPath;
    })
    .sort((a, b) => a._id.localeCompare(b._id));
  const options: UsageFilterOption[] = matches
    .slice(effectiveOffset, effectiveOffset + pageSize)
    .map((item) => ({
      id: item._id,
      ...formatSourceMember(item),
      hasChildren: departments.some((child) => child.path === `${item.path}/${item.pathId}`)
    }));
  return {
    ...empty,
    list: options,
    total: matches.length,
    hasMore: effectiveOffset + options.length < matches.length,
    departmentDirectory: {
      id: directoryId ?? '',
      name: directoryId ? (directory?.name ?? 'Team') : (team?.name ?? 'Team')
    },
    breadcrumbs: [{ id: '', name: team?.name ?? 'Team' }, ...path]
  };
};
