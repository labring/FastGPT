import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DbConfigurationError,
  DbTransactionOutcomeUnknownError,
  DbTransactionTimeoutError,
  hasDbErrorCode
} from '@fastgpt/dal/db/errors';
import {
  buildOceanBaseReadConsistencySql,
  createOceanBaseRuntimeDeps,
  OCEANBASE_CONSISTENT_SNAPSHOT_ISOLATION_SQL,
  OCEANBASE_READ_CONSISTENCY_QUERY_SQL,
  OCEANBASE_STRONG_READ_CONSISTENCY_SQL
} from '@fastgpt/dal/db/oceanbase/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction, unwrapNativeDbSession } from '@fastgpt/dal/db/transaction';

type FakeConn = {
  id: number;
  _pool: object | null;
  queries: string[];
  released: number;
  resetCount: number;
  resetting: boolean;
  destroyed: number;
  streamDestroyed: number;
  stream: {
    destroyed: boolean;
    destroy: () => void;
  };
  query: (sqlText: string, params: unknown[], cb: (err: unknown, result?: unknown) => void) => void;
  reset: (cb?: (err: unknown) => void) => void;
  release: () => void;
  destroy: () => void;
};

type QueryHandler = (
  sqlText: string,
  conn: FakeConn,
  cb: (err: unknown, result?: unknown) => void
) => void;

type ResetHandler = (conn: FakeConn, cb?: (err: unknown) => void) => void;

const mysql2Mocks = vi.hoisted(() => {
  let nextConnId = 1;
  let handler: QueryHandler = (_sql, _conn, cb) => cb(null, []);
  let resetHandler: ResetHandler | undefined;
  let resetOnRelease = false;
  const createdConnections: FakeConn[] = [];
  const activeConnections: FakeConn[] = [];
  const freeConnections: FakeConn[] = [];
  let poolEnded = 0;

  const removeConnection = (list: FakeConn[], target: FakeConn): void => {
    const idx = list.indexOf(target);
    if (idx !== -1) {
      list.splice(idx, 1);
    }
  };

  const reset = (
    nextHandler: QueryHandler,
    options?: { resetOnRelease?: boolean; resetHandler?: ResetHandler }
  ) => {
    nextConnId = 1;
    handler = nextHandler;
    resetHandler = options?.resetHandler;
    resetOnRelease = options?.resetOnRelease ?? false;
    createdConnections.length = 0;
    activeConnections.length = 0;
    freeConnections.length = 0;
    poolEnded = 0;
  };

  const createPool = vi.fn((options?: { connectionLimit?: number }) => {
    const connectionLimit = options?.connectionLimit ?? 10;
    const connectionQueue: Array<(err: unknown, conn?: FakeConn) => void> = [];
    let closed = false;

    const wakeNextWaiter = (): void => {
      const next = connectionQueue.shift();
      if (next !== undefined) {
        queueMicrotask(() => {
          pool.getConnection(next);
        });
      }
    };

    const pool = {
      config: {
        resetOnRelease
      },
      _allConnections: activeConnections,
      get _closed() {
        return closed;
      },
      getConnection(cb: (err: unknown, conn?: FakeConn) => void) {
        if (closed) {
          cb(new Error('Pool is closed.'));
          return;
        }
        const reused = freeConnections.pop();
        if (reused !== undefined) {
          cb(null, reused);
          return;
        }
        if (connectionLimit > 0 && activeConnections.length >= connectionLimit) {
          connectionQueue.push(cb);
          return;
        }
        const conn: FakeConn = {
          id: nextConnId++,
          _pool: pool,
          queries: [],
          released: 0,
          resetCount: 0,
          resetting: false,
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
          reset(resetCb) {
            conn.resetCount += 1;
            conn.resetting = true;
            const invokeCb = (err: unknown): void => {
              conn.resetting = false;
              resetCb?.(err);
            };
            if (resetHandler !== undefined) {
              resetHandler(conn, invokeCb);
              return;
            }
            invokeCb(null);
          },
          release() {
            conn.released += 1;
            if (pool.config.resetOnRelease) {
              conn.reset((resetErr) => {
                if (resetErr) {
                  conn._pool = null;
                  removeConnection(activeConnections, conn);
                  conn.destroy();
                  wakeNextWaiter();
                  return;
                }
                const next = connectionQueue.shift();
                if (next !== undefined) {
                  queueMicrotask(() => next(null, conn));
                } else {
                  freeConnections.push(conn);
                }
              });
              return;
            }
            const next = connectionQueue.shift();
            if (next !== undefined) {
              queueMicrotask(() => next(null, conn));
            } else {
              freeConnections.push(conn);
            }
          },
          destroy() {
            conn.destroyed += 1;
            if (conn._pool !== null) {
              conn._pool = null;
              removeConnection(activeConnections, conn);
              removeConnection(freeConnections, conn);
              wakeNextWaiter();
            }
          }
        };
        createdConnections.push(conn);
        activeConnections.push(conn);
        cb(null, conn);
      },
      end(cb: (err: unknown) => void) {
        closed = true;
        poolEnded += 1;
        while (connectionQueue.length > 0) {
          const waiter = connectionQueue.shift();
          waiter?.(new Error('Pool is closed.'));
        }
        // 模拟真实 mysql2 BasePool.end()：若仍有正在执行无应答 reset 的连接留在 _allConnections，
        // COM_QUIT 会排在 COM_RESET_CONNECTION 之后导致 pool.end() 挂起。
        if (activeConnections.some((conn) => conn.resetting)) {
          return;
        }
        cb(null);
      }
    };
    return pool;
  });

  return {
    createPool,
    reset,
    createdConnections,
    activeConnections,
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

    // 2. 事务回调提前返回时若仍有在途或排队 SQL：必须销毁连接回滚并中止整笔事务（绝不发 COMMIT），
    //    保证外层事务与未完成查询 Promise 同报失败且全部立即 settle 无死锁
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
    let earlyReturnAttempts = 0;
    await expect(
      runInTransaction(async (tx) => {
        earlyReturnAttempts += 1;
        const nativeTx = unwrapNativeDbSession<ReturnType<typeof deps2.oceanBaseExecutorResolver>>(
          tx,
          { dialect: 'oceanbase', datasource: 'main' }
        )!;
        // 发起 3 个并发查询但不 await，模拟业务提前返回
        detachedPromises = [
          sql`SELECT 'FIRST_SLOW'`.execute(nativeTx),
          sql`SELECT 2`.execute(nativeTx),
          sql`SELECT 3`.execute(nativeTx)
        ];
        // 等待一拍让 q1 持锁、q2/q3 进入 waiters 队列
        await new Promise((resolve) => setTimeout(resolve, 10));
        return 'early-return';
      })
    ).rejects.toBeInstanceOf(DbConfigurationError);

    expect(earlyReturnAttempts).toBe(1);
    const detachedResults = await Promise.allSettled(detachedPromises);
    releaseFirstQuery?.();
    expect(detachedResults).toHaveLength(3);
    for (const item of detachedResults) {
      expect(item.status).toBe('rejected');
      if (item.status === 'rejected') {
        expect(item.reason).toBeInstanceOf(DbConfigurationError);
      }
    }
    const earlyConn = mysql2Mocks.createdConnections[0];
    expect(earlyConn?.queries).not.toContain('COMMIT');
    expect(earlyConn?.destroyed).toBe(1);
    expect(earlyConn?.streamDestroyed).toBe(1);
    expect(earlyConn?.released).toBe(0);

    // 3. 业务回调在仍有在途查询时抛错：同样 0 RTT 销毁连接触发服务端回滚，不向脏连接排队发送 ROLLBACK
    await closeDbRuntime();
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText.includes('ORPHANED_SQL')) {
        return;
      }
      cb(null, []);
    });

    const deps3 = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      ...deps3
    });

    let orphanedQueryPromise!: Promise<unknown>;
    await expect(
      runInTransaction(async (tx) => {
        const nativeTx = unwrapNativeDbSession<ReturnType<typeof deps3.oceanBaseExecutorResolver>>(
          tx,
          { dialect: 'oceanbase', datasource: 'main' }
        )!;
        orphanedQueryPromise = sql`SELECT 'ORPHANED_SQL'`.execute(nativeTx);
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error('business-abort');
      })
    ).rejects.toThrow('business-abort');

    await expect(orphanedQueryPromise).rejects.toBeInstanceOf(DbConfigurationError);
    const throwConn = mysql2Mocks.createdConnections[0];
    expect(throwConn?.queries).not.toContain('ROLLBACK');
    expect(throwConn?.queries).not.toContain('COMMIT');
    expect(throwConn?.destroyed).toBe(1);
    expect(throwConn?.streamDestroyed).toBe(1);
    expect(throwConn?.released).toBe(0);
  });

  it('bounds pre-BEGIN SET SESSION, BEGIN, ROLLBACK, and post-COMMIT restore within transaction deadline', async () => {
    const delayedTimers: Array<ReturnType<typeof setTimeout>> = [];
    const scheduleDelayedCallback = (cb: () => void, ms: number) => {
      const t = setTimeout(cb, ms);
      t.unref?.();
      delayedTimers.push(t);
    };

    try {
      // 1. 延迟 pre-BEGIN 会话覆盖 SET SESSION (350ms) @ 80ms 预算 -> 超时销毁连接并抛 DbTransactionTimeoutError
      let setCount1 = 0;
      mysql2Mocks.reset((sqlText, _conn, cb) => {
        if (sqlText.startsWith('SET SESSION')) {
          setCount1 += 1;
          if (setCount1 === 2) {
            scheduleDelayedCallback(() => cb(null, []), 350);
            return;
          }
        }
        cb(null, []);
      });
      const deps1 = createOceanBaseRuntimeDeps({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        queryTimeoutMs: 5_000,
        trxTimeoutMs: 10_000
      });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        ...deps1
      });
      const t1 = Date.now();
      await expect(runInTransaction(async () => 'never', { timeoutMs: 80 })).rejects.toBeInstanceOf(
        DbTransactionTimeoutError
      );
      expect(Date.now() - t1).toBeLessThan(260);
      expect(mysql2Mocks.createdConnections[0]?.destroyed).toBe(1);
      expect(mysql2Mocks.createdConnections[0]?.released).toBe(0);

      // 2. 延迟 BEGIN (350ms) @ 80ms 预算 -> 超时销毁连接并抛 DbTransactionTimeoutError
      await closeDbRuntime();
      mysql2Mocks.reset((sqlText, _conn, cb) => {
        if (sqlText === 'BEGIN') {
          scheduleDelayedCallback(() => cb(null, []), 350);
          return;
        }
        cb(null, []);
      });
      const deps2 = createOceanBaseRuntimeDeps({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        queryTimeoutMs: 5_000,
        trxTimeoutMs: 10_000
      });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        ...deps2
      });
      const t2 = Date.now();
      await expect(runInTransaction(async () => 'never', { timeoutMs: 80 })).rejects.toBeInstanceOf(
        DbTransactionTimeoutError
      );
      expect(Date.now() - t2).toBeLessThan(260);
      expect(mysql2Mocks.createdConnections[0]?.destroyed).toBe(1);
      expect(mysql2Mocks.createdConnections[0]?.released).toBe(0);

      // 3. 业务抛错后延迟 ROLLBACK (350ms) @ 80ms 预算 -> 按预算超时销毁连接并原样上抛业务错
      await closeDbRuntime();
      mysql2Mocks.reset((sqlText, _conn, cb) => {
        if (sqlText === 'ROLLBACK') {
          scheduleDelayedCallback(() => cb(null, []), 350);
          return;
        }
        cb(null, []);
      });
      const deps3 = createOceanBaseRuntimeDeps({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        queryTimeoutMs: 5_000,
        trxTimeoutMs: 10_000
      });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        ...deps3
      });
      const t3 = Date.now();
      await expect(
        runInTransaction(
          async () => {
            throw new Error('biz-error');
          },
          { timeoutMs: 80 }
        )
      ).rejects.toThrow('biz-error');
      expect(Date.now() - t3).toBeLessThan(260);
      expect(mysql2Mocks.createdConnections[0]?.destroyed).toBe(1);
      expect(mysql2Mocks.createdConnections[0]?.released).toBe(0);

      // 4. COMMIT 已确认成功后延迟会话恢复 SET SESSION (350ms) @ 80ms 预算 -> 丢弃脏连接并保留成功结果
      await closeDbRuntime();
      let setCount4 = 0;
      mysql2Mocks.reset((sqlText, _conn, cb) => {
        if (sqlText.startsWith('SET SESSION')) {
          setCount4 += 1;
          if (setCount4 === 3) {
            scheduleDelayedCallback(() => cb(null, []), 350);
            return;
          }
        }
        cb(null, []);
      });
      const deps4 = createOceanBaseRuntimeDeps({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        queryTimeoutMs: 5_000,
        trxTimeoutMs: 10_000
      });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        ...deps4
      });
      const t4 = Date.now();
      await expect(runInTransaction(async () => 'committed-ok', { timeoutMs: 80 })).resolves.toBe(
        'committed-ok'
      );
      expect(Date.now() - t4).toBeLessThan(260);
      expect(mysql2Mocks.createdConnections[0]?.destroyed).toBe(1);
      expect(mysql2Mocks.createdConnections[0]?.streamDestroyed).toBe(1);
      expect(mysql2Mocks.createdConnections[0]?.released).toBe(0);
    } finally {
      for (const t of delayedTimers) {
        clearTimeout(t);
      }
    }
  });

  it('re-injects default session timeouts after mysql2 resetOnRelease resets a pooled connection', async () => {
    // 1. resetOnRelease=true：同一物理连接第二次借用前必须重新注入 SET SESSION
    mysql2Mocks.reset((_sqlText, _conn, cb) => cb(null, []), { resetOnRelease: true });
    const resetDeps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt?resetOnRelease=true',
      maxConnections: 1,
      queryTimeoutMs: 450,
      trxTimeoutMs: 1_400
    });
    const resetDb = resetDeps.oceanBaseExecutorResolver({ datasource: 'main' });
    await sql`SELECT 1`.execute(resetDb);
    await sql`SELECT 2`.execute(resetDb);

    expect(mysql2Mocks.createdConnections).toHaveLength(1);
    const resetConn = mysql2Mocks.createdConnections[0]!;
    expect(resetConn.resetCount).toBe(2);
    expect(resetConn.queries.filter((q) => q.startsWith('SET SESSION'))).toHaveLength(2);
    await resetDeps.closeHandler();

    // 2. 对照组 resetOnRelease=false：同一物理连接复用跳过重复 SET SESSION
    mysql2Mocks.reset((_sqlText, _conn, cb) => cb(null, []), { resetOnRelease: false });
    const normalDeps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      maxConnections: 1,
      queryTimeoutMs: 450,
      trxTimeoutMs: 1_400
    });
    const normalDb = normalDeps.oceanBaseExecutorResolver({ datasource: 'main' });
    await sql`SELECT 1`.execute(normalDb);
    await sql`SELECT 2`.execute(normalDb);

    expect(mysql2Mocks.createdConnections).toHaveLength(1);
    const normalConn = mysql2Mocks.createdConnections[0]!;
    expect(normalConn.resetCount).toBe(0);
    expect(normalConn.queries.filter((q) => q.startsWith('SET SESSION'))).toHaveLength(1);
    await normalDeps.closeHandler();
  });

  it('bounds resetOnRelease waits, evicts unresponsive connections for queued transactions, blocks late callbacks, and aborts in-flight resets on pool close', async () => {
    // 1. 第一笔事务成功后 reset 无应答（暂扣驱动回调）：按有限等待超时丢弃旧连接并唤醒排队事务获取新连接，
    //    随后迟到驱动回调被忽略，不得把已丢弃旧连接归还回空闲池。
    let withheldResetCb: ((err: unknown) => void) | undefined;
    mysql2Mocks.reset((_sqlText, _conn, cb) => cb(null, []), {
      resetOnRelease: true,
      resetHandler: (conn, cb) => {
        if (conn.id === 1) {
          withheldResetCb = cb;
          return;
        }
        cb?.(null);
      }
    });
    const deps1 = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt?resetOnRelease=true',
      maxConnections: 1,
      queryTimeoutMs: 60,
      trxTimeoutMs: 60
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt?resetOnRelease=true',
      ...deps1
    });

    await expect(runInTransaction(async () => 'tx-1', { timeoutMs: 60 })).resolves.toBe('tx-1');
    expect(withheldResetCb).toBeDefined();

    const tStart = Date.now();
    await expect(runInTransaction(async () => 'tx-2', { timeoutMs: 60 })).resolves.toBe('tx-2');
    expect(Date.now() - tStart).toBeLessThan(250);

    expect(mysql2Mocks.createdConnections).toHaveLength(2);
    const firstConn = mysql2Mocks.createdConnections[0]!;
    const secondConn = mysql2Mocks.createdConnections[1]!;
    expect(firstConn.destroyed).toBeGreaterThanOrEqual(1);
    expect(firstConn.streamDestroyed).toBe(1);
    expect(secondConn.queries.filter((q) => q.startsWith('SET SESSION'))).toHaveLength(1);
    expect(mysql2Mocks.freeConnections).toEqual([secondConn]);

    // 迟到回调到达后不得将旧连接重新塞入 freeConnections
    withheldResetCb?.(null);
    expect(mysql2Mocks.freeConnections).toEqual([secondConn]);

    // 第三笔事务复用健康的新连接 #2，并重新注入会话超时
    await expect(runInTransaction(async () => 'tx-3', { timeoutMs: 60 })).resolves.toBe('tx-3');
    expect(mysql2Mocks.createdConnections).toHaveLength(2);
    expect(secondConn.queries.filter((q) => q.startsWith('SET SESSION'))).toHaveLength(2);

    // 2. reset 同步抛错：经失败路径回收槽位并硬关 socket，第二笔事务拿到新连接
    await closeDbRuntime();
    mysql2Mocks.reset((_sqlText, _conn, cb) => cb(null, []), {
      resetOnRelease: true,
      resetHandler: (conn, cb) => {
        if (conn.id === 1) {
          throw new Error('sync-reset-boom');
        }
        cb?.(null);
      }
    });
    const deps2 = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt?resetOnRelease=true',
      maxConnections: 1,
      queryTimeoutMs: 200,
      trxTimeoutMs: 200
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt?resetOnRelease=true',
      ...deps2
    });
    await expect(runInTransaction(async () => 'tx-sync-1')).resolves.toBe('tx-sync-1');
    await expect(runInTransaction(async () => 'tx-sync-2')).resolves.toBe('tx-sync-2');
    expect(mysql2Mocks.createdConnections).toHaveLength(2);
    expect(mysql2Mocks.createdConnections[0]?.streamDestroyed).toBe(1);

    // 3. 在途 reset 无应答期间立即关闭连接池：主动中止在途 reset，closeDbRuntime 立即完成不挂死
    await closeDbRuntime();
    mysql2Mocks.reset((_sqlText, _conn, cb) => cb(null, []), {
      resetOnRelease: true,
      resetHandler: () => {
        // 永不回调
      }
    });
    const deps3 = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt?resetOnRelease=true',
      maxConnections: 1,
      queryTimeoutMs: 5_000,
      trxTimeoutMs: 5_000
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt?resetOnRelease=true',
      ...deps3
    });
    await expect(runInTransaction(async () => 'tx-close')).resolves.toBe('tx-close');
    const tClose = Date.now();
    await closeDbRuntime();
    expect(Date.now() - tClose).toBeLessThan(200);
    expect(mysql2Mocks.createdConnections[0]?.streamDestroyed).toBe(1);
    expect(mysql2Mocks.activeConnections).toHaveLength(0);
    expect(mysql2Mocks.getPoolEnded()).toBe(1);

    // 4. 物理连接已先由驱动移出池（断线/destroy 清空 _pool 并唤醒 A）后，
    //    在 A 持池期间触发 reset 超时或迟到 reset 回调（null / Error）均不得再次推进等待队列，保持 A、B、C 顺序。
    for (const trigger of ['timeout', 'lateNull', 'lateError'] as const) {
      await closeDbRuntime();
      let withheldCb: ((err: unknown) => void) | undefined;
      mysql2Mocks.reset((_sqlText, _conn, cb) => cb(null, []), {
        resetOnRelease: true,
        resetHandler: (conn, cb) => {
          if (conn.id === 1) {
            withheldCb = cb;
            return;
          }
          cb?.(null);
        }
      });
      const deps4 = createOceanBaseRuntimeDeps({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt?resetOnRelease=true',
        maxConnections: 1,
        queryTimeoutMs: trigger === 'timeout' ? 50 : 1_000,
        trxTimeoutMs: trigger === 'timeout' ? 50 : 1_000
      });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt?resetOnRelease=true',
        ...deps4
      });

      await expect(runInTransaction(async () => 'seed', { timeoutMs: 1_000 })).resolves.toBe(
        'seed'
      );
      expect(withheldCb).toBeDefined();
      const evictedConn = mysql2Mocks.createdConnections[0]!;

      let resolveAStarted!: () => void;
      const aStarted = new Promise<void>((resolve) => {
        resolveAStarted = resolve;
      });
      let releaseA!: () => void;
      const aGate = new Promise<void>((resolve) => {
        releaseA = resolve;
      });

      const order: string[] = [];
      const txA = runInTransaction(
        async () => {
          order.push('A');
          resolveAStarted();
          await aGate;
          return 'A';
        },
        { timeoutMs: 1_000 }
      );
      const txB = runInTransaction(
        async () => {
          order.push('B');
          return 'B';
        },
        { timeoutMs: 1_000 }
      );
      const txC = runInTransaction(
        async () => {
          order.push('C');
          return 'C';
        },
        { timeoutMs: 1_000 }
      );

      // 等一拍确保 A、B、C 均已排入 connectionQueue
      await new Promise((resolve) => setTimeout(resolve, 10));
      // 驱动先移出旧连接并唤醒首位等待者 A
      evictedConn.destroy();
      await aStarted;

      if (trigger === 'timeout') {
        await new Promise((resolve) => setTimeout(resolve, 90));
      } else if (trigger === 'lateNull') {
        withheldCb?.(null);
        await new Promise((resolve) => setTimeout(resolve, 15));
      } else {
        withheldCb?.(
          Object.assign(new Error('late reset error'), { code: 'PROTOCOL_CONNECTION_LOST' })
        );
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      releaseA();

      await expect(Promise.all([txA, txB, txC]), `trigger=${trigger}`).resolves.toEqual([
        'A',
        'B',
        'C'
      ]);
      expect(order, `trigger=${trigger}`).toEqual(['A', 'B', 'C']);
      expect(evictedConn.streamDestroyed, `trigger=${trigger}`).toBe(1);
      expect(mysql2Mocks.freeConnections, `trigger=${trigger}`).not.toContain(evictedConn);
      expect(mysql2Mocks.activeConnections, `trigger=${trigger}`).not.toContain(evictedConn);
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

  it('applies snapshot/majority consistency SQL only when requested while preserving default transactions and primary routing', async () => {
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText === OCEANBASE_READ_CONSISTENCY_QUERY_SQL) {
        cb(null, [{ readConsistency: 'STRONG' }]);
        return;
      }
      cb(null, []);
    });
    const deps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      mainReadUrl: 'mysql://root@127.0.0.1:2882/read',
      logWriteUrl: 'mysql://root@127.0.0.1:2883/log',
      queryTimeoutMs: 5_000,
      trxTimeoutMs: 10_000
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      mainReadUrl: 'mysql://root@127.0.0.1:2882/read',
      logWriteUrl: 'mysql://root@127.0.0.1:2883/log',
      ...deps
    });

    // 1. 默认事务不发送额外一致性 SQL（保持既有行为）
    await runInTransaction(async () => 'default', { timeoutMs: 10_000 });
    const conn = mysql2Mocks.createdConnections[0]!;
    expect(mysql2Mocks.createdConnections).toHaveLength(1);
    expect(conn.queries.slice(-2)).toEqual(['BEGIN', 'COMMIT']);
    expect(conn.queries).not.toContain(OCEANBASE_READ_CONSISTENCY_QUERY_SQL);

    // 2. majority + snapshot：固定主写池，读取原值后设置 STRONG 与 REPEATABLE READ，提交后按预算恢复会话超时
    const afterDefault = conn.queries.length;
    await runInTransaction(async () => 'snapshot-majority', {
      readConsistency: 'snapshot',
      writeDurability: 'majority',
      timeoutMs: 5_000
    });
    expect(conn.queries.slice(afterDefault)).toEqual([
      'SET SESSION ob_query_timeout = 5000000, SESSION ob_trx_timeout = 5000000',
      OCEANBASE_READ_CONSISTENCY_QUERY_SQL,
      OCEANBASE_STRONG_READ_CONSISTENCY_SQL,
      OCEANBASE_CONSISTENT_SNAPSHOT_ISOLATION_SQL,
      'BEGIN',
      'COMMIT',
      'SET SESSION ob_query_timeout = 5000000, SESSION ob_trx_timeout = 10000000'
    ]);
    expect(mysql2Mocks.createdConnections).toHaveLength(1);

    // 3. majority 单独请求：仅固定主写池强一致会话，不开启快照隔离
    const afterSnapshotMajority = conn.queries.length;
    await runInTransaction(async () => 'majority', {
      writeDurability: 'majority',
      timeoutMs: 10_000
    });
    expect(conn.queries.slice(afterSnapshotMajority)).toEqual([
      OCEANBASE_READ_CONSISTENCY_QUERY_SQL,
      OCEANBASE_STRONG_READ_CONSISTENCY_SQL,
      'BEGIN',
      'COMMIT'
    ]);

    // 4. snapshot 单独请求：强一致主会话 + 事务级 REPEATABLE READ
    const afterMajority = conn.queries.length;
    await runInTransaction(async () => 'snapshot', {
      readConsistency: 'snapshot',
      timeoutMs: 10_000
    });
    expect(conn.queries.slice(afterMajority)).toEqual([
      OCEANBASE_READ_CONSISTENCY_QUERY_SQL,
      OCEANBASE_STRONG_READ_CONSISTENCY_SQL,
      OCEANBASE_CONSISTENT_SNAPSHOT_ISOLATION_SQL,
      'BEGIN',
      'COMMIT'
    ]);

    // 5. 显式 default：无额外一致性 SQL
    const afterSnapshot = conn.queries.length;
    await runInTransaction(async () => 'explicit-default', {
      readConsistency: 'default',
      writeDurability: 'default',
      timeoutMs: 10_000
    });
    expect(conn.queries.slice(afterSnapshot)).toEqual(['BEGIN', 'COMMIT']);
    expect(conn.released).toBe(5);
    expect(conn.destroyed).toBe(0);
  });

  it('restores original WEAK session read consistency after commit and rollback while keeping the pooled connection', async () => {
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText === OCEANBASE_READ_CONSISTENCY_QUERY_SQL) {
        cb(null, [{ readConsistency: 'WEAK' }]);
        return;
      }
      cb(null, []);
    });
    const deps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      queryTimeoutMs: 5_000,
      trxTimeoutMs: 10_000
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      ...deps
    });

    // 1. 提交组：事务内强读+RR，提交后按清理预算恢复原始 WEAK
    await runInTransaction(async () => 'committed', {
      readConsistency: 'snapshot',
      writeDurability: 'majority',
      timeoutMs: 10_000
    });
    const conn = mysql2Mocks.createdConnections[0]!;
    expect(conn.queries.slice(-6)).toEqual([
      OCEANBASE_READ_CONSISTENCY_QUERY_SQL,
      OCEANBASE_STRONG_READ_CONSISTENCY_SQL,
      OCEANBASE_CONSISTENT_SNAPSHOT_ISOLATION_SQL,
      'BEGIN',
      'COMMIT',
      buildOceanBaseReadConsistencySql('WEAK')
    ]);
    expect(conn.released).toBe(1);
    expect(conn.destroyed).toBe(0);

    // 2. 回滚组：复用同一物理连接，回滚后同样恢复原始 WEAK
    const afterCommit = conn.queries.length;
    await expect(
      runInTransaction(
        async () => {
          throw new Error('biz-rollback');
        },
        {
          readConsistency: 'snapshot',
          writeDurability: 'majority',
          timeoutMs: 10_000
        }
      )
    ).rejects.toThrow('biz-rollback');
    expect(conn.queries.slice(afterCommit)).toEqual([
      OCEANBASE_READ_CONSISTENCY_QUERY_SQL,
      OCEANBASE_STRONG_READ_CONSISTENCY_SQL,
      OCEANBASE_CONSISTENT_SNAPSHOT_ISOLATION_SQL,
      'BEGIN',
      'ROLLBACK',
      buildOceanBaseReadConsistencySql('WEAK')
    ]);
    expect(mysql2Mocks.createdConnections).toHaveLength(1);
    expect(conn.released).toBe(2);
    expect(conn.destroyed).toBe(0);

    // 3. 后续默认事务复用同一连接，不再读写一致性会话变量（保持既有行为）
    const afterRollback = conn.queries.length;
    await runInTransaction(async () => 'default', { timeoutMs: 10_000 });
    expect(conn.queries.slice(afterRollback)).toEqual(['BEGIN', 'COMMIT']);
    expect(conn.released).toBe(3);
  });

  it('destroys connection when restoring original read consistency fails while preserving confirmed commit result', async () => {
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText === OCEANBASE_READ_CONSISTENCY_QUERY_SQL) {
        cb(null, [{ readConsistency: 'WEAK' }]);
        return;
      }
      if (sqlText === buildOceanBaseReadConsistencySql('WEAK')) {
        cb(new Error('restore weak failed'));
        return;
      }
      cb(null, []);
    });
    const deps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      queryTimeoutMs: 5_000,
      trxTimeoutMs: 10_000
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      ...deps
    });

    await expect(
      runInTransaction(async () => 'committed', {
        readConsistency: 'snapshot',
        timeoutMs: 10_000
      })
    ).resolves.toBe('committed');
    const conn = mysql2Mocks.createdConnections[0]!;
    expect(conn.queries).toContain(buildOceanBaseReadConsistencySql('WEAK'));
    expect(conn.destroyed).toBe(1);
    expect(conn.released).toBe(0);
  });

  it('classifies pre-BEGIN consistency SQL 4012 errors as pre-commit timeouts while COMMIT 4012 remains outcome unknown and unretried', async () => {
    // 1. 两条新一致性设置语句返回 4012：均为提交前超时，无 BEGIN、回调 0 次、连接销毁且不重试
    for (const targetSql of [
      OCEANBASE_STRONG_READ_CONSISTENCY_SQL,
      OCEANBASE_CONSISTENT_SNAPSHOT_ISOLATION_SQL
    ]) {
      await closeDbRuntime();
      mysql2Mocks.reset((sqlText, _conn, cb) => {
        if (sqlText === OCEANBASE_READ_CONSISTENCY_QUERY_SQL) {
          cb(null, [{ readConsistency: 'STRONG' }]);
          return;
        }
        if (sqlText === targetSql) {
          cb(Object.assign(new Error('query timeout'), { errno: 4012 }));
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
      const callback = vi.fn(async () => 'never');
      let caught: unknown;
      try {
        await runInTransaction(callback, {
          readConsistency: 'snapshot',
          writeDurability: 'majority',
          timeoutMs: 10_000
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, targetSql).toBeInstanceOf(DbTransactionTimeoutError);
      if (!(caught instanceof DbTransactionTimeoutError)) {
        throw new Error(`unexpected error for ${targetSql}`);
      }
      expect(caught, targetSql).not.toBeInstanceOf(DbTransactionOutcomeUnknownError);
      expect(hasDbErrorCode(caught.cause, 4012), targetSql).toBe(true);
      expect(callback, targetSql).not.toHaveBeenCalled();
      const conn = mysql2Mocks.createdConnections[0]!;
      expect(conn.queries, targetSql).toContain(targetSql);
      expect(conn.queries, targetSql).not.toContain('BEGIN');
      expect(conn.destroyed, targetSql).toBe(1);
      expect(conn.released, targetSql).toBe(0);
    }

    // 2. 对照：COMMIT 返回 4012 仍上报提交结果未知且严禁重试
    await closeDbRuntime();
    let commitAttempts = 0;
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText === OCEANBASE_READ_CONSISTENCY_QUERY_SQL) {
        cb(null, [{ readConsistency: 'STRONG' }]);
        return;
      }
      if (sqlText === 'COMMIT') {
        cb(Object.assign(new Error('commit timeout'), { errno: 4012 }));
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
    await expect(
      runInTransaction(
        async () => {
          commitAttempts += 1;
          return 'committed';
        },
        { writeDurability: 'majority', timeoutMs: 10_000 }
      )
    ).rejects.toBeInstanceOf(DbTransactionOutcomeUnknownError);
    expect(commitAttempts).toBe(1);
    const commitConn = mysql2Mocks.createdConnections[0]!;
    expect(commitConn.destroyed).toBe(1);
    expect(commitConn.released).toBe(0);
  });

  it('destroys connection without sending BEGIN when pre-BEGIN consistency SQL fails or times out', async () => {
    // 1. 强一致会话设置失败：销毁连接并原样抛出，不发送 BEGIN/COMMIT/ROLLBACK
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText === OCEANBASE_READ_CONSISTENCY_QUERY_SQL) {
        cb(null, [{ readConsistency: 'STRONG' }]);
        return;
      }
      if (sqlText === OCEANBASE_STRONG_READ_CONSISTENCY_SQL) {
        cb(new Error('read consistency denied'));
        return;
      }
      cb(null, []);
    });
    const deps1 = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      queryTimeoutMs: 5_000,
      trxTimeoutMs: 10_000
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      ...deps1
    });

    await expect(
      runInTransaction(async () => 'never', {
        writeDurability: 'majority',
        timeoutMs: 10_000
      })
    ).rejects.toThrow('read consistency denied');
    const failedConn = mysql2Mocks.createdConnections[0]!;
    expect(failedConn.queries).toContain(OCEANBASE_READ_CONSISTENCY_QUERY_SQL);
    expect(failedConn.queries).toContain(OCEANBASE_STRONG_READ_CONSISTENCY_SQL);
    expect(failedConn.queries).not.toContain('BEGIN');
    expect(failedConn.queries).not.toContain('COMMIT');
    expect(failedConn.queries).not.toContain('ROLLBACK');
    expect(failedConn.destroyed).toBe(1);
    expect(failedConn.released).toBe(0);

    // 2. 快照隔离设置超时：用 fake timers 精确推进到截止点并验证迟到回调，不依赖机器调度速度
    await closeDbRuntime();
    vi.useFakeTimers();
    try {
      let snapshotIsolationCallback: ((err: unknown, result?: unknown) => void) | undefined;
      let resolveSnapshotIsolationStarted!: () => void;
      const snapshotIsolationStarted = new Promise<void>((resolve) => {
        resolveSnapshotIsolationStarted = resolve;
      });
      mysql2Mocks.reset((sqlText, _conn, cb) => {
        if (sqlText === OCEANBASE_READ_CONSISTENCY_QUERY_SQL) {
          cb(null, [{ readConsistency: 'STRONG' }]);
          return;
        }
        if (sqlText === OCEANBASE_CONSISTENT_SNAPSHOT_ISOLATION_SQL) {
          snapshotIsolationCallback = cb;
          resolveSnapshotIsolationStarted();
          return;
        }
        cb(null, []);
      });
      const deps2 = createOceanBaseRuntimeDeps({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        queryTimeoutMs: 5_000,
        trxTimeoutMs: 10_000
      });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        ...deps2
      });
      const txPromise = runInTransaction(async () => 'never', {
        readConsistency: 'snapshot',
        timeoutMs: 80
      });
      const rejection = expect(txPromise).rejects.toBeInstanceOf(DbTransactionTimeoutError);
      await snapshotIsolationStarted;
      await vi.advanceTimersByTimeAsync(80);
      await rejection;
      // 迟到回调不得重新发送 BEGIN 或二次销毁连接
      snapshotIsolationCallback?.(null, []);
      await vi.advanceTimersByTimeAsync(500);
      const timeoutConn = mysql2Mocks.createdConnections[0]!;
      expect(timeoutConn.queries).toContain(OCEANBASE_READ_CONSISTENCY_QUERY_SQL);
      expect(timeoutConn.queries).toContain(OCEANBASE_STRONG_READ_CONSISTENCY_SQL);
      expect(timeoutConn.queries).toContain(OCEANBASE_CONSISTENT_SNAPSHOT_ISOLATION_SQL);
      expect(timeoutConn.queries).not.toContain('BEGIN');
      expect(timeoutConn.destroyed).toBe(1);
      expect(timeoutConn.released).toBe(0);
    } finally {
      await closeDbRuntime();
      vi.useRealTimers();
    }
  });
});
