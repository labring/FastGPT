import { Mongoose } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import type { OrgMemberRepository } from '@fastgpt/dal/db/repos/orgMember/repo.type';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  buildWorkerIsolatedDatabaseName,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  OrgMemberCollectionName,
  orgMemberMongoCollection
} from '../../../../db/repos/orgMember/mongo/schema';

const backends = createContractBackends({
  mongoCollections: [orgMemberMongoCollection]
});

describe.each(backends)('OrgMemberRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: OrgMemberRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(OrgMemberRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('supports createMany, unique (teamId, orgId, tmbId) conflict, scoped reads, count, and deletes', async () => {
    const teamA = createEntityId();
    const teamB = createEntityId();
    const org1 = createEntityId();
    const org2 = createEntityId();
    const orgB = createEntityId();
    const tmb1 = createEntityId();
    const tmb2 = createEntityId();
    const tmbB = createEntityId();

    expect(await repo.createMany({ items: [] })).toBe(0);
    expect(
      await repo.createMany({
        items: [
          { teamId: teamA.toUpperCase(), orgId: org1.toUpperCase(), tmbId: tmb1.toUpperCase() },
          { teamId: teamA, orgId: org2, tmbId: tmb1 },
          { teamId: teamA, orgId: org1, tmbId: tmb2 },
          { teamId: teamB, orgId: orgB, tmbId: tmbB }
        ]
      })
    ).toBe(4);

    // 重复 (teamId, orgId, tmbId) 映射为 DbUniqueConflictError
    await expect(
      repo.createMany({ items: [{ teamId: teamA, orgId: org1, tmbId: tmb1 }] })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    // listOrgIdsByTeamAndTmb
    const tmb1Orgs = await repo.listOrgIdsByTeamAndTmb({
      teamId: teamA.toUpperCase(),
      tmbId: tmb1.toUpperCase()
    });
    expect(tmb1Orgs.map((item) => item.orgId).sort()).toEqual([org1, org2].sort());
    expect(await repo.listOrgIdsByTeamAndTmb({ teamId: 'invalid', tmbId: tmb1 })).toEqual([]);

    // listTmbIdsByTeamAndOrgIds
    expect(
      (
        await repo.listTmbIdsByTeamAndOrgIds({
          teamId: teamA,
          orgIds: [org1, 'invalid'],
          useReadReplica: false
        })
      ).sort()
    ).toEqual([tmb1, tmb2].sort());
    expect(await repo.listTmbIdsByTeamAndOrgIds({ teamId: 'invalid', orgIds: [org1] })).toEqual([]);

    // listByOrgIds (team-scoped)
    const teamAMembers = await repo.listByOrgIds({ teamId: teamA, orgIds: [org1, orgB] });
    expect(teamAMembers).toHaveLength(2);
    expect(teamAMembers.every((item) => item.teamId === teamA && item.orgId === org1)).toBe(true);
    const teamBMembers = await repo.listByOrgIds({ teamId: teamB, orgIds: [org1, orgB] });
    expect(teamBMembers).toHaveLength(1);
    expect(teamBMembers[0]?.orgId).toBe(orgB);
    expect(await repo.listByOrgIds({ teamId: 'invalid', orgIds: [org1] })).toEqual([]);

    // listByTeam & listByTmbs (single team & multi team)
    expect(await repo.listByTeam({ teamId: teamA })).toHaveLength(3);
    expect(await repo.listByTeam({ teamId: 'invalid' })).toEqual([]);
    expect(await repo.listByTmbs({ teamId: teamA, tmbIds: [tmb1, tmbB] })).toHaveLength(2);
    expect(await repo.listByTmbs({ teamIds: [teamA, teamB], tmbIds: [tmb1, tmbB] })).toHaveLength(
      3
    );
    expect(await repo.listByTmbs({ teamIds: [], tmbIds: [tmb1] })).toEqual([]);

    // existsByTeamOrgAndTmb & countByTeamAndOrg
    expect(await repo.existsByTeamOrgAndTmb({ teamId: teamA, orgId: org1, tmbId: tmb1 })).toBe(
      true
    );
    expect(await repo.existsByTeamOrgAndTmb({ teamId: teamB, orgId: org1, tmbId: tmb1 })).toBe(
      false
    );
    expect(await repo.existsByTeamOrgAndTmb({ teamId: 'invalid', orgId: org1, tmbId: tmb1 })).toBe(
      false
    );

    expect(await repo.countByTeamAndOrg({ teamId: teamA, orgId: org1 })).toBe(2);
    expect(await repo.countByTeamAndOrg({ teamId: teamA, orgId: org1, excludeTmbId: tmb1 })).toBe(
      1
    );
    expect(
      await repo.countByTeamAndOrg({ teamId: teamA, orgId: org1, excludeTmbId: 'invalid' })
    ).toBe(2);
    expect(await repo.countByTeamAndOrg({ teamId: 'invalid', orgId: org1 })).toBe(0);

    // deleteOne / deleteByTeamAndOrg / deleteByTeamAndTmb / deleteByTeam
    expect(await repo.deleteOne({ teamId: teamB, orgId: org1, tmbId: tmb1 })).toBe(false);
    expect(await repo.deleteOne({ teamId: teamA, orgId: org1, tmbId: tmb1 })).toBe(true);
    expect(await repo.deleteOne({ teamId: teamA, orgId: org1, tmbId: tmb1 })).toBe(false);
    expect(await repo.deleteOne({ teamId: 'invalid', orgId: org1, tmbId: tmb1 })).toBe(false);

    expect(await repo.deleteByTeamAndOrg({ teamId: teamA, orgId: org1 })).toBe(1);
    expect(await repo.deleteByTeamAndOrg({ teamId: 'invalid', orgId: org1 })).toBe(0);

    expect(await repo.deleteByTeamAndTmb({ teamId: teamA, tmbId: tmb1 })).toBe(1);
    expect(await repo.deleteByTeamAndTmb({ teamId: 'invalid', tmbId: tmb1 })).toBe(0);

    expect(await repo.deleteByTeam({ teamId: teamB })).toBe(1);
    expect(await repo.deleteByTeam({ teamId: 'invalid' })).toBe(0);
    expect(await repo.listByTeam({ teamId: teamB })).toEqual([]);
  });

  it('atomically replaces org members in active transaction and supports >500 cross-chunk batches', async () => {
    const teamId = createEntityId();
    const orgId = createEntityId();
    const oldTmb = createEntityId();
    const nextA = createEntityId();
    const nextB = createEntityId();

    await repo.createMany({ items: [{ teamId, orgId, tmbId: oldTmb }] });

    // 重复 tmbId 触发唯一冲突并完整回滚，保留原有成员关系
    await expect(
      runInTransaction(
        (tx) =>
          repo.replaceByTeamAndOrg({
            teamId,
            orgId,
            tmbIds: [nextA, nextA],
            tx
          }),
        { repos: [OrgMemberRepoToken] }
      )
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
    expect(await repo.listTmbIdsByTeamAndOrgIds({ teamId, orgIds: [orgId] })).toEqual([oldTmb]);

    // 正常原子替换与清空
    const replacedCount = await runInTransaction(
      (tx) =>
        repo.replaceByTeamAndOrg({
          teamId,
          orgId,
          tmbIds: [nextA, nextB],
          tx
        }),
      { repos: [OrgMemberRepoToken] }
    );
    expect(replacedCount).toBe(2);
    expect((await repo.listTmbIdsByTeamAndOrgIds({ teamId, orgIds: [orgId] })).sort()).toEqual(
      [nextA, nextB].sort()
    );

    // 跨分片 (>500) 替换与读取
    const largeCount = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const largeTmbIds = Array.from({ length: largeCount }, () => createEntityId());
    const batchInserted = await runInTransaction(
      (tx) =>
        repo.replaceByTeamAndOrg({
          teamId,
          orgId,
          tmbIds: largeTmbIds,
          tx
        }),
      { repos: [OrgMemberRepoToken] }
    );
    expect(batchInserted).toBe(largeCount);
    expect(await repo.listByTmbs({ teamId, tmbIds: largeTmbIds })).toHaveLength(largeCount);

    // 传空数组清空成员
    const cleared = await runInTransaction(
      (tx) => repo.replaceByTeamAndOrg({ teamId, orgId, tmbIds: [], tx }),
      { repos: [OrgMemberRepoToken] }
    );
    expect(cleared).toBe(0);
    expect(await repo.listTmbIdsByTeamAndOrgIds({ teamId, orgIds: [orgId] })).toEqual([]);
  });
});

describe('OrgMemberRepository MongoDB explain, index upgrade & Phase 1A topology', () => {
  it('hits teamId_1_tmbId_1 and teamId_1_orgId_1_tmbId_1 indexes with zero COLLSCAN and upgrades legacy indexes in-place', async () => {
    const harness = await createMongoTestHarness({
      collections: [orgMemberMongoCollection]
    });
    try {
      const repo = injectRepo(OrgMemberRepoToken);
      const model = harness.getModel(orgMemberMongoCollection);
      const teamId = createEntityId();
      const orgId = createEntityId();
      const tmbId = createEntityId();

      await repo.createMany({ items: [{ teamId, orgId, tmbId }] });

      const tmbExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listOrgIdsByTeamAndTmb({ teamId, tmbId })
      });
      expect(tmbExplain.explain.usesIndex('teamId_1_tmbId_1')).toBe(true);
      expect(tmbExplain.explain.hasCollscan).toBe(false);

      const orgExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listTmbIdsByTeamAndOrgIds({ teamId, orgIds: [orgId] })
      });
      expect(orgExplain.explain.usesIndex('teamId_1_orgId_1_tmbId_1')).toBe(true);
      expect(orgExplain.explain.hasCollscan).toBe(false);

      const existsExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.existsByTeamOrgAndTmb({ teamId, orgId, tmbId })
      });
      expect(existsExplain.explain.usesIndex('teamId_1_orgId_1_tmbId_1')).toBe(true);
      expect(existsExplain.explain.hasCollscan).toBe(false);

      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: orgMemberMongoCollection,
        legacyIndexes: [
          { key: { teamId: 1, orgId: 1, tmbId: 1 }, options: { unique: true } },
          { key: { teamId: 1, tmbId: 1 } }
        ]
      });

      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections,
        datasource: 'main'
      });
      expect(syncReport.errors.filter((e) => e.collection === OrgMemberCollectionName)).toEqual([]);
      expect(
        syncReport.optionDriftWarnings.filter((w) => w.collection === OrgMemberCollectionName)
      ).toEqual([]);

      // 在真实副本集上校验普通非事务 ClientSession（inTransaction === false）必须被 replaceByTeamAndOrg 拒绝且不误删原成员
      const plainSession = await harness.client.startSession();
      const managedPlain = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: plainSession
      });
      try {
        expect(plainSession.inTransaction()).toBe(false);
        await expect(
          repo.replaceByTeamAndOrg({
            teamId,
            orgId,
            tmbIds: [createEntityId()],
            tx: managedPlain.session
          })
        ).rejects.toThrow(DbConfigurationError);
        expect(await repo.listTmbIdsByTeamAndOrgIds({ teamId, orgIds: [orgId] })).toEqual([tmbId]);
      } finally {
        managedPlain.dispose('aborted');
        await plainSession.endSession();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('fails closed in pure OceanBase mode and routes hybrid fallbackMongo while rejecting foreign OceanBase tx', async () => {
    const teamId = createEntityId();
    const orgId = createEntityId();
    const tmbId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => injectRepo(OrgMemberRepoToken).listOrgIdsByTeamAndTmb({ teamId, tmbId }),
        () => injectRepo(OrgMemberRepoToken).createMany({ items: [{ teamId, orgId, tmbId }] }),
        () => injectRepo(OrgMemberRepoToken).deleteByTeam({ teamId })
      ],
      expectedMessagePattern: /OceanBase OrgMemberRepository is not yet implemented/
    });

    await runPhase1AHybridVerification({
      collections: [orgMemberMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(OrgMemberRepoToken);
        const inserted = await runInTransaction(
          (tx) => repo.createMany({ items: [{ teamId, orgId, tmbId }], tx }),
          { repos: [OrgMemberRepoToken] }
        );
        expect(inserted).toBe(1);

        // 即使输入为空数组或非法 ID，首行 readOpts/txOpts 仍必须 fail-closed 拒绝外方言 OceanBase tx
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listOrgIdsByTeamAndTmb({ teamId: 'invalid', tmbId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listTmbIdsByTeamAndOrgIds({ teamId: 'invalid', orgIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listByOrgIds({ teamId: 'invalid', orgIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.listByTeam({ teamId: 'invalid', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listByTmbs({ teamId: 'invalid', tmbIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.existsByTeamOrgAndTmb({
            teamId: 'invalid',
            orgId: 'invalid',
            tmbId: 'invalid',
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.countByTeamAndOrg({ teamId: 'invalid', orgId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.createMany({ items: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.replaceByTeamAndOrg({ teamId, orgId, tmbIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteOne({ teamId: 'invalid', orgId: 'invalid', tmbId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByTeamAndOrg({ teamId: 'invalid', orgId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByTeamAndTmb({ teamId: 'invalid', tmbId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByTeam({ teamId: 'invalid', tx: obTx })
        );
      }
    });
  }, 60_000);

  it('enforces explicit local readConcern on replica listByOrgIds under majority connection while preserving tx readConcern', async () => {
    const externalUri = process.env.FASTGPT_TEST_MONGODB_URI?.trim() ?? '';
    let replSet: { getUri: (dbName?: string) => string; stop: () => Promise<boolean> } | undefined;
    if (externalUri.length === 0) {
      const { MongoMemoryReplSet } = await import('mongodb-memory-server');
      replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    }

    const baseUri = externalUri.length > 0 ? externalUri : replSet!.getUri();
    const dbName = buildWorkerIsolatedDatabaseName('fg_dal_orgm_rc');
    const majorityClient = new Mongoose();
    majorityClient.set('strictQuery', 'throw');
    majorityClient.set('autoIndex', false);

    try {
      await majorityClient.connect(baseUri, {
        dbName,
        readConcern: { level: 'majority' },
        monitorCommands: true
      });
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: baseUri,
        ...createMongoRuntimeDeps({ getMainClient: () => majorityClient })
      });
      await syncMongoCollectionIndexes({
        client: majorityClient,
        collections: [orgMemberMongoCollection]
      });

      const repo = injectRepo(OrgMemberRepoToken);
      const teamId = createEntityId();
      const orgId = createEntityId();
      const tmbId = createEntityId();
      await repo.createMany({ items: [{ teamId, orgId, tmbId }] });

      const started: Array<{ commandName: string; command: Record<string, unknown> }> = [];
      const listener = (event: { commandName: string; command: Record<string, unknown> }) => {
        started.push({ commandName: event.commandName, command: event.command });
      };
      const nativeClient = majorityClient.connection.getClient();
      nativeClient.on('commandStarted', listener);
      const findOrgMemberQueries = () =>
        started.filter(
          (entry) => entry.commandName === 'find' && entry.command.find === OrgMemberCollectionName
        );

      try {
        started.length = 0;
        expect(
          await repo.listByOrgIds({ teamId, orgIds: [orgId], useReadReplica: true })
        ).toHaveLength(1);
        const replicaCmds = findOrgMemberQueries();
        expect(replicaCmds).toHaveLength(1);
        expect(replicaCmds[0]?.command.readConcern).toEqual({ level: 'local' });
        expect(replicaCmds[0]?.command.$readPreference).toEqual({
          mode: 'secondaryPreferred'
        });

        started.length = 0;
        expect(
          await repo.listByOrgIds({ teamId, orgIds: [orgId], useReadReplica: false })
        ).toHaveLength(1);
        const primaryCmds = findOrgMemberQueries();
        expect(primaryCmds).toHaveLength(1);
        expect(primaryCmds[0]?.command.readConcern).toMatchObject({ level: 'majority' });

        started.length = 0;
        await runInTransaction(
          async (tx) => {
            expect(
              await repo.listByOrgIds({ teamId, orgIds: [orgId], useReadReplica: true, tx })
            ).toHaveLength(1);
          },
          { repos: [OrgMemberRepoToken] }
        );
        const txCmds = findOrgMemberQueries();
        expect(txCmds).toHaveLength(1);
        expect(txCmds[0]?.command.readConcern).toMatchObject({ level: 'majority' });
        expect(txCmds[0]?.command.$readPreference).toBeUndefined();
      } finally {
        nativeClient.off('commandStarted', listener);
      }
    } finally {
      await closeDbRuntime();
      await majorityClient.connection.dropDatabase().catch(() => undefined);
      await majorityClient.disconnect().catch(() => undefined);
      await replSet?.stop().catch(() => undefined);
    }
  }, 60_000);
});
