import { sql } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineRepoToken } from '@fastgpt/dal/db/container';
import { DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { createOceanBaseExplainCapture } from './oceanbaseExplainTestHelpers';

type DemoDatabase = {
  demo_items: {
    _id: string;
    name: string;
  };
};

const DemoRepoToken = defineRepoToken<{ kind: 'demo' }>('DemoRepo', {
  mongo: () => ({ kind: 'demo' }),
  oceanbase: () => ({ kind: 'demo' })
});

describe('createOceanBaseExplainCapture', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('captures non-tx SQL, restores spy on throw, skips INSERTs, and forwards bound params to EXPLAIN', async () => {
    const explainParams: unknown[] = [];
    const { db } = createMockOceanBaseKysely((query) => {
      if (query.sql.startsWith('EXPLAIN ')) {
        explainParams.push({ sql: query.sql, parameters: [...query.parameters] });
        return {
          rows: [{ 'Query Plan': 'TABLE RANGE SCAN' }, { 'Query Plan': 'idx: fg_demo_name' }]
        };
      }
      return { rows: [{ _id: '1' }] };
    });

    const { captureNonTx, explainQueries } = createOceanBaseExplainCapture<DemoDatabase>({
      executor: db,
      repoToken: DemoRepoToken
    });

    const captured = await captureNonTx(async () => {
      await db.insertInto('demo_items').values({ _id: '1', name: 'a' }).execute();
      await db.selectFrom('demo_items').select('_id').where('name', '=', 'alpha').execute();
    });
    expect(captured).toHaveLength(2);

    const plans = await explainQueries(captured);
    expect(plans).toEqual([
      {
        sql: 'select `_id` from `demo_items` where `name` = ?',
        plan: 'TABLE RANGE SCAN\nidx: fg_demo_name'
      }
    ]);
    expect(explainParams).toEqual([
      {
        sql: 'EXPLAIN select `_id` from `demo_items` where `name` = ?',
        parameters: ['alpha']
      }
    ]);

    // 异常时必须恢复 executeQuery spy，不能影响后续调用
    await expect(
      captureNonTx(async () => {
        throw new Error('non-tx boom');
      })
    ).rejects.toThrow('non-tx boom');
    expect(vi.isMockFunction(db.getExecutor().executeQuery)).toBe(false);
  });

  it('rolls back captured tx via sentinel, keeps only the last attempt on retry, and rethrows unexpected errors', async () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const txLifecycle: string[] = [];
    let attempt = 0;

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => {
        txLifecycle.push('begin');
        try {
          const result = await execute(db);
          txLifecycle.push('commit');
          return result;
        } catch (error) {
          txLifecycle.push('rollback');
          throw error;
        }
      }
    });

    const { captureRolledBackTx } = createOceanBaseExplainCapture<DemoDatabase>({
      executor: db,
      repoToken: DemoRepoToken
    });

    // 冲突重试时仅返回最终被回滚那次尝试的 SQL，且通过内部哨兵回滚
    const captured = await captureRolledBackTx(async () => {
      attempt += 1;
      await db
        .selectFrom('demo_items')
        .select('_id')
        .where('name', '=', `try-${attempt}`)
        .execute();
      if (attempt === 1) {
        throw new DbTransactionConflictError('transient conflict');
      }
    });
    expect(attempt).toBe(2);
    expect(txLifecycle).toEqual(['begin', 'rollback', 'begin', 'rollback']);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.parameters).toEqual(['try-2']);
    expect(vi.isMockFunction(db.getExecutor().executeQuery)).toBe(false);

    // 非哨兵意外异常必须原样上抛且恢复 spy
    const unexpectedError = new Error('unexpected repo failure');
    await expect(
      captureRolledBackTx(async () => {
        await sql`SELECT 1`.execute(db);
        throw unexpectedError;
      })
    ).rejects.toBe(unexpectedError);
    expect(vi.isMockFunction(db.getExecutor().executeQuery)).toBe(false);

    // 与哨兵同文案的普通 Error 也不能被误吞
    const sameMessageError = new Error('rollback explain capture');
    await expect(
      captureRolledBackTx(async () => {
        throw sameMessageError;
      })
    ).rejects.toBe(sameMessageError);
  });
});
