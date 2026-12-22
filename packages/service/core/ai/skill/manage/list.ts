import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type { AgentSkillParentScope } from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { normalizeParentId } from '@fastgpt/global/common/parentFolder/depth';
import { getVisibleChildren } from '@fastgpt/global/common/parentFolder/visibleChildren';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import type { AgentSkillCreationStatusEnum } from '@fastgpt/global/core/ai/skill/constants';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { isKnownAgentSkillType } from '@fastgpt/global/core/ai/skill/utils';
import type { ListSkillsV2Query } from '@fastgpt/global/openapi/core/ai/skill/api';
import {
  NullRoleVal,
  PerResourceTypeEnum,
  ReadPermissionVal,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { SkillPermission } from '@fastgpt/global/support/permission/skill/controller';
import { sumPer } from '@fastgpt/global/support/permission/utils';
import { normalizePagination } from '../../../../common/api/pagination';
import { getGroupsByTmbId } from '../../../../support/permission/memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '../../../../support/permission/org/controllers';
import { resourcePermissionService } from '../../../../support/permission/resourcePermissionService';
import { addSourceMember } from '../../../../support/user/utils';
import { countTeamAppsByPublishedResourceGroups } from '../../../app/resourceLookup';
import { getSkillFolderListScope } from './folder';

type TeamPermission = {
  isOwner: boolean;
};

type ListReadableAgentSkillsParams = ListSkillsV2Query & {
  teamId: string;
  tmbId: string;
  teamPer: TeamPermission;
  creationStatus?: AgentSkillCreationStatusEnum;
  withSourceMember?: boolean;
  withCurrentRuntimeSkills?: boolean;
  /**
   * 仅 V2 浏览开启。
   * 非所有者会合并通往可读后代的首层目录；带 parentId 的搜索限制在当前子树。
   * V1 仍只返回直接子项，搜索也不按目录收窄。
   */
  browseDescendants?: boolean;
};

/** 根据成员、用户组和组织 ACL 汇总当前成员可读取的 Skill ID。 */
export const getReadableAgentSkillIds = async ({
  teamId,
  tmbId,
  teamPer
}: {
  teamId: string;
  tmbId: string;
  teamPer: TeamPermission;
}) => {
  if (teamPer.isOwner) return [];

  const [groups, orgSet] = await Promise.all([
    getGroupsByTmbId({ tmbId, teamId }),
    getOrgIdSetWithParentByTmbId({ teamId, tmbId })
  ]);

  return resourcePermissionService.findResourceKeysByCollaboratorsPermission({
    resourceType: PerResourceTypeEnum.agentSkill,
    teamId,
    tmbId,
    groupIds: groups.map((item) => String(item._id)),
    orgIds: Array.from(orgSet).map(String),
    permission: ReadPermissionVal,
    matchLogic: 'or',
    personalPermissionPriority: true
  });
};

/** 判断用户能否读取或仅浏览指定 Skill 文件夹；navigate 仅由可读后代资源支撑。 */
export const getAgentSkillFolderAccess = async ({
  teamId,
  tmbId,
  teamPer,
  folderId
}: {
  teamId: string;
  tmbId: string;
  teamPer: TeamPermission;
  folderId: string;
}) => {
  const folderScope = await getSkillFolderListScope({ teamId, currentFolderId: folderId });
  const folder = folderScope.folders.find(({ _id }) => _id === folderId);
  if (!folder) {
    return { folderScope, folder: undefined, hasReadPermission: false, canBrowse: false };
  }
  if (teamPer.isOwner) {
    return { folderScope, folder, hasReadPermission: true, canBrowse: true };
  }

  const readableResourceIds = await getReadableAgentSkillIds({ teamId, tmbId, teamPer });
  const hasReadPermission = readableResourceIds.includes(folderId);
  const canBrowse =
    hasReadPermission ||
    (await injectRepo(AgentSkillRepoToken).existsActivePersonalSkillInFolders({
      teamId,
      skillIds: readableResourceIds,
      parentIds: folderScope.folderIds
    }));

  return { folderScope, folder, hasReadPermission, canBrowse };
};

/**
 * 查询当前成员可读的 Agent Skill 列表。
 *
 * 这里集中维护 Skill 列表 API 和 ChatAgentHelper 共用的权限过滤规则：
 * owner 可读团队内资源；普通成员按成员、用户组、组织授权计算，目录只负责层级过滤。
 * 默认统计有权限查看的引用数量；选择器和辅助生成可传 withAppCount=false 跳过聚合。
 */
export const listReadableAgentSkills = async (params: ListReadableAgentSkillsParams) => {
  const {
    teamId,
    tmbId,
    teamPer,
    source,
    searchKey,
    category,
    type,
    skillIds,
    withAppCount,
    sort,
    tmbIds,
    creationStatus,
    withSourceMember = true,
    withCurrentRuntimeSkills = false,
    browseDescendants
  } = params;
  const pagination = params.skillIds === undefined ? params : undefined;
  const parentId = pagination?.parentId;
  const offset = pagination?.offset;
  const page = pagination?.page;
  const pageSize = pagination?.pageSize;
  if (Array.isArray(tmbIds) && tmbIds.length === 0) {
    return { list: [], total: 0 };
  }
  const isSkillIdsQuery = skillIds !== undefined;

  const [groups, orgSet] = await Promise.all([
    getGroupsByTmbId({ tmbId, teamId }),
    getOrgIdSetWithParentByTmbId({ teamId, tmbId })
  ]);
  const groupIds = groups.map((item) => String(item._id));
  const orgIds = Array.from(orgSet).map(String);
  const readableResourceIds =
    teamPer.isOwner || source === 'store'
      ? []
      : await resourcePermissionService.findResourceKeysByCollaboratorsPermission({
          resourceType: PerResourceTypeEnum.agentSkill,
          teamId,
          tmbId,
          groupIds,
          orgIds,
          permission: ReadPermissionVal,
          matchLogic: 'or',
          personalPermissionPriority: true
        });
  // 空字符串和 null 都表示根目录，避免 $in: [''] 把根列表滤空。
  const currentFolderId = normalizeParentId(parentId);
  const shouldBrowseDescendants = browseDescendants === true;
  const shouldMergeNavigationFolders =
    shouldBrowseDescendants &&
    !isSkillIdsQuery &&
    !searchKey &&
    !teamPer.isOwner &&
    source === 'mine';
  const shouldScopeSubtreeSearch =
    shouldBrowseDescendants &&
    !isSkillIdsQuery &&
    Boolean(searchKey && currentFolderId && source !== 'store');
  const folderScope =
    shouldMergeNavigationFolders || shouldScopeSubtreeSearch
      ? await getSkillFolderListScope({ teamId, currentFolderId })
      : undefined;

  const resolvedSource = (() => {
    if (source === 'store') return AgentSkillSourceEnum.system;
    if (source === 'mine') return AgentSkillSourceEnum.personal;
    // 未指定 source 时在分页与计数前限定允许的已知来源，避免未知跨版本来源占用分页名额或计入 total。
    return [AgentSkillSourceEnum.personal, AgentSkillSourceEnum.system] as const;
  })();

  const allowedIds = teamPer.isOwner || source === 'store' ? undefined : readableResourceIds;
  const parentScope: AgentSkillParentScope | undefined = (() => {
    if (isSkillIdsQuery) {
      return undefined;
    }
    if (folderScope) {
      return currentFolderId
        ? { mode: 'in', parentIds: folderScope.folderIds }
        : { mode: 'in', parentIds: folderScope.folderIds, includeRoot: true };
    }
    if (searchKey) {
      return undefined;
    }
    if (parentId === undefined) {
      return undefined;
    }
    if (parentId === null || parentId === '') {
      return { mode: 'exact', parentId: null };
    }
    return isValidEntityId(parentId) ? { mode: 'exact', parentId } : undefined;
  })();

  const paged = offset !== undefined || (page !== undefined && pageSize !== undefined);
  const skip = paged ? normalizePagination({ offset, pageNum: page, pageSize }).offset : 0;
  const shouldPaginatePrimary = paged && !shouldMergeNavigationFolders;
  const agentSkillRepo = injectRepo(AgentSkillRepoToken);

  const primaryRes = await agentSkillRepo.listActive({
    teamId: source === 'store' ? undefined : teamId,
    allowSystem: isSkillIdsQuery && source === undefined,
    source: resolvedSource,
    ids: isSkillIdsQuery ? skillIds : undefined,
    allowedIds,
    category,
    type,
    tmbIds,
    creationStatus,
    searchKey,
    parentScope,
    sort,
    offset: shouldPaginatePrimary ? skip : undefined,
    limit: shouldPaginatePrimary ? pageSize : undefined,
    paged: shouldPaginatePrimary,
    includeRuntimeSkills: withCurrentRuntimeSkills
  });
  const mySkills = primaryRes.list;
  const dbTotal = shouldPaginatePrimary ? primaryRes.total : undefined;

  const pageRoleList = await injectRepo(ResourcePermissionRepoToken).findByResourceIds({
    resourceType: PerResourceTypeEnum.agentSkill,
    teamId: String(teamId),
    resourceIds: mySkills.map((skill) => skill._id)
  });
  const pageRoleListMap = new Map<string, (typeof pageRoleList)[number][]>();
  pageRoleList.forEach((item) => {
    const resourceId = String(item.resourceId);
    const list = pageRoleListMap.get(resourceId) ?? [];
    list.push(item);
    pageRoleListMap.set(resourceId, list);
  });

  const formatSkills = mySkills
    .map((skill) => {
      const { Per, privateSkill } = (() => {
        const resourceClbs = pageRoleListMap.get(skill._id) ?? [];
        const getPer = () => {
          if (skill.source === AgentSkillSourceEnum.system) {
            return new SkillPermission({ role: 0b100 });
          }
          // Fail-closed: 未知跨版本来源禁止落入个人技能授权并获得 teamPer.isOwner / 创建者权限。
          if (skill.source !== AgentSkillSourceEnum.personal) {
            return new SkillPermission({ role: NullRoleVal });
          }
          const tmbRole = resourceClbs.find(
            (item) => String(item.tmbId) === String(tmbId)
          )?.permission;
          const groupAndOrgRole = sumPer(
            ...resourceClbs
              .filter(
                (item) =>
                  (item.groupId && groupIds.includes(String(item.groupId))) ||
                  (item.orgId && orgIds.includes(String(item.orgId)))
              )
              .map((item) => item.permission)
          );
          const rawPer = new SkillPermission({
            role: tmbRole ?? groupAndOrgRole,
            isOwner: String(skill.tmbId) === String(tmbId) || teamPer.isOwner
          });
          // 与 authSkill 对齐：未知节点类型仅保留展示所需的只读权限，禁止返回写/管理/所有者权限。
          if (!isKnownAgentSkillType(skill.type)) {
            return rawPer.hasReadPer
              ? new SkillPermission({ role: ReadRoleVal, isOwner: false })
              : new SkillPermission({ role: NullRoleVal });
          }
          return rawPer;
        };

        return {
          Per: getPer(),
          privateSkill: resourceClbs.length <= 1
        };
      })();

      return {
        _id: skill._id,
        avatar: skill.avatar,
        name: skill.name,
        description: skill.description,
        type: skill.type,
        source: skill.source,
        category: skill.category,
        inheritPermission: skill.inheritPermission,
        currentVersionId: skill.currentVersionId,
        ...(withCurrentRuntimeSkills
          ? { currentRuntimeSkills: skill.currentRuntimeSkills ?? [] }
          : {}),
        creationStatus: skill.creationStatus,
        tmbId: skill.tmbId,
        parentId: skill.parentId,
        createTime: skill.createTime,
        updateTime: skill.updateTime,
        permission: Per,
        private: privateSkill
      };
    })
    .filter((skill) => skill.permission.hasReadPer);

  const folderAccessModeById = new Map<string, 'read' | 'navigate'>();
  let total = dbTotal ?? formatSkills.length;
  let pagedSkills: Array<
    (typeof formatSkills)[number] & { folderAccessMode?: 'read' | 'navigate' }
  > = formatSkills;

  if (shouldMergeNavigationFolders && folderScope) {
    const visibleChildren = getVisibleChildren({
      currentFolderId,
      readableResources: formatSkills.map((skill) => ({
        _id: skill._id,
        parentId: skill.parentId,
        type: skill.type
      })),
      folders: folderScope.folders,
      folderTypes: [AgentSkillTypeEnum.folder],
      includedFolderTypes:
        !type || type === AgentSkillTypeEnum.folder ? [AgentSkillTypeEnum.folder] : []
    });
    const visibleIds = visibleChildren.map(({ id, folderAccessMode }) => {
      if (folderAccessMode) folderAccessModeById.set(id, folderAccessMode);
      return id;
    });
    total = visibleIds.length;

    const visiblePageRes =
      visibleIds.length > 0
        ? await agentSkillRepo.listActive({
            ids: visibleIds,
            sort,
            offset: paged ? skip : undefined,
            limit: paged ? pageSize : undefined,
            paged,
            includeTotal: false,
            includeRuntimeSkills: withCurrentRuntimeSkills
          })
        : { list: [], total: 0 };
    const visiblePage = visiblePageRes.list;
    const readableSkillById = new Map(formatSkills.map((skill) => [skill._id, skill]));
    const visibleFolderById = new Map(folderScope.folders.map((folder) => [folder._id, folder]));

    pagedSkills = visiblePage.map((skill) => {
      const id = skill._id;
      const folderAccessMode = folderAccessModeById.get(id);
      const readableSkill = readableSkillById.get(id);
      if (readableSkill) {
        return {
          ...readableSkill,
          ...(folderAccessMode ? { folderAccessMode } : {})
        };
      }

      const folder = visibleFolderById.get(id);
      return {
        _id: skill._id,
        avatar: folder?.avatar,
        name: folder?.name ?? skill.name,
        description: '',
        type: AgentSkillTypeEnum.folder,
        source: AgentSkillSourceEnum.personal,
        category: [],
        inheritPermission: skill.inheritPermission,
        currentVersionId: undefined,
        ...(withCurrentRuntimeSkills ? { currentRuntimeSkills: [] } : {}),
        creationStatus: skill.creationStatus,
        tmbId: '',
        parentId: skill.parentId,
        createTime: skill.createTime,
        updateTime: skill.updateTime,
        permission: new SkillPermission({ role: NullRoleVal }),
        private: true,
        folderAccessMode: 'navigate' as const
      };
    });
  }

  const appCountMap =
    withAppCount === false
      ? undefined
      : await countTeamAppsByPublishedResourceGroups({
          teamId,
          resourceGroups: pagedSkills
            .filter((skill) => skill.type === AgentSkillTypeEnum.skill)
            .map((skill) => ({
              id: skill._id,
              isOwner: skill.permission.isOwner,
              resources: [{ type: 'skill', id: skill._id }]
            }))
        });

  const listWithAppCount = pagedSkills.map((skill) => ({
    ...skill,
    ...(skill.permission.isOwner && appCountMap?.has(skill._id)
      ? { appCount: appCountMap.get(skill._id) ?? 0 }
      : {})
  }));
  const skillsWithSourceMember = withSourceMember
    ? await addSourceMember({
        list: listWithAppCount.filter((skill) => skill.folderAccessMode !== 'navigate')
      })
    : [];
  const sourceMemberById = new Map(skillsWithSourceMember.map((skill) => [skill._id, skill]));
  const list = listWithAppCount.map((skill) => sourceMemberById.get(skill._id) ?? skill);

  return { list, total };
};
