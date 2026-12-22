import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import {
  closeDbRuntime,
  configureDbRuntime,
  getConfiguredDbRuntime
} from '@fastgpt/dal/db/runtime';
import type { DbTransactionRunner } from '@fastgpt/dal/db/types';
import {
  createMockOceanBaseKysely,
  createOceanBaseTestHarness,
  type OceanBaseTestHarness
} from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { spyOnRunInTransaction, type RecordedTransactionCall } from '@test/utils/dalTransactionSpy';
import { vi } from 'vitest';

export type HybridOceanBaseMongoRuntimeOptions = {
  /** 自定义 mock OceanBase Kysely 查询处理器；默认返回空行集。 */
  onQuery?: Parameters<typeof createMockOceanBaseKysely>[0];
};

/**
 * 在既有 MongoDB 测试连接上临时切换为 OceanBase 主库 + 伴生 Mongo 的混合运行时。
 * 用于验证混合事务在进入回调前 fail-closed（不消费预置验证材料、不开启会话、不执行写入），
 * 结束后仅恢复本夹具创建的 spy 并将运行时重置回 Mongo。
 */
export const withHybridOceanBaseMongoRuntime = async <T>(
  fn: (context: {
    mockOb: ReturnType<typeof createMockOceanBaseKysely>;
    oceanBaseTxSpy: ReturnType<typeof vi.fn>;
    mongoStartSessionSpy: ReturnType<typeof vi.spyOn>;
    txCalls: RecordedTransactionCall[];
    hasCallbackExecuted: (predicate?: (call: RecordedTransactionCall) => boolean) => boolean;
  }) => Promise<T>,
  options?: HybridOceanBaseMongoRuntimeOptions
): Promise<T> => {
  const txSpy = spyOnRunInTransaction();
  const mockOb = createMockOceanBaseKysely(options?.onQuery ?? (() => ({ rows: [] })));
  const oceanBaseTxSpy = vi.fn(async (_params: unknown) => undefined);
  const transactionRunner: DbTransactionRunner = async (params) => {
    await oceanBaseTxSpy(params);
    return params.execute(mockOb.db);
  };
  const mongoStartSessionSpy = vi.spyOn(connectionMongo, 'startSession');

  try {
    await closeDbRuntime();
    const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mockOb.db,
      transactionRunner,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    return await fn({
      mockOb,
      oceanBaseTxSpy,
      mongoStartSessionSpy,
      txCalls: txSpy.calls,
      hasCallbackExecuted: (predicate) =>
        txSpy.calls.some((call) => call.callbackRan && (predicate ? predicate(call) : true))
    });
  } finally {
    txSpy.restore();
    mongoStartSessionSpy.mockRestore();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  }
};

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
