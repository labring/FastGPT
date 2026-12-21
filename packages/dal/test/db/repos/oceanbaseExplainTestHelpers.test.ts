import { sql } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineRepoToken } from '@fastgpt/dal/db/container';
import { DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dbTransaction from '@fastgpt/dal/db/transaction';
import {
  assertOceanBasePlanNoFullTableScan,
  createMockOceanBaseKysely,
  createOceanBaseExplainCapture
} from '@fastgpt/dal/testing';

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

    const originalExecuteQuery = db.getExecutor().executeQuery;
    const originalStream = db.getExecutor().stream;
    const { captureNonTx, explainQueries } = createOceanBaseExplainCapture<DemoDatabase>({
      executor: db,
      repoToken: DemoRepoToken
    });

    const captured = await captureNonTx(async () => {
      await db.insertInto('demo_items').values({ _id: '1', name: 'a' }).execute();
      await db.selectFrom('demo_items').select('_id').where('name', '=', 'alpha').execute();
      for await (const _chunk of db
        .selectFrom('demo_items')
        .select('_id')
        .where('name', '=', 'beta')
        .stream()) {
        // consume stream
      }
      await db.selectFrom('demo_items').select('_id').where('name', '=', 'gamma').execute();
    });
    expect(captured).toHaveLength(4);
    expect(captured.map((query) => query.parameters)).toEqual([
      ['1', 'a'],
      ['alpha'],
      ['beta'],
      ['gamma']
    ]);

    const plans = await explainQueries(captured);
    expect(plans).toEqual([
      {
        sql: 'select `_id` from `demo_items` where `name` = ?',
        plan: 'TABLE RANGE SCAN\nidx: fg_demo_name'
      },
      {
        sql: 'select `_id` from `demo_items` where `name` = ?',
        plan: 'TABLE RANGE SCAN\nidx: fg_demo_name'
      },
      {
        sql: 'select `_id` from `demo_items` where `name` = ?',
        plan: 'TABLE RANGE SCAN\nidx: fg_demo_name'
      }
    ]);
    expect(explainParams).toEqual([
      {
        sql: 'EXPLAIN select `_id` from `demo_items` where `name` = ?',
        parameters: ['alpha']
      },
      {
        sql: 'EXPLAIN select `_id` from `demo_items` where `name` = ?',
        parameters: ['beta']
      },
      {
        sql: 'EXPLAIN select `_id` from `demo_items` where `name` = ?',
        parameters: ['gamma']
      }
    ]);

    // 异常时必须恢复 executeQuery 与 stream 方法，不能影响后续调用
    await expect(
      captureNonTx(async () => {
        throw new Error('non-tx boom');
      })
    ).rejects.toThrow('non-tx boom');
    expect(db.getExecutor().executeQuery).toBe(originalExecuteQuery);
    expect(db.getExecutor().stream).toBe(originalStream);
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

    const originalExecuteQuery = db.getExecutor().executeQuery;
    const originalStream = db.getExecutor().stream;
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
    expect(db.getExecutor().executeQuery).toBe(originalExecuteQuery);
    expect(db.getExecutor().stream).toBe(originalStream);

    // 非哨兵意外异常必须原样上抛且恢复执行器方法
    const unexpectedError = new Error('unexpected repo failure');
    await expect(
      captureRolledBackTx(async () => {
        await sql`SELECT 1`.execute(db);
        throw unexpectedError;
      })
    ).rejects.toBe(unexpectedError);
    expect(db.getExecutor().executeQuery).toBe(originalExecuteQuery);
    expect(db.getExecutor().stream).toBe(originalStream);

    // 与哨兵同文案的普通 Error 也不能被误吞
    const sameMessageError = new Error('rollback explain capture');
    await expect(
      captureRolledBackTx(async () => {
        throw sameMessageError;
      })
    ).rejects.toBe(sameMessageError);
  });

  it('rejects disallowed TABLE FULL SCAN plans and only allows explicit covering index scans without index back', async () => {
    const coveringPlan = [
      '|ID|OPERATOR         |NAME                                        |EST.ROWS|EST.TIME(us)|',
      '|0 |SCALAR GROUP BY  |                                            |1       |40          |',
      '|1 |└─TABLE FULL SCAN|bill_invoices(fg_bill_inv_status_create_id) |122     |35          |',
      '1 - output([1]), is_index_back=false, access([bill_invoices.status])'
    ].join('\n');
    const bareBaseTablePlan = [
      '|ID|OPERATOR        |NAME           |EST.ROWS|EST.TIME(us)|',
      '|0 |TABLE FULL SCAN |bill_invoices  |122     |50          |',
      '0 - output([bill_invoices._id]), is_index_back=false'
    ].join('\n');
    const indexBackPlan = coveringPlan.replace('is_index_back=false', 'is_index_back=true');

    expect(() =>
      assertOceanBasePlanNoFullTableScan({
        sql: 'SELECT count(*) FROM bill_invoices',
        plan: coveringPlan
      })
    ).toThrow(/TABLE FULL SCAN/i);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: 'SELECT count(*) FROM bill_invoices', plan: bareBaseTablePlan },
        {
          allowedCoveringIndexes: [
            { table: 'bill_invoices', indexNames: ['fg_bill_inv_status_create_id'] }
          ]
        }
      )
    ).toThrow(/disallowed TABLE FULL SCAN/i);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: 'SELECT count(*) FROM bill_invoices', plan: indexBackPlan },
        {
          allowedCoveringIndexes: [
            { table: 'bill_invoices', indexNames: ['fg_bill_inv_status_create_id'] }
          ]
        }
      )
    ).toThrow(/is_index_back=false/i);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: 'SELECT count(*) FROM bill_invoices', plan: coveringPlan },
        {
          allowedCoveringIndexes: [
            { table: 'bill_invoices', indexNames: ['fg_bill_inv_status_create_id'] }
          ]
        }
      )
    ).not.toThrow();

    // 即使目标索引命中且带 limit(20)，计划中多出另一张表的 TABLE FULL SCAN 也必须被逐算子守卫拒绝（无论是否回表）。
    const extraTableScanCoveringPlan = [
      '|ID|OPERATOR          |NAME                         |EST.ROWS|EST.TIME(us)|',
      '|0 |NESTED-LOOP JOIN  |                             |20      |80          |',
      '|1 |├─TABLE FULL SCAN |teams(fg_teams_create_id,Reverse)|20  |30          |',
      '|2 |└─TABLE FULL SCAN |other_table                  |100     |50          |',
      '1 - output([teams._id]), is_index_back=false, limit(20)',
      '2 - output([other_table._id]), is_index_back=false'
    ].join('\n');
    const extraTableScanIndexBackPlan = extraTableScanCoveringPlan.replace(
      '1 - output([teams._id]), is_index_back=false, limit(20)',
      '1 - output([teams._id]), is_index_back=true, limit(20)'
    );
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql: 'SELECT * FROM teams ORDER BY create_time DESC, _id DESC LIMIT 20',
          plan: extraTableScanCoveringPlan
        },
        {
          allowedCoveringIndexes: [{ table: 'teams', indexNames: ['fg_teams_create_id'] }]
        }
      )
    ).toThrow(/disallowed TABLE FULL SCAN on "other_table"/i);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql: 'SELECT * FROM teams ORDER BY create_time DESC, _id DESC LIMIT 20',
          plan: extraTableScanIndexBackPlan
        },
        {
          allowedCoveringIndexes: [{ table: 'teams', indexNames: ['fg_teams_create_id'] }]
        }
      )
    ).toThrow(/is_index_back=false/i);

    const { db } = createMockOceanBaseKysely((query) => {
      if (query.sql.startsWith('EXPLAIN ')) {
        return { rows: [{ 'Query Plan': bareBaseTablePlan }] };
      }
      return { rows: [] };
    });
    const { captureNonTx, explainQueries } = createOceanBaseExplainCapture<DemoDatabase>({
      executor: db,
      repoToken: DemoRepoToken
    });
    const captured = await captureNonTx(() => db.selectFrom('demo_items').select('_id').execute());
    await expect(explainQueries(captured)).rejects.toThrow(/TABLE FULL SCAN/i);

    expect(() =>
      assertOceanBasePlanNoFullTableScan({
        sql: 'SELECT 1 FROM demo_items',
        plan: '   \n  '
      })
    ).toThrow(/empty plan/i);
  });

  it('forwards datasource to runInTransaction inside captureRolledBackTx', async () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const { captureRolledBackTx } = createOceanBaseExplainCapture<DemoDatabase>({
      executor: db,
      repoToken: DemoRepoToken,
      datasource: 'log'
    });
    const runSpy = vi.spyOn(dbTransaction, 'runInTransaction').mockResolvedValueOnce(undefined);
    try {
      await captureRolledBackTx(async () => undefined);

      expect(runSpy).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ repos: [DemoRepoToken], datasource: 'log' })
      );
    } finally {
      runSpy.mockRestore();
    }
  });
});
