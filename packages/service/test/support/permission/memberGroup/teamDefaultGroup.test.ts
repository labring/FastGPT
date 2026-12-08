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
import { Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';

import { injectRepo } from '@fastgpt/dal/db/container';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { getTmbPermission } from '@fastgpt/service/support/permission/controller';
import {
  getGroupsByTmbId,
  getTeamDefaultGroup
} from '@fastgpt/service/support/permission/memberGroup/controllers';
import { createTeamDefaultGroup } from '@fastgpt/service/support/permission/memberGroup/teamDefaultGroup';
import { resourcePermissionRepo } from '@fastgpt/service/support/permission/repository/resourcePermissionRepo';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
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
    await expect(MongoResourcePermission.findOne({ teamId }).lean()).resolves.toBeNull();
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
    const permissionRow = await MongoResourcePermission.findOne({
      teamId,
      groupId: group._id,
      resourceType: 'team',
      resourceId: null
    }).lean();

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
        injectRepo(MemberGroupRepoToken).findByTeamAndName({ teamId, name: DefaultGroupName }),
        MongoResourcePermission.findOne({ teamId, resourceType: 'team' }).lean()
      ])
    ).resolves.toEqual([null, null]);
  });

  it('rolls back the default group when permission initialization fails', async () => {
    setDefaultPermissionsEnabled(true);
    const teamId = String(new Types.ObjectId());
    vi.spyOn(resourcePermissionRepo, 'updateCollaborator').mockRejectedValueOnce(
      new Error('permission write failed')
    );

    await expect(createTeamDefaultGroup({ teamId })).rejects.toThrow('permission write failed');
    await expect(
      injectRepo(MemberGroupRepoToken).findByTeamAndName({ teamId, name: DefaultGroupName })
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
});
