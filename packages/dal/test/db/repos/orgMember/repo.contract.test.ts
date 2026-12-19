import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { isOceanBaseUniqueConflictOnKey } from '@fastgpt/dal/db/oceanbase/base';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import type { OrgMemberRepository } from '@fastgpt/dal/db/repos/orgMember/repo.type';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  OrgMemberCollectionName,
  orgMemberMongoCollection
} from '../../../../db/repos/orgMember/mongo/schema';
import {
  ORG_MEMBER_OCEANBASE_DDL,
  OrgMemberTableName,
  type OrgMemberDatabase
} from '../../../../db/repos/orgMember/oceanbase/table';
import { createOceanBaseExplainCapture } from '../oceanbaseExplainTestHelpers';

const backends = createContractBackends({
  mongoCollections: [orgMemberMongoCollection],
  oceanBaseTables: [OrgMemberTableName],
  // 全量注册表幂等建表由 schema-drift-guard.test.ts 覆盖，单域契约仅建本表避免共享 SeekDB 启动超时。
  oceanBaseDdls: [ORG_MEMBER_OCEANBASE_DDL]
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
    let duplicateError: unknown;
    try {
      await repo.createMany({ items: [{ teamId: teamA, orgId: org1, tmbId: tmb1 }] });
    } catch (error) {
      duplicateError = error;
    }
    expect(duplicateError).toBeInstanceOf(DbUniqueConflictError);
    if (ctx.dialect === 'oceanbase') {
      expect(
        isOceanBaseUniqueConflictOnKey({
          error: duplicateError,
          table: OrgMemberTableName,
          keyNames: ['fg_tom_team_org_tmb']
        })
      ).toBe(true);
    }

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

  it('rejects foreign dialect and wrong-datasource DbSession even on early-return inputs', async () => {
    const teamId = createEntityId();
    const orgId = createEntityId();
    const foreignDialect = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    const wrongDatasource = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: {}
    });

    try {
      for (const invalidTx of [foreignDialect.session, wrongDatasource.session]) {
        await expect(
          repo.listOrgIdsByTeamAndTmb({ teamId: 'invalid', tmbId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.listTmbIdsByTeamAndOrgIds({ teamId: 'invalid', orgIds: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.listByOrgIds({ teamId: 'invalid', orgIds: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.listByTeam({ teamId: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.listByTmbs({ teamId: 'invalid', tmbIds: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.existsByTeamOrgAndTmb({
            teamId: 'invalid',
            orgId: 'invalid',
            tmbId: 'invalid',
            tx: invalidTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.countByTeamAndOrg({ teamId: 'invalid', orgId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.createMany({ items: [], tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.replaceByTeamAndOrg({ teamId, orgId, tmbIds: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.deleteOne({ teamId: 'invalid', orgId: 'invalid', tmbId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.deleteByTeamAndOrg({ teamId: 'invalid', orgId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.deleteByTeamAndTmb({ teamId: 'invalid', tmbId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.deleteByTeam({ teamId: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
      }
    } finally {
      foreignDialect.dispose('aborted');
      wrongDatasource.dispose('aborted');
    }
  });

  it('uses declared OceanBase fg_tom_* indexes without TABLE FULL SCAN', async () => {
    if (ctx.dialect !== 'oceanbase') {
      return;
    }

    const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
      datasource: 'main'
    }) as Kysely<OrgMemberDatabase>;

    // 10 个团队 × 每团队 10 个组织 × 每组织 5 名不同成员（从每团队 20 名成员中轮转选取，共 500 行）。
    const teamIds = Array.from({ length: 10 }, () => createEntityId());
    const noiseRows: Array<{ _id: string; team_id: string; org_id: string; tmb_id: string }> = [];
    let targetTeamId = '';
    let targetOrgId = '';
    let targetTmbId = '';

    for (const [teamIdx, tid] of teamIds.entries()) {
      const orgIds = Array.from({ length: 10 }, () => createEntityId());
      const tmbIds = Array.from({ length: 20 }, () => createEntityId());
      if (teamIdx === 0) {
        targetTeamId = tid;
        targetOrgId = orgIds[0]!;
        targetTmbId = tmbIds[0]!;
      }
      for (const [orgIdx, oid] of orgIds.entries()) {
        for (let memberIdx = 0; memberIdx < 5; memberIdx += 1) {
          noiseRows.push({
            _id: createEntityId(),
            team_id: tid,
            org_id: oid,
            tmb_id: tmbIds[(orgIdx * 3 + memberIdx) % tmbIds.length]!
          });
        }
      }
    }

    await obDb.insertInto(OrgMemberTableName).values(noiseRows).execute();
    await sql.raw(`ANALYZE TABLE \`${OrgMemberTableName}\``).execute(obDb);

    const { captureNonTx, explainQueries } = createOceanBaseExplainCapture<OrgMemberDatabase>({
      executor: obDb,
      repoToken: OrgMemberRepoToken
    });

    const cases: Array<{ name: string; expectedIndex: string; run: () => Promise<unknown> }> = [
      {
        name: 'listOrgIdsByTeamAndTmb',
        expectedIndex: 'team_org_members(fg_tom_team_tmb)',
        run: () => repo.listOrgIdsByTeamAndTmb({ teamId: targetTeamId, tmbId: targetTmbId })
      },
      {
        name: 'listByTmbs',
        expectedIndex: 'team_org_members(fg_tom_team_tmb)',
        run: () => repo.listByTmbs({ teamId: targetTeamId, tmbIds: [targetTmbId] })
      },
      {
        name: 'listByOrgIds',
        expectedIndex: 'team_org_members(fg_tom_team_org_tmb)',
        run: () => repo.listByOrgIds({ teamId: targetTeamId, orgIds: [targetOrgId] })
      },
      {
        name: 'listTmbIdsByTeamAndOrgIds',
        expectedIndex: 'team_org_members(fg_tom_team_org_tmb)',
        run: () => repo.listTmbIdsByTeamAndOrgIds({ teamId: targetTeamId, orgIds: [targetOrgId] })
      },
      {
        name: 'existsByTeamOrgAndTmb',
        expectedIndex: 'team_org_members(fg_tom_team_org_tmb)',
        run: () =>
          repo.existsByTeamOrgAndTmb({
            teamId: targetTeamId,
            orgId: targetOrgId,
            tmbId: targetTmbId
          })
      },
      {
        name: 'countByTeamAndOrg',
        expectedIndex: 'team_org_members(fg_tom_team_org_tmb)',
        run: () => repo.countByTeamAndOrg({ teamId: targetTeamId, orgId: targetOrgId })
      }
    ];

    for (const target of cases) {
      const captured = await captureNonTx(target.run);
      expect(captured, target.name).toHaveLength(1);
      const [explain] = await explainQueries(captured);
      expect(explain?.plan, `${target.name}: ${explain?.sql}`).toContain(target.expectedIndex);
      expect(explain?.plan, `${target.name}: ${explain?.sql}`).not.toContain('TABLE FULL SCAN');
    }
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

  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming and registers both backends', () => {
    expect(ORG_MEMBER_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `team_org_members`');
    expect(ORG_MEMBER_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_tom_team_org_tmb` (`team_id`, `org_id`, `tmb_id`)'
    );
    expect(ORG_MEMBER_OCEANBASE_DDL).toContain('KEY `fg_tom_team_tmb` (`team_id`, `tmb_id`)');
    expect(ORG_MEMBER_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    const dualBackends = createContractBackends({
      mongoCollections: [orgMemberMongoCollection],
      oceanBaseTables: [OrgMemberTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1',
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://127.0.0.1:2881/fastgpt_test'
      }
    });
    expect(dualBackends.map((backend) => backend.dialect)).toEqual(['mongo', 'oceanbase']);
  });

  it('enforces explicit local readConcern on replica listByOrgIds under majority connection while preserving tx readConcern', async () => {
    const harness = await createMongoTestHarness({
      collections: [orgMemberMongoCollection],
      connectOptions: {
        readConcern: { level: 'majority' },
        monitorCommands: true
      }
    });

    try {
      const repo = injectRepo(OrgMemberRepoToken);
      const teamId = createEntityId();
      const orgId = createEntityId();
      const tmbId = createEntityId();
      await repo.createMany({ items: [{ teamId, orgId, tmbId }] });

      const started: Array<{ commandName: string; command: Record<string, unknown> }> = [];
      const listener = (event: { commandName: string; command: Record<string, unknown> }) => {
        started.push({ commandName: event.commandName, command: event.command });
      };
      const nativeClient = harness.client.connection.getClient();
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
        // MongoDB 驱动在 directConnection=true（Single 拓扑）下会对事务命令下发 primaryPreferred，断言未下发副本读偏好且保持主库兼容模式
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
});
