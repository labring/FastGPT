import { Schema } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineRepoToken } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbError,
  DbTransactionConflictError,
  DbTransactionOutcomeUnknownError,
  isDbTransactionOutcomeUnknownError,
  isDbTransientConflictError
} from '@fastgpt/dal/db/errors';
import { createMongoTransactionRunner } from '@fastgpt/dal/db/mongo/base';
import { defineMongoCollection } from '@fastgpt/dal/db/mongo/collection';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMongoTestHarness } from '@fastgpt/dal/db/testing';
import {
  createManagedDbSession,
  onDbSessionDispose,
  runInTransaction,
  unwrapNativeDbSession
} from '@fastgpt/dal/db/transaction';

describe('@fastgpt/dal/db transaction & afterCommit', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('keeps native transaction handle hidden from business DbSession and detects dialect mismatch', () => {
    const rawHandle = { secretConnection: true };
    const { session } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: rawHandle
    });

    expect(Object.keys(session).sort()).toEqual(['afterCommit', 'datasource', 'dialect', 'id']);
    expect(unwrapNativeDbSession(session, { dialect: 'mongo' })).toBe(rawHandle);
    expect(() => unwrapNativeDbSession(session, { dialect: 'oceanbase' })).toThrow(
      DbConfigurationError
    );
  });

  it('retries transient conflicts, discards aborted afterCommit callbacks, and runs committed hooks in FIFO order', async () => {
    const events: string[] = [];
    let attempt = 0;

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      transactionRunner: async ({ execute }) => {
        attempt += 1;
        const result = await execute({ txAttempt: attempt });
        events.push(`db-committed-${attempt}`);
        return result;
      }
    });

    const output = await runInTransaction(async (tx) => {
      tx.afterCommit(() => {
        events.push(`afterCommit-a-attempt-${attempt}`);
      });
      tx.afterCommit(() => {
        events.push(`afterCommit-b-attempt-${attempt}`);
      });

      if (attempt === 1) {
        throw new DbTransactionConflictError(new Error('optimistic lock failed'));
      }
      return 'ok';
    });

    expect(output).toBe('ok');
    expect(attempt).toBe(2);
    expect(events).toEqual([
      'db-committed-2',
      'afterCommit-a-attempt-2',
      'afterCommit-b-attempt-2'
    ]);
  });

  it('routes log transaction to main pool in shared mode and log pool in separate mode while preserving logical datasource isolation', async () => {
    const seenRunnerDatasources: string[] = [];
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      transactionRunner: async ({ datasource, execute }) => {
        seenRunnerDatasources.push(datasource);
        return execute({ txPool: datasource });
      }
    });

    const result = await runInTransaction(
      async (tx) => {
        expect(tx.datasource).toBe('log');
        expect(unwrapNativeDbSession(tx, { dialect: 'oceanbase', datasource: 'log' })).toEqual({
          txPool: 'main'
        });
        expect(() =>
          unwrapNativeDbSession(tx, { dialect: 'oceanbase', datasource: 'main' })
        ).toThrow(DbConfigurationError);
        return 'shared-ok';
      },
      { datasource: 'log' }
    );

    expect(result).toBe('shared-ok');
    expect(seenRunnerDatasources).toEqual(['main']);

    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      logWriteUrl: 'mysql://root@127.0.0.1:2881/log',
      transactionRunner: async ({ datasource, execute }) => {
        seenRunnerDatasources.push(datasource);
        return execute({ txPool: datasource });
      }
    });

    const separateResult = await runInTransaction(
      async (tx) => {
        expect(tx.datasource).toBe('log');
        expect(unwrapNativeDbSession(tx, { dialect: 'oceanbase', datasource: 'log' })).toEqual({
          txPool: 'log'
        });
        return 'separate-ok';
      },
      { datasource: 'log' }
    );
    expect(separateResult).toBe('separate-ok');
    expect(seenRunnerDatasources).toEqual(['main', 'log']);
  });

  it('NEVER retries OceanBase 4012 / 6225 or Mongo UnknownTransactionCommitResult and surfaces DbTransactionOutcomeUnknownError with cause', async () => {
    const outcomeUnknownCases: Array<{ label: string; error: unknown }> = [
      {
        label: 'OceanBase errno 4012',
        error: Object.assign(new Error('Timeout'), { errno: 4012 })
      },
      {
        label: 'OceanBase errno 6225',
        error: Object.assign(new Error('OB_TRANS_UNKNOWN'), { errno: 6225 })
      },
      {
        label: 'OceanBase sqlMessage unknown commit state',
        error: { sqlMessage: 'Transaction result is unknown' }
      },
      {
        label: 'Mongo UnknownTransactionCommitResult + TransientTransactionError',
        error: {
          hasErrorLabel: (label: string) =>
            label === 'TransientTransactionError' || label === 'UnknownTransactionCommitResult'
        }
      },
      {
        label: 'Explicit DbTransactionOutcomeUnknownError',
        error: new DbTransactionOutcomeUnknownError(new Error('already wrapped'))
      }
    ];

    for (const testCase of outcomeUnknownCases) {
      await closeDbRuntime();
      let attempts = 0;
      const afterCommitSpy = vi.fn();

      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        transactionRunner: async ({ execute }) => {
          attempts += 1;
          await execute({ attempt: attempts });
          throw testCase.error;
        }
      });

      expect(isDbTransactionOutcomeUnknownError(testCase.error)).toBe(true);
      expect(isDbTransientConflictError(testCase.error)).toBe(false);

      let caught: unknown;
      try {
        await runInTransaction(async (tx) => {
          tx.afterCommit(afterCommitSpy);
          return 'should-not-succeed';
        });
      } catch (err) {
        caught = err;
      }

      expect(attempts, testCase.label).toBe(1);
      expect(afterCommitSpy, testCase.label).not.toHaveBeenCalled();
      expect(caught, testCase.label).toBeInstanceOf(DbTransactionOutcomeUnknownError);
      const outcomeErr = caught as DbTransactionOutcomeUnknownError;
      if (testCase.error instanceof DbTransactionOutcomeUnknownError) {
        expect(outcomeErr).toBe(testCase.error);
      } else {
        expect(outcomeErr.cause).toBe(testCase.error);
      }
    }
  });

  it('retries OceanBase transient conflicts, while Mongo outer loop only retries explicit DbTransactionConflictError to avoid amplifying driver withTransaction retries', async () => {
    const obRetryableErrors: Array<{ label: string; error: unknown }> = [
      { label: 'OceanBase 6002', error: { errno: 6002 } },
      { label: 'OceanBase 6004', error: { code: '6004' } },
      { label: 'OceanBase 6210', error: { errno: 6210 } },
      { label: 'OceanBase 6223', error: { errno: 6223 } },
      { label: 'OceanBase 1213 deadlock', error: { errno: 1213, code: 'ER_LOCK_DEADLOCK' } },
      { label: 'OceanBase 1205 lock timeout', error: { errno: 1205 } }
    ];

    for (const testCase of obRetryableErrors) {
      await closeDbRuntime();
      let attempts = 0;

      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        transactionRunner: async ({ execute }) => {
          attempts += 1;
          return execute({ attempt: attempts });
        }
      });

      const result = await runInTransaction(async () => {
        if (attempts === 1) {
          throw testCase.error;
        }
        return `recovered:${testCase.label}`;
      });

      expect(attempts, testCase.label).toBe(2);
      expect(result).toBe(`recovered:${testCase.label}`);
    }

    // Mongo 模式下，驱动原生 withTransaction 已处理 TransientTransactionError；外层不应重复叠加重试
    await closeDbRuntime();
    let driverExhaustedAttempts = 0;
    configureDbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://localhost:27017/fastgpt',
      transactionRunner: async ({ execute }) => {
        driverExhaustedAttempts += 1;
        return execute({ attempt: driverExhaustedAttempts });
      }
    });

    await expect(
      runInTransaction(async () => {
        throw Object.assign(new Error('WriteConflict'), {
          code: 112,
          errorLabels: ['TransientTransactionError']
        });
      })
    ).rejects.toThrow('WriteConflict');
    expect(driverExhaustedAttempts).toBe(1);

    // 但业务显式抛出的 DbTransactionConflictError（如 ACL 冲突）在 Mongo 下仍需外层重试
    let appConflictAttempts = 0;
    const recovered = await runInTransaction(async () => {
      appConflictAttempts += 1;
      if (appConflictAttempts === 1) {
        throw new DbTransactionConflictError(new Error('acl version conflict'));
      }
      return 'mongo-acl-recovered';
    });
    expect(appConflictAttempts).toBe(2);
    expect(recovered).toBe('mongo-acl-recovered');
  });

  it('enforces DbSession lifecycle state machine, dispose hooks, and repos dialect auto-derivation', async () => {
    // 1. DbSession 状态机：退出后禁止再注册 afterCommit，dispose 触发清理回调，公开键集保持稳定
    const managed = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: { id: 'tx-1' }
    });
    expect(Object.keys(managed.session).sort()).toEqual([
      'afterCommit',
      'datasource',
      'dialect',
      'id'
    ]);
    const disposedSpy = vi.fn();
    onDbSessionDispose(managed.session, disposedSpy);
    managed.dispose('aborted');
    expect(disposedSpy).toHaveBeenCalledTimes(1);
    // 幂等二次 dispose 不重复触发回调
    managed.dispose('aborted');
    expect(disposedSpy).toHaveBeenCalledTimes(1);
    expect(() => managed.session.afterCommit(() => undefined)).toThrow(DbConfigurationError);

    // 2. runInTransaction({ repos }) 自动推导方言，混合方言仓储直接 fail-closed，非法 maxConflictRetries fail-closed
    const mongoRunner = vi.fn(async ({ execute }) => execute({ id: 'm-tx' }));
    const obRunner = vi.fn(async ({ execute }) => execute({ id: 'ob-tx' }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      transactionRunner: obRunner,
      fallbackMongo: {
        mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt',
        transactionRunner: mongoRunner
      }
    });

    const mongoRepoToken = defineRepoToken('TestMongoOnlyRepo', {
      mongo: () => ({})
    });
    const dualRepoToken = defineRepoToken('TestDualEngineRepo', {
      mongo: () => ({}),
      oceanbase: () => ({})
    });

    const mongoRes = await runInTransaction(async (tx) => tx.dialect, { repos: [mongoRepoToken] });
    expect(mongoRes).toBe('mongo');
    expect(mongoRunner).toHaveBeenCalledTimes(1);
    expect(obRunner).not.toHaveBeenCalled();

    const obRes = await runInTransaction(async (tx) => tx.dialect, { repos: [dualRepoToken] });
    expect(obRes).toBe('oceanbase');
    expect(obRunner).toHaveBeenCalledTimes(1);

    await expect(
      runInTransaction(async () => 'mixed', { repos: [mongoRepoToken, dualRepoToken] })
    ).rejects.toThrow(DbConfigurationError);

    await expect(
      runInTransaction(async () => 'mismatch', { dialect: 'oceanbase', repos: [mongoRepoToken] })
    ).rejects.toThrow(DbConfigurationError);

    await expect(
      runInTransaction(async () => 'bad-retries', { maxConflictRetries: -1 })
    ).rejects.toThrow(DbConfigurationError);
  });

  it('enforces Mongo transaction timeoutMs across pre-commit operations and aborts slow writes on a real replica set', async () => {
    const txTimeoutCollection = defineMongoCollection<{ key: string }>({
      name: 'tx_timeout_budget_items',
      datasource: 'main',
      schema: new Schema({ key: { type: String, required: true } }, { versionKey: false }),
      indexes: []
    });
    const harness = await createMongoTestHarness({ collections: [txTimeoutCollection] });
    try {
      const model = harness.getModel(txTimeoutCollection);
      const startedAt = Date.now();

      await expect(
        runInTransaction(
          async (tx) => {
            const session = unwrapNativeDbSession(tx, { dialect: 'mongo' }) as NonNullable<
              Parameters<typeof model.create>[1]
            >['session'];
            await new Promise((resolve) => setTimeout(resolve, 260));
            await model.create([{ key: 'slow-before-commit' }], { session });
          },
          { timeoutMs: 150 }
        )
      ).rejects.toMatchObject({
        code: 'DB_OPERATION_FAILED',
        message: expect.stringContaining('timed out after 150ms')
      });

      expect(Date.now() - startedAt).toBeLessThan(3000);
      expect(await model.countDocuments({ key: 'slow-before-commit' })).toBe(0);
    } finally {
      await harness.close();
    }
  });

  it('supports multi-batch getMore cursors (>101 docs) inside real MongoDB runInTransaction without CSOT maxTimeMS rejection', async () => {
    const col = defineMongoCollection({
      name: 'tx_cursor_getmore_test',
      modelName: 'tx_cursor_getmore_test_model',
      schema: new Schema({ key: String, seq: Number }, { versionKey: false })
    });
    const harness = await createMongoTestHarness({ collections: [col] });
    try {
      const model = harness.client.model(col.modelName, col.schema, col.name);
      await model.insertMany(
        Array.from({ length: 250 }, (_, idx) => ({ key: `item-${idx}`, seq: idx }))
      );

      // 默认初始批大小为 101，250 条文档必然触发 FindCursor.getMore；验证事务内读写与提交完整生效
      const countInTx = await runInTransaction(
        async (tx) => {
          const session = unwrapNativeDbSession(tx, { dialect: 'mongo' }) as NonNullable<
            Parameters<typeof model.create>[1]
          >['session'];
          const rows = await model
            .find({}, { _id: 1, key: 1 }, { session })
            .sort({ _id: 1 })
            .lean();
          await model.create([{ key: 'after-getmore', seq: rows.length }], { session });
          return rows.length;
        },
        { timeoutMs: 10_000 }
      );

      expect(countInTx).toBe(250);
      expect(await model.countDocuments({ key: 'after-getmore' })).toBe(1);
    } finally {
      await harness.close();
    }
  });

  it('stops TransientTransactionError retries once timeoutMs budget is exhausted and normalizes commit-phase timeout to DbTransactionOutcomeUnknownError without replaying', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      // 1. 驱动 TransientTransactionError 重试超过 timeoutMs 后在下一轮尝试前立即中止，不空转 120s
      let retryAttempts = 0;
      const retrySession = await harness.client.startSession();
      vi.spyOn(retrySession, 'withTransaction').mockImplementation(
        async (fn, opts?: { maxCommitTimeMS?: number }) => {
          expect(opts).toEqual({ maxCommitTimeMS: 40 });
          while (true) {
            try {
              return await fn(retrySession);
            } catch (error) {
              if (error instanceof DbError) {
                throw error;
              }
              // 模拟驱动对 TransientTransactionError 的重跑循环
              continue;
            }
          }
        }
      );

      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt_test',
        transactionRunner: createMongoTransactionRunner({
          getMainClient: () => ({
            startSession: async () => retrySession
          })
        })
      });

      await expect(
        runInTransaction(
          async () => {
            retryAttempts += 1;
            await new Promise((resolve) => setTimeout(resolve, 60));
            throw Object.assign(new Error('transient conflict'), {
              errorLabels: ['TransientTransactionError']
            });
          },
          { timeoutMs: 40 }
        )
      ).rejects.toMatchObject({
        code: 'DB_OPERATION_FAILED',
        message: expect.stringContaining('before attempt')
      });
      expect(retryAttempts).toBe(1);

      // 2. commitTransaction 阶段超时（含 MaxTimeMSExpired code 50 与 MongoOperationTimeoutError）
      //    均归一化为 DbTransactionOutcomeUnknownError 且禁止外层重放
      let attempts = 0;
      const realSession = await harness.client.startSession();
      const endSessionSpy = vi.spyOn(realSession, 'endSession');
      vi.spyOn(realSession, 'withTransaction').mockImplementation(
        async (fn, opts?: { maxCommitTimeMS?: number }) => {
          expect(opts).toEqual({ maxCommitTimeMS: 10_000 });
          await fn(realSession);
          const commitTimeout = Object.assign(new Error('MaxTimeMSExpired during commit'), {
            code: 50,
            codeName: 'MaxTimeMSExpired'
          });
          throw commitTimeout;
        }
      );
      const runner = createMongoTransactionRunner({
        getMainClient: () => ({
          startSession: async () => realSession
        })
      });

      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt_test',
        transactionRunner: runner
      });

      await expect(
        runInTransaction(
          async () => {
            attempts += 1;
            return 'ok';
          },
          { timeoutMs: 10_000 }
        )
      ).rejects.toThrow(DbTransactionOutcomeUnknownError);

      expect(attempts).toBe(1);
      expect(endSessionSpy).toHaveBeenCalledTimes(1);
    } finally {
      await harness.close();
    }
  });
});
