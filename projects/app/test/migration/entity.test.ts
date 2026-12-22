import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemMigrationFailedRecordRepoToken } from '@fastgpt/dal/db/repos/systemMigrationFailedRecord/repo';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import {
  findSystemMigrationState as findState,
  getSystemMigrationStateCollection as getStateCollection
} from '@test/utils/systemMigrationFixture';
import {
  completeMigration,
  failMigration,
  getMigrationFailedRecords,
  saveMigrationFailedRecords
} from '@/migration/entity';

const getStateRepo = () => injectRepo(SystemMigrationStateRepoToken);
const getFailedRecordRepo = () => injectRepo(SystemMigrationFailedRecordRepoToken);
const migrationRef = (id: string) => ({ id });

const delay = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

describe('system migration entity coordination', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('creates missing states without overwriting existing status', async () => {
    const stateRepo = getStateRepo();
    const migrationId = '20260903_entity_state';
    await stateRepo.ensureStates({ entries: [{ id: migrationId }] });
    await getStateCollection().updateOne(
      { _id: migrationId },
      { $set: { status: SystemMigrationStatusEnum.failed } }
    );

    await stateRepo.ensureStates({ entries: [{ id: migrationId }] });

    const state = await findState(migrationId);
    expect(state).toMatchObject({
      _id: migrationId,
      status: SystemMigrationStatusEnum.failed
    });
  });

  it('allows only one concurrent lease winner', async () => {
    const stateRepo = getStateRepo();
    const migrationId = '20260903_entity_atomic_claim';
    await stateRepo.ensureStates({ entries: [{ id: migrationId }] });

    const claims = await Promise.all(
      Array.from({ length: 8 }, () =>
        stateRepo.claimLease({
          migrationId,
          runId: randomUUID(),
          leaseDurationMs: 1_000
        })
      )
    );

    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('renews and reclaims failed startup work only with explicit opt-in and an expired owner lease', async () => {
    const stateRepo = getStateRepo();
    const migrationId = '20261026_entity_startup';
    const runId = randomUUID();
    await stateRepo.ensureStates({ entries: [{ id: migrationId }] });
    await stateRepo.claimLease({ migrationId, runId, leaseDurationMs: 90_000 });
    await stateRepo.saveCheckpoint({ migrationId, runId, checkpoint: { cursor: 1 } });
    await failMigration({
      migration: migrationRef(migrationId),
      runId,
      error: { message: 'startup failed' }
    });
    expect(
      await stateRepo.renewLease({
        migrationId,
        runId,
        leaseDurationMs: 90_000,
        allowFailed: true
      })
    ).toBe(true);
    expect(
      await stateRepo.claimLease({
        migrationId,
        runId: 'too-early',
        leaseDurationMs: 90_000,
        allowFailed: true
      })
    ).toBeNull();
    await getStateCollection().updateOne(
      { _id: migrationId },
      { $set: { leaseExpireAt: new Date(0) } }
    );
    expect(
      await stateRepo.renewLease({
        migrationId,
        runId,
        leaseDurationMs: 90_000,
        allowFailed: true
      })
    ).toBe(false);
    expect(
      await stateRepo.claimLease({ migrationId, runId: 'not-opted-in', leaseDurationMs: 90_000 })
    ).toBeNull();
    const claims = await Promise.all(
      Array.from({ length: 8 }, () =>
        stateRepo.claimLease({
          migrationId,
          runId: randomUUID(),
          leaseDurationMs: 90_000,
          allowFailed: true
        })
      )
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean)).toMatchObject({
      status: SystemMigrationStatusEnum.running,
      checkpoint: { cursor: 1 }
    });
    expect(await findState(migrationId)).toMatchObject({
      status: SystemMigrationStatusEnum.running,
      checkpoint: { cursor: 1 },
      lastError: { message: 'startup failed' }
    });
  });

  describe('claimLease', () => {
    it.each([1, 90_123])('adds %i milliseconds to Mongo server time', async (leaseDurationMs) => {
      const stateRepo = getStateRepo();
      const migrationId = '20260903_entity_claim_server_time';
      await stateRepo.ensureStates({ entries: [{ id: migrationId }] });

      const state = await stateRepo.claimLease({
        migrationId,
        runId: randomUUID(),
        leaseDurationMs
      });

      expect(state?.leaseExpireAt).toBeInstanceOf(Date);
      expect(state?.heartbeatAt).toBeInstanceOf(Date);
      expect(state!.leaseExpireAt!.getTime() - state!.heartbeatAt!.getTime()).toBe(leaseDurationMs);
    });
  });

  describe('renewLease', () => {
    it('renews a running lease from Mongo server time without changing ownership', async () => {
      const stateRepo = getStateRepo();
      const migrationId = '20260903_entity_renew_server_time';
      const runId = randomUUID();
      const leaseDurationMs = 90_123;
      await stateRepo.ensureStates({ entries: [{ id: migrationId }] });
      const claimed = await stateRepo.claimLease({
        migrationId,
        runId,
        leaseDurationMs: 60_000
      });

      await expect(stateRepo.renewLease({ migrationId, runId, leaseDurationMs })).resolves.toBe(
        true
      );

      const state = await findState(migrationId);
      expect(state).toMatchObject({
        status: SystemMigrationStatusEnum.running,
        runId,
        lastStartedAt: claimed!.lastStartedAt
      });
      expect(state!.leaseExpireAt!.getTime() - state!.heartbeatAt!.getTime()).toBe(leaseDurationMs);
      expect(state!.leaseExpireAt!.getTime()).toBeGreaterThan(claimed!.leaseExpireAt!.getTime());
    });

    it('does not revive an expired lease', async () => {
      const stateRepo = getStateRepo();
      const migrationId = '20260903_entity_expired_renew';
      const runId = randomUUID();
      await stateRepo.ensureStates({ entries: [{ id: migrationId }] });
      await stateRepo.claimLease({ migrationId, runId, leaseDurationMs: 60_000 });
      await getStateCollection().updateOne(
        { _id: migrationId },
        { $set: { leaseExpireAt: new Date(0) } }
      );
      const expired = await findState(migrationId);

      await expect(
        stateRepo.renewLease({ migrationId, runId, leaseDurationMs: 90_000 })
      ).resolves.toBe(false);
      await expect(findState(migrationId)).resolves.toEqual(expired);
    });
  });

  it.each([new Date(0), new Date(Date.now() + 60_000)])(
    'never renews or claims a failed task before admin reset (lease %s)',
    async (leaseExpireAt) => {
      const stateRepo = getStateRepo();
      const migrationId = '20260903_entity_failed_lease_claim';
      await getStateCollection().insertOne({
        _id: migrationId,
        status: SystemMigrationStatusEnum.failed,
        runId: 'failed-run',
        leaseExpireAt,
        checkpoint: { cursor: 12 },
        createdAt: new Date(),
        updatedAt: new Date()
      });
      await expect(
        stateRepo.renewLease({ migrationId, runId: 'failed-run', leaseDurationMs: 1_000 })
      ).resolves.toBe(false);
      await expect(
        stateRepo.claimLease({ migrationId, runId: randomUUID(), leaseDurationMs: 1_000 })
      ).resolves.toBeNull();

      expect(await stateRepo.resetFailed({ migrationId })).toBe(true);
      await expect(
        stateRepo.claimLease({ migrationId, runId: randomUUID(), leaseDurationMs: 1_000 })
      ).resolves.toMatchObject({
        status: SystemMigrationStatusEnum.running,
        checkpoint: { cursor: 12 }
      });
    }
  );

  it('takes over an expired lease and fences every write from the old run', async () => {
    const stateRepo = getStateRepo();
    const migrationId = '20260903_entity_expired_takeover';
    const oldRunId = randomUUID();
    const newRunId = randomUUID();
    await stateRepo.ensureStates({ entries: [{ id: migrationId }] });

    const firstClaim = await stateRepo.claimLease({
      migrationId,
      runId: oldRunId,
      leaseDurationMs: 10
    });
    expect(firstClaim?.runId).toBe(oldRunId);

    await delay(30);
    const secondClaim = await stateRepo.claimLease({
      migrationId,
      runId: newRunId,
      leaseDurationMs: 1_000
    });
    expect(secondClaim).toMatchObject({
      runId: newRunId
    });

    await expect(
      stateRepo.saveCheckpoint({ migrationId, runId: oldRunId, checkpoint: { cursor: 1 } })
    ).resolves.toBe(false);
    await expect(
      stateRepo.saveStageProgress({
        migrationId,
        runId: oldRunId,
        progress: {
          key: 'test_progress',
          status: SystemMigrationStatusEnum.running,
          current: 1,
          total: 2
        }
      })
    ).resolves.toBe(false);
    await expect(
      stateRepo.saveCheckpoint({ migrationId, runId: newRunId, checkpoint: { cursor: 2 } })
    ).resolves.toBe(true);
    await expect(
      completeMigration({ migration: migrationRef(migrationId), runId: oldRunId })
    ).resolves.toBe(false);
    await expect(
      completeMigration({
        migration: migrationRef(migrationId),
        runId: newRunId,
        result: { migratedCount: 2 }
      })
    ).resolves.toBe(true);

    const state = await findState(migrationId);
    expect(state).toMatchObject({
      status: SystemMigrationStatusEnum.succeeded,
      checkpoint: { cursor: 2 },
      result: { migratedCount: 2 }
    });
  });

  it('updates one progress stage by key without overwriting other stages', async () => {
    const stateRepo = getStateRepo();
    const migrationId = '20260903_entity_progress_stages';
    const runId = randomUUID();
    await stateRepo.ensureStates({ entries: [{ id: migrationId }] });
    await stateRepo.claimLease({ migrationId, runId, leaseDurationMs: 10_000 });

    await expect(
      stateRepo.saveStageProgress({
        migrationId,
        runId,
        progress: { key: 'loading', status: SystemMigrationStatusEnum.running }
      })
    ).resolves.toBe(true);
    await expect(
      stateRepo.saveStageProgress({
        migrationId,
        runId,
        progress: {
          key: 'migrating',
          status: SystemMigrationStatusEnum.running,
          current: 1,
          total: 3
        }
      })
    ).resolves.toBe(true);
    await expect(
      stateRepo.saveStageProgress({
        migrationId,
        runId,
        progress: { key: 'loading', status: SystemMigrationStatusEnum.succeeded }
      })
    ).resolves.toBe(true);

    const state = await findState(migrationId);
    expect(state?.progress).toEqual([
      expect.objectContaining({ key: 'loading', status: SystemMigrationStatusEnum.succeeded }),
      expect.objectContaining({
        key: 'migrating',
        status: SystemMigrationStatusEnum.running,
        current: 1,
        total: 3
      })
    ]);
  });

  it('replaces the running task failed-record snapshot with lease fencing', async () => {
    const stateRepo = getStateRepo();
    const failedRecordRepo = getFailedRecordRepo();
    const migrationId = '20260903_entity_live_failed_records';
    const runId = randomUUID();
    await stateRepo.ensureStates({ entries: [{ id: migrationId }] });
    await stateRepo.claimLease({ migrationId, runId, leaseDurationMs: 10_000 });
    await stateRepo.saveStageProgress({
      migrationId,
      runId,
      progress: { key: 'migrating', status: SystemMigrationStatusEnum.running }
    });

    await expect(
      saveMigrationFailedRecords({
        migration: migrationRef(migrationId),
        runId,
        failedRecords: [
          {
            stageKey: 'migrating',
            data: { recordId: 'record-1' },
            reason: { message: 'Invalid source data' }
          },
          {
            stageKey: 'migrating',
            data: { recordId: 'record-2' },
            reason: { message: 'Missing owner' }
          }
        ]
      })
    ).resolves.toBe(true);
    await expect(findState(migrationId)).resolves.toMatchObject({
      status: SystemMigrationStatusEnum.running
    });
    await expect(
      failedRecordRepo.countByMigrationIdsAndStage({ migrationIds: [migrationId] })
    ).resolves.toEqual([{ migrationId, stageKey: 'migrating', count: 2 }]);

    await expect(
      saveMigrationFailedRecords({
        migration: migrationRef(migrationId),
        runId,
        failedRecords: [
          {
            stageKey: 'migrating',
            data: { recordId: 'record-2' },
            reason: { message: 'Missing owner' }
          }
        ]
      })
    ).resolves.toBe(true);
    await expect(
      getMigrationFailedRecords({ migration: migrationRef(migrationId) })
    ).resolves.toEqual([
      {
        stageKey: 'migrating',
        data: { recordId: 'record-2' },
        reason: { message: 'Missing owner' }
      }
    ]);

    await expect(
      saveMigrationFailedRecords({
        migration: migrationRef(migrationId),
        runId: randomUUID(),
        failedRecords: []
      })
    ).resolves.toBe(false);
    await expect(
      failedRecordRepo.countByMigrationIdsAndStage({ migrationIds: [migrationId] })
    ).resolves.toEqual([{ migrationId, stageKey: 'migrating', count: 1 }]);
  });

  it('preserves an immediately reported failed-record snapshot after an unexpected error', async () => {
    const stateRepo = getStateRepo();
    const failedRecordRepo = getFailedRecordRepo();
    const migrationId = '20260903_entity_preserve_live_failed_records';
    const runId = randomUUID();
    await stateRepo.ensureStates({ entries: [{ id: migrationId }] });
    await stateRepo.claimLease({ migrationId, runId, leaseDurationMs: 10_000 });
    await stateRepo.saveStageProgress({
      migrationId,
      runId,
      progress: { key: 'migrating', status: SystemMigrationStatusEnum.running }
    });
    await saveMigrationFailedRecords({
      migration: migrationRef(migrationId),
      runId,
      failedRecords: [
        {
          stageKey: 'migrating',
          data: { recordId: 'record-1' },
          reason: { message: 'Invalid source data' }
        }
      ]
    });
    await stateRepo.saveCheckpoint({ migrationId, runId, checkpoint: { lastId: 'record-1' } });
    await stateRepo.saveStageProgress({
      migrationId,
      runId,
      progress: {
        key: 'migrating',
        status: SystemMigrationStatusEnum.running,
        current: 1,
        total: 2
      }
    });

    // Runner 捕获的普通 throw 不携带 failedRecords，不得清空任务已经上报的快照。
    await expect(
      failMigration({
        migration: migrationRef(migrationId),
        runId,
        stageKey: 'migrating',
        error: { message: 'Unexpected downstream failure' }
      })
    ).resolves.toBe(true);

    await expect(findState(migrationId)).resolves.toMatchObject({
      status: SystemMigrationStatusEnum.failed,
      progress: [
        expect.objectContaining({
          key: 'migrating',
          status: SystemMigrationStatusEnum.failed
        })
      ]
    });
    await expect(
      failedRecordRepo.countByMigrationIdsAndStage({ migrationIds: [migrationId] })
    ).resolves.toEqual([{ migrationId, stageKey: 'migrating', count: 1 }]);
    await expect(
      getMigrationFailedRecords({ migration: migrationRef(migrationId) })
    ).resolves.toEqual([
      {
        stageKey: 'migrating',
        data: { recordId: 'record-1' },
        reason: { message: 'Invalid source data' }
      }
    ]);
  });

  it('records failed data against each stage even when a stage has not reported progress', async () => {
    const stateRepo = getStateRepo();
    const failedRecordRepo = getFailedRecordRepo();
    const migrationId = '20260903_entity_failed_stages';
    const runId = randomUUID();
    await stateRepo.ensureStates({ entries: [{ id: migrationId }] });
    await stateRepo.claimLease({ migrationId, runId, leaseDurationMs: 10_000 });
    await stateRepo.saveStageProgress({
      migrationId,
      runId,
      progress: { key: 'migrating', status: SystemMigrationStatusEnum.running }
    });

    await expect(
      failMigration({
        migration: migrationRef(migrationId),
        runId,
        stageKey: 'migrating',
        error: {
          message: 'Multiple stages contain invalid data',
          failedRecords: [
            {
              stageKey: 'migrating',
              data: { recordId: 'record-1' },
              reason: { message: 'Invalid model' }
            },
            {
              stageKey: 'reloading',
              data: { recordId: 'record-2' },
              reason: { message: 'Invalid cache entry' }
            }
          ]
        }
      })
    ).resolves.toBe(true);

    const state = await findState(migrationId);
    expect(state?.progress).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'migrating',
          status: SystemMigrationStatusEnum.failed,
          error: expect.objectContaining({ stageKey: 'migrating' })
        }),
        expect.objectContaining({
          key: 'reloading',
          status: SystemMigrationStatusEnum.failed
        })
      ])
    );
    await expect(
      failedRecordRepo.countByMigrationIdsAndStage({ migrationIds: [migrationId] })
    ).resolves.toEqual(
      expect.arrayContaining([
        { migrationId, stageKey: 'migrating', count: 1 },
        { migrationId, stageKey: 'reloading', count: 1 }
      ])
    );
  });

  it('stores failed record details and resets a failed task for checkpoint retry', async () => {
    const stateRepo = getStateRepo();
    const failedRecordRepo = getFailedRecordRepo();
    const migrationId = '20260903_entity_failed_records';
    const runId = randomUUID();
    await stateRepo.ensureStates({ entries: [{ id: migrationId }] });
    await stateRepo.claimLease({
      migrationId,
      runId,
      leaseDurationMs: 10_000
    });
    await stateRepo.saveCheckpoint({
      migrationId,
      runId,
      checkpoint: { lastId: 'record-0' }
    });
    await stateRepo.saveStageProgress({
      migrationId,
      runId,
      progress: {
        key: 'test_progress',
        status: SystemMigrationStatusEnum.running,
        current: 1,
        total: 2
      }
    });

    await expect(
      failMigration({
        migration: migrationRef(migrationId),
        runId,
        stageKey: 'test_progress',
        error: {
          message: 'Some records failed',
          failedRecords: [
            {
              stageKey: 'test_progress',
              data: { recordId: 'record-1' },
              reason: { message: 'Invalid source data' }
            }
          ]
        }
      })
    ).resolves.toBe(true);
    await expect(findState(migrationId)).resolves.toMatchObject({
      status: SystemMigrationStatusEnum.failed,
      lastError: { stageKey: 'test_progress', message: 'Some records failed', runId },
      progress: [
        {
          key: 'test_progress',
          status: SystemMigrationStatusEnum.failed,
          error: { stageKey: 'test_progress', message: 'Some records failed', runId }
        }
      ]
    });
    await expect(
      getMigrationFailedRecords({ migration: migrationRef(migrationId) })
    ).resolves.toMatchObject([
      {
        stageKey: 'test_progress',
        data: { recordId: 'record-1' },
        reason: { message: 'Invalid source data' }
      }
    ]);

    await expect(stateRepo.resetFailed({ migrationId })).resolves.toBe(true);
    const resetState = await findState(migrationId);
    expect(resetState).toMatchObject({ status: SystemMigrationStatusEnum.pending });
    expect(resetState).not.toHaveProperty('runId');
    expect(resetState).toMatchObject({
      checkpoint: { lastId: 'record-0' },
      progress: [
        {
          key: 'test_progress',
          status: SystemMigrationStatusEnum.failed,
          current: 1,
          total: 2
        }
      ],
      lastError: { message: 'Some records failed' }
    });
    await expect(
      failedRecordRepo.countByMigrationIdsAndStage({ migrationIds: [migrationId] })
    ).resolves.toEqual([{ migrationId, stageKey: 'test_progress', count: 1 }]);
    // 管理员重试时保留错误数据，只有脚本完整成功后才清理。
    await expect(
      getMigrationFailedRecords({ migration: migrationRef(migrationId) })
    ).resolves.toHaveLength(1);
    await expect(stateRepo.resetFailed({ migrationId })).resolves.toBe(false);

    const retryRunId = randomUUID();
    await stateRepo.claimLease({
      migrationId,
      runId: retryRunId,
      leaseDurationMs: 10_000
    });
    await expect(
      completeMigration({ migration: migrationRef(migrationId), runId: retryRunId })
    ).resolves.toBe(true);
    await expect(
      getMigrationFailedRecords({ migration: migrationRef(migrationId) })
    ).resolves.toEqual([]);
    await expect(
      failedRecordRepo.countByMigrationIdsAndStage({ migrationIds: [migrationId] })
    ).resolves.toEqual([]);
  });
});
