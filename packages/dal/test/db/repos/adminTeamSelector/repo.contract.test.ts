import { sql } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { LEGACY_TEAM_MEMBER_WAITING_STATUS } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AdminTeamSelectorRepoToken } from '@fastgpt/dal/db/repos/adminTeamSelector/repo';
import type { AdminTeamSelectorRepository } from '@fastgpt/dal/db/repos/adminTeamSelector/repo.type';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { DAL_MONGO_COLLECTION_NAMES } from '../../../../db/repos/_catalog/mongoCollectionNames';
import {
  adminTeamSelectorMongoCollection,
  adminTeamSelectorTeamsMongoCollection
} from '../../../../db/repos/adminTeamSelector/mongo/schema';
import { teamMongoCollection } from '../../../../db/repos/team/mongo/schema';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';
import {
  TEAM_OCEANBASE_DDL,
  TeamTableName,
  type TeamDatabase
} from '../../../../db/repos/team/oceanbase/table';
import { teamMemberMongoCollection } from '../../../../db/repos/teamMember/mongo/schema';
import {
  TEAM_MEMBER_OCEANBASE_DDL,
  TeamMemberTableName,
  type TeamMemberDatabase
} from '../../../../db/repos/teamMember/oceanbase/table';
import { createOceanBaseExplainCapture } from '../oceanbaseExplainTestHelpers';

const backends = createContractBackends({
  mongoCollections: [
    teamMongoCollection,
    teamMemberMongoCollection,
    adminTeamSelectorMongoCollection,
    adminTeamSelectorTeamsMongoCollection
  ],
  oceanBaseTables: [TeamTableName, TeamMemberTableName],
  oceanBaseDdls: [TEAM_OCEANBASE_DDL, TEAM_MEMBER_OCEANBASE_DDL]
});

describe.each(backends)(
  'AdminTeamSelectorRepository CQRS read-view contract ($name)',
  (backend) => {
    let ctx!: ContractBackendContext;
    let repo!: AdminTeamSelectorRepository;

    beforeAll(async () => {
      ctx = await backend.setup();
      repo = injectRepo(AdminTeamSelectorRepoToken);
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

    const insertTeamRaw = ({
      _id,
      name,
      ownerId,
      avatar,
      corruptedAvatar = false,
      createTime,
      deleteTime
    }: {
      _id: string;
      name: string;
      ownerId: string;
      avatar?: string;
      corruptedAvatar?: boolean;
      createTime?: Date;
      deleteTime?: Date;
    }) =>
      ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DAL_MONGO_COLLECTION_NAMES.teams,
              row: {
                _id: new Types.ObjectId(_id),
                name,
                ownerId: new Types.ObjectId(ownerId),
                ...(corruptedAvatar ? { avatar: { url: 'corrupted' } } : avatar ? { avatar } : {}),
                ...(createTime ? { createTime } : {}),
                ...(deleteTime ? { deleteTime } : {})
              }
            }
          : {
              table: TeamTableName,
              row: {
                _id,
                name,
                owner_id: ownerId,
                avatar: corruptedAvatar ? null : (avatar ?? null),
                create_time: createTime ?? null,
                notification_account_is_null: 0,
                wecom_corp_id_uk: `missing:${_id}`,
                delete_time: deleteTime ?? null
              }
            }
      );

    const insertMemberRaw = ({
      teamId,
      userId,
      status,
      lastSwitchTime
    }: {
      teamId: string;
      userId: string;
      status: string;
      lastSwitchTime?: Date;
    }) =>
      ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DAL_MONGO_COLLECTION_NAMES.teamMembers,
              row: {
                _id: new Types.ObjectId(),
                teamId: new Types.ObjectId(teamId),
                userId: new Types.ObjectId(userId),
                name: 'root',
                status,
                ...(lastSwitchTime ? { lastSwitchTime } : {})
              }
            }
          : {
              table: TeamMemberTableName,
              row: {
                _id: createEntityId(),
                team_id: teamId,
                user_id: userId,
                name: 'root',
                status,
                last_switch_time: lastSwitchTime ?? null
              }
            }
      );

    it('paginates switched non-owned teams sorted by lastSwitchTime desc while filtering deleted/owned/excluded teams', async () => {
      const userId = createEntityId();
      const otherOwnerId = createEntityId();
      const teamA = createEntityId();
      const teamB = createEntityId();
      const teamBadAvatar = createEntityId();
      const deletedTeam = createEntityId();
      const ownedTeam = createEntityId();
      const excludedTeam = createEntityId();

      await insertTeamRaw({
        _id: teamA,
        name: 'Alpha [Prod] Team',
        ownerId: otherOwnerId,
        avatar: '/alpha.png',
        createTime: new Date('2026-01-01T00:00:00.000Z')
      });
      await insertTeamRaw({
        _id: teamB,
        name: 'Beta [Prod] Team',
        ownerId: otherOwnerId,
        avatar: '/beta.png',
        createTime: new Date('2026-01-02T00:00:00.000Z')
      });
      await insertTeamRaw({
        _id: teamBadAvatar,
        name: 'Legacy Team',
        ownerId: otherOwnerId,
        corruptedAvatar: true,
        createTime: new Date('2026-01-03T00:00:00.000Z')
      });
      await insertTeamRaw({
        _id: deletedTeam,
        name: 'Deleted [Prod] Team',
        ownerId: otherOwnerId,
        deleteTime: new Date('2026-12-01T00:00:00.000Z')
      });
      await insertTeamRaw({
        _id: ownedTeam,
        name: 'Owned [Prod] Team',
        ownerId: userId
      });
      await insertTeamRaw({
        _id: excludedTeam,
        name: 'Excluded [Prod] Team',
        ownerId: otherOwnerId
      });

      const insertSwitchMember = (teamId: string, status: string, lastSwitchTime?: Date) =>
        insertMemberRaw({ teamId, userId, status, lastSwitchTime });

      await Promise.all([
        insertSwitchMember(
          teamA,
          TeamMemberStatusEnum.active,
          new Date('2026-12-02T00:00:00.000Z')
        ),
        insertSwitchMember(
          teamB,
          TeamMemberStatusEnum.forbidden,
          new Date('2026-12-05T00:00:00.000Z')
        ),
        insertSwitchMember(
          teamBadAvatar,
          TeamMemberStatusEnum.active,
          new Date('2026-12-03T00:00:00.000Z')
        ),
        insertSwitchMember(
          deletedTeam,
          TeamMemberStatusEnum.active,
          new Date('2026-12-06T00:00:00.000Z')
        ),
        insertSwitchMember(
          ownedTeam,
          TeamMemberStatusEnum.active,
          new Date('2026-12-07T00:00:00.000Z')
        ),
        insertSwitchMember(
          excludedTeam,
          TeamMemberStatusEnum.active,
          new Date('2026-12-08T00:00:00.000Z')
        )
      ]);

      const firstPage = await repo.findSwitchedNonOwnedTeamsPage({
        userId: userId.toUpperCase(),
        excludeTeamId: excludedTeam.toUpperCase(),
        offset: 0,
        limit: 2
      });
      expect(firstPage.total).toBe(3);
      expect(firstPage.list).toEqual([
        { _id: teamB, name: 'Beta [Prod] Team', avatar: '/beta.png' },
        { _id: teamBadAvatar, name: 'Legacy Team', avatar: undefined }
      ]);

      const secondPage = await repo.findSwitchedNonOwnedTeamsPage({
        userId,
        excludeTeamId: excludedTeam,
        offset: 2,
        limit: 2
      });
      expect(secondPage.total).toBe(3);
      expect(secondPage.list).toEqual([
        { _id: teamA, name: 'Alpha [Prod] Team', avatar: '/alpha.png' }
      ]);

      const searchedPage = await repo.findSwitchedNonOwnedTeamsPage({
        userId,
        excludeTeamId: excludedTeam,
        searchKey: '[Prod]',
        offset: 0,
        limit: 10
      });
      expect(searchedPage.total).toBe(2);
      expect(searchedPage.list.map((t) => t._id)).toEqual([teamB, teamA]);
    });

    it('paginates across >200 switched teams without skipping items at pageSize=201', async () => {
      const userId = createEntityId();
      const otherOwnerId = createEntityId();
      const totalSwitched = 205;
      const baseTimeMs = Date.parse('2026-01-01T00:00:00.000Z');
      const teamIds = Array.from({ length: totalSwitched }, () => createEntityId());

      const chunkSize = 40;
      for (let start = 0; start < teamIds.length; start += chunkSize) {
        const chunk = teamIds.slice(start, start + chunkSize);
        await Promise.all(
          chunk.map((teamId, offsetIdx) => {
            const index = start + offsetIdx;
            return Promise.all([
              insertTeamRaw({
                _id: teamId,
                name: `Switched Team ${String(index).padStart(3, '0')}`,
                ownerId: otherOwnerId,
                createTime: new Date(baseTimeMs + index * 1000)
              }),
              insertMemberRaw({
                teamId,
                userId,
                status: TeamMemberStatusEnum.active,
                lastSwitchTime: new Date(baseTimeMs + (index + 1) * 60_000)
              })
            ]);
          })
        );
      }

      const expectedOrder = [...teamIds].reverse();

      const firstPage = await repo.findSwitchedNonOwnedTeamsPage({
        userId,
        offset: 0,
        limit: 201
      });
      expect(firstPage.total).toBe(totalSwitched);
      expect(firstPage.list).toHaveLength(201);
      expect(firstPage.list.map((t) => t._id)).toEqual(expectedOrder.slice(0, 201));

      const secondPage = await repo.findSwitchedNonOwnedTeamsPage({
        userId,
        offset: 201,
        limit: 201
      });
      expect(secondPage.total).toBe(totalSwitched);
      expect(secondPage.list).toHaveLength(4);
      expect(secondPage.list.map((t) => t._id)).toEqual(expectedOrder.slice(201));

      const allCollectedIds = [...firstPage.list, ...secondPage.list].map((t) => t._id);
      expect(allCollectedIds).toEqual(expectedOrder);
      expect(new Set(allCollectedIds).size).toBe(totalSwitched);
    });

    it('paginates owned teams with current team pinned first and unswitched non-owned teams sorted by createTime desc', async () => {
      const userId = createEntityId();
      const otherOwnerId = createEntityId();
      const ownedOldest = createEntityId();
      const ownedSwitched = createEntityId();
      const ownedCurrent = createEntityId();
      const ownedDeleted = createEntityId();
      const unswitchedOlder = createEntityId();
      const unswitchedNewer = createEntityId();
      const unswitchedNoTime = createEntityId();
      const leftMemberTeam = createEntityId();
      const switchedNonOwned = createEntityId();
      const nonOwnedDeleted = createEntityId();

      const insertMember = (teamId: string, status: string, lastSwitchTime?: Date) =>
        insertMemberRaw({ teamId, userId, status, lastSwitchTime });

      await Promise.all([
        insertTeamRaw({
          _id: ownedOldest,
          name: 'Owned [Prod] Oldest',
          ownerId: userId,
          corruptedAvatar: true,
          createTime: new Date('2026-01-01T00:00:00.000Z')
        }),
        insertTeamRaw({
          _id: ownedSwitched,
          name: 'Owned [Prod] Switched',
          ownerId: userId,
          avatar: '/owned-switched.png',
          createTime: new Date('2026-01-02T00:00:00.000Z')
        }),
        insertTeamRaw({
          _id: ownedCurrent,
          name: 'Owned [Prod] Current',
          ownerId: userId,
          createTime: new Date('2026-01-01T00:00:00.000Z')
        }),
        insertTeamRaw({
          _id: ownedDeleted,
          name: 'Owned [Prod] Deleted',
          ownerId: userId,
          deleteTime: new Date('2026-05-01T00:00:00.000Z')
        }),
        insertTeamRaw({
          _id: unswitchedOlder,
          name: 'Unswitched Older',
          ownerId: otherOwnerId,
          createTime: new Date('2026-02-01T00:00:00.000Z')
        }),
        insertTeamRaw({
          _id: unswitchedNewer,
          name: 'Unswitched Newer',
          ownerId: otherOwnerId,
          createTime: new Date('2026-04-01T00:00:00.000Z')
        }),
        insertTeamRaw({
          _id: unswitchedNoTime,
          name: 'Unswitched Waiting',
          ownerId: otherOwnerId,
          createTime: new Date('2026-03-01T00:00:00.000Z')
        }),
        insertTeamRaw({
          _id: leftMemberTeam,
          name: 'Left Switched Team',
          ownerId: otherOwnerId,
          createTime: new Date('2026-05-01T00:00:00.000Z')
        }),
        insertTeamRaw({
          _id: switchedNonOwned,
          name: 'Active Switched Team',
          ownerId: otherOwnerId,
          createTime: new Date('2026-06-01T00:00:00.000Z')
        }),
        insertTeamRaw({
          _id: nonOwnedDeleted,
          name: 'Deleted NonOwned Team',
          ownerId: otherOwnerId,
          deleteTime: new Date('2026-07-01T00:00:00.000Z')
        })
      ]);

      await Promise.all([
        insertMember(
          ownedSwitched,
          TeamMemberStatusEnum.active,
          new Date('2026-06-01T00:00:00.000Z')
        ),
        insertMember(ownedCurrent, TeamMemberStatusEnum.active),
        insertMember(unswitchedNoTime, LEGACY_TEAM_MEMBER_WAITING_STATUS),
        insertMember(
          leftMemberTeam,
          TeamMemberStatusEnum.leave,
          new Date('2026-06-05T00:00:00.000Z')
        ),
        insertMember(
          switchedNonOwned,
          TeamMemberStatusEnum.active,
          new Date('2026-06-06T00:00:00.000Z')
        )
      ]);

      const ownedPage = await repo.findOwnedTeamsPage({
        userId: userId.toUpperCase(),
        currentTeamId: ownedCurrent.toUpperCase(),
        searchKey: '[Prod]',
        offset: 0,
        limit: 10
      });
      expect(ownedPage.total).toBe(3);
      expect(ownedPage.list).toEqual([
        { _id: ownedCurrent, name: 'Owned [Prod] Current', avatar: undefined },
        { _id: ownedSwitched, name: 'Owned [Prod] Switched', avatar: '/owned-switched.png' },
        { _id: ownedOldest, name: 'Owned [Prod] Oldest', avatar: undefined }
      ]);

      const unswitchedList = await repo.findUnswitchedNonOwnedTeamsPage({
        userId,
        excludeTeamId: unswitchedOlder,
        offset: 0,
        limit: 10
      });
      // `leftMemberTeam` 视为未有效切换且存活保留，`switchedNonOwned` 与 deleted/owned/excludeTeamId 被排除
      expect(unswitchedList.map((t) => t._id)).toEqual([
        leftMemberTeam,
        unswitchedNewer,
        unswitchedNoTime
      ]);

      // 置顶团队本身存在脏/缺失 name 时应 Warn & Skip（不抛 DbRecordCorruptedError 阻断整页），
      // 且从其余桶排除、total 与 Mongo $facet + parseList 一致。
      const corruptPinnedId = createEntityId();
      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DAL_MONGO_COLLECTION_NAMES.teams,
              row: {
                _id: new Types.ObjectId(corruptPinnedId),
                ownerId: new Types.ObjectId(userId),
                createTime: new Date('2026-01-01T00:00:00.000Z')
              }
            }
          : {
              table: TeamTableName,
              row: {
                _id: corruptPinnedId,
                name: null,
                owner_id: userId,
                avatar: null,
                create_time: new Date('2026-01-01T00:00:00.000Z'),
                notification_account_is_null: 0,
                wecom_corp_id_uk: `missing:${corruptPinnedId}`,
                delete_time: null
              }
            }
      );
      const corruptPinnedPage = await repo.findOwnedTeamsPage({
        userId,
        currentTeamId: corruptPinnedId,
        offset: 0,
        limit: 10
      });
      expect(corruptPinnedPage.total).toBe(4);
      expect(corruptPinnedPage.list.map((t) => t._id)).toEqual([
        ownedSwitched,
        ownedCurrent,
        ownedOldest
      ]);
    });

    it('rejects foreign or disposed DbSession across all read methods', async () => {
      const userId = createEntityId();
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
        await expect(
          repo.findOwnedTeamsPage({ userId, offset: 0, limit: 10, tx: foreignDialectTx.session })
        ).rejects.toThrow(/dialect mismatch/i);
        await expect(
          repo.findSwitchedNonOwnedTeamsPage({
            userId,
            offset: 0,
            limit: 10,
            tx: foreignDialectTx.session
          })
        ).rejects.toThrow(/dialect mismatch/i);
        await expect(
          repo.findUnswitchedNonOwnedTeamsPage({
            userId,
            offset: 0,
            limit: 10,
            tx: foreignLogTx.session
          })
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          repo.findSwitchedNonOwnedTeamsPage({
            userId,
            offset: 0,
            limit: 10,
            tx: disposedTx.session
          })
        ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
      } finally {
        foreignDialectTx.dispose('committed');
        foreignLogTx.dispose('committed');
      }
    });
    it('distinguishes İstanbul from i\\u0307stanbul in selector searches', async () => {
      const targetUserId = createEntityId();
      const otherOwnerId = createEntityId();
      const ownedTeamId = createEntityId();
      const switchedNonOwnedId = createEntityId();
      const unswitchedNonOwnedId = createEntityId();
      await insertTeamRaw({
        _id: ownedTeamId,
        name: 'İstanbul',
        ownerId: targetUserId,
        createTime: new Date('2026-01-01T00:00:00.000Z')
      });
      await insertTeamRaw({
        _id: switchedNonOwnedId,
        name: 'İstanbul Switched',
        ownerId: otherOwnerId,
        createTime: new Date('2026-01-02T00:00:00.000Z')
      });
      await insertTeamRaw({
        _id: unswitchedNonOwnedId,
        name: 'İstanbul Unswitched',
        ownerId: otherOwnerId,
        createTime: new Date('2026-01-03T00:00:00.000Z')
      });
      await insertMemberRaw({
        teamId: switchedNonOwnedId,
        userId: targetUserId,
        status: TeamMemberStatusEnum.active,
        lastSwitchTime: new Date('2026-01-04T00:00:00.000Z')
      });

      const ownedHit = await repo.findOwnedTeamsPage({
        userId: targetUserId,
        searchKey: 'İstanbul',
        offset: 0,
        limit: 10
      });
      const ownedMiss = await repo.findOwnedTeamsPage({
        userId: targetUserId,
        searchKey: 'i\u0307stanbul',
        offset: 0,
        limit: 10
      });
      expect(ownedHit.total).toBe(1);
      expect(ownedHit.list.map((t) => t._id)).toEqual([ownedTeamId]);
      expect(ownedMiss.total).toBe(0);
      expect(ownedMiss.list).toEqual([]);

      const switchedHit = await repo.findSwitchedNonOwnedTeamsPage({
        userId: targetUserId,
        searchKey: 'İstanbul',
        offset: 0,
        limit: 10
      });
      const switchedMiss = await repo.findSwitchedNonOwnedTeamsPage({
        userId: targetUserId,
        searchKey: 'i\u0307stanbul',
        offset: 0,
        limit: 10
      });
      expect(switchedHit.total).toBe(1);
      expect(switchedHit.list.map((t) => t._id)).toEqual([switchedNonOwnedId]);
      expect(switchedMiss.total).toBe(0);
      expect(switchedMiss.list).toEqual([]);

      const unswitchedHit = await repo.findUnswitchedNonOwnedTeamsPage({
        userId: targetUserId,
        searchKey: 'İstanbul',
        offset: 0,
        limit: 10
      });
      const unswitchedMiss = await repo.findUnswitchedNonOwnedTeamsPage({
        userId: targetUserId,
        searchKey: 'i\u0307stanbul',
        offset: 0,
        limit: 10
      });
      expect(unswitchedHit.map((t) => t._id)).toEqual([unswitchedNonOwnedId]);
      expect(unswitchedMiss).toEqual([]);
    });
    it('uses OceanBase indexes without TABLE FULL SCAN for all selector queries', async () => {
      if (backend.name !== 'oceanbase') return;

      const targetUserId = createEntityId();
      const baseTime = new Date('2026-01-01T00:00:00.000Z');
      const obDb = getOceanBaseExecutor<TeamDatabase & TeamMemberDatabase>();

      // 0..2: 自有已切换, 3..5: 自有未切换（确保 unswitchedCount > 0 覆盖反连接分页 SELECT）,
      // 6..8: 非自有已切换, 9..11: 非自有未切换
      const noiseTeams = Array.from({ length: 120 }, (_, i) => {
        const id = createEntityId();
        return {
          _id: id,
          name: `noise-team-${i}`,
          owner_id: i < 6 ? targetUserId : createEntityId(),
          avatar: null,
          create_time: new Date(baseTime.getTime() + i * 1000),
          balance: 0,
          last_export_dataset_time: null,
          last_website_sync_time: null,
          openai_account: null,
          external_workflow_variables: null,
          notification_account: null,
          notification_account_is_null: 0,
          meta: null,
          wecom_corp_id: null,
          wecom_corp_id_uk: `missing:${id}`,
          wecom_permanent_code: null,
          wecom_license_capacity: null,
          wecom_license_pending_capacity: null,
          delete_time: null
        };
      });
      await obDb.insertInto(TeamTableName).values(noiseTeams).execute();

      const noiseMembers = noiseTeams.map((team, i) => ({
        _id: createEntityId(),
        team_id: team._id,
        user_id: i < 12 ? targetUserId : createEntityId(),
        avatar: null,
        name: `member-${i}`,
        name_sort_key: Buffer.from(`0:member-${i}`, 'utf8'),
        is_set_member_name: 1,
        status: TeamMemberStatusEnum.active,
        status_is_null: 0,
        forbidden_before_pending_leave: null,
        create_time: new Date(baseTime.getTime() + i * 1000),
        update_time: null,
        last_switch_time:
          i < 3 || (i >= 6 && i < 9) ? new Date(baseTime.getTime() + (i + 1) * 1000) : null,
        role: i < 6 ? 'owner' : 'visitor',
        role_is_null: 0
      }));
      await obDb.insertInto(TeamMemberTableName).values(noiseMembers).execute();
      await sql.raw(`ANALYZE TABLE \`${TeamTableName}\`, \`${TeamMemberTableName}\``).execute(obDb);

      const { captureNonTx, explainQueries } = createOceanBaseExplainCapture({
        executor: obDb,
        repoToken: AdminTeamSelectorRepoToken
      });

      const ownedCaptured = await captureNonTx(async () => {
        const page = await repo.findOwnedTeamsPage({ userId: targetUserId, offset: 0, limit: 10 });
        expect(page.total).toBe(6);
        expect(page.list.map((t) => t._id)).toEqual([
          noiseTeams[2]._id,
          noiseTeams[1]._id,
          noiseTeams[0]._id,
          noiseTeams[5]._id,
          noiseTeams[4]._id,
          noiseTeams[3]._id
        ]);
      });
      const switchedCaptured = await captureNonTx(async () => {
        const page = await repo.findSwitchedNonOwnedTeamsPage({
          userId: targetUserId,
          offset: 0,
          limit: 10
        });
        expect(page.total).toBe(3);
        expect(page.list.map((t) => t._id)).toEqual([
          noiseTeams[8]._id,
          noiseTeams[7]._id,
          noiseTeams[6]._id
        ]);
      });
      const unswitchedCaptured = await captureNonTx(async () => {
        const list = await repo.findUnswitchedNonOwnedTeamsPage({
          userId: targetUserId,
          offset: 0,
          limit: 10
        });
        expect(list.length).toBe(10);
        expect(list.map((t) => t._id)).not.toContain(noiseTeams[0]._id);
        expect(list.map((t) => t._id)).not.toContain(noiseTeams[8]._id);
      });

      // 自有团队同时含已切换与未切换，必须捕获 2 条 count + 2 条 paged SELECT（含反连接）
      expect(ownedCaptured.length).toBeGreaterThanOrEqual(4);
      expect(
        ownedCaptured.some(
          (entry) => /\bnot exists\b/i.test(entry.sql) && /\border by\b/i.test(entry.sql)
        ),
        'findOwnedTeamsPage must execute unswitched anti-join sorted paged SELECT'
      ).toBe(true);

      for (const [label, captured, expectedIndex] of [
        [
          'findOwnedTeamsPage',
          ownedCaptured,
          /fg_teams_owner_create_id|fg_tmb_user_status_switch|fg_tmb_user_team/i
        ],
        [
          'findSwitchedNonOwnedTeamsPage',
          switchedCaptured,
          /fg_tmb_user_status_switch|fg_tmb_user_team/i
        ],
        [
          'findUnswitchedNonOwnedTeamsPage',
          unswitchedCaptured,
          /fg_teams_create_id|fg_tmb_user_status_switch|fg_tmb_user_team/i
        ]
      ] as const) {
        const plans = await explainQueries(captured);
        expect(plans.length, `${label} captured queries`).toBeGreaterThan(0);
        for (const entry of plans) {
          expect(entry.plan, `${label}: ${entry.sql}\n${entry.plan}`).not.toMatch(
            /TABLE FULL SCAN/i
          );
          expect(
            expectedIndex.test(entry.plan),
            `${label} query should hit ${expectedIndex}:\n${entry.sql}\n${entry.plan}`
          ).toBe(true);
        }
      }
    });
  }
);

describe('AdminTeamSelectorRepository explain & readConcern', () => {
  it('uses team_members and teams indexes in aggregation and enforces local readConcern on replica reads', async () => {
    const harness = await createMongoTestHarness({
      collections: [
        teamMongoCollection,
        teamMemberMongoCollection,
        adminTeamSelectorMongoCollection,
        adminTeamSelectorTeamsMongoCollection
      ],
      connectOptions: {
        readConcern: { level: 'majority' },
        monitorCommands: true
      }
    });

    try {
      const repo = injectRepo(AdminTeamSelectorRepoToken);
      const selectorModel = harness.getModel(adminTeamSelectorMongoCollection);
      const teamsViewModel = harness.getModel(adminTeamSelectorTeamsMongoCollection);
      const userId = createEntityId();
      const otherOwnerId = createEntityId();
      const teamId = createEntityId();
      const ownedTeamId = createEntityId();

      await harness.insertRawRow({
        collection: DAL_MONGO_COLLECTION_NAMES.teams,
        doc: {
          _id: new Types.ObjectId(teamId),
          name: 'Switched Team',
          ownerId: new Types.ObjectId(otherOwnerId),
          createTime: new Date('2026-12-01T00:00:00.000Z')
        }
      });
      await harness.insertRawRow({
        collection: DAL_MONGO_COLLECTION_NAMES.teams,
        doc: {
          _id: new Types.ObjectId(ownedTeamId),
          name: 'Owned Team',
          ownerId: new Types.ObjectId(userId),
          createTime: new Date('2026-12-02T00:00:00.000Z')
        }
      });
      await harness.insertRawRow({
        collection: DAL_MONGO_COLLECTION_NAMES.teamMembers,
        doc: {
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(teamId),
          userId: new Types.ObjectId(userId),
          name: 'Member',
          status: TeamMemberStatusEnum.active,
          lastSwitchTime: new Date('2026-12-01T00:00:00.000Z')
        }
      });

      const aggregateSpy = vi.spyOn(selectorModel, 'aggregate');
      await repo.findSwitchedNonOwnedTeamsPage({
        userId,
        offset: 0,
        limit: 10
      });
      const capturedPipeline = aggregateSpy.mock.calls[0]?.[0];
      expect(Array.isArray(capturedPipeline)).toBe(true);
      const rawExplain = await selectorModel
        .aggregate(capturedPipeline as Parameters<typeof selectorModel.aggregate>[0])
        .explain('executionStats');
      const aggExplain = inspectMongoExplainResult(rawExplain);
      expect(aggExplain.usesIndex('userId_1_teamId_1')).toBe(true);
      expect(aggExplain.hasCollscan).toBe(false);

      const teamsAggregateSpy = vi.spyOn(teamsViewModel, 'aggregate');
      await repo.findOwnedTeamsPage({ userId, offset: 0, limit: 10 });
      const ownedPipeline = teamsAggregateSpy.mock.calls[0]?.[0];
      const ownedExplain = inspectMongoExplainResult(
        await teamsViewModel
          .aggregate(ownedPipeline as Parameters<typeof teamsViewModel.aggregate>[0])
          .explain('executionStats')
      );
      expect(ownedExplain.usesIndex('ownerId_1')).toBe(true);
      expect(ownedExplain.hasCollscan).toBe(false);

      teamsAggregateSpy.mockClear();
      await repo.findUnswitchedNonOwnedTeamsPage({ userId, offset: 0, limit: 10 });
      const unswitchedPipeline = teamsAggregateSpy.mock.calls[0]?.[0];
      const unswitchedRawExplain = (await teamsViewModel
        .aggregate(unswitchedPipeline as Parameters<typeof teamsViewModel.aggregate>[0])
        .explain('executionStats')) as {
        stages?: Array<{
          $lookup?: { from?: string };
          indexesUsed?: string[];
          collectionScans?: number;
        }>;
      };
      const memberLookupStage = unswitchedRawExplain.stages?.find(
        (stage) => stage.$lookup?.from === DAL_MONGO_COLLECTION_NAMES.teamMembers
      );
      expect(memberLookupStage).toBeDefined();
      expect(memberLookupStage?.collectionScans).toBe(0);
      expect(memberLookupStage?.indexesUsed).toContain('userId_1_teamId_1');

      const started: Array<{ commandName: string; command: Record<string, unknown> }> = [];
      const listener = (event: { commandName: string; command: Record<string, unknown> }) => {
        started.push({ commandName: event.commandName, command: event.command });
      };
      const nativeClient = harness.client.connection.getClient();
      nativeClient.on('commandStarted', listener);
      const findAggCommands = () =>
        started.filter(
          (entry) =>
            entry.commandName === 'aggregate' &&
            entry.command.aggregate === DAL_MONGO_COLLECTION_NAMES.teamMembers
        );

      try {
        started.length = 0;
        const replicaRes = await repo.findSwitchedNonOwnedTeamsPage({
          userId,
          offset: 0,
          limit: 10,
          useReadReplica: true
        });
        expect(replicaRes.total).toBe(1);
        const replicaCmds = findAggCommands();
        expect(replicaCmds).toHaveLength(1);
        expect(replicaCmds[0]?.command.readConcern).toEqual({ level: 'local' });

        started.length = 0;
        await runInTransaction(
          async (tx) => {
            const txRes = await repo.findSwitchedNonOwnedTeamsPage({
              userId,
              offset: 0,
              limit: 10,
              useReadReplica: true,
              tx
            });
            expect(txRes.total).toBe(1);
          },
          { repos: [AdminTeamSelectorRepoToken] }
        );
        const txCmds = findAggCommands();
        expect(txCmds).toHaveLength(1);
        expect(txCmds[0]?.command.readConcern).toMatchObject({ level: 'majority' });
      } finally {
        nativeClient.off('commandStarted', listener);
      }
    } finally {
      await harness.close();
    }
  }, 60_000);
});
