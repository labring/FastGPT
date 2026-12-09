import { serviceEnv } from '@fastgpt/service/env';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import {
  TeamApikeyCreateRoleVal,
  TeamAppCreateRoleVal,
  TeamDatasetCreateRoleVal,
  TeamSkillCreateRoleVal
} from '@fastgpt/global/support/permission/user/constant';

import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { getTmbPermission } from '@fastgpt/service/support/permission/controller';
import {
  getGroupsByTmbId,
  getTeamDefaultGroup
} from '@fastgpt/service/support/permission/memberGroup/controllers';
import { memberGroupService } from '@fastgpt/service/support/permission/memberGroup/service';
import { createTeamDefaultGroup } from '@fastgpt/service/support/permission/memberGroup/teamDefaultGroup';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
import {
  findOneResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

const originalDefaultPermissionsEnabled = serviceEnv.DEFAULT_TEAM_BASIC_PERMISSIONS_ENABLED;
const defaultBasicRole =
  TeamAppCreateRoleVal |
  TeamSkillCreateRoleVal |
  TeamDatasetCreateRoleVal |
  TeamApikeyCreateRoleVal;
const setDefaultPermissionsEnabled = (enabled: boolean) =>
  Reflect.set(serviceEnv, 'DEFAULT_TEAM_BASIC_PERMISSIONS_ENABLED', enabled);

describe('createTeamDefaultGroup', () => {
  beforeEach(() => {
    setDefaultPermissionsEnabled(false);
  });

  afterEach(() => {
    setDefaultPermissionsEnabled(originalDefaultPermissionsEnabled);
    vi.restoreAllMocks();
  });

  it('creates only the default group when basic permissions are disabled', async () => {
    const teamId = String(new Types.ObjectId());

    const group = await createTeamDefaultGroup({
      teamId,
      avatar: '/default-team.svg'
    });

    expect(group).toMatchObject({
      name: DefaultGroupName,
      avatar: '/default-team.svg'
    });
    await expect(findOneResourcePermissionDoc({ teamId })).resolves.toBeNull();
  });

  it('grants the configured basic roles using the caller transaction', async () => {
    setDefaultPermissionsEnabled(true);
    const teamId = String(new Types.ObjectId());

    const group = await mongoSessionRun(async (session) => {
      const group = await createTeamDefaultGroup({ teamId, session });
      const role = await getTmbPermission({
        resourceType: PerResourceTypeEnum.team,
        teamId,
        tmbId: String(new Types.ObjectId()),
        session
      });

      // 权限读取必须能看到事务内新建的默认组和 ACL，且不会在事务外补建默认组。
      expect(role).toBe(defaultBasicRole);
      return group;
    });
    const permissionRow = await findOneResourcePermissionDoc({
      teamId,
      groupId: group._id,
      resourceType: 'team',
      resourceId: null
    });

    expect(permissionRow?.permission).toBe(defaultBasicRole);

    const permission = new TeamPermission({ role: permissionRow?.permission });
    expect(permission.hasAppCreatePer).toBe(true);
    expect(permission.hasSkillCreatePer).toBe(true);
    expect(permission.hasDatasetCreatePer).toBe(true);
    expect(permission.hasApikeyCreatePer).toBe(true);
    expect(permission.hasManagePer).toBe(false);
  });

  it('allows an ordinary member to inherit the default group basic permissions', async () => {
    setDefaultPermissionsEnabled(true);
    const teamId = String(new Types.ObjectId());
    const member = await MongoTeamMember.create({
      teamId,
      userId: new Types.ObjectId(),
      name: 'Member',
      status: 'active'
    });
    await createTeamDefaultGroup({ teamId });

    const role = await getTmbPermission({
      resourceType: PerResourceTypeEnum.team,
      teamId,
      tmbId: String(member._id)
    });
    const permission = new TeamPermission({ role });

    expect(role).toBe(defaultBasicRole);
    expect(permission.hasAppCreatePer).toBe(true);
    expect(permission.hasSkillCreatePer).toBe(true);
    expect(permission.hasDatasetCreatePer).toBe(true);
    expect(permission.hasApikeyCreatePer).toBe(true);
    expect(permission.hasManagePer).toBe(false);
  });

  it('rolls back the group and permissions when the caller transaction fails', async () => {
    setDefaultPermissionsEnabled(true);
    const teamId = String(new Types.ObjectId());

    await expect(
      mongoSessionRun(async (session) => {
        await createTeamDefaultGroup({ teamId, session });
        throw new Error('caller transaction failed');
      })
    ).rejects.toThrow('caller transaction failed');

    await expect(
      Promise.all([
        injectRepo(MemberGroupRepoToken).findIdByTeamAndName({ teamId, name: DefaultGroupName }),
        findOneResourcePermissionDoc({ teamId, resourceType: 'team' })
      ])
    ).resolves.toEqual([null, null]);
  });

  it('rolls back the default group when permission initialization fails', async () => {
    setDefaultPermissionsEnabled(true);
    const teamId = String(new Types.ObjectId());
    vi.spyOn(resourcePermissionService, 'updateTeamCollaborator').mockRejectedValueOnce(
      new Error('permission write failed')
    );

    await expect(createTeamDefaultGroup({ teamId })).rejects.toThrow('permission write failed');
    await expect(
      injectRepo(MemberGroupRepoToken).findIdByTeamAndName({ teamId, name: DefaultGroupName })
    ).resolves.toBeNull();
  });

  it('reads member groups and default group cleanly via getGroupsByTmbId both inside and outside a transaction', async () => {
    const teamId = String(new Types.ObjectId());
    const member = await MongoTeamMember.create({
      teamId,
      userId: new Types.ObjectId(),
      name: 'Group Member',
      role: 'member',
      status: 'active'
    });
    const customGroup = await injectRepo(MemberGroupRepoToken).create({
      data: {
        teamId,
        name: 'Engineering'
      }
    });
    await injectRepo(GroupMemberRepoToken).create({
      data: {
        groupId: customGroup._id,
        tmbId: String(member._id),
        role: GroupMemberRole.owner
      }
    });

    const txGroups = await mongoSessionRun(async (session) => {
      await createTeamDefaultGroup({ teamId, session });
      return getGroupsByTmbId({ tmbId: String(member._id), teamId, session });
    });
    expect(txGroups.map((g) => g.name).sort()).toEqual([DefaultGroupName, 'Engineering'].sort());

    const ownerOnlyGroups = await getGroupsByTmbId({
      tmbId: String(member._id),
      teamId,
      role: [GroupMemberRole.owner]
    });
    expect(ownerOnlyGroups.map((g) => g.name)).toEqual(['Engineering']);
  });

  it('normalizes legacy runtime ObjectId inputs across compatibility entrypoints without throwing or dropping group memberships', async () => {
    setDefaultPermissionsEnabled(true);
    const teamObjectId = new Types.ObjectId();
    const member = await MongoTeamMember.create({
      teamId: teamObjectId,
      userId: new Types.ObjectId(),
      name: 'Legacy ObjectId Member',
      role: 'member',
      status: 'active'
    });
    // Mongoose Document 的 TS 声明为 string，但运行时实际持有 ObjectId 实例。
    expect(member.teamId).toBeInstanceOf(Types.ObjectId);
    expect(member._id).toBeInstanceOf(Types.ObjectId);

    const createdDefault = await createTeamDefaultGroup({ teamId: member.teamId });
    expect(createdDefault.teamId).toBe(teamObjectId.toHexString());

    const fetchedDefault = await getTeamDefaultGroup({ teamId: member.teamId });
    expect(fetchedDefault._id).toBe(createdDefault._id);

    const customGroup = await injectRepo(MemberGroupRepoToken).create({
      data: {
        teamId: teamObjectId.toHexString(),
        name: 'Legacy Compat Group'
      }
    });
    await injectRepo(GroupMemberRepoToken).create({
      data: {
        groupId: customGroup._id,
        tmbId: String(member._id),
        role: GroupMemberRole.admin
      }
    });

    const groups = await getGroupsByTmbId({
      teamId: member.teamId,
      tmbId: member._id
    });
    expect(groups.map((g) => g.name).sort()).toEqual(
      [DefaultGroupName, 'Legacy Compat Group'].sort()
    );

    const role = await getTmbPermission({
      resourceType: PerResourceTypeEnum.team,
      teamId: member.teamId,
      tmbId: member._id
    });
    expect(role).toBe(defaultBasicRole);
  });

  it('preserves inherited permissions, membership IDs, and ownership transfer for legacy default and normal groups with corrupted updateTime', async () => {
    const teamObjectId = new Types.ObjectId();
    const teamId = teamObjectId.toHexString();
    const corruptedDefaultGroupId = new Types.ObjectId();
    const corruptedNormalGroupId = new Types.ObjectId();

    const [member, receiver] = await MongoTeamMember.create([
      {
        teamId: teamObjectId,
        userId: new Types.ObjectId(),
        name: 'Corrupted Group Member',
        role: 'member',
        status: 'active'
      },
      {
        teamId: teamObjectId,
        userId: new Types.ObjectId(),
        name: 'Transfer Receiver',
        role: 'member',
        status: 'active'
      }
    ]);

    // 写入与仓储契约测试一致的历史损坏非空 updateTime 样本，同时覆盖默认组与普通组
    await connectionMongo.connection.collection('team_member_groups').insertMany([
      {
        _id: corruptedDefaultGroupId,
        teamId: teamObjectId,
        name: DefaultGroupName,
        avatar: '/imgs/default.png',
        updateTime: 'not-a-date'
      },
      {
        _id: corruptedNormalGroupId,
        teamId: teamObjectId,
        name: 'Corrupted UpdateTime Group',
        avatar: '/imgs/old.png',
        updateTime: 'not-a-date'
      }
    ]);
    await injectRepo(GroupMemberRepoToken).create({
      data: {
        groupId: corruptedNormalGroupId.toHexString(),
        tmbId: String(member._id),
        role: GroupMemberRole.owner
      }
    });
    await insertResourcePermissionDocs([
      {
        teamId: teamObjectId,
        groupId: corruptedDefaultGroupId,
        resourceType: PerResourceTypeEnum.team,
        permission: TeamAppCreateRoleVal
      },
      {
        teamId: teamObjectId,
        groupId: corruptedNormalGroupId,
        resourceType: PerResourceTypeEnum.team,
        permission: TeamDatasetCreateRoleVal
      }
    ]);

    // 1. 鉴权回表保留损坏 updateTime 的默认组与普通组，继承权限不丢失
    const groups = await getGroupsByTmbId({
      teamId,
      tmbId: String(member._id)
    });
    expect(groups.map((item) => item._id).sort()).toEqual(
      [corruptedDefaultGroupId.toHexString(), corruptedNormalGroupId.toHexString()].sort()
    );
    const inheritedPermission = await getTmbPermission({
      resourceType: PerResourceTypeEnum.team,
      teamId,
      tmbId: String(member._id)
    });
    expect(inheritedPermission).toBe(TeamAppCreateRoleVal | TeamDatasetCreateRoleVal);

    // 2. 纯只读权威 ID 查询（离职交接前置）同时保留默认组与普通组
    const authoritativeIds = await memberGroupService.findMemberGroupIds({
      teamId,
      tmbId: String(member._id)
    });
    expect(authoritativeIds.sort()).toEqual(
      [corruptedDefaultGroupId.toHexString(), corruptedNormalGroupId.toHexString()].sort()
    );

    // 3. 离职交接同样保留损坏 updateTime 的普通组所有权转移
    const transferred = await runInTransaction(
      (tx) =>
        memberGroupService.transferOwnedMemberGroups({
          teamId,
          fromTmbId: String(member._id),
          toTmbId: String(receiver._id),
          tx
        }),
      { repos: [MemberGroupRepoToken, GroupMemberRepoToken] }
    );
    expect(transferred).toEqual([{ kind: 'group', name: 'Corrupted UpdateTime Group' }]);
    const receiverMembership = await injectRepo(GroupMemberRepoToken).findByGroupAndTmb({
      groupId: corruptedNormalGroupId.toHexString(),
      tmbId: String(receiver._id)
    });
    expect(receiverMembership?.role).toBe(GroupMemberRole.owner);
  });
});
