import { type ClientSession, mongo, Mongoose, Schema } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineRepoToken } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  DbTransactionOutcomeUnknownError,
  DbTransactionTimeoutError,
  isDbTransactionOutcomeUnknownError,
  isDbTransientConflictError
} from '@fastgpt/dal/db/errors';
import { defineMongoCollection } from '@fastgpt/dal/db/mongo/collection';
import { createMongoTransactionRunner, unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMongoTestHarness } from '@fastgpt/dal/testing';
import {
  createManagedDbSession,
  onDbSessionDispose,
  resolveValidatedTransactionRuntime,
  runInTransaction,
  unwrapNativeDbSession,
  withMongoCommitTimeout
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

  it('isolates failing afterCommit callbacks, logs structured metadata, does not retry committed tx, and rejects post-commit registration', async () => {
    const events: string[] = [];
    const errorLogger = vi.fn();
    let attempt = 0;
    let committedSession: Parameters<Parameters<typeof runInTransaction>[0]>[0] | undefined;

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: errorLogger
      },
      transactionRunner: async ({ execute }) => {
        attempt += 1;
        return execute({ txAttempt: attempt });
      }
    });

    const hookError = new Error('cache invalidation failed');
    const output = await runInTransaction(async (tx) => {
      committedSession = tx;
      tx.afterCommit(() => {
        events.push(`hook-a-attempt-${attempt}`);
      });
      tx.afterCommit(async () => {
        events.push(`hook-b-attempt-${attempt}`);
        throw hookError;
      });
      tx.afterCommit(() => {
        events.push(`hook-c-attempt-${attempt}`);
        // 事务已提交且会话已关闭，回调中不得再向原 DbSession 注册新的 afterCommit
        expect(() => tx.afterCommit(() => undefined)).toThrow(DbConfigurationError);
      });

      if (attempt === 1) {
        throw new DbTransactionConflictError(new Error('first round conflict'));
      }
      return 'committed-value';
    });

    expect(output).toBe('committed-value');
    expect(attempt).toBe(2);
    expect(events).toEqual(['hook-a-attempt-2', 'hook-b-attempt-2', 'hook-c-attempt-2']);
    expect(errorLogger).toHaveBeenCalledTimes(1);
    expect(errorLogger).toHaveBeenCalledWith(
      'Database transaction afterCommit callback failed',
      expect.objectContaining({
        sessionId: committedSession?.id,
        dialect: 'oceanbase',
        datasource: 'main',
        error: hookError
      })
    );
    expect(() => committedSession?.afterCommit(() => undefined)).toThrow(DbConfigurationError);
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

  it('retries OceanBase transient conflicts, while Mongo outer loop only retries explicit DbTransactionConflictError to avoid amplifying Mongo retries', async () => {
    const obRetryableErrors: Array<{ label: string; error: unknown }> = [
      { label: 'OceanBase 6002', error: { errno: 6002 } },
      { label: 'OceanBase 6004', error: { code: '6004' } },
      { label: 'OceanBase 6210', error: { errno: 6210 } },
      { label: 'OceanBase 6223', error: { errno: 6223 } },
      { label: 'OceanBase 6235 serialization failure', error: { errno: 6235 } },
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

    // Mongo 事务执行器已处理 TransientTransactionError；外层不应重复叠加重试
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

    await expect(runInTransaction(async () => 'bad-timeout-0', { timeoutMs: 0 })).rejects.toThrow(
      DbConfigurationError
    );
    await expect(
      runInTransaction(async () => 'bad-timeout-neg', { timeoutMs: -5 })
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      runInTransaction(async () => 'bad-timeout-nan', { timeoutMs: Number.NaN })
    ).rejects.toThrow(DbConfigurationError);

    // 确定提交前超时的 DbTransactionTimeoutError 既不可作为瞬态冲突重放，也不误判为提交结果未知
    const preCommitTimeoutWith6002Cause = new DbTransactionTimeoutError({
      timeoutMs: 200,
      cause: { errno: 6002 }
    });
    const preCommitTimeoutWith4012Cause = new DbTransactionTimeoutError({
      timeoutMs: 200,
      cause: { errno: 4012 }
    });
    expect(isDbTransientConflictError(preCommitTimeoutWith6002Cause)).toBe(false);
    expect(isDbTransactionOutcomeUnknownError(preCommitTimeoutWith4012Cause)).toBe(false);

    // OceanBase 已等价支持 snapshot/majority 事务选项并透传至事务执行器；commit-only timeoutScope 仍 fail-closed；
    // 通过 repos 自动路由到 fallbackMongo 的 Mongo-only 仓储仍可正常使用
    obRunner.mockClear();
    mongoRunner.mockClear();
    await expect(
      runInTransaction(async (tx) => tx.dialect, {
        repos: [dualRepoToken],
        readConsistency: 'snapshot'
      })
    ).resolves.toBe('oceanbase');
    expect(obRunner).toHaveBeenLastCalledWith(
      expect.objectContaining({ readConsistency: 'snapshot' })
    );

    await expect(
      runInTransaction(async (tx) => tx.dialect, {
        repos: [dualRepoToken],
        writeDurability: 'majority'
      })
    ).resolves.toBe('oceanbase');
    expect(obRunner).toHaveBeenLastCalledWith(
      expect.objectContaining({ writeDurability: 'majority' })
    );

    await expect(
      runInTransaction(async (tx) => tx.dialect, {
        repos: [dualRepoToken],
        timeoutScope: 'transaction',
        readConsistency: 'snapshot',
        writeDurability: 'majority'
      })
    ).resolves.toBe('oceanbase');
    expect(obRunner).toHaveBeenLastCalledWith(
      expect.objectContaining({
        timeoutScope: 'transaction',
        readConsistency: 'snapshot',
        writeDurability: 'majority'
      })
    );

    const obCallsBeforeCommitScope = obRunner.mock.calls.length;
    await expect(
      runInTransaction(async () => 'ob-commit-scope', {
        repos: [dualRepoToken],
        timeoutScope: 'commit'
      })
    ).rejects.toThrow(DbConfigurationError);
    expect(obRunner).toHaveBeenCalledTimes(obCallsBeforeCommitScope);

    await expect(
      runInTransaction(async (tx) => tx.dialect, {
        repos: [dualRepoToken],
        timeoutScope: 'transaction',
        readConsistency: 'default',
        writeDurability: 'default'
      })
    ).resolves.toBe('oceanbase');

    await expect(
      runInTransaction(async (tx) => tx.dialect, {
        repos: [mongoRepoToken],
        timeoutScope: 'commit',
        readConsistency: 'snapshot',
        writeDurability: 'majority'
      })
    ).resolves.toBe('mongo');
    expect(mongoRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        timeoutScope: 'commit',
        readConsistency: 'snapshot',
        writeDurability: 'majority'
      })
    );

    // 3. resolveValidatedTransactionRuntime 仅做只读解析与兼容性校验，不开启任何空事务。
    obRunner.mockClear();
    mongoRunner.mockClear();
    expect(resolveValidatedTransactionRuntime({ repos: [dualRepoToken] }).dialect).toBe(
      'oceanbase'
    );
    expect(
      resolveValidatedTransactionRuntime({
        repos: [mongoRepoToken],
        timeoutScope: 'commit',
        readConsistency: 'snapshot',
        writeDurability: 'majority'
      }).dialect
    ).toBe('mongo');
    expect(() =>
      resolveValidatedTransactionRuntime({ repos: [mongoRepoToken, dualRepoToken] })
    ).toThrow(/Cannot mix oceanbase-capable and mongo-only/);
    expect(() =>
      resolveValidatedTransactionRuntime({ dialect: 'oceanbase', repos: [mongoRepoToken] })
    ).toThrow(/Explicit transaction dialect "oceanbase" conflicts with derived dialect "mongo"/);
    expect(
      resolveValidatedTransactionRuntime({
        repos: [dualRepoToken],
        readConsistency: 'snapshot',
        writeDurability: 'majority'
      }).dialect
    ).toBe('oceanbase');
    expect(() =>
      resolveValidatedTransactionRuntime({
        repos: [dualRepoToken],
        readConsistency: 'snapshot'
      })
    ).not.toThrow();
    expect(() =>
      resolveValidatedTransactionRuntime({
        repos: [dualRepoToken],
        writeDurability: 'majority'
      })
    ).not.toThrow();
    expect(() =>
      resolveValidatedTransactionRuntime({ repos: [dualRepoToken], timeoutScope: 'commit' })
    ).toThrow(/commit-only timeoutScope/);
    expect(obRunner).not.toHaveBeenCalled();
    expect(mongoRunner).not.toHaveBeenCalled();

    // 4. withMongoCommitTimeout：按 repos 推导并仅在 Mongo 保留 commit-only 预算，OceanBase 省略，混库提前拒绝
    expect(withMongoCommitTimeout([mongoRepoToken])).toEqual({
      repos: [mongoRepoToken],
      timeoutScope: 'commit'
    });
    expect(withMongoCommitTimeout([dualRepoToken])).toEqual({ repos: [dualRepoToken] });
    expect('timeoutScope' in withMongoCommitTimeout([dualRepoToken])).toBe(false);
    expect(withMongoCommitTimeout([])).toEqual({ repos: [] });
    expect(() => withMongoCommitTimeout([mongoRepoToken, dualRepoToken])).toThrow(
      DbConfigurationError
    );
    obRunner.mockClear();
    mongoRunner.mockClear();
    await expect(
      runInTransaction(
        async () => 'ob-commit-scope-derived',
        withMongoCommitTimeout([dualRepoToken])
      )
    ).resolves.toBe('ob-commit-scope-derived');
    expect(obRunner).toHaveBeenCalledTimes(1);
    expect(obRunner.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope');
    await expect(
      runInTransaction(
        async () => 'mongo-commit-scope-derived',
        withMongoCommitTimeout([mongoRepoToken])
      )
    ).resolves.toBe('mongo-commit-scope-derived');
    expect(mongoRunner).toHaveBeenCalledWith(expect.objectContaining({ timeoutScope: 'commit' }));
    // DAL 自身仍拒绝显式传入的非法 OceanBase commit-only 选项
    await expect(
      runInTransaction(async () => 'explicit-ob-commit', {
        repos: [dualRepoToken],
        timeoutScope: 'commit'
      })
    ).rejects.toThrow(DbConfigurationError);

    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt',
      transactionRunner: mongoRunner
    });
    expect(withMongoCommitTimeout([dualRepoToken])).toEqual({
      repos: [dualRepoToken],
      timeoutScope: 'commit'
    });
    expect(withMongoCommitTimeout([])).toEqual({
      repos: [],
      timeoutScope: 'commit'
    });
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
            const session = unwrapMongoSession(tx);
            await new Promise((resolve) => setTimeout(resolve, 260));
            await model.create([{ key: 'slow-before-commit' }], { session });
          },
          { timeoutMs: 150 }
        )
      ).rejects.toMatchObject({ name: 'MongoOperationTimeoutError' });

      expect(Date.now() - startedAt).toBeLessThan(3000);
      expect(await model.countDocuments({ key: 'slow-before-commit' })).toBe(0);
    } finally {
      await harness.close();
    }
  });

  it('aborts a late callback before commit and never flushes its hooks', async () => {
    const col = defineMongoCollection<{ key: string }>({
      name: 'tx_late_callback',
      schema: new Schema({ key: String }, { versionKey: false })
    });
    const harness = await createMongoTestHarness({ collections: [col] });
    const resume = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<void>();
    const hook = vi.fn();
    try {
      const model = harness.getModel(col);
      const transaction = runInTransaction(
        async (tx) => {
          const session = unwrapMongoSession(tx)!;
          session.once('ended', () => ended.resolve());
          tx.afterCommit(hook);
          await model.create([{ key: 'pending' }], { session });
          await resume.promise;
        },
        { timeoutMs: 300 }
      );
      try {
        await expect(transaction).rejects.toMatchObject({ name: 'MongoOperationTimeoutError' });
      } finally {
        resume.resolve();
      }
      await ended.promise;
      expect(await model.countDocuments()).toBe(0);
      expect(hook).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it('retries only the original commit and preserves success when session cleanup fails', async () => {
    const col = defineMongoCollection<{ key: string }>({
      name: 'tx_commit_retry',
      schema: new Schema({ key: String }, { versionKey: false })
    });
    const harness = await createMongoTestHarness({ collections: [col] });
    try {
      const model = harness.getModel(col);
      const hook = vi.fn();
      let executions = 0;
      let commit: ClientSession['commitTransaction'] | undefined;
      const result = await runInTransaction(async (tx) => {
        executions += 1;
        const session = unwrapMongoSession(tx)!;
        tx.afterCommit(hook);
        await model.create([{ key: 'once' }], { session });
        const unknown = new mongo.MongoServerError({
          message: 'Commit acknowledgement unavailable',
          errorLabels: ['UnknownTransactionCommitResult']
        });
        commit = vi.spyOn(session, 'commitTransaction').mockRejectedValueOnce(unknown);
        session.once('ended', () => {
          throw new Error('Session cleanup failed');
        });
        return 'committed';
      });
      expect(result).toBe('committed');
      expect(executions).toBe(1);
      expect(commit).toHaveBeenCalledTimes(2);
      expect(await model.countDocuments({ key: 'once' })).toBe(1);
      expect(hook).toHaveBeenCalledTimes(1);
    } finally {
      await harness.close();
    }
  });

  it('preserves the original commit timeout when session cleanup fails', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    const timeout = new mongo.MongoOperationTimeoutError('Commit timed out');
    const hook = vi.fn();
    try {
      await expect(
        runInTransaction(async (tx) => {
          const session = unwrapMongoSession(tx)!;
          tx.afterCommit(hook);
          vi.spyOn(session, 'commitTransaction').mockRejectedValueOnce(timeout);
          session.once('ended', () => {
            throw new Error('Session cleanup failed');
          });
        })
      ).rejects.toMatchObject({ code: 'DB_TRANSACTION_OUTCOME_UNKNOWN', cause: timeout });
      expect(hook).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it('uses driver retries for commit-only scope and maps commit writeConcern MaxTimeMSExpired to DbTransactionOutcomeUnknownError', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    const seenWithTxOptions: Array<NonNullable<Parameters<ClientSession['withTransaction']>[1]>> =
      [];
    let simulateCommitWriteConcernTimeout = false;

    try {
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: 'mongodb://127.0.0.1:27017/test',
        transactionRunner: createMongoTransactionRunner({
          getMainClient: () => ({
            startSession: async () => {
              const session = await harness.client.startSession();
              session.once('ended', () => {
                throw new Error('Session cleanup failed');
              });
              const origWithTransaction = session.withTransaction.bind(session);
              vi.spyOn(session, 'withTransaction').mockImplementation(async (fn, options) => {
                if (options !== undefined) {
                  seenWithTxOptions.push(options);
                }
                if (simulateCommitWriteConcernTimeout) {
                  await fn(session);
                  throw Object.assign(new Error('commit exceeded maxCommitTimeMS'), {
                    ok: 1,
                    writeConcernError: {
                      code: 50,
                      codeName: 'MaxTimeMSExpired'
                    }
                  });
                }
                return origWithTransaction(fn, options);
              });
              return session;
            }
          })
        })
      });

      await expect(runInTransaction(async () => 'default-scope', { timeoutMs: 250 })).resolves.toBe(
        'default-scope'
      );
      await expect(
        runInTransaction(async () => 'commit-scope', { timeoutMs: 250, timeoutScope: 'commit' })
      ).resolves.toBe('commit-scope');

      expect(seenWithTxOptions).toEqual([{ maxCommitTimeMS: 250, readPreference: 'primary' }]);

      simulateCommitWriteConcernTimeout = true;
      await expect(
        runInTransaction(async () => 'commit-write-concern-timeout', {
          timeoutMs: 250,
          timeoutScope: 'commit'
        })
      ).rejects.toThrow(DbTransactionOutcomeUnknownError);
    } finally {
      await harness.close();
    }
  });

  it('allows pre-commit work past timeoutMs when timeoutScope=commit while aborting default transaction-scoped budgets on a real replica set', async () => {
    const scopeCollection = defineMongoCollection<{ batch: string; seq: number }>({
      name: 'tx_timeout_scope_items',
      datasource: 'main',
      schema: new Schema(
        {
          batch: { type: String, required: true },
          seq: { type: Number, required: true }
        },
        { versionKey: false }
      ),
      indexes: []
    });
    const harness = await createMongoTestHarness({ collections: [scopeCollection] });
    try {
      const model = harness.getModel(scopeCollection);
      const budgetMs = 250;
      const preCommitGapMs = 400;

      // 1. timeoutScope='commit'：仅约束提交阶段（maxCommitTimeMS），事务内间隔超过预算仍可正常提交全部写入
      await runInTransaction(
        async (tx) => {
          const session = unwrapNativeDbSession(tx, { dialect: 'mongo' }) as ClientSession;
          await model.create([{ batch: 'commit-scope', seq: 1 }], { session });
          await new Promise((resolve) => setTimeout(resolve, preCommitGapMs));
          await model.create([{ batch: 'commit-scope', seq: 2 }], { session });
        },
        { timeoutMs: budgetMs, timeoutScope: 'commit' }
      );
      expect(await model.countDocuments({ batch: 'commit-scope' })).toBe(2);

      // 2. 默认 timeoutScope='transaction'：同一预算覆盖全程，超时后抛出 MongoOperationTimeoutError 并全部回滚
      await expect(
        runInTransaction(
          async (tx) => {
            const session = unwrapNativeDbSession(tx, { dialect: 'mongo' }) as ClientSession;
            await model.create([{ batch: 'tx-scope', seq: 1 }], { session });
            await new Promise((resolve) => setTimeout(resolve, preCommitGapMs));
            await model.create([{ batch: 'tx-scope', seq: 2 }], { session });
          },
          { timeoutMs: budgetMs }
        )
      ).rejects.toMatchObject({ name: 'MongoOperationTimeoutError' });
      expect(await model.countDocuments({ batch: 'tx-scope' })).toBe(0);
    } finally {
      await harness.close();
    }
  });

  it('supports multi-batch getMore cursors (>101 docs) inside real MongoDB runInTransaction without maxTimeMS rejection', async () => {
    const col = defineMongoCollection({
      name: 'tx_cursor_getmore_test',
      modelName: 'tx_cursor_getmore_test_model',
      schema: new Schema({ key: String, seq: Number }, { versionKey: false })
    });
    const harness = await createMongoTestHarness({ collections: [col] });
    try {
      const model = harness.client.model(col.modelName ?? col.name, col.schema, col.name);
      await model.insertMany(
        Array.from({ length: 250 }, (_, idx) => ({ key: `item-${idx}`, seq: idx }))
      );

      // 默认初始批大小为 101，250 条文档必然触发 FindCursor.getMore；验证事务内读写与提交完整生效
      const countInTx = await runInTransaction(
        async (tx) => {
          const session = unwrapMongoSession(tx);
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

  it('enforces a shared deadline across slow server writes and repeated UnknownTransactionCommitResult commit retries on real MongoDB', async () => {
    const { Mongoose } = await import('mongoose');
    const externalFailpointUri = process.env.FASTGPT_TEST_FAILPOINT_MONGODB_URI?.trim() ?? '';
    let replSet: { getUri: (dbName?: string) => string; stop: () => Promise<boolean> } | undefined;

    if (externalFailpointUri.length === 0) {
      const { MongoMemoryReplSet } = await import('mongodb-memory-server');
      replSet = await MongoMemoryReplSet.create({
        replSet: { count: 1, storageEngine: 'wiredTiger' },
        instanceOpts: [{ args: ['--setParameter', 'enableTestCommands=1'] }]
      });
    }

    const client = new Mongoose();
    const openedSessionIds: unknown[] = [];
    const dbName = `fg_tx_csot_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    const uri = externalFailpointUri.length > 0 ? externalFailpointUri : replSet!.getUri();

    try {
      await client.connect(uri, { dbName, maxPoolSize: 4 });
      const adminDb = client.connection.db!.admin();
      const col = defineMongoCollection<{ key: string }>({
        name: 'tx_csot_failpoint_items',
        datasource: 'main',
        schema: new Schema({ key: { type: String, required: true } }, { versionKey: false }),
        indexes: []
      });
      const model = client.model(col.modelName ?? col.name, col.schema, col.name);
      // 预建集合，避免事务内首次隐式建表干扰 failCommand
      await model.createCollection();

      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: uri,
        transactionRunner: createMongoTransactionRunner({
          getMainClient: () => ({
            startSession: async () => {
              const s = await client.startSession();
              if (s.id) {
                openedSessionIds.push(s.id);
              }
              return s;
            }
          })
        })
      });

      // 已确认回滚的瞬态写失败可以重跑，只有最后一次的 afterCommit 能执行。
      const committedAttempts: number[] = [];
      let attempts = 0;
      await adminDb.command({
        configureFailPoint: 'failCommand',
        mode: { times: 1 },
        data: {
          failCommands: ['insert'],
          errorCode: 112,
          errorLabels: ['TransientTransactionError']
        }
      });
      try {
        await runInTransaction(async (tx) => {
          const attempt = ++attempts;
          tx.afterCommit(() => {
            committedAttempts.push(attempt);
          });
          await model.create([{ key: 'retry-once' }], { session: unwrapMongoSession(tx) });
        });
        expect(attempts).toBe(2);
        expect(committedAttempts).toEqual([2]);
        expect(await model.countDocuments({ key: 'retry-once' })).toBe(1);
      } finally {
        await adminDb.command({ configureFailPoint: 'failCommand', mode: 'off' });
      }

      // 1. 单次写入阻塞 1200ms，300ms 预算须在 < 900ms 内中止并零落库，业务回调仅执行一次
      let slowWriteAttempts = 0;
      await adminDb.command({
        configureFailPoint: 'failCommand',
        mode: { times: 1 },
        data: {
          failCommands: ['insert'],
          blockConnection: true,
          blockTimeMS: 1200
        }
      });
      try {
        const t0 = Date.now();
        await expect(
          runInTransaction(
            async (tx) => {
              slowWriteAttempts += 1;
              const session = unwrapMongoSession(tx);
              await model.create([{ key: 'slow-insert-aborted' }], { session });
            },
            { timeoutMs: 300 }
          )
        ).rejects.toMatchObject({ name: 'MongoOperationTimeoutError' });
        expect(Date.now() - t0).toBeLessThan(900);
        expect(slowWriteAttempts).toBe(1);
        expect(await model.countDocuments({ key: 'slow-insert-aborted' })).toBe(0);
      } finally {
        await adminDb.command({ configureFailPoint: 'failCommand', mode: 'off' });
      }

      // 2. commitTransaction 连续返回 UnknownTransactionCommitResult 且每次耗时 200ms：
      //    300ms 预算须截断驱动提交重试（< 900ms），对外抛 DbTransactionOutcomeUnknownError 且不重放业务回调
      let commitRetryAttempts = 0;
      const afterUncertainCommit = vi.fn();
      await adminDb.command({
        configureFailPoint: 'failCommand',
        mode: { times: 3 },
        data: {
          failCommands: ['commitTransaction'],
          blockConnection: true,
          blockTimeMS: 200,
          errorCode: 89,
          errorLabels: ['UnknownTransactionCommitResult']
        }
      });
      try {
        const t1 = Date.now();
        await expect(
          runInTransaction(
            async (tx) => {
              commitRetryAttempts += 1;
              tx.afterCommit(afterUncertainCommit);
              const session = unwrapMongoSession(tx);
              await model.create([{ key: 'commit-retry-timeout' }], { session });
            },
            { timeoutMs: 300 }
          )
        ).rejects.toThrow(DbTransactionOutcomeUnknownError);
        expect(Date.now() - t1).toBeLessThan(900);
        expect(commitRetryAttempts).toBe(1);
        expect(afterUncertainCommit).not.toHaveBeenCalled();
        expect(await model.countDocuments({ key: 'commit-retry-timeout' })).toBe(0);
      } finally {
        await adminDb.command({ configureFailPoint: 'failCommand', mode: 'off' });
      }

      // 3. timeoutScope='commit' 下 commitTransaction 命中 MaxTimeMSExpired (code 50)：
      //    服务端提交状态未知，须映射为 DbTransactionOutcomeUnknownError 且禁止盲目重放业务回调
      let commitMaxTimeAttempts = 0;
      await adminDb.command({
        configureFailPoint: 'failCommand',
        mode: { times: 1 },
        data: {
          failCommands: ['commitTransaction'],
          errorCode: 50
        }
      });
      try {
        await expect(
          runInTransaction(
            async (tx) => {
              commitMaxTimeAttempts += 1;
              const session = unwrapNativeDbSession(tx, { dialect: 'mongo' }) as ClientSession;
              await model.create([{ key: 'commit-max-time-expired' }], { session });
            },
            { timeoutMs: 300, timeoutScope: 'commit' }
          )
        ).rejects.toThrow(DbTransactionOutcomeUnknownError);
        expect(commitMaxTimeAttempts).toBe(1);
        expect(await model.countDocuments({ key: 'commit-max-time-expired' })).toBe(0);
      } finally {
        await adminDb.command({ configureFailPoint: 'failCommand', mode: 'off' });
      }
    } finally {
      await closeDbRuntime();
      // Case 2 模拟 commitTransaction 客户端超时，服务端可能仍持有本用例会话的未决事务锁；仅终止本用例会话再删库
      if (openedSessionIds.length > 0) {
        await client.connection.db
          ?.admin()
          .command({ killSessions: openedSessionIds })
          .catch(() => undefined);
      }
      await client.connection.dropDatabase().catch(() => undefined);
      await client.disconnect().catch(() => undefined);
      await replSet?.stop();
    }
  }, 30_000);

  it('forwards writeDurability=majority and readConsistency=snapshot onto MongoDB wire commands even on a w:1 connection', async () => {
    const externalUri = process.env.FASTGPT_TEST_MONGODB_URI?.trim() ?? '';
    let replSet: { getUri: (dbName?: string) => string; stop: () => Promise<boolean> } | undefined;
    if (externalUri.length === 0) {
      const { MongoMemoryReplSet } = await import('mongodb-memory-server');
      replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    }

    const client = new Mongoose();
    const dbName = `fg_tx_consistency_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    const uri = externalUri.length > 0 ? externalUri : replSet!.getUri();
    const startedCommands: Array<{ commandName: string; command: Record<string, unknown> }> = [];

    try {
      await client.connect(uri, { dbName, maxPoolSize: 4, w: 1, monitorCommands: true });
      const col = defineMongoCollection<{ key: string }>({
        name: 'tx_consistency_items',
        datasource: 'main',
        schema: new Schema({ key: { type: String, required: true } }, { versionKey: false }),
        indexes: []
      });
      const model = client.model(col.modelName ?? col.name, col.schema, col.name);
      await model.createCollection();

      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: uri,
        transactionRunner: createMongoTransactionRunner({
          getMainClient: () => client
        })
      });

      const nativeClient = client.connection.getClient();
      const listener = (event: { commandName: string; command: Record<string, unknown> }) => {
        startedCommands.push({ commandName: event.commandName, command: event.command });
      };
      nativeClient.on('commandStarted', listener);
      try {
        await runInTransaction(
          async (tx) => {
            const session = unwrapNativeDbSession(tx, { dialect: 'mongo' }) as ClientSession;
            await model.create([{ key: 'durable-write' }], { session });
          },
          { writeDurability: 'majority' }
        );

        const foundCount = await runInTransaction(
          async (tx) => {
            const session = unwrapNativeDbSession(tx, { dialect: 'mongo' }) as ClientSession;
            const rows = await model.find({}, { _id: 1, key: 1 }, { session }).lean();
            return rows.length;
          },
          { readConsistency: 'snapshot' }
        );
        expect(foundCount).toBe(1);
      } finally {
        nativeClient.off('commandStarted', listener);
      }

      const commitCmd = startedCommands.find((entry) => entry.commandName === 'commitTransaction');
      expect(commitCmd?.command.writeConcern).toMatchObject({ w: 'majority' });

      const snapshotFindCmd = startedCommands.find(
        (entry) => entry.commandName === 'find' && entry.command.find === 'tx_consistency_items'
      );
      expect(snapshotFindCmd?.command.readConcern).toMatchObject({ level: 'snapshot' });
    } finally {
      await closeDbRuntime();
      await client.connection.dropDatabase().catch(() => undefined);
      await client.disconnect().catch(() => undefined);
      await replSet?.stop();
    }
  }, 30_000);
});
