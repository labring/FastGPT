import { sql } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { MAX_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import {
  DatasetCollectionName,
  datasetMongoCollection
} from '../../../../db/repos/dataset/mongo/schema';
import { DatasetTrainingPauseRepoToken } from '@fastgpt/dal/db/repos/datasetTrainingPause/repo';
import type { DatasetTrainingPauseRepository } from '@fastgpt/dal/db/repos/datasetTrainingPause/repo.type';
import {
  DatasetTrainingPauseCollectionName,
  datasetTrainingPauseMongoCollection
} from '../../../../db/repos/datasetTrainingPause/mongo/schema';
import {
  DATASET_TRAINING_PAUSE_OCEANBASE_DDL,
  DATASET_TRAINING_PAUSE_TEAM_KEY,
  DatasetTrainingPauseTableName,
  type DatasetTrainingPauseDatabase
} from '../../../../db/repos/datasetTrainingPause/oceanbase/table';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  assertOceanBaseExplainEntries,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  type ContractBackendContext
} from '@fastgpt/dal/testing';

const backends = createContractBackends({
  mongoCollections: [datasetTrainingPauseMongoCollection],
  oceanBaseTables: [DatasetTrainingPauseTableName],
  oceanBaseDdls: [DATASET_TRAINING_PAUSE_OCEANBASE_DDL]
});

describe.each(backends)('DatasetTrainingPauseRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: DatasetTrainingPauseRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(DatasetTrainingPauseRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  const insertRawPauseRow = async ({
    id,
    teamId,
    status,
    pausedAt,
    version,
    gateVersion,
    omitOptionalFields = false
  }: {
    id?: string;
    teamId: string;
    status: 'paused_unpaid' | 'paused_capacity' | null | undefined;
    pausedAt: Date | null | undefined;
    version: number;
    gateVersion: number;
    omitOptionalFields?: boolean;
  }) => {
    const validTeamId = /^[0-9a-fA-F]{24}$/.test(teamId);
    const rowId = id ?? (validTeamId ? teamId : createEntityId());
    if (ctx.dialect === 'mongo') {
      const row: Record<string, unknown> = {
        // 团队暂停记录按团队 ID 作为主键；异常团队 ID 行仅用于验证恢复扫描跳过异常记录。
        _id: new Types.ObjectId(rowId),
        teamId: validTeamId ? new Types.ObjectId(teamId) : teamId,
        version,
        gateVersion
      };
      if (!omitOptionalFields) {
        row.status = status;
        row.pausedAt = pausedAt;
      }
      await ctx.insertRawRow({
        table: DatasetTrainingPauseCollectionName,
        row
      });
      return;
    }
    await ctx.insertRawRow({
      table: DatasetTrainingPauseTableName,
      row: {
        _id: rowId,
        team_id: teamId,
        status: status ?? null,
        paused_at: pausedAt ?? null,
        version,
        gate_version: gateVersion
      }
    });
  };

  it('records, touches, clears versioned pause decisions and locks training gate', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');

    expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
    expect(await repo.findTeamTrainingPauseState({ teamId })).toBeUndefined();
    expect(await Array.fromAsync(repo.iterateTrainingPauseTeamIds())).toEqual([]);
    expect(await repo.lockTrainingGate({ teamId })).toBe(true);
    expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
    expect(await repo.findTeamTrainingPauseState({ teamId })).toMatchObject({
      version: 0,
      gateVersion: 1
    });

    await expect(
      runInTransaction(async (tx) => {
        await repo.setTeamTrainingPause({ teamId, status: 'paused_unpaid', pausedAt, tx });
        throw new Error('rollback pause');
      })
    ).rejects.toThrow('rollback pause');
    expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
    expect(await repo.findTeamTrainingPauseState({ teamId })).toMatchObject({ version: 0 });

    const firstDecision = await repo.setTeamTrainingPause({
      teamId,
      status: 'paused_unpaid',
      pausedAt
    });
    expect(firstDecision).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });
    const decision = await repo.setTeamTrainingPause({
      teamId,
      status: 'paused_unpaid',
      pausedAt
    });
    expect(decision).toEqual({ status: 'paused_unpaid', pausedAt, version: 2 });
    if (!decision) throw new Error('Expected team pause decision');
    expect(await repo.findTeamTrainingPause({ teamId })).toEqual(decision);
    expect(await repo.findTeamTrainingPauseState({ teamId })).toMatchObject({
      status: 'paused_unpaid',
      pausedAt,
      version: 2
    });
    expect(await repo.findTeamTrainingPause({ teamId: otherTeamId })).toBeUndefined();

    const otherDecision = await repo.setTeamTrainingPause({
      teamId: otherTeamId,
      status: 'paused_capacity',
      pausedAt
    });
    expect(otherDecision).toEqual({ status: 'paused_capacity', pausedAt, version: 1 });
    expect(await Array.fromAsync(repo.iterateTrainingPauseTeamIds())).toEqual(
      expect.arrayContaining([teamId, otherTeamId])
    );

    expect(await repo.lockTrainingGate({ teamId })).toBe(false);
    const identity = {
      teamId,
      status: decision.status,
      pausedAt: decision.pausedAt,
      version: decision.version
    };
    expect(await repo.touchTeamTrainingPause({ ...identity, version: decision.version })).toBe(
      true
    );
    expect(await repo.touchTeamTrainingPause({ ...identity, version: decision.version - 1 })).toBe(
      false
    );
    expect(await repo.touchTeamTrainingPause({ ...identity, status: 'paused_capacity' })).toBe(
      false
    );
    expect(
      await repo.touchTeamTrainingPauseVersion({
        teamId,
        version: decision.version
      })
    ).toBe(true);
    expect(
      await repo.touchTeamTrainingPauseVersion({
        teamId,
        version: decision.version - 1
      })
    ).toBe(false);

    expect(
      await repo.clearTrainingPause({
        ...identity,
        status: 'paused_capacity'
      })
    ).toBe(false);
    expect(
      await repo.clearTrainingPause({
        ...identity,
        pausedAt: new Date('2026-12-22T00:00:01.000Z')
      })
    ).toBe(false);
    expect(await repo.clearTrainingPause({ ...identity, version: decision.version - 1 })).toBe(
      false
    );
    expect(await repo.findTeamTrainingPause({ teamId })).toEqual(decision);
    expect(await repo.clearTrainingPause(identity)).toBe(true);
    expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
    expect(await repo.findTeamTrainingPauseState({ teamId })).toMatchObject({
      version: decision.version
    });
    expect((await repo.findTeamTrainingPauseState({ teamId }))?.status).toBeUndefined();
    expect((await repo.findTeamTrainingPauseState({ teamId }))?.pausedAt).toBeUndefined();
    expect(await Array.fromAsync(repo.iterateTrainingPauseTeamIds())).toEqual([otherTeamId]);
    expect(await repo.touchTeamTrainingPause(identity)).toBe(false);
    // 清除后同一版本仍可按版本条件写行（供已结束分页/同版恢复继续收口），但不得绕过新版本。
    expect(await repo.touchTeamTrainingPauseVersion({ teamId, version: decision.version })).toBe(
      true
    );
    expect(await repo.lockTrainingGate({ teamId })).toBe(true);

    const thirdDecision = await repo.setTeamTrainingPause({
      teamId,
      status: 'paused_capacity',
      pausedAt
    });
    expect(thirdDecision).toEqual({ status: 'paused_capacity', pausedAt, version: 3 });

    expect(
      await repo.setTeamTrainingPause({ teamId: 'invalid', status: 'paused_unpaid', pausedAt })
    ).toBeNull();
    expect(await repo.findTeamTrainingPause({ teamId: 'invalid' })).toBeUndefined();
    expect(await repo.findTeamTrainingPauseState({ teamId: 'invalid' })).toBeUndefined();
    expect(
      await repo.clearTrainingPause({
        teamId: 'invalid',
        status: 'paused_unpaid',
        pausedAt,
        version: 1
      })
    ).toBe(false);
    expect(
      await repo.touchTeamTrainingPause({
        teamId: 'invalid',
        status: 'paused_unpaid',
        pausedAt,
        version: 1
      })
    ).toBe(false);
    expect(await repo.touchTeamTrainingPauseVersion({ teamId: 'invalid', version: 1 })).toBe(false);
    expect(await repo.lockTrainingGate({ teamId: 'invalid' })).toBe(false);
    expect(await repo.deleteByTeam({ teamId: 'invalid' })).toBe(0);
  });

  it('serializes concurrent pause registrations into one row with monotonic versions', async () => {
    const teamId = createEntityId();
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');

    const decisions = await Promise.all([
      repo.setTeamTrainingPause({ teamId, status: 'paused_unpaid', pausedAt }),
      repo.setTeamTrainingPause({ teamId, status: 'paused_unpaid', pausedAt })
    ]);
    expect(
      decisions
        .map((decision) => decision?.version)
        .filter((version): version is number => version !== undefined)
        .sort()
    ).toEqual([1, 2]);
    expect(await repo.findTeamTrainingPauseState({ teamId })).toMatchObject({
      status: 'paused_unpaid',
      pausedAt,
      version: 2
    });
    expect(await repo.findTeamTrainingPause({ teamId })).toEqual({
      status: 'paused_unpaid',
      pausedAt,
      version: 2
    });
  });

  it('serializes concurrent lockTrainingGate initialization into one row with gateVersion 2', async () => {
    const teamId = createEntityId();

    const results = await Promise.all([
      repo.lockTrainingGate({ teamId }),
      repo.lockTrainingGate({ teamId })
    ]);
    expect(results).toEqual([true, true]);
    expect(await repo.findTeamTrainingPauseState({ teamId })).toMatchObject({
      version: 0,
      gateVersion: 2
    });
    expect((await repo.findTeamTrainingPauseState({ teamId }))?.status).toBeUndefined();
    expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
  });

  it('rejects wrong-dialect and wrong-datasource tx on first line for every tx method including invalid-ID early returns', async () => {
    const teamId = createEntityId();
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    const wrongDialectSession = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    const wrongDatasourceSession = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: {}
    });
    const invocations = (value: string, tx: DbSession): Array<() => Promise<unknown>> => [
      () => repo.findTeamTrainingPause({ teamId: value, tx }),
      () => repo.findTeamTrainingPauseState({ teamId: value, tx }),
      () => repo.setTeamTrainingPause({ teamId: value, status: 'paused_unpaid', pausedAt, tx }),
      () =>
        repo.clearTrainingPause({
          teamId: value,
          status: 'paused_unpaid',
          pausedAt,
          version: 1,
          tx
        }),
      () =>
        repo.touchTeamTrainingPause({
          teamId: value,
          status: 'paused_unpaid',
          pausedAt,
          version: 1,
          tx
        }),
      () => repo.touchTeamTrainingPauseVersion({ teamId: value, version: 1, tx }),
      () => repo.lockTrainingGate({ teamId: value, tx }),
      () => repo.deleteByTeam({ teamId: value, tx })
    ];

    try {
      for (const tx of [wrongDialectSession.session, wrongDatasourceSession.session]) {
        for (const value of [teamId, 'invalid']) {
          for (const invoke of invocations(value, tx)) {
            await expect(invoke()).rejects.toThrow(DbConfigurationError);
          }
        }
      }
    } finally {
      wrongDialectSession.dispose('aborted');
      wrongDatasourceSession.dispose('aborted');
    }
  });

  it('deletes gate-only, cleared and active team rows idempotently with tenant isolation', async () => {
    const gateOnlyTeamId = createEntityId();
    const clearedTeamId = createEntityId();
    const activeTeamId = createEntityId();
    const otherTeamId = createEntityId();
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');

    expect(await repo.lockTrainingGate({ teamId: gateOnlyTeamId })).toBe(true);
    const clearedDecision = await repo.setTeamTrainingPause({
      teamId: clearedTeamId,
      status: 'paused_capacity',
      pausedAt
    });
    if (!clearedDecision) throw new Error('Expected team pause decision');
    expect(await repo.clearTrainingPause({ teamId: clearedTeamId, ...clearedDecision })).toBe(true);
    await repo.setTeamTrainingPause({ teamId: activeTeamId, status: 'paused_unpaid', pausedAt });
    await repo.setTeamTrainingPause({ teamId: otherTeamId, status: 'paused_unpaid', pausedAt });

    expect(await repo.deleteByTeam({ teamId: gateOnlyTeamId })).toBe(1);
    expect(await repo.findTeamTrainingPauseState({ teamId: gateOnlyTeamId })).toBeUndefined();
    expect(await repo.deleteByTeam({ teamId: gateOnlyTeamId })).toBe(0);

    expect(await repo.deleteByTeam({ teamId: clearedTeamId })).toBe(1);
    expect(await repo.findTeamTrainingPauseState({ teamId: clearedTeamId })).toBeUndefined();
    expect(await repo.deleteByTeam({ teamId: clearedTeamId })).toBe(0);

    expect(await repo.deleteByTeam({ teamId: activeTeamId })).toBe(1);
    expect(await repo.findTeamTrainingPause({ teamId: activeTeamId })).toBeUndefined();

    expect(await repo.findTeamTrainingPause({ teamId: otherTeamId })).toEqual({
      status: 'paused_unpaid',
      pausedAt,
      version: 1
    });
    expect(await Array.fromAsync(repo.iterateTrainingPauseTeamIds())).toEqual([otherTeamId]);
  });

  it('treats explicit null and missing fields as no decision and locks gate in external tx', async () => {
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    const rows = [
      { name: 'missing fields', omitOptionalFields: true },
      { name: 'explicit null', omitOptionalFields: false }
    ];

    for (const { omitOptionalFields } of rows) {
      const teamId = createEntityId();
      await insertRawPauseRow({
        teamId,
        status: omitOptionalFields ? undefined : null,
        pausedAt: omitOptionalFields ? undefined : null,
        version: 2,
        gateVersion: 5,
        omitOptionalFields
      });

      expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
      const initialState = await repo.findTeamTrainingPauseState({ teamId });
      expect(initialState).toStrictEqual({ version: 2, gateVersion: 5 });
      expect(Object.prototype.hasOwnProperty.call(initialState, 'status')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(initialState, 'pausedAt')).toBe(false);

      await expect(runInTransaction((tx) => repo.lockTrainingGate({ teamId, tx }))).resolves.toBe(
        true
      );
      expect(await repo.findTeamTrainingPauseState({ teamId })).toStrictEqual({
        version: 2,
        gateVersion: 6
      });
      expect(await repo.lockTrainingGate({ teamId })).toBe(true);
      expect(await repo.findTeamTrainingPauseState({ teamId })).toStrictEqual({
        version: 2,
        gateVersion: 7
      });
    }

    const clearedTeamId = createEntityId();
    await insertRawPauseRow({
      teamId: clearedTeamId,
      status: 'paused_unpaid',
      pausedAt,
      version: 1,
      gateVersion: 0
    });
    expect(
      await repo.clearTrainingPause({
        teamId: clearedTeamId,
        status: 'paused_unpaid',
        pausedAt,
        version: 1
      })
    ).toBe(true);
    const clearedState = await repo.findTeamTrainingPauseState({ teamId: clearedTeamId });
    expect(clearedState).toStrictEqual({ version: 1, gateVersion: 0 });
  });

  it('skips corrupted team IDs during recovery scan and continues paginating', async () => {
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    const validTeamIds = Array.from({ length: 200 }, () => createEntityId());
    const invalidTeamIds = ['0bad-team-id-1', 'zzzz-not-hex-id'];
    const allTeamIds = [...validTeamIds, ...invalidTeamIds];
    if (ctx.dialect === 'oceanbase') {
      const executor = getOceanBaseExecutor<DatasetTrainingPauseDatabase>({
        datasource: 'main',
        useReadReplica: false
      });
      const rows: DatasetTrainingPauseDatabase[typeof DatasetTrainingPauseTableName][] =
        allTeamIds.map((teamId) => ({
          _id: /^[0-9a-fA-F]{24}$/.test(teamId) ? teamId : createEntityId(),
          team_id: teamId,
          status: 'paused_unpaid',
          paused_at: pausedAt,
          version: 1,
          gate_version: 0
        }));
      for (let offset = 0; offset < rows.length; offset += 200) {
        await executor
          .insertInto(DatasetTrainingPauseTableName)
          .values(rows.slice(offset, offset + 200))
          .execute();
      }
    } else {
      for (const teamId of allTeamIds) {
        await insertRawPauseRow({
          teamId,
          status: 'paused_unpaid',
          pausedAt,
          version: 1,
          gateVersion: 0
        });
      }
    }

    const scanned = await Array.fromAsync(repo.iterateTrainingPauseTeamIds());
    expect(scanned).toHaveLength(validTeamIds.length);
    expect([...scanned].sort()).toEqual([...validTeamIds].sort());
  });

  it('supports BIGINT-sized version and gateVersion counters across int32 boundary', async () => {
    const versionBoundaryTeamId = createEntityId();
    const gateBoundaryTeamId = createEntityId();
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    await insertRawPauseRow({
      teamId: versionBoundaryTeamId,
      status: null,
      pausedAt: null,
      version: 2_147_483_647,
      gateVersion: 0
    });
    await insertRawPauseRow({
      teamId: gateBoundaryTeamId,
      status: null,
      pausedAt: null,
      version: 2_147_483_647,
      gateVersion: 2_147_483_647
    });

    expect(await repo.lockTrainingGate({ teamId: gateBoundaryTeamId })).toBe(true);
    expect(await repo.findTeamTrainingPauseState({ teamId: gateBoundaryTeamId })).toStrictEqual({
      version: 2_147_483_647,
      gateVersion: 2_147_483_648
    });

    const decision = await repo.setTeamTrainingPause({
      teamId: versionBoundaryTeamId,
      status: 'paused_unpaid',
      pausedAt
    });
    expect(decision).toEqual({
      status: 'paused_unpaid',
      pausedAt,
      version: 2_147_483_648
    });
    if (!decision) throw new Error('Expected team pause decision');
    expect(await repo.touchTeamTrainingPause({ teamId: versionBoundaryTeamId, ...decision })).toBe(
      true
    );
    expect(
      await repo.touchTeamTrainingPauseVersion({
        teamId: versionBoundaryTeamId,
        version: decision.version
      })
    ).toBe(true);
    expect(await repo.findTeamTrainingPauseState({ teamId: versionBoundaryTeamId })).toStrictEqual({
      status: 'paused_unpaid',
      pausedAt,
      version: 2_147_483_648,
      gateVersion: 2
    });
  });

  it.runIf(backend.dialect === 'oceanbase')(
    'verifies SeekDB EXPLAIN plans for pause lookups, version contention, cleanup and multi-page recovery scan after ANALYZE TABLE',
    async () => {
      const targetTeamId = createEntityId();
      const clearedTargetTeamId = createEntityId();
      const deleteTargetTeamId = createEntityId();
      const pausedAt = new Date('2026-12-22T00:00:00.000Z');
      await repo.setTeamTrainingPause({
        teamId: targetTeamId,
        status: 'paused_unpaid',
        pausedAt
      });
      await repo.lockTrainingGate({ teamId: clearedTargetTeamId });
      await repo.setTeamTrainingPause({
        teamId: deleteTargetTeamId,
        status: 'paused_capacity',
        pausedAt
      });

      const executor = getOceanBaseExecutor<DatasetTrainingPauseDatabase>({
        datasource: 'main',
        useReadReplica: false
      });
      // 128 活跃 + 3 目标活跃行共 130 行，配合 900 行已清除噪声压低活跃选择性，
      // 既命中 fg_dataset_training_pause_team 范围扫描，又真实触发第 2 页 keyset OR 游标分支。
      const activeNoiseCount = 128;
      const clearedNoiseCount = 900;
      const noiseRows: DatasetTrainingPauseDatabase[typeof DatasetTrainingPauseTableName][] = [];
      for (let index = 0; index < activeNoiseCount + clearedNoiseCount; index += 1) {
        const teamId = createEntityId();
        const active = index < activeNoiseCount;
        noiseRows.push({
          _id: teamId,
          team_id: teamId,
          status: active ? (index % 2 === 0 ? 'paused_unpaid' : 'paused_capacity') : null,
          paused_at: active ? pausedAt : null,
          version: active ? 1 : index % 3,
          gate_version: index % 5
        });
      }
      for (let offset = 0; offset < noiseRows.length; offset += 200) {
        await executor
          .insertInto(DatasetTrainingPauseTableName)
          .values(noiseRows.slice(offset, offset + 200))
          .execute();
      }
      await sql.raw(`ANALYZE TABLE \`${DatasetTrainingPauseTableName}\``).execute(executor);

      const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
        executor,
        repoToken: DatasetTrainingPauseRepoToken
      });
      const assertExplain = async (
        label: string,
        captured: Awaited<ReturnType<typeof captureNonTx>>,
        rules: Parameters<typeof assertOceanBaseExplainEntries>[0]['rules']
      ) => {
        const plans = await assertOceanBaseExplainEntries({
          captured,
          explainQueries,
          rules,
          label
        });
        for (const entry of plans) {
          expect(entry.plan, `${label}: ${entry.sql}`).not.toMatch(/TABLE FULL SCAN/i);
        }
        return plans;
      };

      await assertExplain(
        'findTeamTrainingPause',
        await captureNonTx(() => repo.findTeamTrainingPause({ teamId: targetTeamId })),
        [
          {
            sqlPrefix: 'select',
            scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
            label: 'findTeamTrainingPause'
          }
        ]
      );

      await assertExplain(
        'findTeamTrainingPauseState',
        await captureNonTx(() => repo.findTeamTrainingPauseState({ teamId: clearedTargetTeamId })),
        [
          {
            sqlPrefix: 'select',
            scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
            label: 'findTeamTrainingPauseState'
          }
        ]
      );

      let scannedTeamCount = 0;
      const scanCaptured = await captureNonTx(async () => {
        const teamIds = await Array.fromAsync(repo.iterateTrainingPauseTeamIds());
        scannedTeamCount = teamIds.length;
        expect(teamIds).toContain(targetTeamId);
        expect(teamIds).toContain(deleteTargetTeamId);
      });
      expect(scannedTeamCount).toBe(activeNoiseCount + 2);
      expect(scanCaptured.length).toBeGreaterThanOrEqual(2);
      expect(scanCaptured.some((query) => /\bor\b/i.test(query.sql))).toBe(true);
      const scanPlans = await assertExplain('iterateTrainingPauseTeamIds', scanCaptured, [
        {
          sqlPrefix: 'select',
          scans: [{ table: DatasetTrainingPauseTableName, index: DATASET_TRAINING_PAUSE_TEAM_KEY }],
          label: 'iterateTrainingPauseTeamIds(page 1)'
        },
        {
          sqlPrefix: 'select',
          scans: [{ table: DatasetTrainingPauseTableName, index: DATASET_TRAINING_PAUSE_TEAM_KEY }],
          sqlIncludes: /\bor\b/i,
          label: 'iterateTrainingPauseTeamIds(page 2 keyset)'
        }
      ]);
      for (const entry of scanPlans) {
        expect(entry.plan).toContain(DATASET_TRAINING_PAUSE_TEAM_KEY);
      }

      await assertExplain(
        'setTeamTrainingPause',
        await captureRolledBackTx((tx) =>
          repo.setTeamTrainingPause({
            teamId: targetTeamId,
            status: 'paused_capacity',
            pausedAt,
            tx
          })
        ),
        [
          {
            sqlPrefix: 'select',
            scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
            label: 'setTeamTrainingPause(read back)'
          }
        ]
      );

      await assertExplain(
        'touchTeamTrainingPauseVersion',
        await captureRolledBackTx((tx) =>
          repo.touchTeamTrainingPauseVersion({ teamId: targetTeamId, version: 1, tx })
        ),
        [
          {
            sqlPrefix: 'update',
            scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
            label: 'touchTeamTrainingPauseVersion'
          }
        ]
      );

      await assertExplain(
        'touchTeamTrainingPause',
        await captureRolledBackTx((tx) =>
          repo.touchTeamTrainingPause({
            teamId: targetTeamId,
            status: 'paused_unpaid',
            pausedAt,
            version: 1,
            tx
          })
        ),
        [
          {
            sqlPrefix: 'update',
            scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
            label: 'touchTeamTrainingPause'
          }
        ]
      );

      await assertExplain(
        'clearTrainingPause',
        await captureRolledBackTx((tx) =>
          repo.clearTrainingPause({
            teamId: targetTeamId,
            status: 'paused_unpaid',
            pausedAt,
            version: 1,
            tx
          })
        ),
        [
          {
            sqlPrefix: 'update',
            scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
            label: 'clearTrainingPause'
          }
        ]
      );

      await assertExplain(
        'lockTrainingGate',
        await captureRolledBackTx((tx) =>
          repo.lockTrainingGate({ teamId: clearedTargetTeamId, tx })
        ),
        [
          {
            sqlPrefix: 'select',
            scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
            label: 'lockTrainingGate(select for update)'
          },
          {
            sqlPrefix: 'update',
            scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
            label: 'lockTrainingGate(update gate version)'
          }
        ]
      );

      await assertExplain(
        'deleteByTeam',
        await captureNonTx(() => repo.deleteByTeam({ teamId: deleteTargetTeamId })),
        [
          {
            sqlPrefix: 'delete',
            scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
            label: 'deleteByTeam'
          }
        ]
      );
    }
  );
});

describe('DatasetTrainingPauseRepository MongoDB index, write bound, DDL & dual-backend registration', () => {
  it('registers pause collection in coreMongoCollections and hits recovery index without collscan or sort', async () => {
    expect(coreMongoCollections).toContain(datasetTrainingPauseMongoCollection);

    const harness = await createMongoTestHarness({
      collections: [datasetTrainingPauseMongoCollection]
    });
    try {
      const repo = injectRepo(DatasetTrainingPauseRepoToken);
      const pauseModel = harness.client.model(DatasetTrainingPauseCollectionName);
      const teamId = createEntityId();
      const pausedAt = new Date('2026-12-22T00:00:00.000Z');
      await repo.setTeamTrainingPause({ teamId, status: 'paused_unpaid', pausedAt });

      const pauseDecision = await captureAndExplainMongoQuery({
        model: pauseModel,
        method: 'findOne',
        run: () => repo.findTeamTrainingPause({ teamId })
      });
      expect(pauseDecision.explain.hasCollscan).toBe(false);

      const pauseTeams = await captureAndExplainMongoQuery({
        model: pauseModel,
        method: 'find',
        run: () => Array.fromAsync(repo.iterateTrainingPauseTeamIds())
      });
      expect(pauseTeams.explain.hasCollscan).toBe(false);
      expect(pauseTeams.explain.usesIndex('fg_dataset_training_pause_team')).toBe(true);
      expect(pauseTeams.explain.hasSort).toBe(false);
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('persists pause decision on one per-team row with constant write volume across 1001 datasets', async () => {
    const harness = await createMongoTestHarness({
      collections: [datasetTrainingPauseMongoCollection, datasetMongoCollection],
      connectOptions: { monitorCommands: true }
    });
    try {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const db = harness.client.connection.db!;
      const datasetDocs = Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE + 1 }, (_, index) => ({
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        type: DatasetTypeEnum.dataset,
        name: `Dataset ${index}`,
        deleteTime: null
      }));
      await db.collection(DatasetCollectionName).insertMany(datasetDocs);
      const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);
      const datasetRepo = injectRepo(DatasetRepoToken);

      type CommandEvent = { commandName: string; command: Record<string, unknown> };
      const started: CommandEvent[] = [];
      const listener = (event: CommandEvent) => started.push(event);
      const nativeClient = harness.client.connection.getClient();
      nativeClient.on('commandStarted', listener);
      try {
        const pausedAt = new Date('2026-12-22T00:00:00.000Z');
        started.length = 0;
        const decision = await pauseRepo.setTeamTrainingPause({
          teamId,
          status: 'paused_unpaid',
          pausedAt
        });
        expect(decision).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });
        if (!decision) throw new Error('Expected team pause decision');
        const setWrites = started.filter((entry) =>
          /^(update|findAndModify)$/i.test(entry.commandName)
        );
        expect(setWrites).toHaveLength(1);
        expect(setWrites[0]?.commandName).toBe('findAndModify');
        expect(setWrites[0]?.command.findAndModify).toBe(DatasetTrainingPauseCollectionName);
        expect(setWrites[0]?.command.query).toEqual({ _id: new Types.ObjectId(teamId) });

        started.length = 0;
        expect(
          await runInTransaction(
            async (tx) => {
              const datasetLocked = await datasetRepo.lockForTrainingCommit({
                teamId,
                datasetId: String(datasetDocs[0]._id),
                tx
              });
              const gateLocked = await pauseRepo.lockTrainingGate({ teamId, tx });
              return datasetLocked && gateLocked;
            },
            { repos: [DatasetRepoToken, DatasetTrainingPauseRepoToken] }
          )
        ).toBe(false);

        started.length = 0;
        expect(
          await pauseRepo.clearTrainingPause({
            teamId,
            status: decision.status,
            pausedAt: decision.pausedAt,
            version: decision.version
          })
        ).toBe(true);
        const clearWrites = started.filter((entry) =>
          /^(update|findAndModify)$/i.test(entry.commandName)
        );
        expect(clearWrites).toHaveLength(1);
        expect(clearWrites[0]?.commandName).toBe('update');
        expect(clearWrites[0]?.command.update).toBe(DatasetTrainingPauseCollectionName);
        expect(
          await db
            .collection(DatasetCollectionName)
            .countDocuments({ trainingPause: { $exists: true } })
        ).toBe(0);
        expect(await db.collection(DatasetTrainingPauseCollectionName).countDocuments({})).toBe(1);

        started.length = 0;
        expect(
          await runInTransaction(
            async (tx) => {
              const datasetLocked = await datasetRepo.lockForTrainingCommit({
                teamId,
                datasetId: String(datasetDocs[1]._id),
                tx
              });
              const gateLocked = await pauseRepo.lockTrainingGate({ teamId, tx });
              return datasetLocked && gateLocked;
            },
            { repos: [DatasetRepoToken, DatasetTrainingPauseRepoToken] }
          )
        ).toBe(true);
        const commitWrites = started.filter((entry) =>
          /^(update|findAndModify)$/i.test(entry.commandName)
        );
        expect(commitWrites).toHaveLength(2);
        expect(
          commitWrites.map((entry) => entry.command.update ?? entry.command.findAndModify).sort()
        ).toEqual([DatasetCollectionName, DatasetTrainingPauseCollectionName].sort());
      } finally {
        nativeClient.off('commandStarted', listener);
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming and registers both backends', () => {
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `dataset_training_pauses`'
    );
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain('`_id` VARCHAR(24) NOT NULL');
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain('`status` VARCHAR(32) NULL');
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain('`paused_at` DATETIME(3) NULL');
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain('`version` BIGINT NOT NULL DEFAULT 0');
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain(
      '`gate_version` BIGINT NOT NULL DEFAULT 0'
    );
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain(
      'KEY `fg_dataset_training_pause_team` (`status`, `team_id`)'
    );
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );

    const dualBackends = createContractBackends({
      mongoCollections: [datasetTrainingPauseMongoCollection],
      oceanBaseTables: [DatasetTrainingPauseTableName],
      oceanBaseDdls: [DATASET_TRAINING_PAUSE_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1',
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://127.0.0.1:2881/fastgpt_test'
      }
    });
    expect(dualBackends.map((backend) => backend.dialect)).toEqual(['mongo', 'oceanbase']);
  });
});
