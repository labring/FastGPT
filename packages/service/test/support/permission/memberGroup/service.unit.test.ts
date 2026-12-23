import { describe, expect, it, vi } from 'vitest';
import type {
  GroupMemberDTO,
  GroupMemberRepository
} from '@fastgpt/dal/db/repos/groupMember/repo.type';
import type {
  MemberGroupRepository,
  MemberGroupSummaryDTO
} from '@fastgpt/dal/db/repos/memberGroup/repo.type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { MemberGroupService } from '@fastgpt/service/support/permission/memberGroup/service';

const createStubMemberGroupRepo = (
  overrides: Partial<MemberGroupRepository> = {}
): MemberGroupRepository => ({
  findDisplayById: vi.fn(),
  findSummaryById: vi.fn(),
  findIdByTeamAndName: vi.fn(),
  ensureDefaultGroup: vi.fn(),
  findTeamMemberGroupIds: vi.fn(),
  listIdsByTeam: vi.fn(),
  listSummariesByIds: vi.fn(),
  listDisplaysByIds: vi.fn(),
  listSummariesByTeam: vi.fn(),
  listByTeam: vi.fn(),
  findDisplayPageByTeam: vi.fn(),
  create: vi.fn(),
  updateNonDefaultById: vi.fn(),
  updateDefaultGroupAvatar: vi.fn(),
  deleteById: vi.fn(),
  deleteByTeam: vi.fn(),
  ...overrides
});

const createStubGroupMemberRepo = (
  overrides: Partial<GroupMemberRepository> = {}
): GroupMemberRepository => ({
  findByGroupAndTmb: vi.fn(),
  findDisplayByGroupAndTmb: vi.fn(),
  listByTmb: vi.fn(),
  listByGroupIds: vi.fn(),
  listDisplayByGroupIds: vi.fn(),
  listDisplayByGroupId: vi.fn(),
  create: vi.fn(),
  replaceByGroup: vi.fn(),
  transferOwner: vi.fn(),
  reassignOwnerForGroups: vi.fn(),
  deleteByGroupIds: vi.fn(),
  deleteByTmb: vi.fn(),
  ...overrides
});

const makeGroup = (
  overrides: Partial<MemberGroupSummaryDTO> & { teamId: string; name: string }
): MemberGroupSummaryDTO => ({
  _id: createEntityId(),
  ...overrides
});

const makeMembership = (
  overrides: Partial<GroupMemberDTO> & { groupId: string; tmbId: string }
): GroupMemberDTO => ({
  _id: createEntityId(),
  role: GroupMemberRole.member,
  ...overrides
});

const withFakeTx = async <T>(fn: (tx: DbSession) => Promise<T>): Promise<T> => {
  const managed = createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  });
  try {
    return await fn(managed.session);
  } finally {
    managed.dispose('committed');
  }
};

describe('MemberGroupService (L0 unit)', () => {
  it('resolves member groups via batch lookup with teamId, deduplicates default group, and respects role filters', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const customGroup = makeGroup({ teamId, name: 'Engineering' });
    const defaultGroup = makeGroup({ teamId, name: DefaultGroupName });
    const danglingGroupId = createEntityId();

    const listByTmb = vi
      .fn()
      .mockResolvedValue([
        makeMembership({ groupId: customGroup._id, tmbId, role: GroupMemberRole.owner }),
        makeMembership({ groupId: defaultGroup._id, tmbId, role: GroupMemberRole.member }),
        makeMembership({ groupId: danglingGroupId, tmbId, role: GroupMemberRole.member })
      ]);
    const listSummariesByIds = vi.fn().mockResolvedValue([customGroup, defaultGroup]);
    const ensureDefaultGroup = vi.fn().mockResolvedValue(defaultGroup);

    const service = new MemberGroupService({
      memberGroupRepo: createStubMemberGroupRepo({ listSummariesByIds, ensureDefaultGroup }),
      groupMemberRepo: createStubGroupMemberRepo({ listByTmb })
    });

    // 无 role 筛选：批量回表带 teamId、合并默认组并去重、自动忽略失效 groupId
    const allGroups = await service.getGroupsByTmbId({ tmbId, teamId });
    expect(allGroups).toEqual([customGroup, defaultGroup]);
    expect(listSummariesByIds).toHaveBeenCalledWith({
      teamId,
      groupIds: [customGroup._id, defaultGroup._id, danglingGroupId],
      tx: undefined
    });
    expect(ensureDefaultGroup).toHaveBeenCalledWith({ teamId, tx: undefined });

    // 指定 role 筛选：跳过默认组查询
    ensureDefaultGroup.mockClear();
    listByTmb.mockResolvedValueOnce([
      makeMembership({ groupId: customGroup._id, tmbId, role: GroupMemberRole.owner })
    ]);
    listSummariesByIds.mockResolvedValueOnce([customGroup]);
    const ownerGroups = await service.getGroupsByTmbId({
      tmbId,
      teamId,
      role: [GroupMemberRole.owner]
    });
    expect(ownerGroups).toEqual([customGroup]);
    expect(ensureDefaultGroup).not.toHaveBeenCalled();

    // 空 role 数组：直接短路，不查成员关系也不查默认组
    listByTmb.mockClear();
    expect(await service.getGroupsByTmbId({ tmbId, teamId, role: [] })).toEqual([]);
    expect(listByTmb).not.toHaveBeenCalled();
    expect(ensureDefaultGroup).not.toHaveBeenCalled();
  });

  it('serializes getGroupsByTmbId reads when tx is provided', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const defaultGroup = makeGroup({ teamId, name: DefaultGroupName });
    const callOrder: string[] = [];

    const service = new MemberGroupService({
      memberGroupRepo: createStubMemberGroupRepo({
        ensureDefaultGroup: vi.fn(async () => {
          callOrder.push('ensureDefaultGroup');
          return defaultGroup;
        })
      }),
      groupMemberRepo: createStubGroupMemberRepo({
        listByTmb: vi.fn(async () => {
          callOrder.push('listByTmb:start');
          await Promise.resolve();
          callOrder.push('listByTmb:end');
          return [];
        })
      })
    });

    const result = await withFakeTx((tx) => service.getGroupsByTmbId({ tmbId, teamId, tx }));
    expect(result).toEqual([defaultGroup]);
    expect(callOrder).toEqual(['listByTmb:start', 'listByTmb:end', 'ensureDefaultGroup']);
  });

  it('transfers owned member groups within the team and returns transferred resource items', async () => {
    const teamId = createEntityId();
    const fromTmbId = createEntityId();
    const toTmbId = createEntityId();
    const groupA = makeGroup({ teamId, name: 'Group A' });
    const foreignGroupId = createEntityId();

    const reassignOwnerForGroups = vi.fn().mockResolvedValue(1);
    const invalidateMemberModelsCache = vi.fn().mockResolvedValue(undefined);
    const service = new MemberGroupService({
      memberGroupRepo: createStubMemberGroupRepo({
        listSummariesByIds: vi.fn().mockResolvedValue([groupA])
      }),
      groupMemberRepo: createStubGroupMemberRepo({
        listByTmb: vi.fn().mockResolvedValue([
          makeMembership({ groupId: groupA._id, tmbId: fromTmbId, role: GroupMemberRole.owner }),
          makeMembership({
            groupId: foreignGroupId,
            tmbId: fromTmbId,
            role: GroupMemberRole.owner
          })
        ]),
        reassignOwnerForGroups
      }),
      invalidateMemberModelsCache
    });

    const transferred = await withFakeTx(async (tx) => {
      const items = await service.transferOwnedMemberGroups({
        teamId,
        fromTmbId,
        toTmbId,
        tx
      });
      expect(reassignOwnerForGroups).toHaveBeenCalledWith({
        groupIds: [groupA._id],
        fromTmbId,
        toTmbId,
        tx
      });
      expect(invalidateMemberModelsCache).toHaveBeenCalledWith({ teamId, tx });
      return items;
    });
    expect(transferred).toEqual([{ kind: 'group', name: 'Group A' }]);
  });

  it('reads member group IDs purely read-only via findMemberGroupIds without initializing missing default group', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const groupA = createEntityId();
    const defaultGroup = makeGroup({ teamId, name: DefaultGroupName });
    const ensureDefaultGroup = vi.fn();

    const service = new MemberGroupService({
      memberGroupRepo: createStubMemberGroupRepo({
        findTeamMemberGroupIds: vi.fn().mockResolvedValue(new Set([groupA])),
        findIdByTeamAndName: vi.fn().mockResolvedValue(defaultGroup._id),
        ensureDefaultGroup
      }),
      groupMemberRepo: createStubGroupMemberRepo({
        listByTmb: vi.fn().mockResolvedValue([makeMembership({ groupId: groupA, tmbId })])
      })
    });

    const ids = await withFakeTx((tx) => service.findMemberGroupIds({ teamId, tmbId, tx }));
    expect(ids.sort()).toEqual([groupA, defaultGroup._id].sort());
    expect(ensureDefaultGroup).not.toHaveBeenCalled();
  });
});
