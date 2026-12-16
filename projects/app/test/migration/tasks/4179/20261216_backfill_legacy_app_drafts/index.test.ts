import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationProgressInput
} from '@fastgpt/global/migration/schema';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import * as appResourcePermission from '@fastgpt/service/support/permission/app/resource';
import { MongoSystemMigrationState } from '@/migration/mongoSchema';
import { systemMigrations, type SystemMigrationContext } from '@/migration/registry';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/common/mongo/sessionRun');

const runBackfillLegacyAppDrafts = (context: SystemMigrationContext) => {
  const migration = systemMigrations.find(
    (item) => item.id === '20261216_backfill_legacy_app_drafts'
  );
  if (!migration) throw new Error('20261216_backfill_legacy_app_drafts is not registered');
  return migration.run(context);
};

const teamId = new Types.ObjectId('65f000000000000000000091');
const tmbId = new Types.ObjectId('65f000000000000000000092');
const cutoffTime = new Date('2026-09-16T00:00:00.000Z');

const makeNode = (name: string) => ({
  nodeId: 'node-1',
  name,
  flowNodeType: FlowNodeTypeEnum.workflowStart,
  inputs: [],
  outputs: []
});

const seedAppAndVersion = async ({
  appId = new Types.ObjectId(),
  versionTime = new Date('2026-08-01T00:00:00.000Z')
}: {
  appId?: Types.ObjectId;
  versionTime?: Date;
} = {}) => {
  await Promise.all([
    MongoApp.collection.insertOne({
      _id: appId,
      teamId,
      tmbId,
      name: 'Legacy app',
      type: AppTypeEnum.workflow,
      deleteTime: null,
      updateTime: new Date('2026-08-15T00:00:00.000Z'),
      modules: [makeNode('Draft node')],
      edges: [],
      chatConfig: {}
    }),
    MongoAppVersion.collection.insertOne({
      _id: new Types.ObjectId(),
      appId,
      tmbId: String(tmbId),
      time: versionTime,
      isPublish: true,
      versionName: 'v1',
      nodes: [makeNode('Published node')],
      edges: [],
      chatConfig: {},
      resources: []
    })
  ]);
  return appId;
};

const createContext = ({
  beforeSaveCheckpoint,
  beforeReportFailedRecords,
  initialCheckpoint,
  initialFailedRecords = []
}: {
  beforeSaveCheckpoint?: (callCount: number) => Promise<void>;
  beforeReportFailedRecords?: (callCount: number) => Promise<void>;
  initialCheckpoint?: Record<string, unknown>;
  initialFailedRecords?: SystemMigrationFailedRecord[];
} = {}) => {
  let checkpoint = initialCheckpoint;
  let failedRecords = structuredClone(initialFailedRecords);
  const progress: SystemMigrationProgressInput[] = [];
  const events: string[] = [];
  let saveCheckpointCount = 0;
  let reportFailedCount = 0;

  const context = {
    migrationId: '20261216_backfill_legacy_app_drafts',
    runId: 'test-run',
    signal: new AbortController().signal,
    getCheckpoint: async (schema) =>
      checkpoint === undefined ? undefined : schema.parse(checkpoint),
    getFailedRecords: async () => structuredClone(failedRecords),
    reportFailedRecords: vi.fn(async (records: SystemMigrationFailedRecord[]) => {
      reportFailedCount += 1;
      await beforeReportFailedRecords?.(reportFailedCount);
      failedRecords = structuredClone(records);
      events.push(`failed:${records.length}`);
    }),
    saveCheckpoint: vi.fn(async (value: Record<string, unknown>) => {
      saveCheckpointCount += 1;
      await beforeSaveCheckpoint?.(saveCheckpointCount);
      checkpoint = structuredClone(value);
      events.push(`checkpoint:${String(value.scannedCount ?? 0)}`);
    }),
    reportProgress: vi.fn(async (value: SystemMigrationProgressInput) => {
      progress.push(value);
    }),
    assertActive: vi.fn(async () => undefined),
    fail: vi.fn(async (error) => {
      if (error.failedRecords) failedRecords = structuredClone(error.failedRecords);
      throw new Error(error.message);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  } satisfies SystemMigrationContext;

  return {
    context,
    getCheckpoint: () => checkpoint,
    getFailedRecords: () => failedRecords,
    getProgress: () => progress,
    getEvents: () => events
  };
};

describe('20261216_backfill_legacy_app_drafts migration task', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.spyOn(appResourcePermission, 'filterAuthorizedAppResources').mockImplementation(
      async ({ resources }) => resources
    );
    await Promise.all([
      MongoApp.deleteMany({}),
      MongoAppVersion.deleteMany({}),
      MongoSystemMigrationState.deleteMany({})
    ]);
    await MongoSystemMigrationState.insertMany([
      ...systemMigrations
        .filter((item) => item.version === '4.17.0')
        .map((item) => ({
          _id: item.id,
          status: SystemMigrationStatusEnum.succeeded,
          createdAt: new Date('2026-09-01T00:00:00.000Z'),
          updatedAt: new Date('2026-09-01T00:00:00.000Z')
        })),
      {
        _id: '20260916_backfill_app_resource_snapshots',
        status: SystemMigrationStatusEnum.succeeded,
        createdAt: cutoffTime,
        updatedAt: cutoffTime
      }
    ]);
  });

  it('derives cutoff from post-4.17.0 states, recovers eligible drafts, reports progress, and returns 0 on independent re-run', async () => {
    const eligibleId = await seedAppAndVersion();
    const postUpgradeId = await seedAppAndVersion({
      versionTime: new Date(cutoffTime.getTime() + 60_000)
    });

    const first = createContext();
    await expect(runBackfillLegacyAppDrafts(first.context)).resolves.toEqual({
      scannedCount: 2,
      recoveredCount: 1
    });
    expect(first.getCheckpoint()).toMatchObject({
      version: 1,
      upgradeCutoffAt: cutoffTime.toISOString(),
      scannedCount: 2,
      baselineRecoveredCount: 0
    });
    expect(first.getFailedRecords()).toEqual([]);
    expect(first.getProgress()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'apps', status: SystemMigrationStatusEnum.running }),
        expect.objectContaining({
          key: 'apps',
          status: SystemMigrationStatusEnum.succeeded,
          current: 2,
          total: 2
        })
      ])
    );

    // 独立重跑（无 checkpoint）：baselineRecoveredCount === finalRecoveredCount，返回 0 且无重复插入。
    await expect(runBackfillLegacyAppDrafts(createContext().context)).resolves.toEqual({
      scannedCount: 2,
      recoveredCount: 0
    });
    expect(await MongoAppVersion.countDocuments({ appId: eligibleId })).toBe(2);
    expect(await MongoAppVersion.countDocuments({ appId: postUpgradeId })).toBe(1);
  });

  it('keeps recoveredCount accurate when a recovered app is soft-deleted before final accounting', async () => {
    const appId = await seedAppAndVersion();
    const state = createContext({
      beforeSaveCheckpoint: async (callCount) => {
        if (callCount === 2) {
          await MongoApp.collection.updateOne({ _id: appId }, { $set: { deleteTime: new Date() } });
        }
      }
    });

    await expect(runBackfillLegacyAppDrafts(state.context)).resolves.toEqual({
      scannedCount: 1,
      recoveredCount: 1
    });
    expect(await MongoAppVersion.countDocuments({ appId, isPublish: false })).toBe(1);
  });

  it('resumes from checkpoint without rescanning completed apps and keeps persisted cutoff', async () => {
    const firstId = await seedAppAndVersion({
      appId: new Types.ObjectId('65f100000000000000000001')
    });
    const secondId = await seedAppAndVersion({
      appId: new Types.ObjectId('65f100000000000000000002'),
      versionTime: new Date('2026-09-10T00:00:00.000Z')
    });

    await MongoSystemMigrationState.updateOne(
      { _id: '20260916_backfill_app_resource_snapshots' },
      { $set: { createdAt: new Date('2026-09-01T00:00:00.000Z') } }
    );

    const state = createContext({
      initialCheckpoint: {
        version: 1,
        upgradeCutoffAt: cutoffTime.toISOString(),
        endId: String(secondId),
        lastId: String(firstId),
        total: 2,
        scannedCount: 1,
        baselineRecoveredCount: 0
      }
    });

    await expect(runBackfillLegacyAppDrafts(state.context)).resolves.toEqual({
      scannedCount: 2,
      recoveredCount: 1
    });
    expect(await MongoAppVersion.countDocuments({ appId: firstId })).toBe(1);
    expect(await MongoAppVersion.countDocuments({ appId: secondId })).toBe(2);
  });

  it('reports exact recoveredCount across both batch checkpoint crash-resume and failed-record retry crash-resume', async () => {
    // 场景 1：写入 3 个应用后保存批次 checkpoint 失败，续跑仍返回精确的 recoveredCount=3。
    const batchAppIds = await Promise.all([
      seedAppAndVersion(),
      seedAppAndVersion(),
      seedAppAndVersion()
    ]);
    const batchCrashState = createContext({
      beforeSaveCheckpoint: async (callCount) => {
        if (callCount === 2) throw new Error('Checkpoint store unavailable');
      }
    });
    await expect(runBackfillLegacyAppDrafts(batchCrashState.context)).rejects.toThrow(
      'Checkpoint store unavailable'
    );
    await expect(runBackfillLegacyAppDrafts(batchCrashState.context)).resolves.toEqual({
      scannedCount: 3,
      recoveredCount: 3
    });
    expect(
      await MongoAppVersion.countDocuments({ appId: { $in: batchAppIds }, isPublish: false })
    ).toBe(3);

    // 场景 2：首轮第 1 个失败、后 2 个成功；第 2 轮重试第 1 个成功后持久化失败快照崩溃；第 3 轮收尾仍精确返回 3。
    await Promise.all([MongoApp.deleteMany({}), MongoAppVersion.deleteMany({})]);
    const retryIds = await Promise.all([
      seedAppAndVersion(),
      seedAppAndVersion(),
      seedAppAndVersion()
    ]);
    vi.spyOn(appResourcePermission, 'filterAuthorizedAppResources').mockRejectedValueOnce(
      new Error('Auth service unavailable')
    );

    const retryState = createContext({
      beforeReportFailedRecords: async (callCount) => {
        if (callCount === 2) throw new Error('Failed-record store unavailable');
      }
    });
    await expect(runBackfillLegacyAppDrafts(retryState.context)).rejects.toThrow(
      '1 legacy app drafts failed to backfill'
    );
    expect(retryState.getFailedRecords()).toHaveLength(1);
    expect(retryState.getFailedRecords()[0]).toMatchObject({
      stageKey: 'apps',
      reason: { message: 'Auth service unavailable' }
    });
    expect(retryIds.map(String)).toContain(String(retryState.getFailedRecords()[0]?.data.appId));
    expect(retryState.getEvents().indexOf('checkpoint:3')).toBeGreaterThan(
      retryState.getEvents().indexOf('failed:1')
    );
    expect(
      retryState.getProgress().some((step) => step.status === SystemMigrationStatusEnum.succeeded)
    ).toBe(false);

    await expect(runBackfillLegacyAppDrafts(retryState.context)).rejects.toThrow(
      'Failed-record store unavailable'
    );
    await expect(runBackfillLegacyAppDrafts(retryState.context)).resolves.toEqual({
      scannedCount: 3,
      recoveredCount: 3
    });
    expect(retryState.getFailedRecords()).toEqual([]);
    expect(
      await MongoAppVersion.countDocuments({ appId: { $in: retryIds }, isPublish: false })
    ).toBe(3);
  });

  it('clears stale deleted failed records on retry and stops on lease loss', async () => {
    const deletedAppId = new Types.ObjectId();
    const staleFailureState = createContext({
      initialCheckpoint: {
        version: 1,
        upgradeCutoffAt: cutoffTime.toISOString(),
        endId: String(deletedAppId),
        lastId: String(deletedAppId),
        total: 1,
        scannedCount: 1,
        baselineRecoveredCount: 0
      },
      initialFailedRecords: [
        {
          stageKey: 'apps',
          data: { appId: String(deletedAppId) },
          reason: { message: 'Temporary error' }
        }
      ]
    });
    await expect(runBackfillLegacyAppDrafts(staleFailureState.context)).resolves.toEqual({
      scannedCount: 1,
      recoveredCount: 0
    });
    expect(staleFailureState.getFailedRecords()).toEqual([]);

    const appId = await seedAppAndVersion();
    const leaseLostState = createContext();
    leaseLostState.context.assertActive.mockRejectedValue(new Error('lease lost'));
    await expect(runBackfillLegacyAppDrafts(leaseLostState.context)).rejects.toThrow('lease lost');
    expect(await MongoAppVersion.countDocuments({ appId })).toBe(1);
    expect(leaseLostState.getCheckpoint()).toBeUndefined();
  });
});
