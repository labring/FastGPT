import { setTestLicenseActive } from '@test/utils/instanceConfigSnapshot';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  postHealth: vi.fn(),
  exit: vi.fn(() => {
    throw new Error('App exited before readiness');
  }),
  configPolling: vi.fn(),
  workers: vi.fn(),
  cron: vi.fn(),
  reconcileTraining: vi.fn().mockResolvedValue(undefined),
  tracks: vi.fn(),
  opsPerf: vi.fn(),
  loadModels: vi.fn(),
  reloadModels: vi.fn(),
  getInitConfig: vi.fn(),
  initSystemUser: vi.fn(),
  runCoreOceanBaseDdlMigrations: vi.fn(),
  actualGetInitConfig: undefined as undefined | ((options?: any) => Promise<void>),
  systemMigrations: [] as any[]
}));

// 隔离外部依赖和消费者；启动编排、迁移 runner 与 MongoDB 事务使用实际实现。
vi.mock('@/migration/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/migration/registry')>();
  return {
    ...actual,
    get systemMigrations() {
      return mocks.systemMigrations;
    }
  };
});
vi.mock('process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('process')>()),
  exit: mocks.exit
}));
vi.unmock('@fastgpt/service/common/mongo/sessionRun');
vi.mock('@fastgpt/service/common/proxy', () => ({}));
vi.mock('@fastgpt/service/thirdProvider/fastgptPro/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/thirdProvider/fastgptPro/api')>()),
  postHealth: mocks.postHealth
}));
vi.mock('@/service/common/system', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/service/common/system')>();
  mocks.actualGetInitConfig = actual.getInitConfig;
  return {
    ...actual,
    getInitConfig: mocks.getInitConfig,
    initSystemPluginTags: vi.fn(),
    initAppTemplateTypes: vi.fn()
  };
});
vi.mock('@fastgpt/service/common/system/tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/system/tools')>()),
  systemStartCb: vi.fn()
}));
vi.mock('@fastgpt/service/common/vectorDB/controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/vectorDB/controller')>()),
  initVectorStore: vi.fn()
}));
vi.mock('@fastgpt/service/support/user/systemUser', () => ({
  initSystemUser: mocks.initSystemUser
}));
vi.mock('@fastgpt/service/common/db/oceanbaseMigrations', () => ({
  runCoreOceanBaseDdlMigrations: mocks.runCoreOceanBaseDdlMigrations
}));
vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()),
  loadSystemModels: mocks.loadModels,
  loadInstalledModels: mocks.reloadModels
}));
vi.mock('@fastgpt/service/core/ai/model/template', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/template')>()),
  getPluginModelDocuments: vi.fn(async () => [])
}));
vi.mock('@fastgpt/service/core/ai/model/provider/controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/provider/controller')>()),
  preloadModelProviders: vi.fn()
}));
vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/model', () => ({
  loadModelProviders: vi.fn()
}));
vi.mock('@fastgpt/service/thirdProvider/codeSandbox', () => ({
  codeSandbox: { runCode: vi.fn() },
  isCodeSandboxConfigured: vi.fn(() => false)
}));
vi.mock('@fastgpt/dal/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/redis')>()),
  checkRedisHealth: vi.fn()
}));
vi.mock('@fastgpt/service/common/s3', async () => {
  const { S3Buckets } = await import('@fastgpt/service/common/s3/config/constants');
  const { S3PublicBucket } = await import('@fastgpt/service/common/s3/buckets/public');
  const { S3PrivateBucket } = await import('@fastgpt/service/common/s3/buckets/private');
  return {
    initS3Buckets: vi.fn(() => {
      global.s3BucketMap = {
        [S3Buckets.public]: Object.assign(new S3PublicBucket(), { checkBucketHealth: vi.fn() }),
        [S3Buckets.private]: Object.assign(new S3PrivateBucket(), { checkBucketHealth: vi.fn() })
      };
    })
  };
});
vi.mock('@/service/common/system/configPolling', () => ({
  startAppConfigPolling: mocks.configPolling
}));
vi.mock('@/service/common/bullmq', () => ({ initBullMQWorkers: mocks.workers }));
vi.mock('@/service/common/system/cron', () => ({ startCron: mocks.cron }));
vi.mock('@/service/core/dataset/training/documentReconcile', () => ({
  reconcileDatasetTrainingDocuments: mocks.reconcileTraining
}));
vi.mock('@fastgpt/service/common/middle/tracks/processor', () => ({
  trackTimerProcess: mocks.tracks
}));
vi.mock('@fastgpt/service/common/opsPerf/collector', () => ({
  opsPerfTimerProcess: mocks.opsPerf
}));
vi.mock('@fastgpt/service/worker/preload', () => ({ preLoadWorker: vi.fn() }));
vi.mock('@fastgpt/service/common/geo', () => ({ initGeo: vi.fn() }));
vi.mock('@fastgpt/service/common/tracing', () => ({ configureTracing: vi.fn() }));
vi.mock('@fastgpt/service/common/metrics', () => ({
  configureMetrics: vi.fn(),
  createRedisRuntimeMetrics: vi.fn()
}));

import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dalRuntime from '@fastgpt/service/common/db/dalRuntime';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { findAIModelDocById, insertAIModelRawDoc } from '@test/utils/aiModelFixture';
import { formatDbModelToRuntimeModel } from '@fastgpt/service/core/ai/model/runtime';
import {
  connectionLogMongo,
  connectionMongo,
  hasSeparateMongoLogUri,
  Types
} from '@fastgpt/service/common/mongo';
import * as mongoInit from '@fastgpt/service/common/mongo/init';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { registerNodeInstrumentation } from '@/instrumentation-node';
import { getSystemInstanceConfigCollection } from '@test/utils/systemInstanceConfigFixture';
import { getSystemMigrationStateCollection as getMigrationStateCollection } from '@test/utils/systemMigrationFixture';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { FastGPTPluginClient } from '@fastgpt/global/sdk/fastgpt-plugin';

afterEach(async () => {
  const runner = global.systemMigrationRunner;
  runner?.stop();
  await runner?.tick();
  global.systemMigrationRunner = undefined;
  mocks.systemMigrations = [];
  mocks.getInitConfig.mockReset();
  mocks.initSystemUser.mockReset();
  mocks.runCoreOceanBaseDdlMigrations.mockReset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('registerNodeInstrumentation', () => {
  const buildTestMigrations = (ids: {
    blockingId?: string;
    onBlocking?: () => Promise<void>;
    backgroundId?: string;
  }) => [
    ...(ids.blockingId
      ? [
          {
            id: ids.blockingId,
            version: '4.18.0',
            nameKey: 'test',
            descriptionKey: 'test',
            resultKey: 'test',
            blockStartup: true,
            progressSteps: [{ key: 'apply', labelKey: 'step' }],
            run: async ({ reportProgress }: any) => {
              await ids.onBlocking?.();
              await reportProgress({
                key: 'apply',
                status: SystemMigrationStatusEnum.succeeded
              });
            }
          }
        ]
      : []),
    ...(ids.backgroundId
      ? [
          {
            id: ids.backgroundId,
            version: '4.18.0',
            nameKey: 'test',
            descriptionKey: 'test',
            resultKey: 'test',
            independent: true,
            progressSteps: [{ key: 'backfill', labelKey: 'step' }],
            run: async ({ reportProgress }: any) => {
              await MongoChat.collection.bulkWrite([
                {
                  updateMany: {
                    filter: { publishSource: { $exists: false } },
                    update: { $set: { publishSource: { type: 'api' } } }
                  }
                }
              ]);
              await reportProgress({
                key: 'backfill',
                status: SystemMigrationStatusEnum.succeeded
              });
            }
          }
        ]
      : [])
  ];

  it('ignores retired migration failures and starts business while current background work runs', async () => {
    vi.clearAllMocks();
    mocks.postHealth.mockResolvedValue({ auth: true, data: 'success' });
    setTestLicenseActive(true);
    const migrationId = '20261104_backfill_chat_publish_source';
    const legacyMigrationId = '20260903_migrate_legacy_system_models';
    mocks.systemMigrations = buildTestMigrations({
      blockingId: '20261116_migrate_system_configs',
      backgroundId: migrationId
    });
    await getMigrationStateCollection().insertMany([
      {
        _id: legacyMigrationId,
        status: SystemMigrationStatusEnum.failed,
        checkpoint: { retired: true }
      },
      {
        _id: '20261022_initialize_dataset_vector_indexes',
        status: SystemMigrationStatusEnum.succeeded
      },
      {
        _id: '20261120_migrate_model_pricing',
        status: SystemMigrationStatusEnum.succeeded
      },
      {
        _id: '20261110_migrate_sql_fulltext',
        status: SystemMigrationStatusEnum.succeeded
      }
    ]);
    // 开发期已有部分实例域；统一配置迁移必须在业务启动前清理残留并补齐全部域。
    await getSystemInstanceConfigCollection().insertOne({
      domain: 'subservice',
      schemaVersion: 1,
      revision: 1,
      overrides: { plugin: { remoteDebug: true }, aiProxy: { enabled: true } },
      explicitDefaultPaths: []
    });
    const legacyState = await getMigrationStateCollection().findOne({ _id: legacyMigrationId });
    const { insertedId } = await MongoChat.collection.insertOne({
      teamId: new Types.ObjectId(),
      appId: new Types.ObjectId(),
      source: 'api'
    } as any);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // 仅替代 Redis Lua 边界，并暂停真实回填写入；Runner、启动编排和 Mongo 事务均真实执行。
    const redisScripts = vi.spyOn(redisCacheAdapter, 'evalScript').mockResolvedValue(1);
    const bulkWrite = MongoChat.collection.bulkWrite.bind(MongoChat.collection);
    const write = vi
      .spyOn(MongoChat.collection, 'bulkWrite')
      .mockImplementation(async (operations, options) => {
        await gate;
        return bulkWrite(operations, options);
      });
    const registration = registerNodeInstrumentation();
    try {
      await registration;
      // 当前注册表仍声明实例配置启动迁移；该标记表示注册表存在阻塞任务，不表示迁移尚未完成。
      expect(global.systemMigrationRunner!.hasBlockingMigrations).toBe(true);
      for (const consumer of [
        mocks.configPolling,
        mocks.workers,
        mocks.cron,
        mocks.reconcileTraining,
        mocks.tracks
      ])
        expect(consumer).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1), { timeout: 10000 });
      expect(redisScripts).toHaveBeenCalled();
      expect((await getMigrationStateCollection().findOne({ _id: migrationId }))?.status).toBe(
        SystemMigrationStatusEnum.running
      );
      expect(await MongoChat.collection.findOne({ _id: insertedId })).not.toHaveProperty(
        'publishSource'
      );

      release();
      await global.systemMigrationRunner!.tick();
      expect((await getMigrationStateCollection().findOne({ _id: migrationId }))?.status).toBe(
        SystemMigrationStatusEnum.succeeded
      );
      expect(await MongoChat.collection.findOne({ _id: insertedId })).toMatchObject({
        publishSource: { type: 'api' }
      });
      expect(await getMigrationStateCollection().findOne({ _id: legacyMigrationId })).toEqual(
        legacyState
      );
      expect(mocks.postHealth).toHaveBeenCalledTimes(1);
      expect(mocks.exit).not.toHaveBeenCalled();
    } finally {
      release();
      global.systemMigrationRunner?.stop();
      await registration.catch(() => undefined);
    }
  });

  it.each([
    { pricing: { unitPrice: 0.2 }, expected: { type: 'duration', unitPrice: 0.2 } },
    { pricing: {}, expected: { type: 'duration' } },
    { pricing: null, expected: undefined },
    { pricing: { type: 'unknown', unitPrice: 0.2 }, expected: undefined },
    { pricing: { unitPrice: -1 }, expected: undefined }
  ])(
    'starts business with failed STT backfill and legacy pricing $pricing',
    async ({ pricing, expected }) => {
      vi.clearAllMocks();
      const { _id: modelId } = await insertAIModelRawDoc({
        model: 'legacy-stt',
        name: 'STT',
        provider: 'openai',
        scope: 'system',
        type: 'stt',
        config: {},
        pricing
      });
      mocks.loadModels.mockImplementation(async () => {
        const model = await findAIModelDocById(modelId);
        expect(formatDbModelToRuntimeModel(model!, { fallbackProvider: true }).pricing).toEqual(
          expected
        );
      });
      mocks.postHealth.mockResolvedValue({ auth: true, data: 'success' });
      setTestLicenseActive(true);
      const migrationId = '20261104_backfill_chat_publish_source';
      const legacyMigrationId = '20260903_migrate_legacy_system_models';
      mocks.systemMigrations = buildTestMigrations({
        blockingId: '20261116_migrate_system_configs',
        backgroundId: migrationId
      });
      await getMigrationStateCollection().insertMany([
        {
          _id: legacyMigrationId,
          status: SystemMigrationStatusEnum.failed,
          checkpoint: { retired: true }
        },
        {
          _id: '20261022_initialize_dataset_vector_indexes',
          status: SystemMigrationStatusEnum.succeeded
        },
        {
          _id: '20261116_migrate_system_configs',
          status: SystemMigrationStatusEnum.succeeded
        },
        {
          _id: '20261120_migrate_model_pricing',
          status: SystemMigrationStatusEnum.failed
        }
      ]);
      const legacyState = await getMigrationStateCollection().findOne({ _id: legacyMigrationId });
      const { insertedId } = await MongoChat.collection.insertOne({
        teamId: new Types.ObjectId(),
        appId: new Types.ObjectId(),
        source: 'api'
      } as any);

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // 仅替代 Redis Lua 边界，并暂停真实回填写入；Runner、启动编排和 Mongo 事务均真实执行。
      const redisScripts = vi.spyOn(redisCacheAdapter, 'evalScript').mockResolvedValue(1);
      const bulkWrite = MongoChat.collection.bulkWrite.bind(MongoChat.collection);
      const write = vi
        .spyOn(MongoChat.collection, 'bulkWrite')
        .mockImplementation(async (operations, options) => {
          await gate;
          return bulkWrite(operations, options);
        });
      const registration = registerNodeInstrumentation();
      try {
        await registration;
        expect(global.systemMigrationRunner!.hasBlockingMigrations).toBe(true);
        expect(mocks.loadModels).toHaveBeenCalledTimes(1);
        expect(mocks.reloadModels).toHaveBeenCalledTimes(1);
        expect(
          (await getMigrationStateCollection().findOne({ _id: '20261120_migrate_model_pricing' }))
            ?.status
        ).toBe(SystemMigrationStatusEnum.failed);
        expect((await findAIModelDocById(modelId))?.pricing).toEqual(pricing);
        for (const consumer of [
          mocks.configPolling,
          mocks.workers,
          mocks.cron,
          mocks.reconcileTraining,
          mocks.tracks
        ])
          expect(consumer).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1), { timeout: 10000 });
        expect(redisScripts).toHaveBeenCalled();
        expect((await getMigrationStateCollection().findOne({ _id: migrationId }))?.status).toBe(
          SystemMigrationStatusEnum.running
        );
        expect(await MongoChat.collection.findOne({ _id: insertedId })).not.toHaveProperty(
          'publishSource'
        );

        release();
        await global.systemMigrationRunner!.tick();
        expect((await getMigrationStateCollection().findOne({ _id: migrationId }))?.status).toBe(
          SystemMigrationStatusEnum.succeeded
        );
        expect(await MongoChat.collection.findOne({ _id: insertedId })).toMatchObject({
          publishSource: { type: 'api' }
        });
        expect(await getMigrationStateCollection().findOne({ _id: legacyMigrationId })).toEqual(
          legacyState
        );
        expect(mocks.postHealth).toHaveBeenCalledTimes(1);
        expect(mocks.exit).not.toHaveBeenCalled();
      } finally {
        release();
        global.systemMigrationRunner?.stop();
        await registration.catch(() => undefined);
      }
    }
  );

  it('loads configuration before migration and refreshes it after backfill without blocking on missing proxy', async () => {
    vi.clearAllMocks();
    mocks.loadModels.mockReset();
    mocks.reloadModels.mockReset();
    mocks.systemMigrations = buildTestMigrations({
      blockingId: '20261116_migrate_system_configs',
      onBlocking: async () => {
        await getSystemInstanceConfigCollection().updateOne(
          { domain: 'subservice' },
          {
            $set: {
              'overrides.agentSandbox.proxy': {
                wsUrl: process.env.AGENT_SANDBOX_PROXY_URL,
                previewUrl: process.env.AGENT_SANDBOX_PREVIEW_PROXY_URL,
                secret: process.env.AGENT_SANDBOX_PROXY_SECRET
              }
            },
            $inc: { revision: 1 }
          }
        );
      }
    });
    const previousSnapshot = global.systemInstanceConfig;
    mocks.postHealth.mockResolvedValue({ auth: true, data: 'success' });
    setTestLicenseActive(true);
    vi.stubEnv('AGENT_SANDBOX_PROXY_URL', 'wss://proxy.example.test');
    vi.stubEnv('AGENT_SANDBOX_PREVIEW_PROXY_URL', 'https://preview.example.test');
    vi.stubEnv('AGENT_SANDBOX_PROXY_SECRET', 'synthetic-proxy-secret-32-characters');
    vi.spyOn(FastGPTPluginClient.prototype, 'getPluginServiceFeatures').mockResolvedValue({
      remoteDebug: false
    } as any);
    // 只有 Redis 分布式锁脚本使用假实现；配置加载与 Mongo 迁移全程真实执行。
    vi.spyOn(redisCacheAdapter, 'evalScript').mockResolvedValue(1);
    mocks.getInitConfig.mockImplementation(async (options) => {
      // 首次读取允许旧配置缺少 proxy，迁移完成后再刷新快照。
      const state = await getMigrationStateCollection().findOne({
        _id: '20261116_migrate_system_configs'
      });
      if (mocks.getInitConfig.mock.calls.length > 1) {
        expect(state?.status).toBe(SystemMigrationStatusEnum.succeeded);
      }
      return mocks.actualGetInitConfig!(options);
    });

    await getMigrationStateCollection().insertMany([
      {
        _id: '20261022_initialize_dataset_vector_indexes',
        status: SystemMigrationStatusEnum.succeeded
      },
      {
        _id: '20261104_backfill_chat_publish_source',
        status: SystemMigrationStatusEnum.succeeded
      },
      {
        _id: '20261120_migrate_model_pricing',
        status: SystemMigrationStatusEnum.succeeded
      }
    ]);
    await getSystemInstanceConfigCollection().insertOne({
      domain: 'subservice',
      schemaVersion: 1,
      revision: 6,
      overrides: {
        plugin: { remoteDebug: true },
        agentSandbox: {
          enabled: true,
          opensandbox: { baseUrl: 'https://sandbox.example.test' }
        }
      },
      explicitDefaultPaths: []
    });

    const connectMongoSpy = vi.spyOn(mongoInit, 'connectMongo');
    try {
      await registerNodeInstrumentation();
      expect(hasSeparateMongoLogUri).toBe(false);
      expect(connectionLogMongo).toBe(connectionMongo);
      // 默认 shared 模式下跳过冗余 connect-log-mongo 步骤，仅连接单一物理连接池。
      expect(connectMongoSpy).toHaveBeenCalledTimes(1);
      expect(mocks.getInitConfig).toHaveBeenCalledTimes(2);
      expect(mocks.exit).not.toHaveBeenCalled();
      expect(mocks.runCoreOceanBaseDdlMigrations).not.toHaveBeenCalled();
      expect(getSystemInstanceConfig().subservice.agentSandbox).toMatchObject({
        enabled: true,
        opensandbox: { baseUrl: 'https://sandbox.example.test' },
        proxy: {
          wsUrl: 'wss://proxy.example.test',
          previewUrl: 'https://preview.example.test',
          secret: 'synthetic-proxy-secret-32-characters'
        }
      });
    } finally {
      global.systemInstanceConfig = previousSnapshot;
    }
  });

  it('fails fast during configure-db-runtime when DB_DIALECT=oceanbase has no companion MONGODB_URI', async () => {
    vi.clearAllMocks();
    vi.stubEnv('DB_DIALECT', 'oceanbase');
    vi.stubEnv('OCEANBASE_DB_URI', 'mysql://root@127.0.0.1:2881/fastgpt');
    vi.stubEnv('MONGODB_URI', '');

    const connectMongoSpy = vi.spyOn(mongoInit, 'connectMongo');
    await closeDbRuntime();
    try {
      await expect(registerNodeInstrumentation()).rejects.toThrow('App exited before readiness');
      expect(mocks.exit).toHaveBeenCalledTimes(1);
      expect(mocks.exit).toHaveBeenCalledWith(1);
      expect(connectMongoSpy).not.toHaveBeenCalled();
      expect(mocks.getInitConfig).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await closeDbRuntime();
      dalRuntime.configureDalRuntime({ dialect: 'mongo' });
    }
  });

  it('runs blocking OceanBase DDL migrations after configureDalRuntime and before getInitConfig / initSystemUser / SystemMigrationRunner', async () => {
    vi.clearAllMocks();
    mocks.postHealth.mockResolvedValue({ auth: true, data: 'success' });
    setTestLicenseActive(true);
    mocks.getInitConfig.mockResolvedValue(undefined);
    mocks.initSystemUser.mockResolvedValue(undefined);
    mocks.runCoreOceanBaseDdlMigrations.mockResolvedValue({
      scope: 'core',
      logMode: 'shared',
      datasources: [
        {
          datasource: 'main',
          applied: ['20261208_0001_app_registrations'],
          reapplied: [],
          skippedApplied: [],
          skippedUnknownFutureIds: []
        }
      ]
    });
    vi.spyOn(redisCacheAdapter, 'evalScript').mockResolvedValue(1);
    await getMigrationStateCollection().insertMany([
      {
        _id: '20261116_migrate_system_configs',
        status: SystemMigrationStatusEnum.succeeded
      },
      {
        _id: '20261022_initialize_dataset_vector_indexes',
        status: SystemMigrationStatusEnum.succeeded
      },
      {
        _id: '20261104_backfill_chat_publish_source',
        status: SystemMigrationStatusEnum.succeeded
      },
      {
        _id: '20261120_migrate_model_pricing',
        status: SystemMigrationStatusEnum.succeeded
      }
    ]);

    vi.stubEnv('OCEANBASE_DB_URI', 'mysql://root@127.0.0.1:2881/fastgpt');
    vi.stubEnv('MONGODB_URI', process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fastgpt');
    const actualConfigure = dalRuntime.configureDalRuntime;
    vi.spyOn(dalRuntime, 'configureDalRuntime').mockImplementationOnce((opts) =>
      actualConfigure({ ...opts, dialect: 'oceanbase' })
    );

    await closeDbRuntime();
    try {
      await registerNodeInstrumentation();
      expect(mocks.exit).not.toHaveBeenCalled();
      expect(mocks.runCoreOceanBaseDdlMigrations).toHaveBeenCalledTimes(1);
      expect(mocks.runCoreOceanBaseDdlMigrations.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.getInitConfig.mock.invocationCallOrder[0]
      );
      expect(mocks.runCoreOceanBaseDdlMigrations.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.initSystemUser.mock.invocationCallOrder[0]
      );
    } finally {
      global.systemMigrationRunner?.stop();
      vi.unstubAllEnvs();
      await closeDbRuntime();
      actualConfigure({ dialect: 'mongo' });
    }
  });

  it('exits before getInitConfig and initSystemUser when blocking OceanBase DDL migration fails', async () => {
    vi.clearAllMocks();
    mocks.runCoreOceanBaseDdlMigrations.mockRejectedValueOnce(new Error('checksum mismatch'));

    vi.stubEnv('OCEANBASE_DB_URI', 'mysql://root@127.0.0.1:2881/fastgpt');
    vi.stubEnv('MONGODB_URI', process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fastgpt');
    const actualConfigure = dalRuntime.configureDalRuntime;
    vi.spyOn(dalRuntime, 'configureDalRuntime').mockImplementationOnce((opts) =>
      actualConfigure({ ...opts, dialect: 'oceanbase' })
    );

    await closeDbRuntime();
    try {
      await expect(registerNodeInstrumentation()).rejects.toThrow('App exited before readiness');
      expect(mocks.runCoreOceanBaseDdlMigrations).toHaveBeenCalledTimes(1);
      expect(mocks.exit).toHaveBeenCalledWith(1);
      expect(mocks.getInitConfig).not.toHaveBeenCalled();
      expect(mocks.initSystemUser).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await closeDbRuntime();
      actualConfigure({ dialect: 'mongo' });
    }
  });
});
