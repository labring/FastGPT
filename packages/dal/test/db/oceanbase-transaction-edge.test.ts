import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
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

    // 2. COMMIT 耗时跨越本地 deadline 后服务端返回 6002 -> 归类为不可重试的 DbTransactionTimeoutError
    await closeDbRuntime();
    mysql2Mocks.reset((sqlText, _conn, cb) => {
      if (sqlText === 'COMMIT') {
        setTimeout(() => {
          cb(Object.assign(new Error('Transaction rollbacked'), { errno: 6002 }));
        }, 120);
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
          await new Promise((resolve) => setTimeout(resolve, 60));
        },
        { timeoutMs: 100, retryBackoffBaseMs: 0 }
      )
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DbTransactionTimeoutError || err instanceof DbTransactionOutcomeUnknownError
    );
    expect(attempts2).toBe(1);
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
