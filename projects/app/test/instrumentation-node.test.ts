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
  tracks: vi.fn(),
  opsPerf: vi.fn(),
  loadModels: vi.fn(),
  reloadModels: vi.fn(),
  useRealModelLoaders: false,
  getInitConfig: vi.fn(),
  initSystemUser: vi.fn(),
  runCoreOceanBaseDdlMigrations: vi.fn(),
  actualGetInitConfig: undefined as undefined | ((options?: any) => Promise<void>)
}));

// 隔离外部依赖和消费者；启动编排、迁移 runner 与 MongoDB 事务使用实际实现。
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
vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>();
  return {
    ...actual,
    loadSystemModels: (...args: Parameters<typeof actual.loadSystemModels>) =>
      mocks.useRealModelLoaders
        ? actual.loadSystemModels(...args)
        : mocks.loadModels(...(args as Parameters<typeof mocks.loadModels>)),
    loadInstalledModels: (...args: Parameters<typeof actual.loadInstalledModels>) =>
      mocks.useRealModelLoaders
        ? actual.loadInstalledModels(...args)
        : mocks.reloadModels(...(args as Parameters<typeof mocks.reloadModels>))
  };
});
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
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import {
  getCachedSystemModelHandle,
  publishSystemModelHandle
} from '@fastgpt/service/core/ai/model/catalog/cache';
import * as dalRuntime from '@fastgpt/service/common/db/dalRuntime';
import { SYSTEM_INSTANCE_CONFIG_DOMAINS } from '@fastgpt/global/common/system/config/schema';
import {
  connectionLogMongo,
  connectionMongo,
  hasSeparateMongoLogUri
} from '@fastgpt/service/common/mongo';
import * as mongoInit from '@fastgpt/service/common/mongo/init';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { registerNodeInstrumentation } from '@/instrumentation-node';
import * as systemMigrationRunnerModule from '@/migration/runner';
import { getSystemInstanceConfigCollection } from '@test/utils/systemInstanceConfigFixture';
import { getSystemMigrationStateCollection as getMigrationStateCollection } from '@test/utils/systemMigrationFixture';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import * as systemInstanceConfigDefaultConfig from '@fastgpt/service/common/system/systemInstanceConfig/defaultConfig';
import type { DbTransactionRunner } from '@fastgpt/dal/db/types';
import { FastGPTPluginClient } from '@fastgpt/global/sdk/fastgpt-plugin';

afterEach(async () => {
  mocks.useRealModelLoaders = false;
  const runner = global.systemMigrationRunner;
  runner?.stop();
  await runner?.tick();
  global.systemMigrationRunner = undefined;
  mocks.getInitConfig.mockReset();
  mocks.initSystemUser.mockReset();
  mocks.runCoreOceanBaseDdlMigrations.mockReset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('registerNodeInstrumentation', () => {
  it('ignores retired migration failures, initializes empty instance config domains, loads models, and starts business', async () => {
    vi.clearAllMocks();
    mocks.getInitConfig.mockResolvedValue(undefined);
    mocks.postHealth.mockResolvedValue({ auth: true, data: 'success' });
    setTestLicenseActive(true);
    const retiredMigrationId = '20261116_migrate_system_configs';
    const legacyMigrationId = '20260903_migrate_legacy_system_models';
    await getMigrationStateCollection().insertMany([
      {
        _id: legacyMigrationId,
        status: SystemMigrationStatusEnum.failed,
        checkpoint: { retired: true }
      },
      {
        _id: retiredMigrationId,
        status: SystemMigrationStatusEnum.failed,
        checkpoint: { retired: true }
      }
    ]);
    const legacyState = await getMigrationStateCollection().findOne({ _id: legacyMigrationId });
    const retiredState = await getMigrationStateCollection().findOne({ _id: retiredMigrationId });

    let initialInteractiveMigrationStatus: SystemMigrationStatusEnum | undefined;
    mocks.reloadModels.mockImplementationOnce(async () => {
      initialInteractiveMigrationStatus = (
        await getMigrationStateCollection().findOne({
          _id: '20261210_migrate_chat_interactive_checkpoints'
        })
      )?.status as SystemMigrationStatusEnum | undefined;
    });
    vi.spyOn(redisCacheAdapter, 'evalScript').mockResolvedValue(1);
    const registration = registerNodeInstrumentation();
    try {
      await registration;
      await expect(
        getMigrationStateCollection().findOne({ _id: '20261209_cleanup_mongo_indexes' })
      ).resolves.toMatchObject({ status: SystemMigrationStatusEnum.succeeded });
      expect(mocks.loadModels).toHaveBeenCalledTimes(1);
      expect(mocks.reloadModels).toHaveBeenCalledTimes(1);
      expect(mocks.loadModels.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.workers.mock.invocationCallOrder[0]
      );
      expect(mocks.reloadModels.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.postHealth.mock.invocationCallOrder[0]
      );

      const initializedDocs = await getSystemInstanceConfigCollection()
        .find({}, { projection: { domain: 1 } })
        .toArray();
      expect(initializedDocs.map((doc) => doc.domain).sort()).toEqual(
        [...SYSTEM_INSTANCE_CONFIG_DOMAINS].sort()
      );

      for (const consumer of [mocks.configPolling, mocks.workers, mocks.cron, mocks.tracks]) {
        expect(consumer).toHaveBeenCalledTimes(1);
      }

      await global.systemMigrationRunner!.tick();
      expect(initialInteractiveMigrationStatus).toBe(SystemMigrationStatusEnum.waiting);
      expect(
        (
          await getMigrationStateCollection().findOne({
            _id: '20261210_migrate_chat_interactive_checkpoints'
          })
        )?.status
      ).toBe(SystemMigrationStatusEnum.waiting);
      expect(await getMigrationStateCollection().findOne({ _id: legacyMigrationId })).toEqual(
        legacyState
      );
      expect(await getMigrationStateCollection().findOne({ _id: retiredMigrationId })).toEqual(
        retiredState
      );
      expect(mocks.postHealth).toHaveBeenCalledTimes(1);
      expect(mocks.exit).not.toHaveBeenCalled();
    } finally {
      global.systemMigrationRunner?.stop();
      await registration.catch(() => undefined);
    }
  });

  it('uses a single Mongo pool when log URI is unset and loads persisted instance config on startup', async () => {
    vi.clearAllMocks();
    mocks.loadModels.mockReset();
    mocks.reloadModels.mockReset();
    const previousSnapshot = global.systemInstanceConfig;
    mocks.postHealth.mockResolvedValue({ auth: true, data: 'success' });
    setTestLicenseActive(true);
    vi.spyOn(FastGPTPluginClient.prototype, 'getPluginServiceFeatures').mockResolvedValue({
      remoteDebug: false
    } as any);
    vi.spyOn(redisCacheAdapter, 'evalScript').mockResolvedValue(1);
    mocks.getInitConfig.mockImplementation(async (options) => mocks.actualGetInitConfig!(options));

    await getSystemInstanceConfigCollection().insertOne({
      domain: 'subservice',
      schemaVersion: 1,
      revision: 6,
      overrides: {
        plugin: { remoteDebug: true },
        agentSandbox: {
          enabled: true,
          opensandbox: { baseUrl: 'https://sandbox.example.test' },
          proxy: {
            wsUrl: 'wss://proxy.example.test',
            previewUrl: 'https://preview.example.test',
            secret: 'synthetic-proxy-secret-32-characters'
          }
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
      expect(mocks.loadModels).toHaveBeenCalledTimes(1);
      expect(mocks.reloadModels).toHaveBeenCalledTimes(1);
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
          applied: ['20261230_0001_baseline_main', '20261230_0002_baseline_log'],
          reapplied: [],
          skippedApplied: [],
          skippedUnknownFutureIds: []
        }
      ]
    });
    vi.spyOn(redisCacheAdapter, 'evalScript').mockResolvedValue(1);
    // 该启动编排单测使用不可达的占位 OCEANBASE_DB_URI，systemInstanceConfig 接入 OB 仓储后需隔离默认配置初始化的真实建连查询。
    const ensureDefaultSpy = vi
      .spyOn(systemInstanceConfigDefaultConfig, 'ensureDefaultInstanceConfigInitialized')
      .mockResolvedValueOnce([]);

    vi.stubEnv('OCEANBASE_DB_URI', 'mysql://root@127.0.0.1:2881/fastgpt');
    vi.stubEnv('MONGODB_URI', process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fastgpt');
    const catalogId = createEntityId();
    const { db: mockObDb, queries: mockObQueries } = createMockOceanBaseKysely((compiled) => {
      const querySql = compiled.sql.toLowerCase();
      if (querySql.includes('from `ai_default_models`')) {
        return {
          rows: [
            {
              _id: catalogId,
              scope: ModelScopeEnum.system,
              team_id: null,
              default_model_ids: '{}',
              default_model_ids_json_type: 'OBJECT',
              catalog_revision: 4
            }
          ]
        };
      }
      if (querySql.includes('from `ai_models`')) {
        return { rows: [] };
      }
      return {
        rows: [],
        numAffectedRows: 1n,
        numUpdatedRows: 1n,
        numChangedRows: 1n,
        numDeletedRows: 1n
      };
    });
    const txOptions: Array<Record<string, unknown>> = [];
    const actualConfigure = dalRuntime.configureDalRuntime;
    vi.spyOn(dalRuntime, 'configureDalRuntime').mockImplementationOnce((opts) =>
      actualConfigure({
        ...opts,
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => mockObDb,
        transactionRunner: async ({ execute, datasource, timeoutMs, ...rest }) => {
          txOptions.push({ datasource, timeoutMs, ...rest });
          return execute(mockObDb);
        }
      })
    );
    const startMigrationRunnerSpy = vi
      .spyOn(systemMigrationRunnerModule, 'startSystemMigrationRunner')
      .mockResolvedValueOnce({
        runnerId: 'test-runner',
        hasBlockingMigrations: false,
        tick: vi.fn().mockResolvedValue(undefined),
        wake: vi.fn().mockResolvedValue(undefined),
        start: vi.fn().mockResolvedValue(undefined),
        waitForBlockingMigrations: vi.fn().mockResolvedValue(undefined),
        startBackgroundMigrations: vi.fn(),
        stop: vi.fn()
      });

    const previousModelHandle = getCachedSystemModelHandle();
    mocks.useRealModelLoaders = true;
    publishSystemModelHandle(undefined);
    await closeDbRuntime();
    try {
      await registerNodeInstrumentation();
      expect(mocks.exit).not.toHaveBeenCalled();
      expect(mocks.runCoreOceanBaseDdlMigrations).toHaveBeenCalledTimes(1);
      expect(startMigrationRunnerSpy).toHaveBeenCalledTimes(1);
      expect(ensureDefaultSpy).toHaveBeenCalledTimes(1);
      expect(mocks.runCoreOceanBaseDdlMigrations.mock.invocationCallOrder[0]).toBeLessThan(
        ensureDefaultSpy.mock.invocationCallOrder[0]
      );
      expect(mocks.runCoreOceanBaseDdlMigrations.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.getInitConfig.mock.invocationCallOrder[0]
      );
      expect(mocks.runCoreOceanBaseDdlMigrations.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.initSystemUser.mock.invocationCallOrder[0]
      );
      expect(mocks.runCoreOceanBaseDdlMigrations.mock.invocationCallOrder[0]).toBeLessThan(
        startMigrationRunnerSpy.mock.invocationCallOrder[0]
      );
      // 使用真实 loadSystemModels / loadInstalledModels 启动路径，验证 mixed-mode snapshot/majority 事务与模型目录读取顺序
      expect(mocks.loadModels).not.toHaveBeenCalled();
      expect(mocks.reloadModels).not.toHaveBeenCalled();
      expect(getCachedSystemModelHandle()?.revision).toBe(4);
      expect(txOptions[0]).toMatchObject({
        readConsistency: 'snapshot',
        writeDurability: 'majority'
      });
      expect(mockObQueries.some((query) => query.sql.includes('from `ai_default_models`'))).toBe(
        true
      );
      expect(
        mockObQueries.some((query) => /from `ai_models`.*order by `_id` desc/i.test(query.sql))
      ).toBe(true);
    } finally {
      mocks.useRealModelLoaders = false;
      publishSystemModelHandle(previousModelHandle);
      startMigrationRunnerSpy.mockRestore();
      ensureDefaultSpy.mockRestore();
      global.systemMigrationRunner?.stop();
      vi.unstubAllEnvs();
      await closeDbRuntime();
      actualConfigure({ dialect: 'mongo' });
    }
  });

  it('executes real snapshot config read during OceanBase startup and publishes persisted overrides', async () => {
    vi.clearAllMocks();
    const previousSnapshot = global.systemInstanceConfig;
    mocks.postHealth.mockResolvedValue({ auth: true, data: 'success' });
    setTestLicenseActive(true);
    vi.spyOn(FastGPTPluginClient.prototype, 'getPluginServiceFeatures').mockResolvedValue({
      remoteDebug: false
    } as Awaited<ReturnType<FastGPTPluginClient['getPluginServiceFeatures']>>);
    vi.spyOn(redisCacheAdapter, 'evalScript').mockResolvedValue(1);
    mocks.getInitConfig.mockImplementation(async (options) => mocks.actualGetInitConfig!(options));
    mocks.initSystemUser.mockResolvedValue(undefined);
    mocks.loadModels.mockResolvedValue(undefined);
    mocks.reloadModels.mockResolvedValue(undefined);
    mocks.runCoreOceanBaseDdlMigrations.mockResolvedValue({
      scope: 'core',
      logMode: 'shared',
      datasources: [
        {
          datasource: 'main',
          applied: ['20261230_0001_baseline_main', '20261230_0002_baseline_log'],
          reapplied: [],
          skippedApplied: [],
          skippedUnknownFutureIds: []
        }
      ]
    });
    const ensureDefaultSpy = vi
      .spyOn(systemInstanceConfigDefaultConfig, 'ensureDefaultInstanceConfigInitialized')
      .mockResolvedValue([]);
    const siteRow = {
      _id: '0123456789abcdef01234567',
      legacy_id: null,
      domain: 'site',
      schema_version: 1,
      revision: 2,
      overrides: { name: 'OceanBase Startup Site' },
      overrides_json_type: 'OBJECT',
      explicit_default_paths: [],
      explicit_default_paths_json_type: 'ARRAY',
      updated_by: null,
      updated_by_json_type: null,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z')
    };
    const mockOb = createMockOceanBaseKysely(async (compiled) => {
      if (compiled.sql.toLowerCase().includes('`system_instance_configs`')) {
        return { rows: [siteRow] };
      }
      return { rows: [] };
    });
    const obTxSpy = vi.fn<(params: Parameters<DbTransactionRunner>[0]) => void>();
    const obTxRunner: DbTransactionRunner = async (params) => {
      obTxSpy(params);
      return params.execute(mockOb.db);
    };

    vi.stubEnv('OCEANBASE_DB_URI', 'mysql://root@127.0.0.1:2881/fastgpt');
    vi.stubEnv('MONGODB_URI', process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fastgpt');
    const actualConfigure = dalRuntime.configureDalRuntime;
    vi.spyOn(dalRuntime, 'configureDalRuntime').mockImplementationOnce((opts) =>
      actualConfigure({
        ...opts,
        dialect: 'oceanbase',
        oceanBaseExecutorResolver: () => mockOb.db,
        transactionRunner: obTxRunner
      })
    );

    await closeDbRuntime();
    try {
      await registerNodeInstrumentation();
      expect(mocks.exit).not.toHaveBeenCalled();
      expect(mocks.runCoreOceanBaseDdlMigrations).toHaveBeenCalledTimes(1);
      expect(ensureDefaultSpy).toHaveBeenCalledTimes(1);
      const snapshotTransactions = obTxSpy.mock.calls.filter(
        ([options]) => (options as { readConsistency?: unknown }).readConsistency === 'snapshot'
      );
      expect(snapshotTransactions.length).toBeGreaterThanOrEqual(1);
      expect(
        snapshotTransactions.every(
          ([options]) =>
            (options as { timeoutScope?: unknown; writeDurability?: unknown }).timeoutScope !==
            'commit'
        )
      ).toBe(true);
      expect(
        mockOb.queries.some((query) =>
          query.sql.toLowerCase().includes('`system_instance_configs`')
        )
      ).toBe(true);
      expect(getSystemInstanceConfig().site.name).toBe('OceanBase Startup Site');
    } finally {
      global.systemInstanceConfig = previousSnapshot;
      ensureDefaultSpy.mockRestore();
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
