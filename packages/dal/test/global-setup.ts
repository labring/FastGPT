import fs from 'node:fs';
import { resolveTestDbDialectConfig } from '../testing';

/** 按测试环境优先级定位 DAL 专属环境文件。 */
const getEnvFilePath = (): URL | undefined => {
  const packageRoot = new URL('../', import.meta.url);
  const envFiles = ['.env.test.local', '.env.test', '.env.local', '.env'];

  return envFiles
    .map((fileName) => new URL(fileName, packageRoot))
    .find((filePath) => fs.existsSync(filePath));
};

/**
 * 识别纯 Redis 测试定向运行参数，避免在 Redis 专属测试或无 mongod 环境中无谓拉起 MongoMemoryReplSet。
 */
const isRedisOnlyTestRun = (): boolean => {
  const filterArgs = process.argv
    .slice(2)
    .filter((arg) => !arg.startsWith('-') && (arg.includes('test/') || arg.endsWith('.test.ts')));
  if (filterArgs.length === 0) {
    return false;
  }
  return filterArgs.every(
    (arg) =>
      /(?:^|\/)test\/(?:integrations\/)?redis(?:\/|$)/.test(arg) || /(?:^|\/)redis\//.test(arg)
  );
};

const startSharedMongoReplSet = async (maxAttempts = 3) => {
  const { MongoMemoryReplSet } = await import('mongodb-memory-server');
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : String(error);
      if (!/already in use/i.test(msg) || attempt === maxAttempts) {
        throw error;
      }
    }
  }

  throw lastError;
};

let sharedReplSet: { stop: () => Promise<boolean> } | undefined;

/**
 * 在 Vitest worker 启动前加载环境变量；若未显式提供 `FASTGPT_TEST_MONGODB_URI` 且非纯 Redis 测试，
 * 则在整个 `@fastgpt/dal` 测试进程内共享单实例 `MongoMemoryReplSet`（各 worker 通过随机库名隔离），
 * 消除每个契约测试文件各自重复启停 `mongod` 造成的端口争用与耗时膨胀。
 */
export const setup = async () => {
  const envFilePath = getEnvFilePath();
  if (envFilePath) {
    process.loadEnvFile(envFilePath);
  }

  // 非法 FASTGPT_TEST_DB_DIALECT 或缺失必需的 FASTGPT_TEST_OCEANBASE_URI 时 fail-fast 报错。
  resolveTestDbDialectConfig(process.env);

  const externalUri = process.env.FASTGPT_TEST_MONGODB_URI?.trim() ?? '';
  if (
    externalUri.length > 0 ||
    process.env.FASTGPT_TEST_NO_SHARED_MONGO === '1' ||
    isRedisOnlyTestRun()
  ) {
    return;
  }

  const started = await startSharedMongoReplSet();
  sharedReplSet = started;
  process.env.FASTGPT_TEST_MONGODB_URI = started.getUri();
};

export const teardown = async () => {
  if (sharedReplSet !== undefined) {
    const target = sharedReplSet;
    sharedReplSet = undefined;
    await target.stop();
  }
};
