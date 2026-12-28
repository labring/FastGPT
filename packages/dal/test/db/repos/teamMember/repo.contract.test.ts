import { sql } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import {
  LEGACY_TEAM_MEMBER_WAITING_STATUS,
  type CreateTeamMemberWriteInput,
  type TeamMemberRepository
} from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  TeamMemberCollectionName,
  teamMemberMongoCollection
} from '../../../../db/repos/teamMember/mongo/schema';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';
import {
  TEAM_MEMBER_OCEANBASE_DDL,
  TeamMemberTableName,
  type TeamMemberDatabase
} from '../../../../db/repos/teamMember/oceanbase/table';

const backends = createContractBackends({
  mongoCollections: [teamMemberMongoCollection],
  oceanBaseTables: [TeamMemberTableName],
  oceanBaseDdls: [TEAM_MEMBER_OCEANBASE_DDL]
});

describe.each(backends)('TeamMemberRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: TeamMemberRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(TeamMemberRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('handles create, chunked ordered createMany, unique (userId, teamId) conflict, and concurrent upserts', async () => {
    const teamId = createEntityId();
    const userA = createEntityId();

    const created = await repo.create({
      data: {
        teamId: teamId.toUpperCase(),
        userId: userA.toUpperCase(),
        name: 'Alice',
        nameSortKey: '0:a:1:alice',
        isSetMemberName: true,
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        avatar: '/avatar/alice.png'
      }
    });
    expect(created.teamId).toBe(teamId);
    expect(created.userId).toBe(userA);
    expect(created.name).toBe('Alice');
    expect(created.role).toBe(TeamMemberRoleEnum.owner);
    expect(created.status).toBe(TeamMemberStatusEnum.active);
    expect('nameSortKey' in created).toBe(false);
    expect('defaultTeam' in created).toBe(false);

    // 全空格 name 即使带有效排序键也必须按 Mongoose required+trim 语义拒绝写入且零残留
    const whitespaceUser = createEntityId();
    await expect(
      repo.create({
        data: {
          teamId,
          userId: whitespaceUser,
          name: '   ',
          nameSortKey: '0:w:1:ws',
          status: TeamMemberStatusEnum.active
        }
      })
    ).rejects.toThrow(/name.*required/i);
    expect(await repo.findIdByTeamAndUser({ teamId, userId: whitespaceUser })).toBeNull();
    await expect(
      repo.createMany({
        items: [
          {
            teamId,
            userId: whitespaceUser,
            name: ' \t ',
            nameSortKey: '0:w:1:ws',
            status: TeamMemberStatusEnum.active
          }
        ]
      })
    ).rejects.toThrow(/name.*required/i);
    expect(await repo.findIdByTeamAndUser({ teamId, userId: whitespaceUser })).toBeNull();

    // 重复 (userId, teamId) 映射为 DbUniqueConflictError
    await expect(
      repo.create({
        data: {
          teamId,
          userId: userA,
          status: TeamMemberStatusEnum.active
        }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    // 空数组安全返回且跨分片 (>500) 有序创建
    expect(await repo.createMany({ items: [] })).toEqual([]);
    const bulkCount = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const bulkUsers = Array.from({ length: bulkCount }, () => createEntityId());
    const insertedBulk = await repo.createMany({
      items: bulkUsers.map((uid, idx) => ({
        teamId,
        userId: uid,
        name: `User-${idx}`,
        nameSortKey: `0:u:${String(idx).padStart(4, '0')}`,
        status: TeamMemberStatusEnum.active
      }))
    });
    expect(insertedBulk).toHaveLength(bulkCount);
    expect(insertedBulk.map((item) => item.userId)).toEqual(bulkUsers);

    // listActiveTeamIdsByUserPage 稳定游标分页（按 teamId 升序，不漏不重；OceanBase 适配拆分至独立 PR）
    if (repo.listActiveTeamIdsByUserPage) {
      const listPage = repo.listActiveTeamIdsByUserPage.bind(repo);
      const pagedUser = createEntityId();
      const pagedTeamIds = [createEntityId(), createEntityId(), createEntityId()].sort();
      for (const tid of pagedTeamIds) {
        await repo.create({
          data: {
            teamId: tid,
            userId: pagedUser,
            name: 'paged',
            nameSortKey: '0:p:paged',
            status: TeamMemberStatusEnum.active
          }
        });
      }
      const page1 = await listPage({ userId: pagedUser, limit: 2 });
      expect(page1.items.map((r) => r.teamId)).toEqual(pagedTeamIds.slice(0, 2));
      expect(page1.nextCursorTeamId).toBe(pagedTeamIds[1]);
      const page2 = await listPage({
        userId: pagedUser,
        cursorTeamId: page1.nextCursorTeamId,
        limit: 2
      });
      expect(page2.items.map((r) => r.teamId)).toEqual(pagedTeamIds.slice(2));
      expect(page2.nextCursorTeamId).toBeUndefined();
      expect(await listPage({ userId: 'bad', limit: 2 })).toEqual({
        items: []
      });
      expect(await listPage({ userId: pagedUser, cursorTeamId: 'bad', limit: 2 })).toEqual({
        items: []
      });

      // Mongo 非 ObjectId 脏 teamId 行位于页首时不能导致提前截断
      if (ctx.dialect === 'mongo') {
        const dirtyPagedUser = createEntityId();
        const dirtyValidTeams = [
          '507f1f77bcf86cd799000010',
          '507f1f77bcf86cd799000020',
          '507f1f77bcf86cd799000030'
        ];
        for (const tid of dirtyValidTeams) {
          await repo.create({
            data: {
              teamId: tid,
              userId: dirtyPagedUser,
              name: 'dirty-page-valid',
              nameSortKey: '0:d:valid',
              status: TeamMemberStatusEnum.active
            }
          });
        }
        await ctx.insertRawRow({
          table: TeamMemberCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: 'bad-team-id',
            userId: new Types.ObjectId(dirtyPagedUser),
            name: 'dirty-head',
            status: TeamMemberStatusEnum.active
          }
        });
        const collectedDirty: string[] = [];
        let dirtyCursor: string | undefined;
        for (let i = 0; i < 5; i++) {
          const res = await listPage({
            userId: dirtyPagedUser,
            ...(dirtyCursor ? { cursorTeamId: dirtyCursor } : {}),
            limit: 1
          });
          collectedDirty.push(...res.items.map((r) => r.teamId));
          if (!res.nextCursorTeamId) break;
          dirtyCursor = res.nextCursorTeamId;
        }
        expect(collectedDirty).toEqual(dirtyValidTeams);
      }
    }

    // upsertRootMember 创建与并发收敛
    const rootTeam = createEntityId();
    const rootUser = createEntityId();
    const switchAt = new Date('2026-12-01T00:00:00.000Z');
    const [r1, r2] = await Promise.all([
      repo.upsertRootMember({
        teamId: rootTeam,
        userId: rootUser,
        isOwner: true,
        lastSwitchTime: switchAt,
        nameSortKey: '0:r:1:root',
        avatar: '/avatar/root.png'
      }),
      repo.upsertRootMember({
        teamId: rootTeam,
        userId: rootUser,
        isOwner: true,
        lastSwitchTime: switchAt,
        nameSortKey: '0:r:1:root',
        avatar: '/avatar/root.png'
      })
    ]);
    expect(r1._id).toBe(r2._id);
    expect(r1.role).toBe(TeamMemberRoleEnum.owner);
    expect(r1.name).toBe('root');

    // upsertActiveMemberOnInvitation 创建与重激活
    const invUser = createEntityId();
    const invited = await repo.upsertActiveMemberOnInvitation({
      teamId,
      userId: invUser,
      name: 'Invitee',
      nameSortKey: '0:i:1:invitee',
      isSetMemberName: true
    });
    const invFull = await repo.findByTeamAndId({ teamId, id: invited._id });
    expect(invFull?.status).toBe(TeamMemberStatusEnum.active);
    expect(invFull?.name).toBe('Invitee');

    // 对齐 Mongo Schema `trim: true`：4 处更新/upsert 名称写入均去除首尾空格
    const trimmedInvUser = createEntityId();
    const trimmedInvited = await repo.upsertActiveMemberOnInvitation({
      teamId,
      userId: trimmedInvUser,
      name: '  InvitedName  ',
      nameSortKey: '0:i:1:invitedname',
      isSetMemberName: true
    });
    expect((await repo.findByTeamAndId({ teamId, id: trimmedInvited._id }))?.name).toBe(
      'InvitedName'
    );
    await repo.upsertActiveMemberOnInvitation({
      teamId,
      userId: trimmedInvUser,
      name: '  InvitedName  ',
      nameSortKey: '0:i:1:invitedname',
      isSetMemberName: true
    });
    expect((await repo.findByTeamAndId({ teamId, id: trimmedInvited._id }))?.name).toBe(
      'InvitedName'
    );

    await repo.updateNameById({
      id: trimmedInvited._id,
      name: '  UpdatedById  ',
      nameSortKey: '0:u:1:updatedbyid',
      isSetMemberName: true
    });
    expect((await repo.findByTeamAndId({ teamId, id: trimmedInvited._id }))?.name).toBe(
      'UpdatedById'
    );

    expect(
      await repo.updateNameByTeamAndId({
        teamId,
        id: trimmedInvited._id,
        name: '  UpdatedByTeam  ',
        nameSortKey: '0:u:1:updatedbyteam',
        isSetMemberName: true
      })
    ).toBe(true);
    expect((await repo.findByTeamAndId({ teamId, id: trimmedInvited._id }))?.name).toBe(
      'UpdatedByTeam'
    );

    await repo.updateNameByUserId({
      userId: trimmedInvUser,
      name: '  UpdatedByUser  ',
      nameSortKey: '0:u:1:updatedbyuser',
      isSetMemberName: true,
      updateTime: new Date('2026-12-01T00:00:00.000Z')
    });
    expect((await repo.findByTeamAndId({ teamId, id: trimmedInvited._id }))?.name).toBe(
      'UpdatedByUser'
    );
  });

  it('supports narrow projections, raw legacy/dirty read resilience, and invalid ID guards', async () => {
    const teamId = createEntityId();
    const ownerUserId = createEntityId();
    const ownerTmbId = createEntityId();
    const pendingUserId = createEntityId();
    const pendingTmbId = createEntityId();
    const dirtyUserId = createEntityId();
    const dirtyTmbId = createEntityId();
    const legacyFallbackUserId = createEntityId();
    const legacyFallbackTmbId = createEntityId();

    const ownerDoc = await repo.create({
      data: {
        _id: ownerTmbId,
        teamId,
        userId: ownerUserId,
        name: 'Owner',
        nameSortKey: '0:o:1:owner',
        isSetMemberName: true,
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        avatar: '/owner.png'
      }
    });
    expect(ownerDoc._id).toBe(ownerTmbId);

    await repo.create({
      data: {
        _id: pendingTmbId,
        teamId,
        userId: pendingUserId,
        name: 'Pending',
        nameSortKey: '0:p:1:pending',
        status: TeamMemberStatusEnum.pendingLeave,
        forbiddenBeforePendingLeave: false
      }
    });

    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(dirtyTmbId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(dirtyUserId),
              name: 12345,
              avatar: null,
              role: 'legacy_member',
              status: 'unknown_future_status',
              nameSortKey: '0:z:legacy',
              defaultTeam: true
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: dirtyTmbId,
              team_id: teamId,
              user_id: dirtyUserId,
              name: null,
              avatar: null,
              role: 'legacy_member',
              status: 'unknown_future_status',
              name_sort_key: Buffer.from('0:z:legacy', 'utf8')
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(legacyFallbackTmbId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(legacyFallbackUserId),
              name: null,
              role: 'legacy_member',
              status: 'unknown_future_status',
              nameSortKey: '0:m:1:member',
              defaultTeam: true
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: legacyFallbackTmbId,
              team_id: teamId,
              user_id: legacyFallbackUserId,
              name: null,
              role: 'legacy_member',
              status: 'unknown_future_status',
              name_sort_key: Buffer.from('0:m:1:member', 'utf8')
            }
          }
    );

    // 窄读视图与非法 ID 守卫
    expect(await repo.findByTeamAndId({ teamId, id: 'invalid' })).toBeNull();
    expect(await repo.findUserIdById({ id: 'invalid' })).toBeNull();
    expect(await repo.findFirstByUser({ userId: 'invalid' })).toBeNull();
    expect(await repo.findUserIdById({ id: ownerTmbId })).toEqual({
      _id: ownerTmbId,
      userId: ownerUserId
    });
    expect(await repo.findUserAndAvatarById({ id: ownerTmbId })).toEqual({
      _id: ownerTmbId,
      userId: ownerUserId,
      avatar: '/owner.png'
    });
    expect(await repo.findTeamIdById({ id: ownerTmbId })).toEqual({
      _id: ownerTmbId,
      teamId
    });
    expect(await repo.findDisplayById({ id: ownerTmbId })).toEqual({
      _id: ownerTmbId,
      name: 'Owner',
      avatar: '/owner.png'
    });
    expect(await repo.findDisplayById({ id: ownerTmbId, teamId })).toEqual({
      _id: ownerTmbId,
      name: 'Owner',
      avatar: '/owner.png'
    });
    expect(await repo.findDisplayById({ id: ownerTmbId, teamId: createEntityId() })).toBeNull();
    expect(await repo.findDisplayById({ id: ownerTmbId, teamId: 'invalid' })).toBeNull();
    expect(await repo.findTeamDisplayById({ id: ownerTmbId })).toEqual({
      _id: ownerTmbId,
      teamId,
      name: 'Owner'
    });
    expect(await repo.findIdentityById({ id: ownerTmbId })).toEqual({
      _id: ownerTmbId,
      teamId,
      userId: ownerUserId
    });
    expect(await repo.findIdentityAndNameById({ id: ownerTmbId })).toEqual({
      _id: ownerTmbId,
      teamId,
      userId: ownerUserId,
      name: 'Owner'
    });
    expect(await repo.findDisplayWithUserByTeamAndId({ teamId, id: ownerTmbId })).toEqual({
      _id: ownerTmbId,
      name: 'Owner',
      avatar: '/owner.png',
      userId: ownerUserId
    });
    expect(await repo.findActiveIdByIdAndTeam({ id: ownerTmbId, teamId })).toBe(ownerTmbId);
    expect(await repo.findActiveIdByIdAndTeam({ id: pendingTmbId, teamId })).toBeNull();
    expect(
      await repo.findActiveOrPendingLeaveSessionById({ id: pendingTmbId, allowPendingLeave: true })
    ).not.toBeNull();
    expect(
      await repo.findActiveOrPendingLeaveSessionById({ id: pendingTmbId, allowPendingLeave: false })
    ).toBeNull();
    expect(await repo.findOwnerDisplayByTeam({ teamId })).toEqual({
      _id: ownerTmbId,
      name: 'Owner',
      avatar: '/owner.png'
    });
    expect(await repo.findActiveForTransfer({ teamId })).toEqual({
      _id: ownerTmbId,
      userId: ownerUserId,
      role: TeamMemberRoleEnum.owner,
      name: 'Owner'
    });
    expect(await repo.existsByUser({ userId: ownerUserId })).toBe(true);
    expect(await repo.existsByUser({ userId: 'invalid' })).toBe(false);
    expect(await repo.existsByIdsAndUser({ ids: [ownerTmbId, 'bad'], userId: ownerUserId })).toBe(
      true
    );

    // Lookup map / set
    expect(
      await repo.findActiveTeamMemberIdsByUserIds({
        teamId,
        userIds: [ownerUserId, pendingUserId, 'invalid']
      })
    ).toEqual(new Map([[ownerUserId, ownerTmbId]]));
    expect(
      await repo.findActiveTeamMemberIds({
        teamId,
        tmbIds: [ownerTmbId, pendingTmbId, 'invalid']
      })
    ).toEqual(new Set([ownerTmbId]));

    const secondTeamId = createEntityId();
    const secondOwnerUserId = createEntityId();
    await repo.create({
      data: {
        teamId: secondTeamId,
        userId: secondOwnerUserId,
        name: 'Second Team Left',
        nameSortKey: '0:s:second',
        status: TeamMemberStatusEnum.leave
      }
    });
    const multiTeamMemberships = await repo.listMembershipsByTeamIds({
      teamIds: [teamId, secondTeamId, 'invalid']
    });
    expect(
      multiTeamMemberships.some(
        (m) => m._id === ownerTmbId && m.status === TeamMemberStatusEnum.active
      )
    ).toBe(true);
    expect(
      multiTeamMemberships.some(
        (m) => m._id === pendingTmbId && m.status === TeamMemberStatusEnum.pendingLeave
      )
    ).toBe(true);
    expect(
      multiTeamMemberships.some(
        (m) =>
          m.teamId === secondTeamId &&
          m.userId === secondOwnerUserId &&
          m.status === TeamMemberStatusEnum.leave
      )
    ).toBe(true);

    // 脏数据行保留：绝不因非字符串/空值展示脏值或未知枚举值丢行
    const auditRows = await repo.listAuditDisplaysByIds({
      ids: [ownerTmbId, dirtyTmbId, 'invalid']
    });
    expect(auditRows.map((row) => row._id).sort()).toEqual([ownerTmbId, dirtyTmbId].sort());
    const dirtyAudit = auditRows.find((row) => row._id === dirtyTmbId);
    expect(dirtyAudit).toEqual({
      _id: dirtyTmbId,
      name: undefined,
      avatar: undefined,
      status: UNKNOWN_ENUM_VALUE
    });
    expect(await repo.findDisplayById({ id: dirtyTmbId, teamId })).toEqual({
      _id: dirtyTmbId,
      name: undefined,
      avatar: undefined
    });
    expect(await repo.findDisplayById({ id: dirtyTmbId, teamId: createEntityId() })).toBeNull();
    const [legacyFull] = await repo.listByIds({ ids: [legacyFallbackTmbId], teamId });
    expect(legacyFull?.name).toBe('Member');
    expect(legacyFull?.role).toBeUndefined();
    expect(legacyFull?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect('nameSortKey' in (legacyFull ?? {})).toBe(false);
    expect('defaultTeam' in (legacyFull ?? {})).toBe(false);

    // 非字符串或空值 name / avatar 在 listByTeam、findByTeamAndId、listIdsByTeam、findIdentityById 中均不得丢行或抛错
    const badDisplayTmbId = createEntityId();
    const badDisplayUserId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(badDisplayTmbId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(badDisplayUserId),
              name: 99999,
              avatar: { url: 'invalid-object' },
              status: TeamMemberStatusEnum.pendingLeave,
              nameSortKey: '0:b:bad'
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: badDisplayTmbId,
              team_id: teamId,
              user_id: badDisplayUserId,
              name: null,
              avatar: null,
              status: TeamMemberStatusEnum.pendingLeave,
              name_sort_key: Buffer.from('0:b:bad', 'utf8')
            }
          }
    );

    const listedTeam = await repo.listByTeam({ teamId });
    const badListItem = listedTeam.find((m) => m._id === badDisplayTmbId);
    expect(badListItem).toMatchObject({
      _id: badDisplayTmbId,
      teamId,
      userId: badDisplayUserId,
      name: 'Member',
      status: TeamMemberStatusEnum.pendingLeave
    });
    expect(badListItem?.avatar).toBeUndefined();

    const singleTeamItem = await repo.findByTeamAndId({ teamId, id: badDisplayTmbId });
    expect(singleTeamItem?.name).toBe('Member');
    expect(singleTeamItem?.avatar).toBeUndefined();
    expect(await repo.findDisplayById({ id: badDisplayTmbId, teamId })).toEqual({
      _id: badDisplayTmbId,
      name: undefined,
      avatar: undefined
    });

    expect(await repo.listIdsByTeam({ teamId, status: TeamMemberStatusEnum.pendingLeave })).toEqual(
      expect.arrayContaining([pendingTmbId, badDisplayTmbId])
    );

    expect(await repo.findIdentityById({ id: badDisplayTmbId })).toEqual({
      _id: badDisplayTmbId,
      teamId,
      userId: badDisplayUserId
    });

    // findActiveForTransfer 对缺失或非字符串成员名容错降级为 undefined，不抛 DbRecordCorruptedError
    const badTransferTmbId = createEntityId();
    const badTransferUserId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(badTransferTmbId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(badTransferUserId),
              name: { invalid: true },
              status: TeamMemberStatusEnum.active
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: badTransferTmbId,
              team_id: teamId,
              user_id: badTransferUserId,
              name: null,
              status: TeamMemberStatusEnum.active
            }
          }
    );
    expect(await repo.findActiveForTransfer({ teamId, tmbId: badTransferTmbId })).toEqual({
      _id: badTransferTmbId,
      userId: badTransferUserId,
      role: undefined,
      name: undefined
    });

    // listAdminMembershipsByTeam 保留原始 status/role 字符串与 null（隔离脏 name/avatar），且不改变 listByTeam 枚举折叠行为
    const adminInspectTeamId = createEntityId();
    const adminNormalTmbId = createEntityId();
    const adminNormalUserId = createEntityId();
    const adminWaitingTmbId = createEntityId();
    const adminWaitingUserId = createEntityId();
    const adminUnknownTmbId = createEntityId();
    const adminUnknownUserId = createEntityId();
    const adminMissingRoleTmbId = createEntityId();
    const adminMissingRoleUserId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(adminNormalTmbId),
              teamId: new Types.ObjectId(adminInspectTeamId),
              userId: new Types.ObjectId(adminNormalUserId),
              name: 'Admin Owner',
              role: TeamMemberRoleEnum.owner,
              status: TeamMemberStatusEnum.active
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: adminNormalTmbId,
              team_id: adminInspectTeamId,
              user_id: adminNormalUserId,
              name: 'Admin Owner',
              role: TeamMemberRoleEnum.owner,
              status: TeamMemberStatusEnum.active
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(adminWaitingTmbId),
              teamId: new Types.ObjectId(adminInspectTeamId),
              userId: new Types.ObjectId(adminWaitingUserId),
              name: 'Legacy Waiting',
              role: 'member',
              status: LEGACY_TEAM_MEMBER_WAITING_STATUS
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: adminWaitingTmbId,
              team_id: adminInspectTeamId,
              user_id: adminWaitingUserId,
              name: 'Legacy Waiting',
              role: 'member',
              status: LEGACY_TEAM_MEMBER_WAITING_STATUS
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(adminUnknownTmbId),
              teamId: new Types.ObjectId(adminInspectTeamId),
              userId: new Types.ObjectId(adminUnknownUserId),
              name: { corrupted: true },
              avatar: 12345,
              role: null,
              status: 'legacy_unknown_status'
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: adminUnknownTmbId,
              team_id: adminInspectTeamId,
              user_id: adminUnknownUserId,
              name: null,
              avatar: null,
              role: null,
              status: 'legacy_unknown_status'
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(adminMissingRoleTmbId),
              teamId: new Types.ObjectId(adminInspectTeamId),
              userId: new Types.ObjectId(adminMissingRoleUserId),
              name: 'Missing Role',
              status: TeamMemberStatusEnum.active
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: adminMissingRoleTmbId,
              team_id: adminInspectTeamId,
              user_id: adminMissingRoleUserId,
              name: 'Missing Role',
              role: null,
              status: TeamMemberStatusEnum.active
            }
          }
    );

    expect(await repo.listAdminMembershipsByTeam({ teamId: 'invalid' })).toEqual([]);
    const adminMemberships = await repo.listAdminMembershipsByTeam({
      teamId: adminInspectTeamId,
      useReadReplica: true
    });
    expect(adminMemberships).toHaveLength(4);
    expect(adminMemberships).toEqual(
      expect.arrayContaining([
        {
          _id: adminNormalTmbId,
          teamId: adminInspectTeamId,
          userId: adminNormalUserId,
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active
        },
        {
          _id: adminWaitingTmbId,
          teamId: adminInspectTeamId,
          userId: adminWaitingUserId,
          role: 'member',
          status: LEGACY_TEAM_MEMBER_WAITING_STATUS
        },
        {
          _id: adminUnknownTmbId,
          teamId: adminInspectTeamId,
          userId: adminUnknownUserId,
          ...(ctx.dialect === 'mongo' ? { role: null } : {}),
          status: 'legacy_unknown_status'
        },
        {
          _id: adminMissingRoleTmbId,
          teamId: adminInspectTeamId,
          userId: adminMissingRoleUserId,
          status: TeamMemberStatusEnum.active
        }
      ])
    );
    const missingRoleRow = adminMemberships.find((m) => m._id === adminMissingRoleTmbId);
    const nullRoleRow = adminMemberships.find((m) => m._id === adminUnknownTmbId);
    expect(missingRoleRow?.role).toBeUndefined();
    if (ctx.dialect === 'mongo') {
      expect(nullRoleRow?.role).toBeNull();
    } else {
      // OceanBase 方案 A 两态语义：SQL NULL 归约为 undefined。
      expect(nullRoleRow?.role).toBeUndefined();
    }

    // 确认业务枚举读模型 listByTeam 保留未知 status 为 'unknown'（不折叠为 undefined 避免下游误判为缺省 active），非 enum role 降级为 undefined
    const standardList = await repo.listByTeam({ teamId: adminInspectTeamId });
    const unknownInStandard = standardList.find((m) => m._id === adminUnknownTmbId);
    const waitingInStandard = standardList.find((m) => m._id === adminWaitingTmbId);
    expect(unknownInStandard?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(unknownInStandard?.role).toBeUndefined();
    expect(waitingInStandard?.role).toBeUndefined();
    expect(waitingInStandard?.status).toBe(LEGACY_TEAM_MEMBER_WAITING_STATUS);
  });

  it('deduplicates, pins, and sorts accurately across 501+ matchedUserIds and matchedTmbIds in findPage', async () => {
    const teamId = createEntityId();
    const totalMembers = 505;
    const users = Array.from({ length: totalMembers }, () => createEntityId());
    const created = await repo.createMany({
      items: users.map((userId, idx) => ({
        teamId,
        userId,
        name: idx < 10 ? `Overlap-${idx}` : `Member-${String(idx).padStart(3, '0')}`,
        nameSortKey:
          idx === 504
            ? '0:a:000:pinned'
            : idx < 10
              ? `0:b:${String(idx).padStart(3, '0')}`
              : `0:c:${String(idx).padStart(3, '0')}`,
        status: idx % 2 === 0 ? TeamMemberStatusEnum.active : TeamMemberStatusEnum.forbidden
      }))
    });

    // matchedUserIds 501 项 + matchedTmbIds 501 项 + searchKey 'overlap' 交叉重叠，且 idx=504 置顶
    const pinned = created[504]!;
    const matchedTmbIds = [...created.slice(0, 500).map((m) => m._id), pinned._id];
    const matchedUserIds = [...created.slice(0, 500).map((m) => m.userId), pinned.userId];
    const page1 = await repo.findPage({
      teamId,
      offset: 0,
      pageSize: 15,
      pinnedTmbId: pinned._id,
      matchedTmbIds,
      search: {
        searchKey: 'overlap',
        matchedUserIds
      }
    });
    expect(page1.total).toBe(501);
    expect(page1.members).toHaveLength(15);
    expect(page1.members[0]?._id).toBe(pinned._id);
    // 置顶项后紧跟 active 桶内的 Overlap-0/2/4/6/8（按 nameSortKey ASC 排在 Member-* 之前）
    expect(page1.members.slice(1, 6).map((m) => m.name)).toEqual([
      'Overlap-0',
      'Overlap-2',
      'Overlap-4',
      'Overlap-6',
      'Overlap-8'
    ]);
    // 不应出现重复成员
    expect(new Set(page1.members.map((m) => m._id)).size).toBe(15);

    const page2 = await repo.findPage({
      teamId,
      offset: 15,
      pageSize: 15,
      pinnedTmbId: pinned._id,
      matchedTmbIds,
      search: {
        searchKey: 'overlap',
        matchedUserIds
      }
    });
    expect(page2.total).toBe(501);
    expect(page2.members).toHaveLength(15);
    expect(page2.members.some((m) => m._id === pinned._id)).toBe(false);
    expect(page2.members.some((m) => page1.members.some((p) => p._id === m._id))).toBe(false);

    // 仅传超 400 的 matchedUserIds（无 matchedTmbIds）且叠加关键词重叠
    const userOnlyRes = await repo.findPage({
      teamId,
      statuses: [TeamMemberStatusEnum.active, TeamMemberStatusEnum.forbidden],
      offset: 0,
      pageSize: 5,
      search: {
        searchKey: 'overlap',
        matchedUserIds
      }
    });
    expect(userOnlyRes.total).toBe(501);
    expect(userOnlyRes.members).toHaveLength(5);
  });

  it('paginates with pinned, waiting, malformed display fields, and usage filter', async () => {
    const teamId = createEntityId();
    const activeUser = createEntityId();
    const pendingUser = createEntityId();
    const leaveUser = createEntityId();
    const forbiddenUser = createEntityId();
    const waitingUser = createEntityId();
    const legacyUser = createEntityId();

    const activeMember = await repo.create({
      data: {
        teamId,
        userId: activeUser,
        name: 'Active One',
        nameSortKey: '0:a:active',
        status: TeamMemberStatusEnum.active
      }
    });
    await repo.create({
      data: {
        teamId,
        userId: pendingUser,
        name: 'Pending Two',
        nameSortKey: '0:p:pending',
        status: TeamMemberStatusEnum.pendingLeave
      }
    });
    await repo.create({
      data: {
        teamId,
        userId: leaveUser,
        name: 'Leave Three',
        nameSortKey: '0:l:leave',
        status: TeamMemberStatusEnum.leave
      }
    });
    const forbiddenMember = await repo.create({
      data: {
        teamId,
        userId: forbiddenUser,
        name: 'Forbidden Four',
        nameSortKey: '0:f:forbidden',
        status: TeamMemberStatusEnum.forbidden
      }
    });

    const waitingTmbId = createEntityId();
    const legacyTmbId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(waitingTmbId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(waitingUser),
              name: 'Waiting Five',
              nameSortKey: '0:w:waiting',
              status: LEGACY_TEAM_MEMBER_WAITING_STATUS
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: waitingTmbId,
              team_id: teamId,
              user_id: waitingUser,
              name: 'Waiting Five',
              name_sort_key: Buffer.from('0:w:waiting', 'utf8'),
              status: LEGACY_TEAM_MEMBER_WAITING_STATUS
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(legacyTmbId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(legacyUser),
              name: 'Legacy Missing Status'
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: legacyTmbId,
              team_id: teamId,
              user_id: legacyUser,
              name: 'Legacy Missing Status',
              status: null
            }
          }
    );

    const fullPage = await repo.findPage({
      teamId,
      offset: 0,
      pageSize: 10,
      pinnedTmbId: forbiddenMember._id
    });
    expect(fullPage.total).toBe(6);
    expect(fullPage.members.map((m) => m._id)).toEqual([
      forbiddenMember._id,
      activeMember._id,
      fullPage.members[2]._id,
      fullPage.members[3]._id,
      waitingTmbId,
      legacyTmbId
    ]);
    expect(fullPage.members.every((m) => !('nameSortKey' in m))).toBe(true);

    // 指定 waiting 单状态分页
    const waitingOnly = await repo.findPage({
      teamId,
      status: LEGACY_TEAM_MEMBER_WAITING_STATUS,
      offset: 0,
      pageSize: 5
    });
    expect(waitingOnly.total).toBe(1);
    expect(waitingOnly.members.map((m) => m._id)).toEqual([waitingTmbId]);

    // 多状态按 ORDERED_TEAM_MEMBER_STATUSES 固定分桶排序，空数组短路返回空列表，大写 ID 自动归一化
    const leaveGroupRes = await repo.findPage({
      teamId,
      statuses: [TeamMemberStatusEnum.leave, TeamMemberStatusEnum.pendingLeave],
      offset: 0,
      pageSize: 10
    });
    expect(leaveGroupRes.total).toBe(2);
    expect(leaveGroupRes.members.map((m) => m.name)).toEqual(['Pending Two', 'Leave Three']);

    const pagedSecond = await repo.findPage({
      teamId,
      statuses: [TeamMemberStatusEnum.pendingLeave, TeamMemberStatusEnum.leave],
      offset: 1,
      pageSize: 1
    });
    expect(pagedSecond.total).toBe(2);
    expect(pagedSecond.members.map((m) => m.name)).toEqual(['Leave Three']);

    const emptyStatusesRes = await repo.findPage({
      teamId,
      statuses: [],
      offset: 0,
      pageSize: 10
    });
    expect(emptyStatusesRes).toEqual({ total: 0, members: [] });

    const uppercaseRes = await repo.findPage({
      teamId,
      pinnedTmbId: forbiddenMember._id.toUpperCase(),
      matchedTmbIds: [activeMember._id.toUpperCase(), forbiddenMember._id.toUpperCase()],
      offset: 0,
      pageSize: 10
    });
    expect(uppercaseRes.total).toBe(2);
    expect(uppercaseRes.members.map((m) => m._id)).toEqual([forbiddenMember._id, activeMember._id]);

    // findUsageFilterPageByTeam 固定 statusOrder 排序
    const usagePage = await repo.findUsageFilterPageByTeam({
      teamId,
      offset: 0,
      pageSize: 10
    });
    expect(usagePage.total).toBe(6);
    expect(usagePage.list[0]?._id).toBe(activeMember._id);
    expect(usagePage.list[usagePage.list.length - 1]?._id).toBe(legacyTmbId);

    // 历史非字符串或空值 name / avatar 在单状态与多状态分页（含 pinned）下均保持 total 与 items 数量一致
    const malformedActiveId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(malformedActiveId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(),
              name: 42,
              avatar: ['bad-avatar'],
              nameSortKey: '0:m:malformed',
              status: TeamMemberStatusEnum.active
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: malformedActiveId,
              team_id: teamId,
              user_id: createEntityId(),
              name: null,
              avatar: null,
              name_sort_key: Buffer.from('0:m:malformed', 'utf8'),
              status: TeamMemberStatusEnum.active
            }
          }
    );
    const activeOnlyPage = await repo.findPage({
      teamId,
      status: TeamMemberStatusEnum.active,
      offset: 0,
      pageSize: 10
    });
    expect(activeOnlyPage.total).toBe(2);
    expect(activeOnlyPage.members).toHaveLength(2);
    expect(activeOnlyPage.members.find((m) => m._id === malformedActiveId)).toMatchObject({
      _id: malformedActiveId,
      name: 'Member'
    });
    expect(activeOnlyPage.members.find((m) => m._id === malformedActiveId)?.avatar).toBeUndefined();

    const pinnedMalformedPage = await repo.findPage({
      teamId,
      pinnedTmbId: malformedActiveId,
      offset: 0,
      pageSize: 10
    });
    expect(pinnedMalformedPage.total).toBe(7);
    expect(pinnedMalformedPage.members).toHaveLength(7);
    expect(pinnedMalformedPage.members[0]?._id).toBe(malformedActiveId);
    expect(pinnedMalformedPage.members[0]?.name).toBe('Member');
  });

  it('supports atomic status transitions, name/avatar updates, transactional owner transfer, and deleteByTeam', async () => {
    const teamId = createEntityId();
    const oldOwnerUser = createEntityId();
    const newOwnerUser = createEntityId();
    const memberUser = createEntityId();

    const [oldOwner, newOwner, normalMember] = await repo.createMany({
      items: [
        {
          teamId,
          userId: oldOwnerUser,
          name: 'OldOwner',
          nameSortKey: '0:o:old',
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active
        },
        {
          teamId,
          userId: newOwnerUser,
          name: 'NewOwner',
          nameSortKey: '0:n:new',
          status: TeamMemberStatusEnum.active
        },
        {
          teamId,
          userId: memberUser,
          name: 'Worker',
          nameSortKey: '0:w:worker',
          status: TeamMemberStatusEnum.forbidden
        }
      ]
    });

    // updateNameById 返回更新前快照
    const prevDisplay = await repo.updateNameById({
      id: normalMember._id,
      name: 'Renamed Worker',
      nameSortKey: '0:r:renamed',
      isSetMemberName: true
    });
    expect(prevDisplay?.name).toBe('Worker');
    expect((await repo.findDisplayById({ id: normalMember._id }))?.name).toBe('Renamed Worker');

    // restoreForbiddenToActive 仅命中 forbidden 并返回更新前快照
    const restoredPrev = await repo.restoreForbiddenToActive({
      id: normalMember._id,
      teamId,
      updateTime: new Date('2026-12-03T00:00:00.000Z')
    });
    expect(restoredPrev?._id).toBe(normalMember._id);
    expect((await repo.findStatusByTeamAndId({ teamId, id: normalMember._id }))?.status).toBe(
      TeamMemberStatusEnum.active
    );
    expect(
      await repo.restoreForbiddenToActive({
        id: normalMember._id,
        teamId,
        updateTime: new Date('2026-12-04T00:00:00.000Z')
      })
    ).toBeNull();

    // markPendingLeaveIfNotLeft：覆盖 active / forbidden / leave / pendingLeave / 缺失与未知状态
    const missingStatusTmbId = createEntityId();
    const unknownStatusTmbId = createEntityId();
    const forbiddenTmb = await repo.create({
      data: {
        teamId,
        userId: createEntityId(),
        name: 'Forbidden Member',
        nameSortKey: '0:f:forbidden',
        status: TeamMemberStatusEnum.forbidden
      }
    });
    expect(
      await repo.markPendingLeaveIfNotLeft({
        id: normalMember._id,
        teamId,
        updateTime: new Date('2026-12-04T01:00:00.000Z')
      })
    ).toBe(true);
    expect(
      await repo.markPendingLeaveIfNotLeft({
        id: normalMember._id,
        teamId,
        updateTime: new Date('2026-12-04T01:30:00.000Z')
      })
    ).toBe(false);
    expect(
      await repo.markPendingLeaveIfNotLeft({
        id: forbiddenTmb._id,
        teamId,
        updateTime: new Date('2026-12-04T01:40:00.000Z')
      })
    ).toBe(true);
    expect(
      (await repo.listByIds({ ids: [forbiddenTmb._id], teamId }))[0]?.forbiddenBeforePendingLeave
    ).toBe(true);
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(missingStatusTmbId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(),
              name: 'Missing Status'
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: missingStatusTmbId,
              team_id: teamId,
              user_id: createEntityId(),
              name: 'Missing Status',
              status: null
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(unknownStatusTmbId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(),
              name: 'Unknown Status',
              status: 'unknown_future_status'
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: unknownStatusTmbId,
              team_id: teamId,
              user_id: createEntityId(),
              name: 'Unknown Status',
              status: 'unknown_future_status'
            }
          }
    );
    expect(
      await repo.markPendingLeaveIfNotLeft({
        id: missingStatusTmbId,
        teamId,
        updateTime: new Date('2026-12-04T01:50:00.000Z')
      })
    ).toBe(true);
    expect(
      await repo.markPendingLeaveIfNotLeft({
        id: unknownStatusTmbId,
        teamId,
        updateTime: new Date('2026-12-04T01:55:00.000Z')
      })
    ).toBe(true);
    expect((await repo.findStatusByTeamAndId({ teamId, id: missingStatusTmbId }))?.status).toBe(
      TeamMemberStatusEnum.pendingLeave
    );
    expect((await repo.findStatusByTeamAndId({ teamId, id: unknownStatusTmbId }))?.status).toBe(
      TeamMemberStatusEnum.pendingLeave
    );
    expect(
      await repo.updateStatusByTeamAndId({
        teamId,
        id: normalMember._id,
        status: TeamMemberStatusEnum.active,
        clearForbiddenBeforePendingLeave: true,
        updateTime: new Date('2026-12-04T02:00:00.000Z')
      })
    ).toBe(true);
    expect(
      (await repo.listByIds({ ids: [normalMember._id], teamId }))[0]?.forbiddenBeforePendingLeave
    ).toBeUndefined();

    // batchUpdateStatusByIds
    expect(
      await repo.batchUpdateStatusByIds({
        teamId,
        ids: [normalMember._id],
        excludeStatuses: [TeamMemberStatusEnum.leave],
        status: TeamMemberStatusEnum.forbidden,
        setForbiddenBeforePendingLeave: true,
        updateTime: new Date('2026-12-04T03:00:00.000Z')
      })
    ).toBe(1);

    // transferOwnerRole 必须在事务中原子交换 owner 角色
    await runInTransaction(
      async (tx) => {
        const result = await repo.transferOwnerRole({
          teamId,
          oldOwnerUserId: oldOwnerUser,
          newOwnerUserId: newOwnerUser,
          updateTime: new Date('2026-12-05T00:00:00.000Z'),
          tx
        });
        expect(result).toEqual({ newOwnerMatched: true, oldOwnerMatched: true });
      },
      { repos: [TeamMemberRepoToken] }
    );
    expect((await repo.findRoleByIdAndTeam({ id: oldOwner._id, teamId }))?.role).toBeUndefined();
    expect((await repo.findRoleByIdAndTeam({ id: newOwner._id, teamId }))?.role).toBe(
      TeamMemberRoleEnum.owner
    );

    expect(await repo.countByTeam({ teamId })).toBe(6);
    expect(await repo.deleteByTeam({ teamId })).toBe(6);
    expect(await repo.countByTeam({ teamId })).toBe(0);
  });

  it('rejects foreign or disposed DbSession even on early-return inputs', async () => {
    const foreignDialectTx = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: { mocked: true }
    });
    const foreignLogTx = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: { mocked: true }
    });
    const disposedTx = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'main',
      nativeTx: { mocked: true }
    });
    disposedTx.dispose('aborted');

    try {
      for (const badTx of [foreignDialectTx.session, foreignLogTx.session]) {
        const expectedPattern =
          badTx === foreignDialectTx.session ? /dialect mismatch/i : /datasource mismatch/i;
        await expect(
          repo.findActiveTeamMemberIds({ teamId: 'invalid', tmbIds: [], tx: badTx })
        ).rejects.toThrow(expectedPattern);
        await expect(
          repo.findByTeamAndId({ teamId: 'invalid', id: 'invalid', tx: badTx })
        ).rejects.toThrow(expectedPattern);
        await expect(repo.findIdentityById({ id: 'invalid', tx: badTx })).rejects.toThrow(
          expectedPattern
        );
        await expect(repo.findDisplayById({ id: 'invalid', tx: badTx })).rejects.toThrow(
          expectedPattern
        );
        await expect(repo.listIdsByTeam({ teamId: 'invalid', tx: badTx })).rejects.toThrow(
          expectedPattern
        );
        if (repo.listActiveTeamIdsByUserPage) {
          await expect(
            repo.listActiveTeamIdsByUserPage({ userId: 'invalid', limit: 2, tx: badTx })
          ).rejects.toThrow(expectedPattern);
        }
        await expect(
          repo.listAdminMembershipsByTeam({ teamId: 'invalid', tx: badTx })
        ).rejects.toThrow(expectedPattern);
        await expect(
          repo.markPendingLeaveIfNotLeft({
            id: 'invalid',
            teamId: 'invalid',
            updateTime: new Date(),
            tx: badTx
          })
        ).rejects.toThrow(expectedPattern);
        await expect(repo.createMany({ items: [], tx: badTx })).rejects.toThrow(expectedPattern);
        await expect(repo.deleteByTeam({ teamId: 'invalid', tx: badTx })).rejects.toThrow(
          expectedPattern
        );
      }

      await expect(
        repo.findIdentityById({ id: 'invalid', tx: disposedTx.session })
      ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
    } finally {
      foreignDialectTx.dispose('committed');
      foreignLogTx.dispose('committed');
    }
  });

  it('preserves missing status as undefined across detail, summary, list, and update readback (explicit null -> unknown on Mongo only)', async () => {
    const teamId = createEntityId();
    const missingUserId = createEntityId();
    const missingTmbId = createEntityId();
    const nullUserId = createEntityId();
    const nullTmbId = createEntityId();
    // Mongo 保留缺失(undefined)与显式 null('unknown')三态差异；OceanBase 方案 A 统一将 SQL NULL 归约为 undefined。
    const expectedNullStatus = ctx.dialect === 'mongo' ? UNKNOWN_ENUM_VALUE : undefined;

    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(missingTmbId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(missingUserId),
              name: 'Missing Status Member',
              nameSortKey: '0:m:missing'
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: missingTmbId,
              team_id: teamId,
              user_id: missingUserId,
              name: 'Missing Status Member',
              name_sort_key: Buffer.from('0:m:missing', 'utf8'),
              status: null
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(nullTmbId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(nullUserId),
              name: 'Explicit Null Status Member',
              nameSortKey: '0:e:null',
              status: null
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: nullTmbId,
              team_id: teamId,
              user_id: nullUserId,
              name: 'Explicit Null Status Member',
              name_sort_key: Buffer.from('0:e:null', 'utf8'),
              status: null
            }
          }
    );

    // 1. 详情回读
    expect((await repo.findFirstByUser({ userId: missingUserId }))?.status).toBeUndefined();
    expect((await repo.findFirstByUser({ userId: nullUserId }))?.status).toBe(expectedNullStatus);
    expect((await repo.findByTeamAndId({ teamId, id: missingTmbId }))?.status).toBeUndefined();
    expect((await repo.findByTeamAndId({ teamId, id: nullTmbId }))?.status).toBe(
      expectedNullStatus
    );

    // 2. 状态摘要
    expect(
      (await repo.findStatusByTeamAndId({ teamId, id: missingTmbId }))?.status
    ).toBeUndefined();
    expect((await repo.findStatusByTeamAndId({ teamId, id: nullTmbId }))?.status).toBe(
      expectedNullStatus
    );
    expect(
      (await repo.findStatusByTeamAndUser({ teamId, userId: missingUserId }))?.status
    ).toBeUndefined();
    expect((await repo.findStatusByTeamAndUser({ teamId, userId: nullUserId }))?.status).toBe(
      expectedNullStatus
    );

    // 3. 列表、关系摘要、同步态、分页与审计展示页
    const listRows = await repo.listByTeam({ teamId });
    expect(listRows.find((r) => r._id === missingTmbId)?.status).toBeUndefined();
    expect(listRows.find((r) => r._id === nullTmbId)?.status).toBe(expectedNullStatus);

    const memberships = await repo.listMembershipsByTeamIds({ teamIds: [teamId] });
    expect(memberships.find((r) => r._id === missingTmbId)?.status).toBeUndefined();
    expect(memberships.find((r) => r._id === nullTmbId)?.status).toBe(expectedNullStatus);

    const syncStates = await repo.listSyncStatesByTeam({ teamId });
    expect(syncStates.find((r) => r._id === missingTmbId)?.status).toBeUndefined();
    expect(syncStates.find((r) => r._id === nullTmbId)?.status).toBe(expectedNullStatus);

    const page = await repo.findPage({ teamId, offset: 0, pageSize: 10 });
    expect(page.members.find((r) => r._id === missingTmbId)?.status).toBeUndefined();
    expect(page.members.find((r) => r._id === nullTmbId)?.status).toBe(expectedNullStatus);

    const auditPage = await repo.findUsageFilterPageByTeam({ teamId, offset: 0, pageSize: 10 });
    expect(auditPage.list.find((r) => r._id === missingTmbId)?.status).toBeUndefined();
    expect(auditPage.list.find((r) => r._id === nullTmbId)?.status).toBe(expectedNullStatus);

    // 4. 更新状态后回读（还原为 active）
    expect(
      await repo.updateStatusByTeamAndId({
        teamId,
        id: nullTmbId,
        status: TeamMemberStatusEnum.active,
        updateTime: new Date()
      })
    ).toBe(true);
    expect((await repo.findFirstByUser({ userId: nullUserId }))?.status).toBe(
      TeamMemberStatusEnum.active
    );
    expect((await repo.findStatusByTeamAndId({ teamId, id: nullTmbId }))?.status).toBe(
      TeamMemberStatusEnum.active
    );
  });

  const seedWideNameContinuationMembers = async (teamId: string) => {
    const matchedUserIds: string[] = [];
    const itemsToCreate: CreateTeamMemberWriteInput[] = [];
    const statuses = [
      TeamMemberStatusEnum.active,
      TeamMemberStatusEnum.pendingLeave,
      TeamMemberStatusEnum.leave,
      TeamMemberStatusEnum.forbidden
    ] as const;

    // 420 位命中 userId（前 250 位同时命中姓名 'wide'，后 170 位仅命中 userId）
    for (let i = 0; i < 420; i += 1) {
      const userId = createEntityId();
      matchedUserIds.push(userId);
      const padded = String(i).padStart(4, '0');
      const matchesName = i < 250;
      const name = matchesName ? `Wide Overlap ${padded}` : `Direct Only ${padded}`;
      itemsToCreate.push({
        teamId,
        userId,
        name,
        nameSortKey: `0:${name.toLowerCase()}`,
        status: statuses[i % statuses.length]
      });
    }
    // 额外 520 位仅命中姓名 'wide'（不在 matchedUserIds 中），确保姓名扫描突破 500 条续批且 total = 420 + 520 = 940；
    // 使用高字节前缀 + 随机 16 位 hex + 递增序号保证跨用例无主键冲突，且末位记录严格落在续批区间并排入第 1 页。
    const continuationIdPrefix = `ff${createEntityId().slice(0, 16)}`;
    const buildOrderedId = (seq: number) =>
      `${continuationIdPrefix}${seq.toString(16).padStart(6, '0')}`;
    const continuationName = 'Wide Continuation 0000';
    for (let i = 0; i < 520; i += 1) {
      const padded = String(i).padStart(4, '0');
      const isContinuationTarget = i === 519;
      const name = isContinuationTarget ? continuationName : `Wide Extra ${padded}`;
      itemsToCreate.push({
        _id: buildOrderedId(1000 + i),
        teamId,
        userId: createEntityId(),
        name,
        nameSortKey: isContinuationTarget ? '0:000:wide-continuation' : `0:${name.toLowerCase()}`,
        status: isContinuationTarget
          ? TeamMemberStatusEnum.active
          : statuses[(i + 1) % statuses.length]
      });
    }
    // 干扰项（均不命中）
    for (let i = 0; i < 30; i += 1) {
      const padded = String(i).padStart(4, '0');
      const name = `Unrelated ${padded}`;
      itemsToCreate.push({
        teamId,
        userId: createEntityId(),
        name,
        nameSortKey: `0:${name.toLowerCase()}`,
        status: TeamMemberStatusEnum.active
      });
    }

    await repo.createMany({ items: itemsToCreate });
    return { matchedUserIds, itemsToCreate, statuses, continuationName };
  };

  it('streams and merges findPage accurately with >400 matchedUserIds, wide overlapping name matches, and no matchedTmbIds whitelist', async () => {
    const teamId = createEntityId();
    const { matchedUserIds, itemsToCreate, statuses, continuationName } =
      await seedWideNameContinuationMembers(teamId);

    const page1 = await repo.findPage({
      teamId,
      offset: 0,
      pageSize: 20,
      search: {
        searchKey: 'wide',
        matchedUserIds
      }
    });
    const page2 = await repo.findPage({
      teamId,
      offset: 20,
      pageSize: 20,
      search: {
        searchKey: 'wide',
        matchedUserIds
      }
    });

    const expectedRank = (status: string) => statuses.indexOf(status as (typeof statuses)[number]);
    const expectedIds = itemsToCreate
      .filter(
        (item) => matchedUserIds.includes(item.userId) || item.name?.toLowerCase().includes('wide')
      )
      .sort((a, b) => {
        const rankDiff = expectedRank(a.status!) - expectedRank(b.status!);
        if (rankDiff !== 0) {
          return rankDiff;
        }
        return (a.nameSortKey ?? '') < (b.nameSortKey ?? '')
          ? -1
          : (a.nameSortKey ?? '') > (b.nameSortKey ?? '')
            ? 1
            : 0;
      });

    expect(page1.total).toBe(940);
    expect(page2.total).toBe(940);
    expect(page1.members).toHaveLength(20);
    expect(page2.members).toHaveLength(20);
    expect(page1.members[0]?.name).toBe(continuationName);
    expect(page1.members.map((m) => m.name)).toEqual(expectedIds.slice(0, 20).map((m) => m.name));
    expect(page2.members.map((m) => m.name)).toEqual(expectedIds.slice(20, 40).map((m) => m.name));
  }, 60_000);
  it('distinguishes İstanbul from i\\u0307stanbul in case-insensitive member searches', async () => {
    const teamId = createEntityId();
    const turkishMember = await repo.create({
      data: {
        teamId,
        userId: createEntityId(),
        name: 'İstanbul',
        nameSortKey: '0:istanbul',
        status: TeamMemberStatusEnum.active
      }
    });
    await repo.create({
      data: {
        teamId,
        userId: createEntityId(),
        name: 'Regular Alice',
        nameSortKey: '0:regular',
        status: TeamMemberStatusEnum.active
      }
    });

    const hitPage = await repo.findPage({
      teamId,
      offset: 0,
      pageSize: 10,
      search: { searchKey: 'İstanbul', matchedUserIds: [] }
    });
    const missPage = await repo.findPage({
      teamId,
      offset: 0,
      pageSize: 10,
      search: { searchKey: 'i\u0307stanbul', matchedUserIds: [] }
    });
    expect(hitPage.total).toBe(1);
    expect(hitPage.members.map((m) => m._id)).toEqual([turkishMember._id]);
    expect(missPage.total).toBe(0);
    expect(missPage.members).toEqual([]);

    const hitUsage = await repo.findUsageFilterPageByTeam({
      teamId,
      searchKey: 'İstanbul',
      offset: 0,
      pageSize: 10
    });
    const missUsage = await repo.findUsageFilterPageByTeam({
      teamId,
      searchKey: 'i\u0307stanbul',
      offset: 0,
      pageSize: 10
    });
    expect(hitUsage.total).toBe(1);
    expect(hitUsage.list.map((m) => m._id)).toEqual([turkishMember._id]);
    expect(missUsage.total).toBe(0);
    expect(missUsage.list).toEqual([]);

    expect(
      await repo.listIdsByTeamAndNameOrUsers({ teamId, searchKey: 'İstanbul', userIds: [] })
    ).toEqual([turkishMember._id]);
    expect(
      await repo.listIdsByTeamAndNameOrUsers({ teamId, searchKey: 'i\u0307stanbul', userIds: [] })
    ).toEqual([]);
  });
  it('preserves NO-PAD UTF-8 trailing-space ordering (and NULL-first + 607B keys) across normal and cross-chunk findPage', async () => {
    const teamId = createEntityId();
    // 统一从同一组互异 24 位十六进制值分配成员与填充 ID，避免与 createEntityId() 自增计数器撞号
    const ids = Array.from({ length: 405 }, (_, index) =>
      (index + 1).toString(16).padStart(24, '0')
    );
    const longId01 = ids[0]!;
    const shortId02 = ids[1]!;
    const nullKeyId = ids[2]!;
    const longUtf8KeyId = ids[3]!;
    const bmpHighId = ids[4]!;
    const emojiId = ids[5]!;
    const fillerIds = ids.slice(6);
    expect(new Set(ids).size).toBe(405);
    expect(longId01 < shortId02).toBe(true);

    const shortName = 'a'.repeat(119);
    const longName = `${shortName} b`;
    // 复刻 buildPinyinNameSortKey 规范化与 120 位截断输出：长名恰好多出尾字节 0x20
    const shortSortKey = `0:a:1:${shortName}`;
    const longSortKey = `0:a:1:${shortName} `;
    // 复刻 buildPinyinNameSortKey 最坏 UTF-8 字节长度：6 + 120*3 + 1 + 80*3 = 607B（超过 VARCHAR(512)）
    const maxUtf8SortKey = `0:a:0:${'あ'.repeat(120)}\x1f${'あ'.repeat(80)}`;

    await repo.create({
      data: {
        _id: longId01,
        teamId,
        userId: createEntityId(),
        name: longName,
        nameSortKey: longSortKey,
        status: TeamMemberStatusEnum.active
      }
    });
    await repo.create({
      data: {
        _id: shortId02,
        teamId,
        userId: createEntityId(),
        name: shortName,
        nameSortKey: shortSortKey,
        status: TeamMemberStatusEnum.active
      }
    });

    // 1. 普通分页（全桶与单状态路径）均按原始 UTF-8 字节序返回 02 -> 01
    for (const status of [undefined, TeamMemberStatusEnum.active] as const) {
      const p0 = await repo.findPage({
        teamId,
        status,
        offset: 0,
        pageSize: 1
      });
      const p1 = await repo.findPage({
        teamId,
        status,
        offset: 1,
        pageSize: 1
      });
      expect(p0.total).toBe(2);
      expect(p1.total).toBe(2);
      expect(p0.members.map((m) => m._id)).toEqual([shortId02]);
      expect(p1.members.map((m) => m._id)).toEqual([longId01]);
    }

    // 2. 跨分片归并（401 个合法候选 ID，longId01 在第 1 片、shortId02 在第 2 片）返回 02 -> 01
    const matchedTmbIds = [longId01, ...fillerIds.slice(0, 399), shortId02];
    expect(matchedTmbIds).toHaveLength(401);

    const chunkP0 = await repo.findPage({
      teamId,
      status: TeamMemberStatusEnum.active,
      matchedTmbIds,
      offset: 0,
      pageSize: 1
    });
    const chunkP1 = await repo.findPage({
      teamId,
      status: TeamMemberStatusEnum.active,
      matchedTmbIds,
      offset: 1,
      pageSize: 1
    });
    expect(chunkP0.total).toBe(2);
    expect(chunkP1.total).toBe(2);
    expect(chunkP0.members.map((m) => m._id)).toEqual([shortId02]);
    expect(chunkP1.members.map((m) => m._id)).toEqual([longId01]);

    // 3. NULL 排序键排在最前，607B UTF-8 排序键无损落库并排在 '0:a:0:' 区间（早于 '0:a:1:'）
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamMemberCollectionName,
            row: {
              _id: new Types.ObjectId(nullKeyId),
              teamId: new Types.ObjectId(teamId),
              userId: new Types.ObjectId(),
              name: 'Null Sort Key',
              nameSortKey: null,
              status: TeamMemberStatusEnum.active
            }
          }
        : {
            table: TeamMemberTableName,
            row: {
              _id: nullKeyId,
              team_id: teamId,
              user_id: createEntityId(),
              name: 'Null Sort Key',
              name_sort_key: null,
              status: TeamMemberStatusEnum.active
            }
          }
    );
    await repo.create({
      data: {
        _id: longUtf8KeyId,
        teamId,
        userId: createEntityId(),
        name: 'Wide UTF-8 Key',
        nameSortKey: maxUtf8SortKey,
        status: TeamMemberStatusEnum.active
      }
    });
    expect(Buffer.byteLength(maxUtf8SortKey, 'utf8')).toBe(607);

    // 4. Case C2：非 BMP 4 字节 Emoji '😀'（UTF-8 0xF0...）须排在 BMP 高码点 '\uFFFF'（UTF-8 0xEF...）之后，与 JS UTF-16 序相反
    const bmpHighSortKey = '0:a:1:\uFFFF';
    const emojiSortKey = '0:a:1:😀';
    expect(bmpHighSortKey > emojiSortKey).toBe(true);
    expect(Buffer.compare(Buffer.from(bmpHighSortKey), Buffer.from(emojiSortKey))).toBeLessThan(0);
    await repo.create({
      data: {
        _id: emojiId,
        teamId,
        userId: createEntityId(),
        name: 'Emoji Sort Key',
        nameSortKey: emojiSortKey,
        status: TeamMemberStatusEnum.active
      }
    });
    await repo.create({
      data: {
        _id: bmpHighId,
        teamId,
        userId: createEntityId(),
        name: 'BMP High Sort Key',
        nameSortKey: bmpHighSortKey,
        status: TeamMemberStatusEnum.active
      }
    });

    const expectedOrder = [nullKeyId, longUtf8KeyId, shortId02, longId01, bmpHighId, emojiId];
    const normalAll = await repo.findPage({
      teamId,
      status: TeamMemberStatusEnum.active,
      offset: 0,
      pageSize: 10
    });
    expect(normalAll.total).toBe(6);
    expect(normalAll.members.map((m) => m._id)).toEqual(expectedOrder);

    const chunkAllIds = [
      longId01,
      longUtf8KeyId,
      emojiId,
      ...fillerIds.slice(0, 395),
      bmpHighId,
      shortId02,
      nullKeyId
    ];
    expect(chunkAllIds).toHaveLength(401);
    const chunkAll = await repo.findPage({
      teamId,
      status: TeamMemberStatusEnum.active,
      matchedTmbIds: chunkAllIds,
      offset: 0,
      pageSize: 10
    });
    expect(chunkAll.total).toBe(6);
    expect(chunkAll.members.map((m) => m._id)).toEqual(expectedOrder);
  });
  it('uses OceanBase indexes without TABLE FULL SCAN for core team member queries, updates, continuation, and deletes', async () => {
    if (backend.name !== 'oceanbase') return;

    const obDb = getOceanBaseExecutor<TeamMemberDatabase>();
    const targetTeamId = createEntityId();
    const continuationTeamId = createEntityId();
    const targetUserId = createEntityId();
    const baseTime = new Date('2026-01-01T00:00:00.000Z');
    const targetId = createEntityId();
    // 灌入多租户噪声行，使含 970 成员的 continuationTeamId 保持真实多租户选择性，让 CBO 命中 fg_tmb_team_id
    const noiseRows = Array.from({ length: 2400 }, (_, i) => ({
      _id: i === 0 ? targetId : createEntityId(),
      team_id: i < 12 ? targetTeamId : createEntityId(),
      user_id: i === 0 ? targetUserId : createEntityId(),
      avatar: null,
      name: `member-${i}`,
      name_sort_key: Buffer.from(`0:member-${String(i).padStart(4, '0')}`, 'utf8'),
      is_set_member_name: 1,
      status: i % 4 === 0 ? TeamMemberStatusEnum.active : TeamMemberStatusEnum.forbidden,
      forbidden_before_pending_leave: null,
      create_time: new Date(baseTime.getTime() + i * 1000),
      update_time: null,
      last_switch_time: i === 0 ? new Date(baseTime.getTime() + 99999) : null,
      role: i === 0 ? TeamMemberRoleEnum.owner : null
    }));
    for (let offset = 0; offset < noiseRows.length; offset += 200) {
      await obDb
        .insertInto(TeamMemberTableName)
        .values(noiseRows.slice(offset, offset + 200))
        .execute();
    }
    const { matchedUserIds } = await seedWideNameContinuationMembers(continuationTeamId);
    await sql.raw(`ANALYZE TABLE \`${TeamMemberTableName}\``).execute(obDb);

    const { captureNonTx, captureRolledBackTx, explainQueries } =
      createOceanBaseExplainCapture<TeamMemberDatabase>({
        executor: obDb,
        repoToken: TeamMemberRepoToken
      });

    const cases: Array<[string, RegExp, Awaited<ReturnType<typeof captureNonTx>>]> = [
      [
        'findIdByTeamAndUser',
        /fg_tmb_user_team/i,
        await captureNonTx(() =>
          repo.findIdByTeamAndUser({ teamId: targetTeamId, userId: targetUserId })
        )
      ],
      [
        'findByTeamAndId',
        /TABLE GET|range_key\(\[team_members\._id\]\)|fg_tmb_team_id/i,
        await captureNonTx(() => repo.findByTeamAndId({ teamId: targetTeamId, id: targetId }))
      ],
      [
        'findFirstActiveSessionByUser',
        /fg_tmb_user_status_switch|fg_tmb_user_status_create|fg_tmb_user_team/i,
        await captureNonTx(() => repo.findFirstActiveSessionByUser({ userId: targetUserId }))
      ],
      [
        'findOwnerDisplayByTeam',
        /fg_tmb_team_role/i,
        await captureNonTx(() => repo.findOwnerDisplayByTeam({ teamId: targetTeamId }))
      ],
      [
        'listByTeam',
        /fg_tmb_team_id|fg_tmb_team_status_sort/i,
        await captureNonTx(() => repo.listByTeam({ teamId: targetTeamId }))
      ],
      [
        'findPage',
        /fg_tmb_team_status_sort|fg_tmb_team_id/i,
        await captureNonTx(() => repo.findPage({ teamId: targetTeamId, offset: 0, pageSize: 20 }))
      ],
      [
        'findPage_singleStatus_varbinarySort',
        /fg_tmb_team_status_sort/i,
        await captureNonTx(() =>
          repo.findPage({
            teamId: targetTeamId,
            status: TeamMemberStatusEnum.active,
            offset: 0,
            pageSize: 20
          })
        )
      ],
      [
        'findPage_nameContinuation',
        /fg_tmb_team_id|fg_tmb_team_status_sort|fg_tmb_user_team|TABLE GET|range_key\(\[team_members\._id\]\)/i,
        await captureNonTx(() =>
          repo.findPage({
            teamId: continuationTeamId,
            offset: 0,
            pageSize: 20,
            search: { searchKey: 'wide', matchedUserIds }
          })
        )
      ],
      [
        'findUsageFilterPageByTeam',
        /fg_tmb_team_status_sort|fg_tmb_team_id/i,
        await captureNonTx(() =>
          repo.findUsageFilterPageByTeam({ teamId: targetTeamId, offset: 0, pageSize: 20 })
        )
      ],
      [
        'countByTeam',
        /fg_tmb_team_status_sort|fg_tmb_team_id/i,
        await captureNonTx(() => repo.countByTeam({ teamId: targetTeamId }))
      ],
      [
        'listActiveTeamIdsByUser',
        /fg_tmb_user_status_switch|fg_tmb_user_status_create|fg_tmb_user_team/i,
        await captureNonTx(() => repo.listActiveTeamIdsByUser({ userId: targetUserId }))
      ],
      [
        'updateStatusByTeamAndId',
        /TABLE GET|range_key\(\[team_members\._id\]\)|fg_tmb_team_id/i,
        await captureRolledBackTx(async (tx) => {
          const updated = await repo.updateStatusByTeamAndId({
            teamId: targetTeamId,
            id: targetId,
            status: TeamMemberStatusEnum.forbidden,
            updateTime: new Date('2026-02-01T00:00:00.000Z'),
            tx
          });
          expect(updated).toBe(true);
        })
      ],
      [
        'updateNameByTeamAndId',
        /TABLE GET|range_key\(\[team_members\._id\]\)|fg_tmb_team_id/i,
        await captureRolledBackTx(async (tx) => {
          const updated = await repo.updateNameByTeamAndId({
            teamId: targetTeamId,
            id: targetId,
            name: 'updated-name',
            nameSortKey: '0:updated-name',
            isSetMemberName: true,
            tx
          });
          expect(updated).toBe(true);
        })
      ],
      [
        'deleteByTeam',
        /fg_tmb_team_id|fg_tmb_team_status_sort/i,
        await captureRolledBackTx((tx) => repo.deleteByTeam({ teamId: targetTeamId, tx }))
      ]
    ];

    for (const [label, expectedIndex, captured] of cases) {
      if (label === 'findPage_nameContinuation') {
        expect(
          captured.some((entry) => /\blimit\b/i.test(entry.sql) && /`_id`\s*>\s*/i.test(entry.sql)),
          'findPage_nameContinuation must capture cross-batch _id cursor continuation query'
        ).toBe(true);
      }
      const plans = await explainQueries(captured);
      expect(plans.length, `${label} captured queries`).toBeGreaterThan(0);
      for (const entry of plans) {
        expect(entry.plan, `${label}: ${entry.sql}\n${entry.plan}`).not.toMatch(/TABLE FULL SCAN/i);
        expect(
          expectedIndex.test(entry.plan),
          `${label} query should hit ${expectedIndex}:\n${entry.sql}\n${entry.plan}`
        ).toBe(true);
      }
    }
  }, 60_000);
  it('roundtrips backslash/!%/_ member strings across create, batch create, invite, and updates under NO_BACKSLASH_ESCAPES session', async () => {
    if (backend.name !== 'oceanbase') return;

    const teamId = createEntityId();
    const specialName = 'A\\B!%_name';
    const specialSortKey = '0:a\\b!%_sort';
    const specialAvatar = '/avatar\\dir/a!%_1.png';

    await runInTransaction(
      async (tx) => {
        const obDb = getOceanBaseExecutor<TeamMemberDatabase>({ tx });
        const modeRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
          obDb
        );
        const originalMode = modeRow.rows[0]?.mode ?? '';
        const strictMode =
          originalMode.length > 0 ? `${originalMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES';

        let defaultId = '';
        let singleId = '';
        let batchId = '';
        let invitedId = '';
        let rootId = '';
        let userRenameId = '';

        const invitedUserId = createEntityId();
        const rootUserId = createEntityId();
        const userRenameUserId = createEntityId();

        await sql`SET SESSION sql_mode = ${strictMode}`.execute(obDb);
        try {
          const defaultCreated = await repo.create({
            data: {
              teamId,
              userId: createEntityId(),
              status: TeamMemberStatusEnum.active
            },
            tx
          });
          defaultId = defaultCreated._id;

          const single = await repo.create({
            data: {
              teamId,
              userId: createEntityId(),
              name: specialName,
              nameSortKey: specialSortKey,
              avatar: specialAvatar,
              status: TeamMemberStatusEnum.active
            },
            tx
          });
          singleId = single._id;

          const batch = await repo.createMany({
            items: [
              {
                teamId,
                userId: createEntityId(),
                name: `${specialName}-batch`,
                nameSortKey: `${specialSortKey}-batch`,
                avatar: `${specialAvatar}-b`,
                status: TeamMemberStatusEnum.active
              }
            ],
            tx
          });
          batchId = batch[0]._id;

          const invited = await repo.upsertActiveMemberOnInvitation({
            teamId,
            userId: invitedUserId,
            name: `${specialName}-invite-init`,
            nameSortKey: `${specialSortKey}-invite-init`,
            isSetMemberName: false,
            tx
          });
          invitedId = invited._id;
          const invitedInitRow = await obDb
            .selectFrom(TeamMemberTableName)
            .select(['name', 'name_sort_key'])
            .where('_id', '=', invitedId)
            .executeTakeFirstOrThrow();
          expect(invitedInitRow.name).toBe(`${specialName}-invite-init`);
          expect(invitedInitRow.name_sort_key).toEqual(
            Buffer.from(`${specialSortKey}-invite-init`, 'utf8')
          );
          // 再次邀请已存在成员（走 existing 更新分支）也必须同步双写 name 与 name_sort_key
          await repo.upsertActiveMemberOnInvitation({
            teamId,
            userId: invitedUserId,
            name: `${specialName}-invite`,
            nameSortKey: `${specialSortKey}-invite`,
            isSetMemberName: true,
            tx
          });

          const root = await repo.upsertRootMember({
            teamId,
            userId: rootUserId,
            isOwner: true,
            lastSwitchTime: new Date('2026-01-01T00:00:00.000Z'),
            nameSortKey: `${specialSortKey}-root`,
            avatar: `${specialAvatar}-root`,
            tx
          });
          rootId = root._id;
          // 再次 upsert 已存在 root 成员不改写 name，也不得覆盖已有 name_sort_key
          await repo.upsertRootMember({
            teamId,
            userId: rootUserId,
            isOwner: true,
            lastSwitchTime: new Date('2026-01-02T00:00:00.000Z'),
            nameSortKey: `${specialSortKey}-root-ignored`,
            avatar: `${specialAvatar}-root-ignored`,
            tx
          });

          const userRenameTarget = await repo.create({
            data: {
              teamId,
              userId: userRenameUserId,
              name: `${specialName}-before-user-upd`,
              nameSortKey: `${specialSortKey}-before-user-upd`,
              status: TeamMemberStatusEnum.active
            },
            tx
          });
          userRenameId = userRenameTarget._id;

          await repo.updateNameById({
            id: singleId,
            name: `${specialName}-renamed`,
            nameSortKey: `${specialSortKey}-renamed`,
            isSetMemberName: true,
            tx
          });
          await repo.updateAvatarById({
            id: singleId,
            avatar: `${specialAvatar}-renamed`,
            tx
          });
          await repo.updateNameByTeamAndId({
            teamId,
            id: batchId,
            name: `${specialName}-team-upd`,
            nameSortKey: `${specialSortKey}-team-upd`,
            isSetMemberName: true,
            tx
          });
          await repo.updateNameByUserId({
            userId: userRenameUserId,
            name: `${specialName}-user-upd`,
            nameSortKey: `${specialSortKey}-user-upd`,
            isSetMemberName: true,
            updateTime: new Date('2026-01-03T00:00:00.000Z'),
            tx
          });
        } finally {
          await sql`SET SESSION sql_mode = ${originalMode}`.execute(obDb);
        }

        // 恢复默认 sql_mode 后从库重读原始落库值，避免仅校验内存返回 DTO
        const defaultRow = await obDb
          .selectFrom(TeamMemberTableName)
          .select(['name', 'name_sort_key'])
          .where('_id', '=', defaultId)
          .executeTakeFirstOrThrow();
        expect(defaultRow.name).toBe('Member');
        expect(defaultRow.name_sort_key).toEqual(Buffer.from('0:m:1:member', 'utf8'));

        const singleRow = await obDb
          .selectFrom(TeamMemberTableName)
          .select(['name', 'name_sort_key', 'avatar'])
          .where('_id', '=', singleId)
          .executeTakeFirstOrThrow();
        expect(singleRow.name).toBe(`${specialName}-renamed`);
        expect(singleRow.name_sort_key).toEqual(Buffer.from(`${specialSortKey}-renamed`, 'utf8'));
        expect(singleRow.avatar).toBe(`${specialAvatar}-renamed`);

        const batchRow = await obDb
          .selectFrom(TeamMemberTableName)
          .select(['name', 'name_sort_key', 'avatar'])
          .where('_id', '=', batchId)
          .executeTakeFirstOrThrow();
        expect(batchRow.name).toBe(`${specialName}-team-upd`);
        expect(batchRow.name_sort_key).toEqual(Buffer.from(`${specialSortKey}-team-upd`, 'utf8'));
        expect(batchRow.avatar).toBe(`${specialAvatar}-b`);

        const invitedRow = await obDb
          .selectFrom(TeamMemberTableName)
          .select(['name', 'name_sort_key'])
          .where('_id', '=', invitedId)
          .executeTakeFirstOrThrow();
        expect(invitedRow.name).toBe(`${specialName}-invite`);
        expect(invitedRow.name_sort_key).toEqual(Buffer.from(`${specialSortKey}-invite`, 'utf8'));

        const rootRow = await obDb
          .selectFrom(TeamMemberTableName)
          .select(['name', 'name_sort_key', 'avatar'])
          .where('_id', '=', rootId)
          .executeTakeFirstOrThrow();
        expect(rootRow.name).toBe('root');
        expect(rootRow.name_sort_key).toEqual(Buffer.from(`${specialSortKey}-root`, 'utf8'));
        expect(rootRow.avatar).toBe(`${specialAvatar}-root`);

        const userRenameRow = await obDb
          .selectFrom(TeamMemberTableName)
          .select(['name', 'name_sort_key'])
          .where('_id', '=', userRenameId)
          .executeTakeFirstOrThrow();
        expect(userRenameRow.name).toBe(`${specialName}-user-upd`);
        expect(userRenameRow.name_sort_key).toEqual(
          Buffer.from(`${specialSortKey}-user-upd`, 'utf8')
        );
      },
      { repos: [TeamMemberRepoToken] }
    );
  });
});

describe('TeamMemberRepository MongoDB explain & index upgrade', () => {
  it('hits fg_team_member_status_sort with zero COLLSCAN and upgrades legacy indexes in-place', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamMemberMongoCollection]
    });
    try {
      const repo = injectRepo(TeamMemberRepoToken);
      const model = harness.getModel(teamMemberMongoCollection);
      const teamId = createEntityId();
      const userId = createEntityId();

      const indexedMember = await repo.create({
        data: {
          teamId,
          userId,
          name: 'Indexed Member',
          nameSortKey: '0:i:indexed',
          status: TeamMemberStatusEnum.active
        }
      });

      const displayExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findDisplayById({ id: indexedMember._id, teamId })
      });
      expect(displayExplain.filter).toEqual({
        _id: new Types.ObjectId(indexedMember._id),
        teamId: new Types.ObjectId(teamId)
      });
      expect(displayExplain.explain.hasCollscan).toBe(false);
      expect(
        displayExplain.explain.usesIndex('_id_') ||
          displayExplain.explain.usesIndex('teamId_1') ||
          displayExplain.explain.usesIndex('fg_team_member_team_id') ||
          displayExplain.explain.usesIndex('fg_team_member_status_sort') ||
          displayExplain.explain.hasStage('IDHACK')
      ).toBe(true);

      const pageExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findPage({
            teamId,
            status: TeamMemberStatusEnum.active,
            offset: 0,
            pageSize: 10
          })
      });
      expect(pageExplain.explain.usesIndex('fg_team_member_status_sort')).toBe(true);
      expect(pageExplain.explain.hasCollscan).toBe(false);

      const adminListExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listAdminMembershipsByTeam({ teamId })
      });
      expect(
        adminListExplain.explain.usesIndex('teamId_1') ||
          adminListExplain.explain.usesIndex('fg_team_member_team_id') ||
          adminListExplain.explain.usesIndex('fg_team_member_status_sort')
      ).toBe(true);
      expect(adminListExplain.explain.hasCollscan).toBe(false);

      const secondTeamId = createEntityId();
      await repo.create({
        data: {
          teamId: secondTeamId,
          userId,
          name: 'Indexed Member 2',
          nameSortKey: '0:i:indexed2',
          status: TeamMemberStatusEnum.active
        }
      });
      const orderedTeamIds = [teamId, secondTeamId].sort();
      const firstPageExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listActiveTeamIdsByUserPage!({ userId, limit: 1 })
      });
      expect(firstPageExplain.explain.usesIndex('userId_1_teamId_1')).toBe(true);
      expect(firstPageExplain.explain.hasCollscan).toBe(false);
      expect(firstPageExplain.explain.hasStage('SORT')).toBe(false);

      const nextPageExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listActiveTeamIdsByUserPage!({
            userId,
            cursorTeamId: orderedTeamIds[0],
            limit: 1
          })
      });
      expect(nextPageExplain.explain.usesIndex('userId_1_teamId_1')).toBe(true);
      expect(nextPageExplain.explain.hasCollscan).toBe(false);
      expect(nextPageExplain.explain.hasStage('SORT')).toBe(false);

      // listIdPageByTeam：按 _id 升序稳定分页覆盖全部状态、拒绝外方言 tx、非法入参返回空页并命中索引
      const pageTeamId = createEntityId();
      const [m1, m2, m3] = await Promise.all([
        repo.create({
          data: {
            teamId: pageTeamId,
            userId: createEntityId(),
            name: 'Page Active',
            nameSortKey: '0:p:active',
            status: TeamMemberStatusEnum.active
          }
        }),
        repo.create({
          data: {
            teamId: pageTeamId,
            userId: createEntityId(),
            name: 'Page Leave',
            nameSortKey: '0:p:leave',
            status: TeamMemberStatusEnum.leave
          }
        }),
        repo.create({
          data: {
            teamId: pageTeamId,
            userId: createEntityId(),
            name: 'Page Forbidden',
            nameSortKey: '0:p:forbidden',
            status: TeamMemberStatusEnum.forbidden
          }
        })
      ]);
      const expectedSortedIds = [m1._id, m2._id, m3._id].sort();

      const foreignObTx = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: {}
      });
      try {
        await expect(
          repo.listIdPageByTeam!({
            teamId: pageTeamId,
            limit: 0,
            tx: foreignObTx.session
          })
        ).rejects.toThrow(DbConfigurationError);
      } finally {
        foreignObTx.dispose();
      }
      expect(await repo.listIdPageByTeam!({ teamId: 'bad-team-id', limit: 2 })).toEqual({
        items: []
      });
      expect(
        await repo.listIdPageByTeam!({ teamId: pageTeamId, afterId: 'bad-cursor', limit: 2 })
      ).toEqual({ items: [] });
      expect(await repo.listIdPageByTeam!({ teamId: pageTeamId, limit: 0 })).toEqual({
        items: []
      });

      let page1Result: { items: string[]; nextCursor?: string } = { items: [] };
      const teamIdPage1 = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          page1Result = await repo.listIdPageByTeam!({ teamId: pageTeamId, limit: 2 });
        }
      });
      expect(page1Result).toEqual({
        items: expectedSortedIds.slice(0, 2),
        nextCursor: expectedSortedIds[1]
      });
      expect(teamIdPage1.explain.hasCollscan).toBe(false);
      expect(teamIdPage1.explain.usesIndex('fg_team_member_team_id')).toBe(true);
      expect(teamIdPage1.explain.hasStage('SORT')).toBe(false);

      let page2Result: { items: string[]; nextCursor?: string } = { items: [] };
      const teamIdPage2 = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          page2Result = await repo.listIdPageByTeam!({
            teamId: pageTeamId,
            afterId: page1Result.nextCursor,
            limit: 2
          });
        }
      });
      expect(page2Result).toEqual({
        items: expectedSortedIds.slice(2)
      });
      expect(teamIdPage2.explain.hasCollscan).toBe(false);
      expect(teamIdPage2.explain.usesIndex('fg_team_member_team_id')).toBe(true);
      expect(teamIdPage2.explain.hasStage('SORT')).toBe(false);

      expect(
        await repo.listIdPageByTeam!({
          teamId: pageTeamId,
          afterId: expectedSortedIds[2],
          limit: 2
        })
      ).toEqual({ items: [] });

      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: teamMemberMongoCollection,
        legacyIndexes: [
          { key: { teamId: 1 }, options: { background: true } },
          { key: { userId: 1, teamId: 1 }, options: { unique: true, background: true } },
          {
            key: { teamId: 1, status: 1, nameSortKey: 1, _id: 1 },
            options: { name: 'fg_team_member_status_sort', background: true }
          }
        ]
      });

      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections,
        datasource: 'main'
      });
      expect(syncReport.errors.filter((e) => e.collection === TeamMemberCollectionName)).toEqual(
        []
      );
      expect(
        syncReport.optionDriftWarnings.filter((w) => w.collection === TeamMemberCollectionName)
      ).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('enforces explicit local readConcern on replica reads under majority connection while preserving tx readConcern', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamMemberMongoCollection],
      connectOptions: {
        readConcern: { level: 'majority' },
        monitorCommands: true
      }
    });

    try {
      const replicaRepo = injectRepo(TeamMemberRepoToken);
      const teamId = createEntityId();
      const userId = createEntityId();
      await replicaRepo.create({
        data: {
          teamId,
          userId,
          status: TeamMemberStatusEnum.active
        }
      });

      const started: Array<{ commandName: string; command: Record<string, unknown> }> = [];
      const listener = (event: { commandName: string; command: Record<string, unknown> }) => {
        started.push({ commandName: event.commandName, command: event.command });
      };
      const nativeClient = harness.client.connection.getClient();
      nativeClient.on('commandStarted', listener);
      const findMemberQueries = () =>
        started.filter(
          (entry) => entry.commandName === 'find' && entry.command.find === TeamMemberCollectionName
        );

      try {
        started.length = 0;
        expect(
          await replicaRepo.findActiveIdByTeamAndUser({ teamId, userId, useReadReplica: true })
        ).not.toBeNull();
        const replicaCmds = findMemberQueries();
        expect(replicaCmds).toHaveLength(1);
        expect(replicaCmds[0]?.command.readConcern).toEqual({ level: 'local' });
        expect(replicaCmds[0]?.command.$readPreference).toEqual({
          mode: 'secondaryPreferred'
        });

        started.length = 0;
        expect(
          await replicaRepo.findActiveIdByTeamAndUser({ teamId, userId, useReadReplica: false })
        ).not.toBeNull();
        const primaryCmds = findMemberQueries();
        expect(primaryCmds).toHaveLength(1);
        expect(primaryCmds[0]?.command.readConcern).toMatchObject({ level: 'majority' });

        started.length = 0;
        await runInTransaction(
          async (tx) => {
            expect(
              await replicaRepo.findActiveIdByTeamAndUser({
                teamId,
                userId,
                useReadReplica: true,
                tx
              })
            ).not.toBeNull();
          },
          { repos: [TeamMemberRepoToken] }
        );
        const txCmds = findMemberQueries();
        expect(txCmds).toHaveLength(1);
        expect(txCmds[0]?.command.readConcern).toMatchObject({ level: 'majority' });
        for (const txCmd of txCmds) {
          const rawReadPreference = txCmd.command.$readPreference;
          const txReadPreferenceMode =
            typeof rawReadPreference === 'object' &&
            rawReadPreference !== null &&
            'mode' in rawReadPreference
              ? rawReadPreference.mode
              : rawReadPreference;
          expect(txReadPreferenceMode).not.toBe('secondaryPreferred');
          expect([undefined, 'primary', 'primaryPreferred']).toContain(txReadPreferenceMode);
        }
      } finally {
        nativeClient.off('commandStarted', listener);
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('does not drop remaining active members when pinned member changes status before bucket counting', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamMemberMongoCollection]
    });
    try {
      const concurrentRepo = injectRepo(TeamMemberRepoToken);
      const model = harness.getModel(teamMemberMongoCollection);
      const teamId = createEntityId();

      const zoe = await concurrentRepo.create({
        data: {
          teamId,
          userId: createEntityId(),
          name: 'Zoe',
          nameSortKey: '0:z:zoe',
          status: TeamMemberStatusEnum.active
        }
      });
      const alice = await concurrentRepo.create({
        data: {
          teamId,
          userId: createEntityId(),
          name: 'Alice',
          nameSortKey: '0:a:alice',
          status: TeamMemberStatusEnum.active
        }
      });
      await concurrentRepo.create({
        data: {
          teamId,
          userId: createEntityId(),
          name: 'Bob',
          nameSortKey: '0:b:bob',
          status: TeamMemberStatusEnum.leave
        }
      });

      const origCountDocuments = model.collection.countDocuments.bind(model.collection);
      let mutated = false;
      vi.spyOn(model.collection, 'countDocuments').mockImplementation(
        async (...args: Parameters<typeof origCountDocuments>) => {
          if (!mutated) {
            mutated = true;
            await model.updateOne(
              { _id: new Types.ObjectId(zoe._id) },
              { $set: { status: TeamMemberStatusEnum.leave } }
            );
          }
          return origCountDocuments(...args);
        }
      );

      const res = await concurrentRepo.findPage({
        teamId,
        offset: 0,
        pageSize: 3,
        pinnedTmbId: zoe._id
      });
      expect(res.total).toBe(3);
      expect(res.members.map((m) => m.name)).toEqual(['Zoe', 'Alice', 'Bob']);
      expect(res.members.some((m) => m._id === alice._id)).toBe(true);
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('bounds SQL bind params and deduplicates exact counts/pages when findPage receives 501+ matchedUserIds and matchedTmbIds', async () => {
    const teamId = createEntityId();
    const matchedUserIds = Array.from({ length: 501 }, () => createEntityId());
    const matchedTmbIds = Array.from({ length: 501 }, () => createEntityId());
    const observedParamCounts: number[] = [];
    const mockOb = createMockOceanBaseKysely((compiled) => {
      observedParamCounts.push(compiled.parameters.length);
      return { rows: [] };
    });

    await closeDbRuntime();
    try {
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => mockOb.db
      });
      const obRepo = injectRepo(TeamMemberRepoToken);
      const res = await obRepo.findPage({
        teamId,
        offset: 0,
        pageSize: 20,
        pinnedTmbId: matchedTmbIds[0],
        matchedTmbIds,
        search: {
          searchKey: 'overlap',
          matchedUserIds
        }
      });
      expect(res).toEqual({ members: [], total: 0 });
      expect(observedParamCounts.length).toBeGreaterThan(0);
      expect(Math.max(...observedParamCounts)).toBeLessThanOrEqual(420);
    } finally {
      await closeDbRuntime();
    }
  });
});
