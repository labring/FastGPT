import {
  TeamApikeyCreateRoleVal,
  TeamAppCreateRoleVal,
  TeamDatasetCreateRoleVal,
  TeamSkillCreateRoleVal
} from '@fastgpt/global/support/permission/user/constant';

import type { TeamRepository } from '@fastgpt/dal/db/repos/team/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { connectionMongo } from '@fastgpt/service/common/mongo';

import { findOneResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import {
  TeamMemberCollectionName,
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

const teamRepoOverrides = vi.hoisted<Partial<TeamRepository>>(() => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'TeamRepository',
    overrides: teamRepoOverrides
  });
});

vi.resetModules();

const [
  { serviceEnv },
  { injectRepo },
  { MemberGroupRepoToken },
  { OrgRepoToken },
  { TeamRepoToken },
  { TeamMemberRepoToken },
  { UserRepoToken },
  { mongoSessionRun },
  { resourcePermissionService },
  {
    assertTargetMemberNotRoot,
    countEffectiveTeamMembers,
    createDefaultTeam,
    createUserLoginTeam,
    ensureRootTeamMember,
    getForeignRootMemberInfo,
    getTeamOwner,
    getTmbInfoByTmbId,
    updateTeam
  },
  { checkTeamMemberLimit },
  walletSubUtils
] = await Promise.all([
  import('@fastgpt/service/env'),
  import('@fastgpt/dal/db/container'),
  import('@fastgpt/dal/db/repos/memberGroup/repo'),
  import('@fastgpt/dal/db/repos/org/repo'),
  import('@fastgpt/dal/db/repos/team/repo'),
  import('@fastgpt/dal/db/repos/teamMember/repo'),
  import('@fastgpt/dal/db/repos/user/repo'),
  import('@fastgpt/service/common/mongo/sessionRun'),
  import('@fastgpt/service/support/permission/resourcePermissionService'),
  import('@fastgpt/service/support/user/team/controller'),
  import('@fastgpt/service/support/permission/teamLimit'),
  import('@fastgpt/service/support/wallet/sub/utils')
]);

const originalDefaultPermissionsEnabled = serviceEnv.DEFAULT_TEAM_BASIC_PERMISSIONS_ENABLED;
const defaultBasicRole =
  TeamAppCreateRoleVal |
  TeamSkillCreateRoleVal |
  TeamDatasetCreateRoleVal |
  TeamApikeyCreateRoleVal;
const setDefaultPermissionsEnabled = (enabled: boolean) =>
  Reflect.set(serviceEnv, 'DEFAULT_TEAM_BASIC_PERMISSIONS_ENABLED', enabled);

describe('createDefaultTeam', () => {
  beforeEach(() => {
    setDefaultPermissionsEnabled(true);
  });

  afterEach(() => {
    setDefaultPermissionsEnabled(originalDefaultPermissionsEnabled);
    vi.restoreAllMocks();
  });

  it('creates the root team and initializes its default group permissions', async () => {
    const owner = await injectRepo(UserRepoToken).create({
      data: {
        username: 'root-team-owner',
        password: 'password'
      }
    });

    const member = await mongoSessionRun((session) =>
      createDefaultTeam({
        userId: String(owner._id),
        teamName: 'Root team',
        avatar: '/root-team.svg',
        session
      })
    );
    const teamId = String(member?.teamId);
    const [team, defaultGroupId, rootOrg] = await Promise.all([
      injectRepo(TeamRepoToken).findById({ id: teamId }),
      injectRepo(MemberGroupRepoToken).findIdByTeamAndName({ teamId, name: DefaultGroupName }),
      injectRepo(OrgRepoToken).findRootByTeam({ teamId })
    ]);
    const group = defaultGroupId
      ? await injectRepo(MemberGroupRepoToken).findDisplayById({ id: defaultGroupId, teamId })
      : null;
    const permission = await findOneResourcePermissionDoc({
      teamId,
      groupId: group?._id,
      resourceType: 'team',
      resourceId: null
    });

    expect(member).toMatchObject({ name: 'Owner', role: 'owner', status: 'active' });
    expect(team).toMatchObject({ name: 'Root team', avatar: '/root-team.svg' });
    expect(String(team?.ownerId)).toBe(String(owner._id));
    expect(group).toMatchObject({ name: DefaultGroupName, avatar: '/root-team.svg' });
    expect(rootOrg).not.toBeNull();
    expect(permission?.permission).toBe(defaultBasicRole);
  });

  it('rolls back the root team when default permission initialization fails', async () => {
    const owner = await injectRepo(UserRepoToken).create({
      data: {
        username: 'root-team-rollback-owner',
        password: 'password'
      }
    });
    vi.spyOn(resourcePermissionService, 'updateTeamCollaborator').mockRejectedValueOnce(
      new Error('permission write failed')
    );

    await expect(
      mongoSessionRun((session) =>
        createDefaultTeam({
          userId: String(owner._id),
          teamName: 'Rollback root team',
          session
        })
      )
    ).rejects.toThrow('permission write failed');

    await expect(
      Promise.all([
        injectRepo(TeamRepoToken).findOldestByOwner({ ownerId: String(owner._id) }),
        injectRepo(TeamMemberRepoToken).findFirstByUser({ userId: String(owner._id) }),
        connectionMongo.connection
          .collection('team_member_groups')
          .findOne({ teamId: { $ne: null } }),
        findOneResourcePermissionDoc({ teamId: { $ne: null } }),
        connectionMongo.connection.collection('team_orgs').findOne({ teamId: { $ne: null } })
      ])
    ).resolves.toEqual([null, null, null, null, null]);
  });
});

describe('createUserLoginTeam', () => {
  afterEach(() => {
    setDefaultPermissionsEnabled(originalDefaultPermissionsEnabled);
  });

  it.each([true, false])(
    'applies default group creation permissions to ordinary members when enabled is %s',
    async (enabled) => {
      setDefaultPermissionsEnabled(enabled);
      const userRepo = injectRepo(UserRepoToken);
      const owner = await userRepo.create({
        data: { username: 'fallback-owner', password: 'password' }
      });
      const user = await userRepo.create({
        data: { username: 'fallback-member', password: 'password' }
      });

      const ownerTmbId = await mongoSessionRun((session) =>
        createUserLoginTeam({ userId: String(owner._id), username: owner.username, session })
      );
      const ownerTmb = await injectRepo(TeamMemberRepoToken).findTeamIdById({ id: ownerTmbId });
      expect(ownerTmb).not.toBeNull();
      const teamId = ownerTmb!.teamId;
      const groupId = await injectRepo(MemberGroupRepoToken).findIdByTeamAndName({
        teamId,
        name: DefaultGroupName
      });
      expect(groupId).not.toBeNull();
      const acl = await findOneResourcePermissionDoc({
        teamId,
        groupId: groupId!,
        resourceType: 'team',
        resourceId: null
      });
      const member = await injectRepo(TeamMemberRepoToken).create({
        data: {
          teamId,
          userId: String(user._id),
          name: 'Member',
          nameSortKey: buildTeamMemberNameSortKey('Member'),
          status: TeamMemberStatusEnum.active
        }
      });
      const { permission } = await getTmbInfoByTmbId({ tmbId: member._id });

      expect(acl?.permission ?? null).toBe(enabled ? defaultBasicRole : null);
      expect(permission).toMatchObject({
        hasAppCreatePer: enabled,
        hasSkillCreatePer: enabled,
        hasDatasetCreatePer: enabled,
        hasApikeyCreatePer: enabled,
        hasManagePer: false
      });
    }
  );

  it('rolls back the fallback team and default permissions with the caller transaction', async () => {
    setDefaultPermissionsEnabled(true);
    const owner = await injectRepo(UserRepoToken).create({
      data: { username: 'fallback-rollback', password: 'password' }
    });

    await expect(
      mongoSessionRun(async (session) => {
        await createUserLoginTeam({ userId: String(owner._id), username: owner.username, session });
        throw new Error('caller transaction failed');
      })
    ).rejects.toThrow('caller transaction failed');

    await expect(
      Promise.all([
        injectRepo(TeamRepoToken).findOldestByOwner({ ownerId: String(owner._id) }),
        injectRepo(TeamMemberRepoToken).findFirstByUser({ userId: String(owner._id) }),
        connectionMongo.connection.collection('team_member_groups').findOne({}),
        findOneResourcePermissionDoc({}),
        connectionMongo.connection.collection('team_orgs').findOne({}),
        connectionMongo.connection.collection('team_subscriptions').findOne({})
      ])
    ).resolves.toEqual([null, null, null, null, null, null]);
  });
});

describe('updateTeam', () => {
  afterEach(() => {
    resetDalRepoOverrides(teamRepoOverrides);
    vi.restoreAllMocks();
  });

  it('clears the AI account without an empty $set', async () => {
    const teamRepo = injectRepo(TeamRepoToken);
    const team = await teamRepo.create({
      data: {
        name: 'AI account team',
        openaiAccount: { key: 'existing-key', baseUrl: 'https://api.openai.com/v1' }
      }
    });
    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const update = vi.fn(
      (params: Parameters<TeamRepository['updateSettingsAndReturnPreviousAvatarById']>[0]) =>
        actualContainer.injectRepo(TeamRepoToken).updateSettingsAndReturnPreviousAvatarById(params)
    );
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    await updateTeam({ teamId: team._id, openaiAccount: { key: '', baseUrl: '' } });

    expect(update).toHaveBeenCalledExactlyOnceWith({
      id: team._id,
      data: { openaiAccount: { key: '', baseUrl: '' } },
      tx: expect.anything()
    });
    expect((await teamRepo.findById({ id: team._id }))?.openaiAccount).toBeUndefined();
  });

  it('clears a workflow variable without an empty $set', async () => {
    const teamRepo = injectRepo(TeamRepoToken);
    const team = await teamRepo.create({
      data: {
        name: 'Workflow variable team',
        externalWorkflowVariables: { testVar: 'existing-value' }
      }
    });
    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const update = vi.fn(
      (params: Parameters<TeamRepository['updateSettingsAndReturnPreviousAvatarById']>[0]) =>
        actualContainer.injectRepo(TeamRepoToken).updateSettingsAndReturnPreviousAvatarById(params)
    );
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    await updateTeam({
      teamId: team._id,
      externalWorkflowVariable: { key: 'testVar', value: '' }
    });

    expect(update).toHaveBeenCalledExactlyOnceWith({
      id: team._id,
      data: { externalWorkflowVariable: { key: 'testVar', value: '' } },
      tx: expect.anything()
    });
    expect(
      (await teamRepo.findById({ id: team._id }))?.externalWorkflowVariables
    ).not.toHaveProperty('testVar');
  });

  it('reads the team without issuing an empty update', async () => {
    const teamRepo = injectRepo(TeamRepoToken);
    const team = await teamRepo.create({ data: { name: 'Unchanged team' } });
    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const update = vi.fn(
      (params: Parameters<TeamRepository['updateSettingsAndReturnPreviousAvatarById']>[0]) =>
        actualContainer.injectRepo(TeamRepoToken).updateSettingsAndReturnPreviousAvatarById(params)
    );
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    await updateTeam({ teamId: team._id });

    expect(update).toHaveBeenCalledExactlyOnceWith({
      id: team._id,
      data: {},
      tx: expect.anything()
    });
    expect((await teamRepo.findById({ id: team._id }))?.name).toBe('Unchanged team');
  });

  it('preserves non-empty team updates', async () => {
    const teamRepo = injectRepo(TeamRepoToken);
    const team = await teamRepo.create({ data: { name: 'Original team' } });
    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const update = vi.fn(
      (params: Parameters<TeamRepository['updateSettingsAndReturnPreviousAvatarById']>[0]) =>
        actualContainer.injectRepo(TeamRepoToken).updateSettingsAndReturnPreviousAvatarById(params)
    );
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    await updateTeam({ teamId: team._id, name: 'Renamed team' });

    expect(update).toHaveBeenCalledExactlyOnceWith({
      id: team._id,
      data: { name: 'Renamed team' },
      tx: expect.anything()
    });
    expect((await teamRepo.findById({ id: team._id }))?.name).toBe('Renamed team');
  });
});

describe('root cross-team member helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('provisions a persistent JIT root member without overwriting tenant team owner', async () => {
    const [rootUser, tenantOwner] = await injectRepo(UserRepoToken).createMany({
      items: [
        { username: 'root', password: 'password' },
        { username: 'tenant-alice', password: 'password' }
      ]
    });
    const tenantTeam = await injectRepo(TeamRepoToken).create({
      data: {
        ownerId: tenantOwner._id,
        name: 'Alice Tenant Team'
      }
    });
    const tenantOwnerTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(tenantTeam._id),
        userId: String(tenantOwner._id),
        name: 'Alice',
        nameSortKey: buildTeamMemberNameSortKey('Alice'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        isSetMemberName: true
      }
    });

    const { team, tmb } = await ensureRootTeamMember({
      targetTeamId: String(tenantTeam._id),
      rootUserId: String(rootUser._id)
    });

    expect(String(team._id)).toBe(String(tenantTeam._id));
    expect(tmb.status).toBe(TeamMemberStatusEnum.active);
    expect(tmb.name).toBe('root');
    expect(tmb.isSetMemberName).toBe(true);
    expect(tmb.lastSwitchTime).toBeInstanceOf(Date);
    // 跨租户团队不应持久化写入 role='owner'，保证真实 owner 唯一
    expect(tmb.role).toBeUndefined();

    const resolvedOwner = await getTeamOwner(String(tenantTeam._id));
    expect(String(resolvedOwner?._id)).toBe(String(tenantOwnerTmb._id));

    const rootTmbInfo = await getTmbInfoByTmbId({ tmbId: String(tmb._id) });
    expect(rootTmbInfo.permission.isOwner).toBe(true);
    expect(rootTmbInfo.permission.hasManagePer).toBe(true);

    // 真实事务内传入 session 读取 tmb 信息（经 runMongoSessionTasks 串行执行）结果一致
    const txRootTmbInfo = await mongoSessionRun((session) =>
      getTmbInfoByTmbId({ tmbId: String(tmb._id), session })
    );
    expect(txRootTmbInfo.permission.isOwner).toBe(true);
    expect(txRootTmbInfo.permission.hasManagePer).toBe(true);
    expect(txRootTmbInfo.teamId).toBe(String(tenantTeam._id));
  });

  it('reactivates non-active root member and preserves owner role on root own team', async () => {
    const rootUser = await injectRepo(UserRepoToken).create({
      data: { username: 'root', password: 'password' }
    });
    const rootOwnTeam = await injectRepo(TeamRepoToken).create({
      data: {
        ownerId: rootUser._id,
        name: 'Root Own Team'
      }
    });
    await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(rootOwnTeam._id),
        userId: String(rootUser._id),
        name: 'Owner',
        nameSortKey: buildTeamMemberNameSortKey('Owner'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.forbidden,
        isSetMemberName: true
      }
    });

    const { tmb } = await ensureRootTeamMember({
      targetTeamId: String(rootOwnTeam._id),
      rootUserId: String(rootUser._id)
    });

    expect(tmb.status).toBe(TeamMemberStatusEnum.active);
    expect(tmb.role).toBe(TeamMemberRoleEnum.owner);
  });

  it('rejects deleted or missing teams and recovers from duplicate-key race', async () => {
    const [rootUser, tenantOwner] = await injectRepo(UserRepoToken).createMany({
      items: [
        { username: 'root', password: 'password' },
        { username: 'race-owner', password: 'password' }
      ]
    });
    const deletedTeam = await injectRepo(TeamRepoToken).create({
      data: {
        ownerId: tenantOwner._id,
        name: 'Deleted Team',
        deleteTime: new Date()
      }
    });

    await expect(
      ensureRootTeamMember({
        targetTeamId: String(deletedTeam._id),
        rootUserId: String(rootUser._id)
      })
    ).rejects.toBe(CommonErrEnum.invalidResource);

    const activeTeam = await injectRepo(TeamRepoToken).create({
      data: {
        ownerId: tenantOwner._id,
        name: 'Race Team'
      }
    });
    await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(activeTeam._id),
        userId: String(rootUser._id),
        name: 'root',
        nameSortKey: buildTeamMemberNameSortKey('root'),
        status: TeamMemberStatusEnum.leave,
        isSetMemberName: true
      }
    });

    const teamMemberModel = connectionMongo.connection.models[TeamMemberCollectionName];
    const origFindOneAndUpdate = teamMemberModel.findOneAndUpdate.bind(teamMemberModel);
    vi.spyOn(teamMemberModel, 'findOneAndUpdate')
      .mockImplementationOnce((() => ({
        lean: () => Promise.reject(Object.assign(new Error('dup key'), { code: 11000 }))
      })) as any)
      .mockImplementation(origFindOneAndUpdate as any);

    const recovered = await ensureRootTeamMember({
      targetTeamId: String(activeTeam._id),
      rootUserId: String(rootUser._id)
    });
    expect(recovered.tmb.status).toBe(TeamMemberStatusEnum.active);
  });

  it('excludes foreign root JIT, pendingLeave, and leave members from seat counts while counting active and forbidden', async () => {
    const [rootUser, tenantOwner, forbiddenUser, pendingLeaveUser, leftUser] = await injectRepo(
      UserRepoToken
    ).createMany({
      items: [
        { username: 'root', password: 'password' },
        { username: 'quota-owner', password: 'password' },
        { username: 'quota-forbidden', password: 'password' },
        { username: 'quota-pending-leave', password: 'password' },
        { username: 'quota-left', password: 'password' }
      ]
    });
    const tenantTeam = await injectRepo(TeamRepoToken).create({
      data: {
        ownerId: tenantOwner._id,
        name: 'Quota Team'
      }
    });
    await injectRepo(TeamMemberRepoToken).createMany({
      items: [
        {
          teamId: String(tenantTeam._id),
          userId: String(tenantOwner._id),
          name: 'Owner',
          nameSortKey: buildTeamMemberNameSortKey('Owner'),
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active
        },
        {
          teamId: String(tenantTeam._id),
          userId: String(forbiddenUser._id),
          name: 'Bob',
          nameSortKey: buildTeamMemberNameSortKey('Bob'),
          status: TeamMemberStatusEnum.forbidden
        },
        {
          teamId: String(tenantTeam._id),
          userId: String(pendingLeaveUser._id),
          name: 'Pending',
          nameSortKey: buildTeamMemberNameSortKey('Pending'),
          status: TeamMemberStatusEnum.pendingLeave
        },
        {
          teamId: String(tenantTeam._id),
          userId: String(leftUser._id),
          name: 'Left',
          nameSortKey: buildTeamMemberNameSortKey('Left'),
          status: TeamMemberStatusEnum.leave
        }
      ]
    });

    // 即使团队套餐上限为 2（已满员），root 仍可进入，且有效席位数仅计 active + forbidden（共 2）
    vi.spyOn(walletSubUtils, 'getTeamStandPlan').mockResolvedValue({
      standard: { maxTeamMember: 2 }
    } as any);

    await ensureRootTeamMember({
      targetTeamId: String(tenantTeam._id),
      rootUserId: String(rootUser._id)
    });

    expect(await countEffectiveTeamMembers(String(tenantTeam._id))).toBe(2);
    await expect(checkTeamMemberLimit(String(tenantTeam._id), 0)).resolves.toBeUndefined();
    await expect(checkTeamMemberLimit(String(tenantTeam._id), 1)).rejects.toBe(
      TeamErrEnum.teamOverSize
    );
  });

  it('protects root member from mutation and identifies foreign root info accurately', async () => {
    const [rootUser, tenantOwner] = await injectRepo(UserRepoToken).createMany({
      items: [
        { username: 'root', password: 'password' },
        { username: 'guard-owner', password: 'password' }
      ]
    });
    const teamRepo = injectRepo(TeamRepoToken);
    const [rootTeam, tenantTeam] = await Promise.all([
      teamRepo.create({ data: { ownerId: rootUser._id, name: 'Root Team' } }),
      teamRepo.create({ data: { ownerId: tenantOwner._id, name: 'Guard Tenant Team' } })
    ]);
    const tenantOwnerTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(tenantTeam._id),
        userId: String(tenantOwner._id),
        name: 'Guard Owner',
        nameSortKey: buildTeamMemberNameSortKey('Guard Owner'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active
      }
    });
    const { tmb: rootTmb } = await ensureRootTeamMember({
      targetTeamId: String(tenantTeam._id),
      rootUserId: String(rootUser._id)
    });

    expect(await getForeignRootMemberInfo(String(rootTeam._id))).toBeNull();
    expect(await getForeignRootMemberInfo(String(tenantTeam._id))).toEqual({
      rootUserId: String(rootUser._id),
      rootTmbId: String(rootTmb._id),
      rootStatus: TeamMemberStatusEnum.active
    });

    await expect(
      assertTargetMemberNotRoot({ tmbIds: [String(tenantOwnerTmb._id)] })
    ).resolves.toBeUndefined();
    await expect(assertTargetMemberNotRoot({ tmbIds: [String(rootTmb._id)] })).rejects.toBe(
      TeamErrEnum.unPermission
    );
    await expect(assertTargetMemberNotRoot({ userIds: [String(rootUser._id)] })).rejects.toBe(
      TeamErrEnum.unPermission
    );
  });
});
