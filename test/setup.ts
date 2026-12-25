import './mocks';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import {
  createMongoRuntimeDeps,
  getSharedMongoConnection,
  getSharedMongoLogConnection
} from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  clearTestMongoDirtyCollections,
  createOceanBaseTestSuite,
  disableTestMongoIndexReadiness,
  enableTestMongoIndexReadiness,
  hasTestMongoEverDirtied,
  type OceanBaseTestSuiteHandle
} from '@fastgpt/dal/testing';
import type { Mongoose } from 'mongoose';
import { afterAll, beforeAll, beforeEach, inject, onTestFinished, vi } from 'vitest';
import setupModels from './setupModels';
import { clearFakeUserCache } from './datas/userCache';
import { connectTestMongo } from './mocks/common/mongo';
import { loadVectorDBEnv } from './utils/env';

vi.stubEnv('NODE_ENV', 'test');

loadVectorDBEnv({ envFileNames: ['.env.test.local'] });

const hasSeparateLogMongoUri = (mongoUri: string) => {
  const trimmedLogUrl = process.env.MONGODB_LOG_URI?.trim() ?? '';
  return trimmedLogUrl.length > 0 && trimmedLogUrl !== mongoUri;
};

const getUniqueMongoClients = (mongoUri = process.env.MONGODB_URI ?? ''): Mongoose[] => {
  const mainClient = getSharedMongoConnection();
  const clients = hasSeparateLogMongoUri(mongoUri)
    ? [mainClient, getSharedMongoLogConnection()]
    : [mainClient];
  return Array.from(new Set(clients.filter(Boolean)));
};

const configureTestMongoDalRuntime = (mongoUri: string) => {
  const effectiveLogWriteUrl = hasSeparateLogMongoUri(mongoUri)
    ? process.env.MONGODB_LOG_URI!.trim()
    : undefined;
  const mongoDeps = createMongoRuntimeDeps({
    getMainClient: () => getSharedMongoConnection(),
    getLogClient: () =>
      effectiveLogWriteUrl !== undefined ? getSharedMongoLogConnection() : undefined
  });

  configureDbRuntime({
    dialect: 'mongo',
    mainWriteUrl: mongoUri,
    logWriteUrl: effectiveLogWriteUrl,
    maxConnections: 10,
    ...mongoDeps
  });
};

let activeOceanBaseSuite: OceanBaseTestSuiteHandle | undefined;

const initSharedTestGlobals = async () => {
  global.agentUserTmbIds = new Set();
  global.systemInstanceConfig = resolveSystemInstanceConfig();
  (
    globalThis as { systemConfigRuntimeState?: { frontendContext: Record<string, unknown> } }
  ).systemConfigRuntimeState = {
    frontendContext: {}
  };

  global.feConfigs = {
    limit: { uploadFileMaxAmount: 1000, uploadFileMaxSize: 1000 },
    isPlus: false
  } as any;
  await setupModels();
};

beforeAll(async () => {
  const dialect = inject('DB_DIALECT') ?? 'mongo';

  if (dialect === 'oceanbase') {
    // 纯 OceanBase 测试模式：清除环境变量中可能存在的开发 Mongo URI，杜绝隐式挂载 fallbackMongo。
    delete process.env.MONGODB_URI;
    delete process.env.MONGODB_LOG_URI;
    const obUri = inject('OCEANBASE_TEST_URI');
    const obLogUri = inject('OCEANBASE_TEST_LOG_URI');
    const dbPrefix = inject('OCEANBASE_TEST_DB_PREFIX');
    const eagerCreateDdls = inject('OCEANBASE_TEST_EAGER_DDL');
    const { coreOceanBaseDdls } = await import('@fastgpt/dal/db/repos/registry');

    activeOceanBaseSuite = await createOceanBaseTestSuite({
      uri: obUri,
      logUri: obLogUri || undefined,
      dbPrefix,
      ddls: coreOceanBaseDdls,
      eagerCreateDdls
    });
    process.env.OCEANBASE_DB_URI = activeOceanBaseSuite.mainWriteUrl;
    if (activeOceanBaseSuite.logWriteUrl !== undefined) {
      process.env.OCEANBASE_LOG_DB_URI = activeOceanBaseSuite.logWriteUrl;
    } else {
      delete process.env.OCEANBASE_LOG_DB_URI;
    }

    await initSharedTestGlobals();
    return;
  }

  const mongoUri = inject('MONGODB_URI');
  // 直接写入进程级测试基线，避免单测在 afterEach 调用 vi.unstubAllEnvs() 时意外清空 MONGODB_URI
  process.env.MONGODB_URI = mongoUri;
  configureTestMongoDalRuntime(mongoUri);

  const uniqueMongoClients = getUniqueMongoClients(mongoUri);
  for (const client of uniqueMongoClients) {
    await connectTestMongo({ db: client, url: mongoUri });
  }
  // 启用共享的测试态索引就绪契约与脏集合追踪：立即同步已加载模型，并为延迟注册模型挂入首次操作屏障。
  await enableTestMongoIndexReadiness(uniqueMongoClients);

  await initSharedTestGlobals();
});

afterAll(async () => {
  if (activeOceanBaseSuite !== undefined) {
    const suite = activeOceanBaseSuite;
    activeOceanBaseSuite = undefined;
    await suite.close();
    return;
  }

  await closeDbRuntime();
  // shared 模式下 connectionLogMongo 与 connectionMongo 指向同一物理实例，按去重后的句柄清理。
  const uniqueMongoClients = getUniqueMongoClients();
  const shouldDropDatabase =
    hasTestMongoEverDirtied(uniqueMongoClients) ||
    uniqueMongoClients.some((client) => Object.keys(client.models).length > 0);
  disableTestMongoIndexReadiness(uniqueMongoClients);
  if (shouldDropDatabase) {
    for (const client of uniqueMongoClients) {
      await client.connection.db?.dropDatabase();
    }
  }
  for (const client of uniqueMongoClients) {
    await client.disconnect();
  }
});

beforeEach(() => {
  global.agentUserTmbIds = global.agentUserTmbIds ?? new Set();

  onTestFinished(async () => {
    clearFakeUserCache();
    if (activeOceanBaseSuite !== undefined) {
      await activeOceanBaseSuite.clearDirtyTables();
      return;
    }
    await clearTestMongoDirtyCollections(getUniqueMongoClients());
  });
});
