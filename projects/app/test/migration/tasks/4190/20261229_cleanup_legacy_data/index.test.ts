import { describe, expect, it, vi } from 'vitest';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { systemMigrations, type SystemMigrationContext } from '@/migration/registry';
import { cleanupLegacyData } from '@/migration/tasks/4190/20261229_cleanup_legacy_data';

vi.mock('@/migration/constants', () => ({ systemMigrationBatchSize: 2 }));

const configs = () => connectionMongo.connection.collection('system_instance_configs');
const subscriptions = () => connectionMongo.connection.collection('team_subscriptions');

const createContext = () => {
  let checkpoint: Record<string, unknown> | undefined;
  return {
    migrationId: '20261229_cleanup_legacy_data',
    runId: 'test',
    signal: new AbortController().signal,
    getCheckpoint: async (schema) => (checkpoint ? schema.parse(checkpoint) : undefined),
    saveCheckpoint: vi.fn<SystemMigrationContext['saveCheckpoint']>(async (value, tx) => {
      const commit = () => {
        checkpoint = value;
      };
      if (tx) tx.afterCommit(commit);
      else commit();
    }),
    reportProgress: vi.fn<SystemMigrationContext['reportProgress']>(),
    assertActive: vi.fn<SystemMigrationContext['assertActive']>(),
    getFailedRecords: async () => [],
    reportFailedRecords: vi.fn(),
    fail: vi.fn<SystemMigrationContext['fail']>(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  } satisfies SystemMigrationContext;
};

describe('cleanupLegacyData', () => {
  it('rounds resource and plan settings once without replacing other configuration', async () => {
    await configs().insertMany([
      {
        domain: 'resource',
        revision: 5,
        overrides: { uploadFileMaxSize: 0.4, uploadFileMaxAmount: 3.5, maxFolderDepth: 7 }
      },
      {
        domain: 'commercial',
        revision: 3,
        overrides: {
          subPlans: {
            standard: {
              basic: { maxUploadFileSize: 1.5, maxUploadFileCount: 2.4, price: 9.9 },
              custom: { maxUploadFileCount: 0.4 },
              enterprise: { maxUploadFileSize: 4.5 }
            }
          },
          showCoupon: true
        }
      }
    ]);
    expect(await cleanupLegacyData(createContext())).toEqual({ scanned: 2, updated: 2 });
    expect(await cleanupLegacyData(createContext())).toEqual({ scanned: 2, updated: 0 });
    expect(await configs().findOne({ domain: 'resource' })).toMatchObject({
      revision: 6,
      overrides: { uploadFileMaxSize: 1, uploadFileMaxAmount: 4, maxFolderDepth: 7 }
    });
    expect(await configs().findOne({ domain: 'commercial' })).toMatchObject({
      revision: 4,
      overrides: {
        subPlans: {
          standard: {
            basic: { maxUploadFileSize: 2, maxUploadFileCount: 2, price: 9.9 },
            custom: { maxUploadFileCount: 0 },
            enterprise: { maxUploadFileSize: 5 }
          }
        },
        showCoupon: true
      }
    });
  });

  it('rolls back both config revisions if saving the initial checkpoint fails', async () => {
    const context = createContext();
    await configs().insertMany([
      { domain: 'resource', revision: 1, overrides: { uploadFileMaxSize: 2.5 } },
      {
        domain: 'commercial',
        revision: 1,
        overrides: { subPlans: { standard: { custom: { maxUploadFileCount: 3.5 } } } }
      }
    ]);
    context.saveCheckpoint.mockRejectedValueOnce(new Error('lease lost'));
    await expect(cleanupLegacyData(context)).rejects.toThrow('lease lost');
    expect(await configs().countDocuments({ revision: 1 })).toBe(2);
    expect(await cleanupLegacyData(context)).toEqual({ scanned: 2, updated: 2 });
  });

  it('runs manually, rounds halves up, preserves unrelated fields and is idempotent', async () => {
    const context = createContext();
    expect(systemMigrations.find(({ id }) => id === context.migrationId)).toMatchObject({
      progressSteps: [{ key: 'uploadLimits' }],
      manual: true,
      requiresLegacyMongo: true,
      run: cleanupLegacyData
    });
    const original = [
      { maxUploadFileSize: 2.5, maxUploadFileCount: 1.49, surplusPoints: 6.75 },
      { maxUploadFileSize: 0.4, maxUploadFileCount: Types.Decimal128.fromString('0.5') },
      { maxUploadFileSize: null, maxUploadFileCount: 0 },
      { maxUploadFileCount: '20' }
    ];
    await subscriptions().insertMany(original);
    expect(await cleanupLegacyData(context)).toEqual({ scanned: 4, updated: 3 });
    expect(
      await subscriptions()
        .find({}, { projection: { _id: 0 } })
        .sort({ _id: 1 })
        .toArray()
    ).toEqual([
      { maxUploadFileSize: 3, maxUploadFileCount: 1, surplusPoints: 6.75 },
      { maxUploadFileSize: 0, maxUploadFileCount: 1 },
      { maxUploadFileSize: null, maxUploadFileCount: 0 },
      { maxUploadFileCount: 20 }
    ]);
    expect(context.reportProgress).toHaveBeenLastCalledWith({
      key: 'uploadLimits',
      status: 'succeeded',
      current: 4,
      total: 4
    });
    expect(await cleanupLegacyData(createContext())).toEqual({ scanned: 4, updated: 0 });
  });

  it('resumes after a bad row without partially writing its batch or losing previous counts', async () => {
    const context = createContext();
    const { insertedIds } = await subscriptions().insertMany([
      { maxUploadFileCount: 2.5 },
      { maxUploadFileCount: 0 },
      { maxUploadFileSize: 1.6 },
      { maxUploadFileCount: 'invalid' }
    ]);
    await expect(cleanupLegacyData(context)).rejects.toThrow(
      `maxUploadFileCount at ${insertedIds[3]}`
    );
    expect(await subscriptions().findOne({ _id: insertedIds[2] })).toMatchObject({
      maxUploadFileSize: 1.6
    });
    await subscriptions().updateOne({ _id: insertedIds[3] }, { $set: { maxUploadFileCount: 4 } });
    expect(await cleanupLegacyData(context)).toEqual({ scanned: 4, updated: 2 });
  });

  it('rolls back rounding if the fenced checkpoint cannot be committed', async () => {
    const context = createContext();
    const { insertedId } = await subscriptions().insertOne({ maxUploadFileSize: 10.5 });
    context.saveCheckpoint
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error('lease lost'));
    await expect(cleanupLegacyData(context)).rejects.toThrow('lease lost');
    expect(await subscriptions().findOne({ _id: insertedId })).toMatchObject({
      maxUploadFileSize: 10.5
    });
  });
});
