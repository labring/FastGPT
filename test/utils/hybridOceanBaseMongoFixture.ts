import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import type { DbTransactionRunner } from '@fastgpt/dal/db/types';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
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
