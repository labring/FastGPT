import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AdminTeamSelectorRepoToken } from '@fastgpt/dal/db/repos/adminTeamSelector/repo';
import type { AdminTeamSelectorRepository } from '@fastgpt/dal/db/repos/adminTeamSelector/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertPhase1APureOceanBaseFailClosed,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { DAL_MONGO_COLLECTION_NAMES } from '../../../../db/repos/_catalog/mongoCollectionNames';
import { adminTeamSelectorMongoCollection } from '../../../../db/repos/adminTeamSelector/mongo/schema';
import { teamMemberMongoCollection } from '../../../../db/repos/teamMember/mongo/schema';

const backends = createContractBackends({
  mongoCollections: [teamMemberMongoCollection, adminTeamSelectorMongoCollection]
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

    it('paginates switched non-owned teams sorted by lastSwitchTime desc while filtering deleted/owned/excluded teams', async () => {
      if (ctx.dialect !== 'mongo') {
        return;
      }

      const userId = createEntityId();
      const otherOwnerId = createEntityId();
      const teamA = createEntityId();
      const teamB = createEntityId();
      const teamBadAvatar = createEntityId();
      const deletedTeam = createEntityId();
      const ownedTeam = createEntityId();
      const excludedTeam = createEntityId();

      await ctx.insertRawRow({
        table: DAL_MONGO_COLLECTION_NAMES.teams,
        row: {
          _id: new Types.ObjectId(teamA),
          name: 'Alpha [Prod] Team',
          ownerId: new Types.ObjectId(otherOwnerId),
          avatar: '/alpha.png',
          createTime: new Date('2026-01-01T00:00:00.000Z')
        }
      });
      await ctx.insertRawRow({
        table: DAL_MONGO_COLLECTION_NAMES.teams,
        row: {
          _id: new Types.ObjectId(teamB),
          name: 'Beta [Prod] Team',
          ownerId: new Types.ObjectId(otherOwnerId),
          avatar: '/beta.png',
          createTime: new Date('2026-01-02T00:00:00.000Z')
        }
      });
      await ctx.insertRawRow({
        table: DAL_MONGO_COLLECTION_NAMES.teams,
        row: {
          _id: new Types.ObjectId(teamBadAvatar),
          name: 'Legacy Team',
          ownerId: new Types.ObjectId(otherOwnerId),
          avatar: { url: 'corrupted' },
          createTime: new Date('2026-01-03T00:00:00.000Z')
        }
      });
      await ctx.insertRawRow({
        table: DAL_MONGO_COLLECTION_NAMES.teams,
        row: {
          _id: new Types.ObjectId(deletedTeam),
          name: 'Deleted [Prod] Team',
          ownerId: new Types.ObjectId(otherOwnerId),
          deleteTime: new Date('2026-12-01T00:00:00.000Z')
        }
      });
      await ctx.insertRawRow({
        table: DAL_MONGO_COLLECTION_NAMES.teams,
        row: {
          _id: new Types.ObjectId(ownedTeam),
          name: 'Owned [Prod] Team',
          ownerId: new Types.ObjectId(userId)
        }
      });
      await ctx.insertRawRow({
        table: DAL_MONGO_COLLECTION_NAMES.teams,
        row: {
          _id: new Types.ObjectId(excludedTeam),
          name: 'Excluded [Prod] Team',
          ownerId: new Types.ObjectId(otherOwnerId)
        }
      });

      const insertSwitchMember = (teamId: string, status: string, lastSwitchTime?: Date) =>
        ctx.insertRawRow({
          table: DAL_MONGO_COLLECTION_NAMES.teamMembers,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            userId: new Types.ObjectId(userId),
            name: 'root',
            status,
            ...(lastSwitchTime ? { lastSwitchTime } : {})
          }
        });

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
      if (ctx.dialect !== 'mongo') {
        return;
      }

      const userId = createEntityId();
      const otherOwnerId = createEntityId();
      const totalSwitched = 205;
      const baseTimeMs = Date.parse('2026-01-01T00:00:00.000Z');
      const teamIds = Array.from({ length: totalSwitched }, () => createEntityId());

      await Promise.all(
        teamIds.map((teamId, index) =>
          Promise.all([
            ctx.insertRawRow({
              table: DAL_MONGO_COLLECTION_NAMES.teams,
              row: {
                _id: new Types.ObjectId(teamId),
                name: `Switched Team ${String(index).padStart(3, '0')}`,
                ownerId: new Types.ObjectId(otherOwnerId),
                createTime: new Date(baseTimeMs + index * 1000)
              }
            }),
            ctx.insertRawRow({
              table: DAL_MONGO_COLLECTION_NAMES.teamMembers,
              row: {
                _id: new Types.ObjectId(),
                teamId: new Types.ObjectId(teamId),
                userId: new Types.ObjectId(userId),
                name: 'root',
                status: TeamMemberStatusEnum.active,
                lastSwitchTime: new Date(baseTimeMs + (index + 1) * 60_000)
              }
            })
          ])
        )
      );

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
  }
);

describe('AdminTeamSelectorRepository explain, readConcern & Phase 1A topology', () => {
  it('uses team_members userId index in aggregation and enforces local readConcern on replica reads', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamMemberMongoCollection, adminTeamSelectorMongoCollection],
      connectOptions: {
        readConcern: { level: 'majority' },
        monitorCommands: true
      }
    });

    try {
      const repo = injectRepo(AdminTeamSelectorRepoToken);
      const selectorModel = harness.getModel(adminTeamSelectorMongoCollection);
      const userId = createEntityId();
      const otherOwnerId = createEntityId();
      const teamId = createEntityId();

      await harness.insertRawRow({
        collection: DAL_MONGO_COLLECTION_NAMES.teams,
        doc: {
          _id: new Types.ObjectId(teamId),
          name: 'Switched Team',
          ownerId: new Types.ObjectId(otherOwnerId)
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

  it('fails closed in pure OceanBase mode and routes hybrid fallbackMongo while rejecting OceanBase tx', async () => {
    const userId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          injectRepo(AdminTeamSelectorRepoToken).findSwitchedNonOwnedTeamsPage({
            userId,
            offset: 0,
            limit: 10
          })
      ],
      expectedMessagePattern: /OceanBase AdminTeamSelectorRepository is not yet implemented/
    });

    await runPhase1AHybridVerification({
      collections: [teamMemberMongoCollection, adminTeamSelectorMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(AdminTeamSelectorRepoToken);
        const res = await repo.findSwitchedNonOwnedTeamsPage({
          userId,
          offset: 0,
          limit: 10
        });
        expect(res).toEqual({ list: [], total: 0 });

        await assertRejectsOceanBaseTx((obTx) =>
          repo.findSwitchedNonOwnedTeamsPage({
            userId,
            offset: 0,
            limit: 10,
            tx: obTx
          })
        );
      }
    });
  }, 60_000);
});
