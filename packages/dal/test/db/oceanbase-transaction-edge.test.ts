import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DbConfigurationError,
  DbTransactionOutcomeUnknownError,
  DbTransactionTimeoutError
} from '@fastgpt/dal/db/errors';
import { createOceanBaseRuntimeDeps } from '@fastgpt/dal/db/oceanbase/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction, unwrapNativeDbSession } from '@fastgpt/dal/db/transaction';

type FakeConn = {
  id: number;
  queries: string[];
  released: number;
  destroyed: number;
  streamDestroyed: number;
  stream: {
    destroyed: boolean;
    destroy: () => void;
  };
  query: (sqlText: string, params: unknown[], cb: (err: unknown, result?: unknown) => void) => void;
  release: () => void;
  destroy: () => void;
};

type QueryHandler = (
  sqlText: string,
  conn: FakeConn,
  cb: (err: unknown, result?: unknown) => void
) => void;

const mysql2Mocks = vi.hoisted(() => {
  let nextConnId = 1;
  let handler: QueryHandler = (_sql, _conn, cb) => cb(null, []);
  const createdConnections: FakeConn[] = [];
  const freeConnections: FakeConn[] = [];
  let poolEnded = 0;

  const reset = (nextHandler: QueryHandler) => {
    nextConnId = 1;
    handler = nextHandler;
    createdConnections.length = 0;
    freeConnections.length = 0;
    poolEnded = 0;
  };

  const createPool = vi.fn(() => ({
    getConnection(cb: (err: unknown, conn?: FakeConn) => void) {
      const reused = freeConnections.pop();
      if (reused !== undefined) {
        cb(null, reused);
        return;
      }
      const conn: FakeConn = {
        id: nextConnId++,
        queries: [],
        released: 0,
        destroyed: 0,
        streamDestroyed: 0,
        stream: {
          destroyed: false,
          destroy() {
            conn.stream.destroyed = true;
            conn.streamDestroyed += 1;
          }
        },
        query(sqlText, _params, queryCb) {
          conn.queries.push(sqlText);
          handler(sqlText, conn, queryCb);
        },
        release() {
          conn.released += 1;
          freeConnections.push(conn);
        },
        destroy() {
          conn.destroyed += 1;
        }
      };
      createdConnections.push(conn);
      cb(null, conn);
    },
    end(cb: (err: unknown) => void) {
      poolEnded += 1;
      cb(null);
    }
  }));

  return {
    createPool,
    reset,
    createdConnections,
    freeConnections,
    getPoolEnded: () => poolEnded
  };
});

vi.mock('mysql2', () => ({
  createPool: mysql2Mocks.createPool
}));

describe('@fastgpt/dal/db/oceanbase fault-injection edge cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await closeDbRuntime();
  });

  it('destroys connection without leaking when initial SET SESSION fails', async () => {
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText.startsWith('SET SESSION')) {
        cb(new Error('session init denied'));
        return;
      }
      cb(null, []);
    });

    const deps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
    const db = deps.oceanBaseExecutorResolver({ datasource: 'main' });

    await expect(sql`SELECT 1`.execute(db)).rejects.toThrow('session init denied');
    expect(mysql2Mocks.createdConnections).toHaveLength(1);
    expect(mysql2Mocks.createdConnections[0]?.destroyed).toBe(1);
    expect(mysql2Mocks.createdConnections[0]?.released).toBe(0);
    await deps.closeHandler();
    expect(mysql2Mocks.getPoolEnded()).toBe(1);
  });

  it('surfaces DbTransactionOutcomeUnknownError without rollback masking or retry on commit 4012 / 6225 / ECONNRESET / commit timeout', async () => {
    const cases: Array<{ label: string; commitError?: unknown; delayCommitMs?: number }> = [
      {
        label: 'OB 4012 on COMMIT',
        commitError: Object.assign(new Error('Timeout'), { errno: 4012 })
      },
      {
        label: 'OB 6225 on COMMIT',
        commitError: Object.assign(new Error('OB_TRANS_UNKNOWN'), { errno: 6225 })
      },
      {
        label: 'ECONNRESET on COMMIT',
        commitError: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
      },
      { label: 'Client commit deadline exceeded', delayCommitMs: 250 }
    ];

    for (const testCase of cases) {
      await closeDbRuntime();
      mysql2Mocks.reset((sqlText, _conn, cb) => {
        if (sqlText === 'COMMIT') {
          if (testCase.delayCommitMs !== undefined) {
            setTimeout(() => cb(null, []), testCase.delayCommitMs);
            return;
          }
          cb(testCase.commitError);
          return;
        }
        cb(null, []);
      });

      const deps = createOceanBaseRuntimeDeps({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        queryTimeoutMs: 5_000,
        trxTimeoutMs: 10_000
      });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        ...deps
      });

      let attempts = 0;
      await expect(
        runInTransaction(
          async (tx) => {
            attempts += 1;
            const nativeTx = unwrapNativeDbSession<
              ReturnType<typeof deps.oceanBaseExecutorResolver>
            >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
            await sql`SELECT 1`.execute(nativeTx);
          },
          { timeoutMs: testCase.delayCommitMs !== undefined ? 80 : 5_000 }
        ),
        testCase.label
      ).rejects.toBeInstanceOf(DbTransactionOutcomeUnknownError);

      expect(attempts, testCase.label).toBe(1);
      const conn = mysql2Mocks.createdConnections[0];
      expect(conn?.destroyed, testCase.label).toBe(1);
      expect(conn?.released, testCase.label).toBe(0);
      // 提交阶段歧义异常绝不追加 ROLLBACK 掩盖原错
      expect(conn?.queries, testCase.label).not.toContain('ROLLBACK');
    }
  });

  it('retries genuine pre-deadline 6002 on COMMIT, but turns post-deadline 6002 into non-retryable DbTransactionTimeoutError', async () => {
    // 1. 预算充足时 COMMIT 返回 6002 -> 视为真实并发冲突并重试成功
    let commitCount = 0;
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText === 'COMMIT') {
        commitCount += 1;
        if (commitCount === 1) {
          cb(Object.assign(new Error('Transaction rollbacked'), { errno: 6002 }));
          return;
        }
      }
      cb(null, []);
    });

    const deps1 = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      ...deps1
    });

    let attempts1 = 0;
    const res = await runInTransaction(
      async () => {
        attempts1 += 1;
        return 'ok-after-retry';
      },
      { timeoutMs: 5_000, retryBackoffBaseMs: 0 }
    );
    expect(res).toBe('ok-after-retry');
    expect(attempts1).toBe(2);
    // 首次失败连接被销毁，避免异常事务态回到连接池
    expect(mysql2Mocks.createdConnections[0]?.destroyed).toBe(1);

    // 2. COMMIT 跨越本地 deadline 后服务端同步返回 6002（commitTimeoutPromise 未抢先）-> 严格归类为 DbTransactionTimeoutError
    await closeDbRuntime();
    let fakeNow = 1_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      mysql2Mocks.reset((sqlText, _conn, cb) => {
        if (sqlText === 'COMMIT') {
          // 模拟 COMMIT RTT 内时钟越过 deadlineAt 后服务端返回 6002（早于客户端 commitTimeoutPromise）
          fakeNow += 6_000;
          cb(Object.assign(new Error('Transaction rollbacked'), { errno: 6002 }));
          return;
        }
        cb(null, []);
      });

      const deps2 = createOceanBaseRuntimeDeps({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
      });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        ...deps2
      });

      let attempts2 = 0;
      await expect(
        runInTransaction(
          async () => {
            attempts2 += 1;
            fakeNow += 50;
          },
          { timeoutMs: 5_000, retryBackoffBaseMs: 0 }
        )
      ).rejects.toBeInstanceOf(DbTransactionTimeoutError);
      expect(attempts2).toBe(1);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('classifies wrapped cause 4012 and post-deadline 6002 inside execute() as DbTransactionTimeoutError with 0-RTT destroy', async () => {
    // 1. 业务层把驱动 4012 包装在 cause 链中抛出：不得漏判或误判为 DbTransactionOutcomeUnknownError
    mysql2Mocks.reset((_sqlText, _conn, cb) => cb(null, []));
    const deps1 = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      ...deps1
    });

    let attempts1 = 0;
    await expect(
      runInTransaction(
        async () => {
          attempts1 += 1;
          throw new Error('repo query wrapped timeout', {
            cause: Object.assign(new Error('Timeout'), { errno: 4012 })
          });
        },
        { timeoutMs: 5_000, retryBackoffBaseMs: 0 }
      )
    ).rejects.toBeInstanceOf(DbTransactionTimeoutError);
    expect(attempts1).toBe(1);
    expect(mysql2Mocks.createdConnections[0]?.destroyed).toBe(1);
    expect(mysql2Mocks.createdConnections[0]?.queries).not.toContain('ROLLBACK');

    // 2. execute() 内语句在超过 deadlineAt 后返回 6002：归类为不可重试的 DbTransactionTimeoutError
    await closeDbRuntime();
    let fakeNow = 2_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      mysql2Mocks.reset((_sqlText, _conn, cb) => cb(null, []));
      const deps2 = createOceanBaseRuntimeDeps({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
      });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        ...deps2
      });

      let attempts2 = 0;
      await expect(
        runInTransaction(
          async () => {
            attempts2 += 1;
            fakeNow += 6_000;
            throw Object.assign(new Error('Transaction rollbacked'), { errno: 6002 });
          },
          { timeoutMs: 5_000, retryBackoffBaseMs: 0 }
        )
      ).rejects.toBeInstanceOf(DbTransactionTimeoutError);
      expect(attempts2).toBe(1);
      expect(mysql2Mocks.createdConnections[0]?.destroyed).toBe(1);
      expect(mysql2Mocks.createdConnections[0]?.queries).not.toContain('ROLLBACK');
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('settles hung in-flight query and queued waiters on timeout and early tx completion without deadlock', async () => {
    // 1. 模拟 mysql2 connection.destroy() 不触发在途 query 回调：
    //    3 个并发查询 (q1 在途挂起，q2/q3 在 waiters 排队) 遇超时必须全部立即 settle、释放 TCP stream、上报错误指标并执行 finally
    const metricEvents: Array<{ operation: string; success: boolean }> = [];
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText.includes('HUNG_SQL')) {
        // 刻意永不回调，还原 mysql2 connection.destroy() 在途回调静默行为
        return;
      }
      cb(null, []);
    });

    const deps1 = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      metrics: {
        operationCompleted: (metric) => {
          metricEvents.push({ operation: metric.operation, success: metric.success });
        }
      },
      ...deps1
    });

    let settledAll: PromiseSettledResult<unknown>[] = [];
    let finallyRan = false;
    let settledPromise: Promise<void> | undefined;

    await expect(
      runInTransaction(
        async (tx) => {
          const nativeTx = unwrapNativeDbSession<
            ReturnType<typeof deps1.oceanBaseExecutorResolver>
          >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
          settledPromise = (async () => {
            try {
              settledAll = await Promise.allSettled([
                sql`SELECT 'HUNG_SQL'`.execute(nativeTx),
                sql`SELECT 2`.execute(nativeTx),
                sql`SELECT 3`.execute(nativeTx)
              ]);
            } finally {
              finallyRan = true;
            }
          })();
          await settledPromise;
        },
        { timeoutMs: 80 }
      )
    ).rejects.toBeInstanceOf(DbTransactionTimeoutError);

    await settledPromise;
    expect(finallyRan).toBe(true);
    expect(settledAll).toHaveLength(3);
    for (const item of settledAll) {
      expect(item.status).toBe('rejected');
      if (item.status === 'rejected') {
        expect(item.reason).toBeInstanceOf(DbTransactionTimeoutError);
      }
    }
    expect(mysql2Mocks.createdConnections[0]?.destroyed).toBe(1);
    expect(mysql2Mocks.createdConnections[0]?.streamDestroyed).toBe(1);
    expect(metricEvents).toContainEqual({ operation: 'select', success: false });

    // 2. 事务回调提前返回时，仍排队在 waiters 中的多并发查询必须全部以 DbConfigurationError settle 而非永久挂起
    await closeDbRuntime();
    let releaseFirstQuery: (() => void) | undefined;
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText.includes('FIRST_SLOW')) {
        releaseFirstQuery = () => cb(null, []);
        return;
      }
      cb(null, []);
    });

    const deps2 = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      ...deps2
    });

    let detachedPromises: Promise<unknown>[] = [];
    const txRes = await runInTransaction(async (tx) => {
      const nativeTx = unwrapNativeDbSession<ReturnType<typeof deps2.oceanBaseExecutorResolver>>(
        tx,
        { dialect: 'oceanbase', datasource: 'main' }
      )!;
      // 发起 3 个并发查询但不 await，模拟业务提前返回导致事务关闭
      detachedPromises = [
        sql`SELECT 'FIRST_SLOW'`.execute(nativeTx),
        sql`SELECT 2`.execute(nativeTx),
        sql`SELECT 3`.execute(nativeTx)
      ];
      // 等待一拍让 q1 持锁、q2/q3 进入 waiters 队列
      await new Promise((resolve) => setTimeout(resolve, 10));
      return 'early-return';
    });

    expect(txRes).toBe('early-return');
    const detachedResults = await Promise.allSettled(detachedPromises);
    releaseFirstQuery?.();
    expect(detachedResults).toHaveLength(3);
    for (const item of detachedResults) {
      expect(item.status).toBe('rejected');
      if (item.status === 'rejected') {
        expect(item.reason).toBeInstanceOf(DbConfigurationError);
      }
    }
  });

  it('destroys connection when restoring default session timeouts fails after overridden transaction commits', async () => {
    let setSessionCount = 0;
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText.startsWith('SET SESSION')) {
        setSessionCount += 1;
        // 1: 建连默认注入；2: 事务前覆盖；3: 提交后恢复（模拟失败）
        if (setSessionCount === 3) {
          cb(new Error('restore failed'));
          return;
        }
      }
      cb(null, []);
    });

    const deps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      queryTimeoutMs: 5_000,
      trxTimeoutMs: 10_000
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      ...deps
    });

    // 提交已成功：恢复失败不得覆盖已提交业务结果，但必须销毁脏连接防止污染后续请求
    await expect(runInTransaction(async () => 'committed', { timeoutMs: 2_000 })).resolves.toBe(
      'committed'
    );
    const conn = mysql2Mocks.createdConnections[0];
    expect(conn?.destroyed).toBe(1);
    expect(conn?.released).toBe(0);
  });

  it('closes lazily created pool when only transactionRunner was used without standalone queries', async () => {
    mysql2Mocks.reset((_sql, _conn, cb) => cb(null, []));
    const deps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      ...deps
    });

    await runInTransaction(async () => 'tx-only');
    await closeDbRuntime();
    expect(mysql2Mocks.getPoolEnded()).toBe(1);
  });
});
