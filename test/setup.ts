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
  disableTestMongoIndexReadiness,
  enableTestMongoIndexReadiness,
  hasTestMongoEverDirtied
} from '@fastgpt/dal/testing/mongoIndexReadiness';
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

beforeAll(async () => {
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
});

afterAll(async () => {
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

    try {
      await clearTestMongoDirtyCollections(getUniqueMongoClients());
    } catch (error) {
      // Ignore errors during cleanup
      console.warn('Error during test cleanup:', error);
    }
  });
});
