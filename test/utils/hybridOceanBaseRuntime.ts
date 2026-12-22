import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import {
  closeDbRuntime,
  configureDbRuntime,
  getConfiguredDbRuntime
} from '@fastgpt/dal/db/runtime';
import {
  createMockOceanBaseKysely,
  createOceanBaseTestHarness,
  type OceanBaseTestHarness
} from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo } from '@fastgpt/service/common/mongo';

export type MockOceanBaseResponder = Parameters<typeof createMockOceanBaseKysely>[0];
export type HybridOceanBaseContext = {
  isRealOceanBase: boolean;
  mockQueries: Array<{ sql: string; parameters: readonly unknown[] }>;
};

export const defaultHybridMockOceanBaseResponder: MockOceanBaseResponder = (query) => {
  const sqlLower = query.sql.trimStart().toLowerCase();
  if (
    sqlLower.startsWith('select') &&
    /\bcount\s*\(\s*\*\s*\)\s+as\s+[`"]?cnt[`"]?/i.test(query.sql)
  ) {
    return { rows: [{ cnt: '0' }] };
  }
  return sqlLower.startsWith('select') ? { rows: [] } : { rows: [], numAffectedRows: BigInt(1) };
};

/**
 * 共享混合模式（OceanBase 主库 + 伴生 Mongo）测试夹具：
 * - 设置 `FASTGPT_TEST_OCEANBASE_URI` 时启动真实隔离 SeekDB/OceanBase harness；
 * - 未设置时回退到可控 `createMockOceanBaseKysely`，并在 `finally` 恢复 Mongo 运行时。
 */
export const createHybridOceanBaseRuntime = ({
  tables,
  ddls
}: {
  tables: readonly string[];
  ddls: readonly string[];
}) => {
  let sharedObHarness: OceanBaseTestHarness | undefined;
  let sharedObUrl: string | undefined;

  const restoreMongoRuntime = async () => {
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  };

  const setup = async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) return;
    sharedObHarness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [...tables],
      ddls: [...ddls]
    });
    const row = await sharedObHarness.db
      .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
      .executeTakeFirstOrThrow();
    const parsedUrl = new URL(obUri);
    parsedUrl.pathname = `/${row.db}`;
    sharedObUrl = parsedUrl.toString();
    await restoreMongoRuntime();
  };

  const ensureMongoRuntime = async () => {
    if (getConfiguredDbRuntime()?.dialect !== 'mongo') {
      await restoreMongoRuntime();
    }
  };

  const teardown = async () => {
    await closeDbRuntime();
    await sharedObHarness?.close();
    sharedObHarness = undefined;
    sharedObUrl = undefined;
    configureDalRuntime({ dialect: 'mongo' });
  };

  const withHybridRuntime = async (
    fn: (ctx: HybridOceanBaseContext) => Promise<void>,
    mockResponder: MockOceanBaseResponder = defaultHybridMockOceanBaseResponder
  ) => {
    await closeDbRuntime();
    const mockQueries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    try {
      if (sharedObUrl) {
        configureDalRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: sharedObUrl,
          requireLegacyMongo: true
        });
      } else {
        const fallbackMongoMainUrl = (process.env.MONGODB_URI ?? '').trim();
        if (fallbackMongoMainUrl.length === 0) {
          throw new DbConfigurationError('MONGODB_URI is required for hybrid test fallbackMongo');
        }
        const mockOb = createMockOceanBaseKysely((query) => {
          mockQueries.push({ sql: query.sql, parameters: query.parameters });
          return mockResponder(query);
        });
        const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
        configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_hybrid_boundary',
          oceanBaseExecutorResolver: () => mockOb.db,
          transactionRunner: async ({ execute }) => execute(mockOb.db),
          fallbackMongo: {
            mainWriteUrl: fallbackMongoMainUrl,
            ...mongoDeps
          }
        });
      }
      await fn({
        isRealOceanBase: sharedObUrl !== undefined,
        mockQueries
      });
    } finally {
      await restoreMongoRuntime();
    }
  };

  return {
    setup,
    ensureMongoRuntime,
    teardown,
    restoreMongoRuntime,
    withHybridRuntime,
    getHarness: () => sharedObHarness,
    isRealOceanBase: () => sharedObUrl !== undefined
  };
};
