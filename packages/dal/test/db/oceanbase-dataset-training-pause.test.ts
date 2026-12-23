import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import {
  createOceanBaseDatasetTrainingPauseRepository,
  type DatasetTrainingPauseRepository
} from '@fastgpt/dal/db/oceanbase/datasetTrainingPause/repo';
import {
  DATASET_TRAINING_PAUSE_OCEANBASE_DDL,
  DATASET_TRAINING_PAUSE_TEAM_KEY,
  DatasetTrainingPauseTableName,
  type DatasetTrainingPauseDatabase
} from '@fastgpt/dal/db/oceanbase/datasetTrainingPause/table';
import { coreOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/registry';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import {
  assertOceanBaseExplainEntries,
  createOceanBaseExplainCapture,
  createOceanBaseTestHarness,
  type OceanBaseTestHarness
} from '@fastgpt/dal/testing';
import {
  inspectOceanBaseDdlCompliance,
  inspectOceanBaseRepoRedlines
} from '../../testing/oceanbaseGuard';

const OCEANBASE_URI = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
const REQUIRED_OCEANBASE = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';

const oceanBaseOnlyToken: DialectAwareRepoToken = {
  name: 'OceanBaseDatasetTrainingPauseCoordinator',
  supportsDialect: (dialect) => dialect === 'oceanbase'
};

describe('OceanBase dataset_training_pauses DDL & migration compliance', () => {
  it('declares native utf8mb4_bin DDL with fg_ index naming and registers ascending migration', () => {
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain(
      `CREATE TABLE IF NOT EXISTS \`${DatasetTrainingPauseTableName}\``
    );
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin'
    );
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain(
      `KEY \`${DATASET_TRAINING_PAUSE_TEAM_KEY}\` (\`status\`, \`team_id\`)`
    );
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain('`version` BIGINT NOT NULL DEFAULT 0');
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain(
      '`gate_version` BIGINT NOT NULL DEFAULT 0'
    );
    expect(DATASET_TRAINING_PAUSE_OCEANBASE_DDL).toContain('`paused_at` DATETIME(3) NULL');

    const migration = coreOceanBaseDdlMigrations.find(
      (item) => item.id === '20261222_0001_dataset_training_pause'
    );
    expect(migration).toBeDefined();
    expect(migration?.datasource).toBe('main');
    expect(migration?.up[0]).toBe(DATASET_TRAINING_PAUSE_OCEANBASE_DDL);

    const ids = coreOceanBaseDdlMigrations.map((item) => item.id);
    expect(ids).toEqual([...ids].sort());

    const repoFile = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../db/oceanbase/datasetTrainingPause/repo.ts'
    );
    expect(
      inspectOceanBaseDdlCompliance(
        DATASET_TRAINING_PAUSE_OCEANBASE_DDL,
        DatasetTrainingPauseTableName
      )
    ).toEqual([]);
    expect(inspectOceanBaseRepoRedlines(repoFile, 'datasetTrainingPause')).toEqual([]);
  });
});

if (!OCEANBASE_URI && REQUIRED_OCEANBASE) {
  throw new Error(
    'FASTGPT_TEST_OCEANBASE_URI is required when FASTGPT_TEST_REQUIRED_OCEANBASE=1 for oceanbase-dataset-training-pause.test.ts'
  );
}

describe.runIf(Boolean(OCEANBASE_URI))(
  'OceanBaseDatasetTrainingPauseRepository (real OceanBase/SeekDB)',
  () => {
    let harness!: OceanBaseTestHarness;
    let repo!: DatasetTrainingPauseRepository;

    beforeAll(async () => {
      harness = await createOceanBaseTestHarness({
        uri: OCEANBASE_URI!,
        ddls: [DATASET_TRAINING_PAUSE_OCEANBASE_DDL],
        tables: [DatasetTrainingPauseTableName]
      });
      repo = createOceanBaseDatasetTrainingPauseRepository();
    }, 60_000);

    afterAll(async () => {
      await harness.close();
    });

    beforeEach(async () => {
      await harness.clearAll();
    });

    const insertRawPauseRow = async ({
      teamId,
      status,
      pausedAt,
      version,
      gateVersion
    }: {
      teamId: string;
      status: 'paused_unpaid' | 'paused_capacity' | null;
      pausedAt: Date | null;
      version: number;
      gateVersion: number;
    }) => {
      const executor = getOceanBaseExecutor<DatasetTrainingPauseDatabase>({
        datasource: 'main',
        useReadReplica: false
      });
      const rowId = isValidEntityId(teamId) ? teamId.toLowerCase() : createEntityId();
      await executor
        .insertInto(DatasetTrainingPauseTableName)
        .values({
          _id: rowId,
          team_id: teamId,
          status,
          paused_at: pausedAt,
          version,
          gate_version: gateVersion
        })
        .execute();
    };

    it('records, touches, clears versioned pause decisions, preserves ms precision and normalizes uppercase IDs', async () => {
      const teamId = createEntityId();
      const upperTeamId = teamId.toUpperCase();
      const otherTeamId = createEntityId();
      const pausedAt = new Date('2026-12-22T00:00:00.123Z');

      expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
      expect(await repo.findTeamTrainingPauseState({ teamId })).toBeUndefined();
      expect(await Array.fromAsync(repo.iterateTrainingPauseTeamIds())).toEqual([]);
      expect(await repo.lockTrainingGate({ teamId: upperTeamId })).toBe(true);
      expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
      expect(await repo.findTeamTrainingPauseState({ teamId })).toStrictEqual({
        version: 0,
        gateVersion: 1
      });

      await expect(
        runInTransaction(
          async (tx) => {
            await repo.setTeamTrainingPause({ teamId, status: 'paused_unpaid', pausedAt, tx });
            throw new Error('rollback pause');
          },
          { repos: [oceanBaseOnlyToken] }
        )
      ).rejects.toThrow('rollback pause');
      expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
      expect(await repo.findTeamTrainingPauseState({ teamId })).toStrictEqual({
        version: 0,
        gateVersion: 1
      });

      const firstDecision = await repo.setTeamTrainingPause({
        teamId: upperTeamId,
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
      expect(await repo.findTeamTrainingPause({ teamId: upperTeamId })).toEqual(decision);
      expect(await repo.findTeamTrainingPauseState({ teamId })).toStrictEqual({
        status: 'paused_unpaid',
        pausedAt,
        version: 2,
        gateVersion: 1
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
      // 毫秒精度校验：±1ms 条件写必须失配。
      expect(
        await repo.touchTeamTrainingPause({
          ...identity,
          pausedAt: new Date(pausedAt.getTime() + 1)
        })
      ).toBe(false);
      expect(
        await repo.touchTeamTrainingPause({
          ...identity,
          pausedAt: new Date(pausedAt.getTime() - 1)
        })
      ).toBe(false);
      expect(await repo.touchTeamTrainingPause(identity)).toBe(true);
      expect(
        await repo.touchTeamTrainingPause({ ...identity, version: decision.version - 1 })
      ).toBe(false);
      expect(await repo.touchTeamTrainingPause({ ...identity, status: 'paused_capacity' })).toBe(
        false
      );
      expect(await repo.touchTeamTrainingPauseVersion({ teamId, version: decision.version })).toBe(
        true
      );
      expect(
        await repo.touchTeamTrainingPauseVersion({ teamId, version: decision.version - 1 })
      ).toBe(false);

      expect(await repo.clearTrainingPause({ ...identity, status: 'paused_capacity' })).toBe(false);
      expect(
        await repo.clearTrainingPause({
          ...identity,
          pausedAt: new Date(pausedAt.getTime() + 1)
        })
      ).toBe(false);
      expect(await repo.clearTrainingPause({ ...identity, version: decision.version - 1 })).toBe(
        false
      );
      expect(await repo.findTeamTrainingPause({ teamId })).toEqual(decision);
      expect(await repo.clearTrainingPause(identity)).toBe(true);
      expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
      const clearedState = await repo.findTeamTrainingPauseState({ teamId });
      expect(clearedState).toStrictEqual({ version: decision.version, gateVersion: 3 });
      expect(Object.prototype.hasOwnProperty.call(clearedState, 'status')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(clearedState, 'pausedAt')).toBe(false);
      expect(await Array.fromAsync(repo.iterateTrainingPauseTeamIds())).toEqual([otherTeamId]);
      expect(await repo.touchTeamTrainingPause(identity)).toBe(false);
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

      // 覆盖多种非法 ID 输入，确保全部按契约安静返回 null / undefined / false / 0。
      const invalidIds = [
        '',
        '   ',
        'invalid',
        '64f1a2b3c4d5e6f78901234',
        '64f1a2b3c4d5e6f7890123456',
        'zzzzzzzzzzzzzzzzzzzzzzzz',
        '000000000000000000000000\n',
        '64f1a2b3-c4d5-e6f7-8901-2345',
        "'; DROP TABLE dataset_training_pauses; --"
      ];
      for (const badId of invalidIds) {
        expect(
          await repo.setTeamTrainingPause({ teamId: badId, status: 'paused_unpaid', pausedAt })
        ).toBeNull();
        expect(await repo.findTeamTrainingPause({ teamId: badId })).toBeUndefined();
        expect(await repo.findTeamTrainingPauseState({ teamId: badId })).toBeUndefined();
        expect(
          await repo.clearTrainingPause({
            teamId: badId,
            status: 'paused_unpaid',
            pausedAt,
            version: 1
          })
        ).toBe(false);
        expect(
          await repo.touchTeamTrainingPause({
            teamId: badId,
            status: 'paused_unpaid',
            pausedAt,
            version: 1
          })
        ).toBe(false);
        expect(await repo.touchTeamTrainingPauseVersion({ teamId: badId, version: 1 })).toBe(false);
        expect(await repo.lockTrainingGate({ teamId: badId })).toBe(false);
        expect(await repo.deleteByTeam({ teamId: badId })).toBe(0);
      }
    });

    it('serializes concurrent pause registrations and gate initializations into one row', async () => {
      const pauseTeamId = createEntityId();
      const gateTeamId = createEntityId();
      const pausedAt = new Date('2026-12-22T00:00:00.000Z');

      const decisions = await Promise.all([
        repo.setTeamTrainingPause({ teamId: pauseTeamId, status: 'paused_unpaid', pausedAt }),
        repo.setTeamTrainingPause({ teamId: pauseTeamId, status: 'paused_unpaid', pausedAt })
      ]);
      expect(
        decisions
          .map((decision) => decision?.version)
          .filter((version): version is number => version !== undefined)
          .sort()
      ).toEqual([1, 2]);
      expect(await repo.findTeamTrainingPauseState({ teamId: pauseTeamId })).toStrictEqual({
        status: 'paused_unpaid',
        pausedAt,
        version: 2,
        gateVersion: 0
      });

      const gateResults = await Promise.all([
        repo.lockTrainingGate({ teamId: gateTeamId }),
        repo.lockTrainingGate({ teamId: gateTeamId })
      ]);
      expect(gateResults).toEqual([true, true]);
      expect(await repo.findTeamTrainingPauseState({ teamId: gateTeamId })).toStrictEqual({
        version: 0,
        gateVersion: 2
      });
    });

    it('rejects wrong-dialect and wrong-datasource tx on first line including invalid-ID early returns', async () => {
      const teamId = createEntityId();
      const pausedAt = new Date('2026-12-22T00:00:00.000Z');
      const wrongDialectSession = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: {}
      });
      const wrongDatasourceSession = createManagedDbSession({
        dialect: 'oceanbase',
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
      expect(await repo.clearTrainingPause({ teamId: clearedTeamId, ...clearedDecision })).toBe(
        true
      );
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
    });

    it('supports BIGINT-sized version and gateVersion counters across int32 boundary and skips corrupted scan rows', async () => {
      const pausedAt = new Date('2026-12-22T00:00:00.000Z');
      const versionBoundaryTeamId = createEntityId();
      const gateBoundaryTeamId = createEntityId();
      const validTeamId = createEntityId();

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
      await insertRawPauseRow({
        teamId: 'not-a-valid-team-id',
        status: 'paused_unpaid',
        pausedAt,
        version: 1,
        gateVersion: 0
      });
      await repo.setTeamTrainingPause({ teamId: validTeamId, status: 'paused_capacity', pausedAt });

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
      expect(
        await repo.touchTeamTrainingPause({ teamId: versionBoundaryTeamId, ...decision })
      ).toBe(true);
      expect(
        await repo.touchTeamTrainingPauseVersion({
          teamId: versionBoundaryTeamId,
          version: decision.version
        })
      ).toBe(true);
      expect(
        await repo.findTeamTrainingPauseState({ teamId: versionBoundaryTeamId })
      ).toStrictEqual({
        status: 'paused_unpaid',
        pausedAt,
        version: 2_147_483_648,
        gateVersion: 2
      });

      const scanned = await Array.fromAsync(repo.iterateTrainingPauseTeamIds());
      expect(scanned).toContain(validTeamId);
      expect(scanned).toContain(versionBoundaryTeamId);
      expect(scanned).not.toContain('not-a-valid-team-id');
    });

    it('verifies SeekDB EXPLAIN plans with noise rows and ANALYZE TABLE including multi-page recovery scan', async () => {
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
      // 128 活跃 + 2 目标活跃行共 130 行，配合 900 行已清除噪声压低活跃选择性，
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
        repoToken: oceanBaseOnlyToken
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

      const scanCaptured = await captureNonTx(async () => {
        const ids = await Array.fromAsync(repo.iterateTrainingPauseTeamIds());
        expect(ids.length).toBe(activeNoiseCount + 2);
      });
      expect(scanCaptured.length).toBe(2);
      await assertExplain('iterateTrainingPauseTeamIds', scanCaptured, [
        {
          sqlPrefix: 'select',
          scans: [{ table: DatasetTrainingPauseTableName, index: DATASET_TRAINING_PAUSE_TEAM_KEY }],
          label: 'iterateTrainingPauseTeamIds(page1)'
        },
        {
          sqlPrefix: 'select',
          scans: [{ table: DatasetTrainingPauseTableName, index: DATASET_TRAINING_PAUSE_TEAM_KEY }],
          label: 'iterateTrainingPauseTeamIds(page2)'
        }
      ]);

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
    });
  }
);
