import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput
} from '@fastgpt/global/migration/schema';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import type { ZodType } from 'zod';
import { createAppVersionDoc, deleteAppVersionDocs } from '@test/utils/appVersionFixture';
import { deleteAppDocs, findAppById, insertAppDoc } from '@test/utils/appFixture';
import type { SystemMigrationContext } from '@/migration/registry';

const APP_ID_A = '65f000000000000000000001';
const APP_ID_B = '65f000000000000000000002';

vi.mock(
  '@/migration/tasks/4190/20261225_backfill_scheduled_task_versions/service',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@/migration/tasks/4190/20261225_backfill_scheduled_task_versions/service')
      >();
    return {
      ...actual,
      // 扫描范围固定为两个测试应用：编排断言不受同库其它测试数据影响。
      readScheduledTaskVersionBounds: vi.fn(async () => ({
        endId: '65f0000000000000000000ff',
        total: 2
      })),
      readScheduledTaskVersionBatchIds: vi.fn(async ({ lastId }: { lastId: string | null }) =>
        lastId === null ? ['65f000000000000000000001', '65f000000000000000000002'] : []
      ),
      readScheduledTaskVersionValidationBatch: vi.fn(async () => ({
        lastId: null,
        scanned: 0,
        violations: []
      })),
      migrateScheduledTaskVersionApp: vi.fn(actual.migrateScheduledTaskVersionApp)
    };
  }
);

import { backfillScheduledTaskVersions } from '@/migration/tasks/4190/20261225_backfill_scheduled_task_versions';
import {
  migrateScheduledTaskVersionApp,
  readScheduledTaskVersionValidationBatch
} from '@/migration/tasks/4190/20261225_backfill_scheduled_task_versions/service';

type MigrationState = {
  checkpoint: Record<string, unknown> | undefined;
  failedRecords: SystemMigrationFailedRecord[];
};

const createContext = (state: MigrationState) => {
  const fail = vi.fn(async (error: SystemMigrationFailureInput): Promise<never> => {
    throw new Error(error.message);
  });
  const context: SystemMigrationContext = {
    migrationId: '20261225_backfill_scheduled_task_versions',
    runId: 'run-1',
    signal: new AbortController().signal,
    getCheckpoint: async <T>(schema: ZodType<T>) => {
      const checkpoint = state.checkpoint;
      if (checkpoint === undefined) return undefined;
      return schema.parse(checkpoint);
    },
    getFailedRecords: async () => state.failedRecords,
    reportFailedRecords: async (records) => {
      state.failedRecords = records;
    },
    saveCheckpoint: async (checkpoint) => {
      state.checkpoint = checkpoint;
    },
    reportProgress: async () => undefined,
    assertActive: async () => undefined,
    fail,
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined
    }
  };
  return { context, fail };
};

const createLegacyApp = async (appId: string) => {
  const teamId = createEntityId();
  const versionId = String(
    (
      await createAppVersionDoc({
        appId,
        tmbId: createEntityId(),
        time: new Date('2026-01-01T00:00:00.000Z'),
        versionName: 'v1'
      })
    )._id
  );
  await insertAppDoc({
    _id: appId,
    teamId,
    publishedVersionId: versionId,
    scheduledTriggerConfig: {
      cronString: '0 8 * * *',
      timezone: 'Asia/Shanghai',
      defaultPrompt: 'legacy prompt'
    }
  });
};

describe('backfillScheduledTaskVersions failure handling', () => {
  beforeEach(async () => {
    const appIds = [APP_ID_A, APP_ID_B];
    await Promise.all([
      deleteAppDocs({ _id: { $in: appIds } }),
      deleteAppVersionDocs({ appId: { $in: appIds } }),
      connectionMongo.connection
        .collection('app_scheduled_tasks')
        .deleteMany({ appId: { $in: appIds.map((id) => new Types.ObjectId(id)) } })
    ]);
    vi.mocked(migrateScheduledTaskVersionApp).mockReset();
  });

  it('records failed apps, replays them first and never skips them silently', async () => {
    await createLegacyApp(APP_ID_A);
    await createLegacyApp(APP_ID_B);

    const actualService = await vi.importActual<
      typeof import('@/migration/tasks/4190/20261225_backfill_scheduled_task_versions/service')
    >('@/migration/tasks/4190/20261225_backfill_scheduled_task_versions/service');

    const calls: string[] = [];
    let failingAppId: string | undefined = APP_ID_A;
    vi.mocked(migrateScheduledTaskVersionApp).mockImplementation(async ({ appId }) => {
      calls.push(appId);
      if (appId === failingAppId) throw new Error('injected failure');
      return actualService.migrateScheduledTaskVersionApp({ appId });
    });

    const state: MigrationState = { checkpoint: undefined, failedRecords: [] };
    const { context, fail } = createContext(state);

    // 第一轮：A 失败、B 成功。
    await expect(backfillScheduledTaskVersions(context)).rejects.toThrow('unresolved app failures');
    expect(fail).toHaveBeenCalledTimes(1);

    // 失败项以完整快照落库，管理员可见；不再像旧实现那样少量失败也推进检查点。
    expect(state.failedRecords).toEqual([
      { stageKey: 'apps', data: { appId: APP_ID_A }, reason: { message: 'injected failure' } }
    ]);

    // 失败的应用保持原样：旧字段仍在，不会被当成已迁移。
    expect((await findAppById(APP_ID_A))?.scheduledTriggerConfig).toBeDefined();
    // 同一批里的其它应用照常迁移。
    expect((await findAppById(APP_ID_B))?.scheduledTriggerConfig).toBeUndefined();

    // 第二轮：失败项优先重放。
    failingAppId = undefined;
    calls.length = 0;
    const { context: retryContext, fail: retryFail } = createContext(state);
    const result = await backfillScheduledTaskVersions(retryContext);

    expect(calls[0]).toBe(APP_ID_A);
    expect((await findAppById(APP_ID_A))?.scheduledTriggerConfig).toBeUndefined();
    expect(retryFail).not.toHaveBeenCalled();
    expect(state.failedRecords).toEqual([]);
    expect(result.scannedApps).toBe(2);
  });

  it('fails with the validation snapshot when the completion check reports violations', async () => {
    await createLegacyApp(APP_ID_A);

    const actualService = await vi.importActual<
      typeof import('@/migration/tasks/4190/20261225_backfill_scheduled_task_versions/service')
    >('@/migration/tasks/4190/20261225_backfill_scheduled_task_versions/service');
    vi.mocked(migrateScheduledTaskVersionApp).mockImplementation(async ({ appId }) =>
      actualService.migrateScheduledTaskVersionApp({ appId })
    );
    // 完成校验不通过：应用阶段成功，但校验阶段必须按快照失败。
    vi.mocked(readScheduledTaskVersionValidationBatch).mockImplementationOnce(async () => ({
      lastId: APP_ID_A,
      scanned: 1,
      violations: [APP_ID_A]
    }));

    const state: MigrationState = { checkpoint: undefined, failedRecords: [] };
    const { context, fail } = createContext(state);

    await expect(backfillScheduledTaskVersions(context)).rejects.toThrow('validation failed');
    expect(fail).toHaveBeenCalledTimes(1);
    expect(state.failedRecords).toEqual([
      {
        stageKey: 'validation',
        data: { appId: APP_ID_A },
        reason: { message: 'Legacy trigger not cleared or task version binding missing' }
      }
    ]);
  });
});
