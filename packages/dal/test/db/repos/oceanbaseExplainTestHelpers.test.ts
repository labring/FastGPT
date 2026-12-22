import { sql } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineRepoToken } from '@fastgpt/dal/db/container';
import { DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dbTransaction from '@fastgpt/dal/db/transaction';
import {
  assertOceanBaseExplainEntries,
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

describe('assertOceanBaseExplainEntries', () => {
  it('validates count, prefix, sqlIncludes/sqlExcludes, rejects TABLE FULL SCAN, and anchors table/alias scans', async () => {
    const { db } = createMockOceanBaseKysely((query) => {
      if (query.sql.startsWith('EXPLAIN ')) {
        return {
          rows: [
            { 'Query Plan': '|0 |NESTED-LOOP OUTER JOIN|' },
            { 'Query Plan': '|1 | TABLE GET | agent_skills |' },
            { 'Query Plan': '|2 | TABLE RANGE SCAN | agent_skill_categories(PRIMARY) |' }
          ]
        };
      }
      return { rows: [] };
    });

    const { captureNonTx, explainQueries } = createOceanBaseExplainCapture<DemoDatabase>({
      executor: db,
      repoToken: DemoRepoToken
    });
    const captured = await captureNonTx(async () => {
      await db.selectFrom('demo_items').select('_id').where('name', '=', 'alpha').execute();
    });

    await assertOceanBaseExplainEntries({
      captured,
      explainQueries,
      label: 'join ok',
      rules: [
        {
          sqlPrefix: 'select',
          sqlIncludes: /where `name` = \?/i,
          sqlExcludes: /left\s+join/i,
          scans: [
            { table: 'agent_skills', index: 'PRIMARY' },
            { table: 'agent_skill_categories', index: 'PRIMARY' }
          ],
          label: 'join ok'
        }
      ]
    });

    // 目标表名不匹配时即使其他表命中 PRIMARY 也必须失败，且不放行带后缀的同名表
    await expect(
      assertOceanBaseExplainEntries({
        captured,
        explainQueries,
        label: 'wrong table',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: 'agent_skill', index: 'PRIMARY' }],
            label: 'wrong table'
          }
        ]
      })
    ).rejects.toThrow(/scan agent_skill using PRIMARY/);

    // 显式排除 SQL 模式生效
    await expect(
      assertOceanBaseExplainEntries({
        captured,
        explainQueries,
        label: 'excluded sql',
        rules: [
          {
            sqlPrefix: 'select',
            sqlExcludes: /demo_items/i,
            scans: [{ table: 'agent_skills', index: 'PRIMARY' }],
            label: 'excluded sql'
          }
        ]
      })
    ).rejects.toThrow(/not to match/);

    // 空 scans 规则必须 fail-closed
    await expect(
      assertOceanBaseExplainEntries({
        captured,
        explainQueries,
        label: 'empty scans',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [],
            label: 'empty scans'
          }
        ]
      })
    ).rejects.toThrow(/at least one table\/index scan rule/);

    // TABLE FULL SCAN 与语句数量不匹配均必须拒绝
    await expect(
      assertOceanBaseExplainEntries({
        captured,
        explainQueries: async () => [
          { sql: 'select 1', plan: '|0 |TABLE FULL SCAN | agent_skills |' }
        ],
        label: 'full scan',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: 'agent_skills', index: 'PRIMARY' }],
            label: 'full scan'
          }
        ]
      })
    ).rejects.toThrow(/avoid TABLE FULL SCAN/);

    // TABLE GET 带二级索引括号语法且严格锚定表别名
    await assertOceanBaseExplainEntries({
      captured,
      explainQueries: async () => [
        {
          sql: 'select 1',
          plan: '|0 |TABLE GET | r(fg_demo_key, REVERSE) |'
        }
      ],
      label: 'secondary get alias',
      rules: [
        {
          sqlPrefix: 'select',
          scans: [{ table: 'r', index: 'fg_demo_key' }],
          label: 'secondary get alias'
        }
      ]
    });

    await expect(
      assertOceanBaseExplainEntries({
        captured,
        explainQueries: async () => [
          {
            sql: 'select 1',
            plan: '|0 |TABLE RANGE SCAN | other_table(fg_demo_key) |'
          }
        ],
        label: 'wrong table secondary',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: 'agent_skills', index: 'fg_demo_key' }],
            label: 'wrong table secondary'
          }
        ]
      })
    ).rejects.toThrow(/scan agent_skills using fg_demo_key/);

    await expect(
      assertOceanBaseExplainEntries({
        captured,
        explainQueries: async () => [],
        label: 'count mismatch',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: 'agent_skills', index: 'PRIMARY' }],
            label: 'count mismatch'
          }
        ]
      })
    ).rejects.toThrow(/capture 1 non-INSERT SQL statements, got 0/);
  });

  it('rejects empty rules, empty table/index names, undeclared extra scans, and ignores Outputs & filters text', async () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const { captureNonTx } = createOceanBaseExplainCapture<DemoDatabase>({
      executor: db,
      repoToken: DemoRepoToken
    });
    const captured = await captureNonTx(async () => {
      await db.selectFrom('demo_items').select('_id').where('name', '=', 'alpha').execute();
    });

    await expect(
      assertOceanBaseExplainEntries({
        captured,
        explainQueries: async () => [],
        label: 'empty rules',
        rules: []
      })
    ).rejects.toThrow(/at least one EXPLAIN rule/);

    await expect(
      assertOceanBaseExplainEntries({
        captured,
        explainQueries: async () => [{ sql: 'select 1', plan: '|0 |TABLE GET | agent_skills |' }],
        label: 'empty table',
        rules: [{ sqlPrefix: 'select', scans: [{ table: '  ', index: 'PRIMARY' }], label: 'empty' }]
      })
    ).rejects.toThrow(/table name to be non-empty/);

    await expect(
      assertOceanBaseExplainEntries({
        captured,
        explainQueries: async () => [{ sql: 'select 1', plan: '|0 |TABLE GET | agent_skills |' }],
        label: 'empty index',
        rules: [
          { sqlPrefix: 'select', scans: [{ table: 'agent_skills', index: [''] }], label: 'empty' }
        ]
      })
    ).rejects.toThrow(/index name.*to be non-empty/);

    // 截断 Outputs & filters 之后文本，避免注释/过滤器里的 TABLE FULL SCAN 伪造失败或伪造命中
    await assertOceanBaseExplainEntries({
      captured,
      explainQueries: async () => [
        {
          sql: 'select 1',
          plan: [
            '|0 |TABLE RANGE SCAN | agent_skills(fg_as_team_del_id) |',
            'Outputs & filters:',
            '  comment mentions TABLE FULL SCAN and TABLE GET | fake_table |'
          ].join('\n')
        }
      ],
      label: 'outputs truncated',
      rules: [
        {
          sqlPrefix: 'select',
          scans: [{ table: 'agent_skills', index: 'fg_as_team_del_id' }],
          label: 'outputs truncated'
        }
      ]
    });

    // 计划树外的非算子文本不能通过断言
    await expect(
      assertOceanBaseExplainEntries({
        captured,
        explainQueries: async () => [
          {
            sql: 'select 1',
            plan: 'TABLE GET | agent_skills(PRIMARY) |'
          }
        ],
        label: 'non-tree line rejected',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: 'agent_skills', index: 'PRIMARY' }],
            label: 'non-tree line rejected'
          }
        ]
      })
    ).rejects.toThrow(/at least one scan operator/);

    // 计划树出现未声明的额外扫描算子必须失败
    await expect(
      assertOceanBaseExplainEntries({
        captured,
        explainQueries: async () => [
          {
            sql: 'select 1',
            plan: [
              '|0 |NESTED-LOOP OUTER JOIN | |',
              '|1 | TABLE GET | agent_skills |',
              '|2 | TABLE RANGE SCAN | extra_table(PRIMARY) |'
            ].join('\n')
          }
        ],
        label: 'undeclared scan',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: 'agent_skills', index: 'PRIMARY' }],
            label: 'undeclared scan'
          }
        ]
      })
    ).rejects.toThrow(/undeclared/);
  });
});
