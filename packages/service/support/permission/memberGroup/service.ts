import { runTransactionalReadPair } from '@fastgpt/dal/db/base';
import { injectRepo } from '@fastgpt/dal/db/container';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import type { GroupMemberRepository } from '@fastgpt/dal/db/repos/groupMember/repo.type';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import type {
  MemberGroupRepository,
  MemberGroupSummaryDTO
} from '@fastgpt/dal/db/repos/memberGroup/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import type { TransferredResourceItem } from '@fastgpt/global/support/user/team/type';
import { clearMemberModelsCache } from '../model/cache';

export type MemberGroupServiceDeps = {
  memberGroupRepo?: MemberGroupRepository;
  groupMemberRepo?: GroupMemberRepository;
  invalidateMemberModelsCache?: (params: { teamId: string; tx?: DbSession }) => Promise<unknown>;
};

/**
 * 团队成员分组领域服务（纯 DAL 依赖，零驱动与环境变量导入副作用）：
 * 收口默认分组幂等初始化、成员所属分组批量回表（消除 `.populate('group')`）以及离职群组交接编排。
 */
export class MemberGroupService {
  private readonly memberGroupRepo: MemberGroupRepository;
  private readonly groupMemberRepo: GroupMemberRepository;
  private readonly invalidateMemberModelsCache: (params: {
    teamId: string;
    tx?: DbSession;
  }) => Promise<unknown>;

  constructor(deps: MemberGroupServiceDeps = {}) {
    this.memberGroupRepo = deps.memberGroupRepo ?? injectRepo(MemberGroupRepoToken);
    this.groupMemberRepo = deps.groupMemberRepo ?? injectRepo(GroupMemberRepoToken);
    this.invalidateMemberModelsCache =
      deps.invalidateMemberModelsCache ??
      (({ teamId, tx }) => clearMemberModelsCache({ teamId, tx }));
  }

  /** 获取团队默认全员组身份摘要；若尚未初始化则在仓储层幂等创建并按业务键回读权威记录。 */
  async getTeamDefaultGroup({
    teamId,
    tx
  }: {
    teamId: string;
    tx?: DbSession;
  }): Promise<MemberGroupSummaryDTO> {
    return this.memberGroupRepo.ensureDefaultGroup({ teamId, tx });
  }

  /**
   * 按成员读取其所属成员组身份摘要（不按角色筛选时一并包含团队默认组）；
   * 通过先查 `team_group_members` 再带 `teamId` 窄投影回表 `team_member_groups`，
   * 彻底消除 `.populate('group')` 并避免存量损坏 `updateTime`/`avatar` 导致鉴权丢失继承权限。
   */
  async getGroupsByTmbId({
    tmbId,
    teamId,
    role,
    tx
  }: {
    tmbId: string;
    teamId: string;
    role?: readonly `${GroupMemberRole}`[];
    tx?: DbSession;
  }): Promise<MemberGroupSummaryDTO[]> {
    const [memberGroups, defaultGroups] = await runTransactionalReadPair({
      tx,
      runFirst: async () => {
        if (role !== undefined && role.length === 0) {
          return [];
        }
        const memberships = await this.groupMemberRepo.listByTmb({
          tmbId,
          ...(role !== undefined ? { roles: role } : {}),
          tx
        });
        if (memberships.length === 0) {
          return [];
        }
        return this.memberGroupRepo.listSummariesByIds({
          teamId,
          groupIds: memberships.map((item) => item.groupId),
          tx
        });
      },
      runSecond: async () =>
        role !== undefined ? [] : [await this.memberGroupRepo.ensureDefaultGroup({ teamId, tx })]
    });

    const seen = new Set<string>();
    const result: MemberGroupSummaryDTO[] = [];
    for (const group of [...memberGroups, ...defaultGroups]) {
      if (!seen.has(group._id)) {
        seen.add(group._id);
        result.push(group);
      }
    }
    return result;
  }

  /** 将离职成员在当前团队内担任 owner 的成员组所有权原子移交给目标成员，并返回已转移群组清单。 */
  async transferOwnedMemberGroups({
    teamId,
    fromTmbId,
    toTmbId,
    tx
  }: {
    teamId: string;
    fromTmbId: string;
    toTmbId: string;
    tx: DbSession;
  }): Promise<TransferredResourceItem[]> {
    const ownedMemberships = await this.groupMemberRepo.listByTmb({
      tmbId: fromTmbId,
      roles: [GroupMemberRole.owner],
      tx
    });
    if (ownedMemberships.length === 0) {
      return [];
    }

    const groups = await this.memberGroupRepo.listSummariesByIds({
      teamId,
      groupIds: ownedMemberships.map((item) => item.groupId),
      tx
    });
    if (groups.length === 0) {
      return [];
    }

    await this.groupMemberRepo.reassignOwnerForGroups({
      groupIds: groups.map((group) => group._id),
      fromTmbId,
      toTmbId,
      tx
    });
    await this.invalidateMemberModelsCache({ teamId, tx });

    return groups.map(({ name }) => ({ kind: 'group', name }));
  }

  /**
   * 读取成员在当前团队内的有效成员组 ID（含已存在的团队默认组），用于交接合并权限前核对继承授权。
   * 保持纯只读且仅投影 `_id`，不因默认组尚未初始化而写入，也不因存量坏字段丢失默认组或普通组 ID。
   */
  async findMemberGroupIds({
    teamId,
    tmbId,
    tx
  }: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
  }): Promise<string[]> {
    const [memberGroupIds, defaultGroupId] = await runTransactionalReadPair({
      tx,
      runFirst: async () => {
        const memberships = await this.groupMemberRepo.listByTmb({ tmbId, tx });
        if (memberships.length === 0) {
          return new Set<string>();
        }
        return this.memberGroupRepo.findTeamMemberGroupIds({
          teamId,
          groupIds: memberships.map((item) => item.groupId),
          tx
        });
      },
      runSecond: () =>
        this.memberGroupRepo.findIdByTeamAndName({
          teamId,
          name: DefaultGroupName,
          tx
        })
    });

    if (defaultGroupId !== null) {
      memberGroupIds.add(defaultGroupId);
    }
    return Array.from(memberGroupIds);
  }
}

export const memberGroupService = new MemberGroupService();
