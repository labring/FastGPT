import { IncomingMessage } from 'http';
import { Socket } from 'net';
import z from 'zod';
import { serviceEnv } from '@fastgpt/service/env';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import {
  TeamApikeyCreateRoleVal,
  TeamAppCreateRoleVal,
  TeamDatasetCreateRoleVal,
  TeamManageRoleVal,
  TeamSkillCreateRoleVal
} from '@fastgpt/global/support/permission/user/constant';

import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { AuthUserTypeEnum, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { defineRepoToken, injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely, createOceanBaseTestHarness } from '@fastgpt/dal/db/testing';
import { extractOceanBaseCreateTableNames } from '@fastgpt/dal/testing/schemaGuard';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getTmbPermission } from '@fastgpt/service/support/permission/controller';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import {
  getGroupsByTmbId,
  getTeamDefaultGroup
} from '@fastgpt/service/support/permission/memberGroup/controllers';
import { memberGroupService } from '@fastgpt/service/support/permission/memberGroup/service';
import { createTeamDefaultGroup } from '@fastgpt/service/support/permission/memberGroup/teamDefaultGroup';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import {
  findOneResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

  afterEach(async () => {
    setDefaultPermissionsEnabled(originalDefaultPermissionsEnabled);
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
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

    const group = await runInTransaction(async (tx) => {
      const group = await createTeamDefaultGroup({ teamId, tx });
      const role = await getTmbPermission({
        resourceType: PerResourceTypeEnum.team,
        teamId,
        tmbId: String(new Types.ObjectId()),
        tx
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
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId,
        userId: new Types.ObjectId().toHexString(),
        name: 'Member',
        nameSortKey: buildTeamMemberNameSortKey('Member'),
        status: TeamMemberStatusEnum.active
      }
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
      runInTransaction(async (tx) => {
        await createTeamDefaultGroup({ teamId, tx });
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
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId,
        userId: new Types.ObjectId().toHexString(),
        name: 'Group Member',
        nameSortKey: buildTeamMemberNameSortKey('Group Member'),
        status: TeamMemberStatusEnum.active
      }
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

    const txGroups = await runInTransaction(async (tx) => {
      await createTeamDefaultGroup({ teamId, tx });
      return getGroupsByTmbId({ tmbId: String(member._id), teamId, tx });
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
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: teamObjectId.toHexString(),
        userId: new Types.ObjectId().toHexString(),
        name: 'Legacy ObjectId Member',
        nameSortKey: buildTeamMemberNameSortKey('Legacy ObjectId Member'),
        status: TeamMemberStatusEnum.active
      }
    });
    const runtimeOidAsString = z.custom<string>((val) => val instanceof Types.ObjectId);
    const runtimeTeamId = runtimeOidAsString.parse(teamObjectId);
    const runtimeTmbId = runtimeOidAsString.parse(new Types.ObjectId(member._id));

    const createdDefault = await createTeamDefaultGroup({ teamId: runtimeTeamId });
    expect(createdDefault.teamId).toBe(teamObjectId.toHexString());

    const fetchedDefault = await getTeamDefaultGroup({ teamId: runtimeTeamId });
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
        tmbId: member._id,
        role: GroupMemberRole.admin
      }
    });

    const groups = await getGroupsByTmbId({
      teamId: runtimeTeamId,
      tmbId: runtimeTmbId
    });
    expect(groups.map((g) => g.name).sort()).toEqual(
      [DefaultGroupName, 'Legacy Compat Group'].sort()
    );

    const role = await getTmbPermission({
      resourceType: PerResourceTypeEnum.team,
      teamId: runtimeTeamId,
      tmbId: runtimeTmbId
    });
    expect(role).toBe(defaultBasicRole);
  });

  it('preserves inherited permissions, membership IDs, and ownership transfer for legacy default and normal groups with corrupted updateTime', async () => {
    const teamObjectId = new Types.ObjectId();
    const teamId = teamObjectId.toHexString();
    const corruptedDefaultGroupId = new Types.ObjectId();
    const corruptedNormalGroupId = new Types.ObjectId();

    const [member, receiver] = await injectRepo(TeamMemberRepoToken).createMany({
      items: [
        {
          teamId,
          userId: new Types.ObjectId().toHexString(),
          name: 'Corrupted Group Member',
          nameSortKey: buildTeamMemberNameSortKey('Corrupted Group Member'),
          status: TeamMemberStatusEnum.active
        },
        {
          teamId,
          userId: new Types.ObjectId().toHexString(),
          name: 'Transfer Receiver',
          nameSortKey: buildTeamMemberNameSortKey('Transfer Receiver'),
          status: TeamMemberStatusEnum.active
        }
      ]
    });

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

  it('authGroupMemberRole fails closed (403) for ordinary members with unknown DB role while still allowing team managers', async () => {
    const { authGroupMemberRole } = await vi.importActual<
      typeof import('@fastgpt/service/support/permission/memberGroup/controllers')
    >('@fastgpt/service/support/permission/memberGroup/controllers');

    const team = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Cross Version Role Team',
        ownerId: new Types.ObjectId().toHexString(),
        avatar: '/imgs/team.png'
      }
    });
    const teamId = String(team._id);
    const [manager, ordinary] = await injectRepo(TeamMemberRepoToken).createMany({
      items: [
        {
          teamId,
          userId: new Types.ObjectId().toHexString(),
          name: 'Team Manager',
          nameSortKey: buildTeamMemberNameSortKey('Team Manager'),
          status: TeamMemberStatusEnum.active
        },
        {
          teamId,
          userId: new Types.ObjectId().toHexString(),
          name: 'Ordinary Member',
          nameSortKey: buildTeamMemberNameSortKey('Ordinary Member'),
          status: TeamMemberStatusEnum.active
        }
      ]
    });
    const customGroup = await injectRepo(MemberGroupRepoToken).create({
      data: { teamId, name: 'Cross Version Role Group' }
    });
    await insertResourcePermissionDocs([
      {
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(manager._id),
        resourceType: PerResourceTypeEnum.team,
        permission: TeamManageRoleVal
      }
    ]);
    await connectionMongo.connection.collection('team_group_members').insertMany([
      {
        groupId: new Types.ObjectId(customGroup._id),
        tmbId: new Types.ObjectId(manager._id),
        role: 'future_role'
      },
      {
        groupId: new Types.ObjectId(customGroup._id),
        tmbId: new Types.ObjectId(ordinary._id),
        role: 'future_role'
      }
    ]);

    const req = new IncomingMessage(new Socket());
    const buildCert = (member: {
      _id: string;
      userId: string;
    }): Awaited<ReturnType<typeof parseHeaderCert>> => ({
      userId: member.userId,
      teamId,
      tmbId: member._id,
      appId: '',
      authType: AuthUserTypeEnum.token,
      sourceName: undefined,
      legacyAppId: undefined,
      parsedAppId: undefined,
      apiKeyAuthProxy: undefined,
      apiKeyId: undefined,
      apiKeyType: undefined,
      boundAppId: undefined,
      apikey: '',
      isRoot: false,
      sessionId: 'test-session',
      session: undefined
    });

    vi.mocked(parseHeaderCert).mockResolvedValueOnce(buildCert(manager));
    const managerAuth = await authGroupMemberRole({
      req,
      authToken: true,
      groupId: customGroup._id,
      role: [GroupMemberRole.owner, GroupMemberRole.admin]
    });
    expect(managerAuth.permission.hasManagePer).toBe(true);

    vi.mocked(parseHeaderCert).mockResolvedValueOnce(buildCert(ordinary));
    await expect(
      authGroupMemberRole({
        req,
        authToken: true,
        groupId: customGroup._id,
        role: [GroupMemberRole.owner, GroupMemberRole.admin]
      })
    ).rejects.toBe(TeamErrEnum.unAuthTeam);
  });

  it('routes all-OB combinations to OceanBase, executes createTeamDefaultGroup atomically without external tx, and rejects genuinely mixed repos fail-closed in hybrid mode', async () => {
    const mongoOnlyTestRepoToken = defineRepoToken('TestMongoOnlyRepo', { mongo: () => ({}) });
    const teamId = String(new Types.ObjectId());
    await closeDbRuntime();

    const mockOb = createMockOceanBaseKysely((query) =>
      query.sql.toLowerCase().startsWith('select')
        ? { rows: [] }
        : { rows: [], numAffectedRows: BigInt(1) }
    );
    const obTxSpy = vi.fn(async ({ execute }) => execute(mockOb.db));
    const mongoStartSessionSpy = vi.spyOn(connectionMongo, 'startSession');

    try {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        transactionRunner: obTxSpy
      });
      expect(getDbRuntime().dialect).toBe('oceanbase');
      expect(getDbRuntime('mongo').dialect).toBe('mongo');

      // 1. 全适配组合（MemberGroup+GroupMember / Org+OrgMember / MemberGroup+ResourcePermission / MemberGroup+TmpData）在混合模式下自动路由 OceanBase
      const groupDialect = await runInTransaction(async (tx) => tx.dialect, {
        repos: [MemberGroupRepoToken, GroupMemberRepoToken]
      });
      const orgDialect = await runInTransaction(async (tx) => tx.dialect, {
        repos: [OrgRepoToken, OrgMemberRepoToken]
      });
      const defaultGroupDialect = await runInTransaction(async (tx) => tx.dialect, {
        repos: [MemberGroupRepoToken, ResourcePermissionRepoToken]
      });
      const memberGroupTmpDataDialect = await runInTransaction(async (tx) => tx.dialect, {
        repos: [MemberGroupRepoToken, TmpDataRepoToken]
      });
      expect(groupDialect).toBe('oceanbase');
      expect(orgDialect).toBe('oceanbase');
      expect(defaultGroupDialect).toBe('oceanbase');
      expect(memberGroupTmpDataDialect).toBe('oceanbase');
      expect(obTxSpy).toHaveBeenCalledTimes(4);
      expect(mongoStartSessionSpy).not.toHaveBeenCalled();

      // 2. 混用 OB-capable MemberGroup 与专用 Mongo-only 测试仓储：在写前即拒绝
      const mixedAttempt = runInTransaction(async () => undefined, {
        repos: [MemberGroupRepoToken, mongoOnlyTestRepoToken]
      });
      await expect(mixedAttempt).rejects.toThrow(DbConfigurationError);
      await expect(mixedAttempt).rejects.toThrow(
        /Cannot mix oceanbase-capable and mongo-only repositories in a single transaction/
      );
      await expect(mixedAttempt).rejects.toThrow(/TestMongoOnlyRepo/);
      expect(obTxSpy).toHaveBeenCalledTimes(4);
      expect(mongoStartSessionSpy).not.toHaveBeenCalled();
    } finally {
      mongoStartSessionSpy.mockRestore();
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
    }

    // 3. 真实 OceanBase（纯 OB 与 hybrid OB+Mongo）：无外部 tx 时原子提交默认组及可选基础权限，失败时双表同步回滚
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error(
          'FASTGPT_TEST_OCEANBASE_URI is required when FASTGPT_TEST_REQUIRED_OCEANBASE=1'
        );
      }
      const created = await createTeamDefaultGroup({ teamId });
      expect(created.name).toBe(DefaultGroupName);
      return;
    }

    const requiredTables = ['team_member_groups', 'resource_permissions'] as const;
    const requiredTableSet = new Set<string>(requiredTables);
    const requiredDdls = coreOceanBaseDdls.filter((ddl) =>
      extractOceanBaseCreateTableNames(ddl).some((name) => requiredTableSet.has(name))
    );
    const obHarness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [...requiredTables],
      ddls: requiredDdls
    });

    const originalMongoUri = process.env.MONGODB_URI;
    try {
      const dbRow = await obHarness.db
        .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
        .executeTakeFirstOrThrow();
      const parsedUrl = new URL(obUri);
      parsedUrl.pathname = `/${dbRow.db}`;
      const obUrl = parsedUrl.toString();

      for (const mode of ['pure-oceanbase', 'hybrid'] as const) {
        if (mode === 'pure-oceanbase') {
          delete process.env.MONGODB_URI;
        } else {
          if (!originalMongoUri) {
            throw new Error('MONGODB_URI must be set by test setup to verify hybrid mode');
          }
          process.env.MONGODB_URI = originalMongoUri;
        }
        await closeDbRuntime();
        configureDalRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: obUrl,
          ...(mode === 'hybrid' ? { requireLegacyMongo: true } : {})
        });
        if (mode === 'pure-oceanbase') {
          expect(() => getDbRuntime('mongo')).toThrow(DbConfigurationError);
        } else {
          expect(getDbRuntime('mongo').dialect).toBe('mongo');
        }

        // 3a. 关闭基础权限：仅提交默认组
        const queryDb = getOceanBaseExecutor<Record<string, any>>();
        setDefaultPermissionsEnabled(false);
        const disabledTeamId = String(new Types.ObjectId());
        const disabledGroup = await createTeamDefaultGroup({ teamId: disabledTeamId });
        expect(disabledGroup.name).toBe(DefaultGroupName);
        expect(
          await queryDb
            .selectFrom('team_member_groups')
            .select('_id')
            .where('team_id', '=', disabledTeamId)
            .execute()
        ).toHaveLength(1);
        expect(
          await queryDb
            .selectFrom('resource_permissions')
            .select('_id')
            .where('team_id', '=', disabledTeamId)
            .execute()
        ).toHaveLength(0);

        // 3b. 启用基础权限：无外部 tx 下默认组与基础权限原子提交
        setDefaultPermissionsEnabled(true);
        const commitTeamId = String(new Types.ObjectId());
        const committedGroup = await createTeamDefaultGroup({ teamId: commitTeamId });
        expect(committedGroup.name).toBe(DefaultGroupName);
        const committedPerms = await injectRepo(ResourcePermissionRepoToken).findByResource({
          teamId: commitTeamId,
          resourceType: PerResourceTypeEnum.team
        });
        expect(committedPerms).toHaveLength(1);
        expect(committedPerms[0]).toMatchObject({
          teamId: commitTeamId,
          groupId: committedGroup._id,
          permission: defaultBasicRole
        });

        // 3c. 基础权限写入失败：先透传真实写入（验证事务内已落库），再抛错验证默认组与权限行一同回滚
        const rollbackTeamId = String(new Types.ObjectId());
        const realUpdateTeamCollaborator =
          resourcePermissionService.updateTeamCollaborator.bind(resourcePermissionService);
        const updateSpy = vi
          .spyOn(resourcePermissionService, 'updateTeamCollaborator')
          .mockImplementationOnce(async (params) => {
            await realUpdateTeamCollaborator(params);
            const activeTxDb = getOceanBaseExecutor<Record<string, any>>({ tx: params.tx });
            expect(
              await activeTxDb
                .selectFrom('resource_permissions')
                .select('_id')
                .where('team_id', '=', rollbackTeamId)
                .execute()
            ).toHaveLength(1);
            throw new Error('injected permission failure');
          });
        await expect(createTeamDefaultGroup({ teamId: rollbackTeamId })).rejects.toThrow(
          'injected permission failure'
        );
        updateSpy.mockRestore();
        expect(
          await queryDb
            .selectFrom('team_member_groups')
            .select('_id')
            .where('team_id', '=', rollbackTeamId)
            .execute()
        ).toHaveLength(0);
        expect(
          await queryDb
            .selectFrom('resource_permissions')
            .select('_id')
            .where('team_id', '=', rollbackTeamId)
            .execute()
        ).toHaveLength(0);
      }
    } finally {
      if (originalMongoUri === undefined) {
        delete process.env.MONGODB_URI;
      } else {
        process.env.MONGODB_URI = originalMongoUri;
      }
      setDefaultPermissionsEnabled(false);
      await closeDbRuntime();
      await obHarness.close();
      configureDalRuntime({ dialect: 'mongo' });
    }

    // 4. 恢复 Mongo 模式后 createTeamDefaultGroup 正常完成
    const created = await createTeamDefaultGroup({ teamId });
    expect(created.name).toBe(DefaultGroupName);
  }, 120_000);
});
