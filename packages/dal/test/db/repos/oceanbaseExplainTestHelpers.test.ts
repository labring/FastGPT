import { CompiledQuery, sql } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineRepoToken } from '@fastgpt/dal/db/container';
import { DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dbTransaction from '@fastgpt/dal/db/transaction';
import {
  assertOceanBaseExplainEntries,
  assertOceanBasePlanNoFullTableScan,
  createMockOceanBaseKysely,
  createOceanBaseExplainCapture,
  explainCapturedOceanBaseQueries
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

describe('narrow unfiltered TABLE FULL SCAN exceptions', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  const teamSubscriptionCountPlan = [
    '|ID|OPERATOR        |NAME                                       |EST.ROWS|EST.TIME(us)|',
    '|0 |SCALAR GROUP BY |                                           |1       |40          |',
    '|1 |└─TABLE FULL SCAN|team_subscriptions(fg_tsub_team_std_level) |600     |35          |',
    '1 - output([T_FUN_COUNT(*)]), is_index_back=false, pushdown_aggregation([T_FUN_COUNT(*)])'
  ].join('\n');

  const teamSubscriptionReversePlan = [
    '|ID|OPERATOR       |NAME                                        |EST.ROWS|EST.TIME(us)|',
    '|0 |TABLE FULL SCAN|team_subscriptions(fg_tsub_start_id,Reverse)|10      |55          |',
    '0 - output([team_subscriptions._id]), limit(10), is_index_back=true'
  ].join('\n');

  it('allows only unfiltered exact COUNT(*) covering index pushdown when explicitly declared', () => {
    const sql = 'select count(*) as `count` from `team_subscriptions`';
    const entry = { sql, plan: teamSubscriptionCountPlan };

    expect(() => assertOceanBasePlanNoFullTableScan(entry)).toThrow(/TABLE FULL SCAN/i);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(entry, { allowedUnfilteredFullScans: {} })
    ).toThrow(/TABLE FULL SCAN/i);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(entry, {
        allowedUnfilteredFullScans: { exactCount: [{ table: 'team_subscriptions' }] }
      })
    ).not.toThrow();
    expect(() =>
      assertOceanBasePlanNoFullTableScan(entry, {
        allowedUnfilteredFullScans: {
          exactCount: [{ table: 'team_subscriptions' }],
          reversePagination: [{ table: 'team_subscriptions', indexNames: ['fg_tsub_start_id'] }]
        }
      })
    ).not.toThrow();
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql: 'SELECT COUNT(*) AS count FROM team_subscriptions;',
          plan: teamSubscriptionCountPlan
        },
        {
          allowedUnfilteredFullScans: {
            exactCount: [{ table: 'team_subscriptions', indexNames: ['fg_tsub_team_std_level'] }]
          }
        }
      )
    ).not.toThrow();

    // 带 WHERE / 非 COUNT(*) / 同名表的其他 SQL 形态一律拒绝
    for (const invalidSql of [
      'select count(*) as `count` from `team_subscriptions` where `team_id` = ?',
      'select count(*) as `count` from `team_subscriptions` group by `team_id`',
      'select count(1) as `count` from `team_subscriptions`',
      'select count(distinct `_id`) as `count` from `team_subscriptions`'
    ]) {
      expect(() =>
        assertOceanBasePlanNoFullTableScan(
          { sql: invalidSql, plan: teamSubscriptionCountPlan },
          {
            allowedUnfilteredFullScans: { exactCount: [{ table: 'team_subscriptions' }] }
          }
        )
      ).toThrow(/unfiltered COUNT\(\*\) exception/);
    }

    // 缺少索引下推聚合、回表、SORT、PRIMARY/裸表/未登记索引与多全扫算子均拒绝
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql,
          plan: teamSubscriptionCountPlan.replace(', pushdown_aggregation([T_FUN_COUNT(*)])', '')
        },
        { allowedUnfilteredFullScans: { exactCount: [{ table: 'team_subscriptions' }] } }
      )
    ).toThrow(/requires pushdown_aggregation/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql,
          plan: teamSubscriptionCountPlan.replace('is_index_back=false', 'is_index_back=true')
        },
        { allowedUnfilteredFullScans: { exactCount: [{ table: 'team_subscriptions' }] } }
      )
    ).toThrow(/requires is_index_back=false/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql,
          plan: teamSubscriptionCountPlan.replace('|0 |SCALAR GROUP BY |', '|0 |SORT            |')
        },
        { allowedUnfilteredFullScans: { exactCount: [{ table: 'team_subscriptions' }] } }
      )
    ).toThrow(/SORT/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql,
          plan: teamSubscriptionCountPlan.replace(
            'team_subscriptions(fg_tsub_team_std_level)',
            'team_subscriptions(PRIMARY)'
          )
        },
        { allowedUnfilteredFullScans: { exactCount: [{ table: 'team_subscriptions' }] } }
      )
    ).toThrow(/disallowed TABLE FULL SCAN/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql,
          plan: teamSubscriptionCountPlan.replace(
            'team_subscriptions(fg_tsub_team_std_level)',
            'team_subscriptions'
          )
        },
        { allowedUnfilteredFullScans: { exactCount: [{ table: 'team_subscriptions' }] } }
      )
    ).toThrow(/disallowed TABLE FULL SCAN/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql,
          plan: teamSubscriptionCountPlan.replace('fg_tsub_team_std_level', 'fg_tsub_other_index')
        },
        {
          allowedUnfilteredFullScans: {
            exactCount: [{ table: 'team_subscriptions', indexNames: ['fg_tsub_team_std_level'] }]
          }
        }
      )
    ).toThrow(/disallowed TABLE FULL SCAN/);

    const duplicateFullScanPlan = [
      '|ID|OPERATOR       |NAME                                       |EST.ROWS|EST.TIME(us)|',
      '|1 |TABLE FULL SCAN|team_subscriptions(fg_tsub_team_std_level)|600     |35          |',
      '|2 |TABLE FULL SCAN|team_subscriptions(fg_tsub_team_std_level)|600     |35          |',
      '1 - output([T_FUN_COUNT(*)]), is_index_back=false, pushdown_aggregation([T_FUN_COUNT(*)])',
      '2 - output([T_FUN_COUNT(*)]), is_index_back=false, pushdown_aggregation([T_FUN_COUNT(*)])'
    ].join('\n');
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql, plan: duplicateFullScanPlan },
        { allowedUnfilteredFullScans: { exactCount: [{ table: 'team_subscriptions' }] } }
      )
    ).toThrow(/only one TABLE FULL SCAN operator/);

    // 配置本身 fail-closed：即使计划无全扫，空表名、空索引列表、空索引名与非 fg_* 索引也拒绝
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: 'SELECT 1 FROM demo_items', plan: '|0 |TABLE RANGE SCAN | demo_items(PRIMARY) |' },
        { allowedUnfilteredFullScans: { exactCount: [{ table: '   ' }] } }
      )
    ).toThrow(/requires non-empty table name/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(entry, {
        allowedUnfilteredFullScans: {
          exactCount: [{ table: 'team_subscriptions', indexNames: [] }]
        }
      })
    ).toThrow(/at least one fg_\* index/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(entry, {
        allowedUnfilteredFullScans: {
          exactCount: [{ table: 'team_subscriptions', indexNames: ['  '] }]
        }
      })
    ).toThrow(/empty index name/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(entry, {
        allowedUnfilteredFullScans: {
          exactCount: [{ table: 'team_subscriptions', indexNames: ['PRIMARY'] }]
        }
      })
    ).toThrow(/only allows managed fg_\* secondary indexes/);
  });

  it('allows only unfiltered reverse pagination with Reverse index scan, limit(N), and no SORT', () => {
    const sql =
      'select `_id`, `start_time` from `team_subscriptions` order by `start_time` desc, `_id` desc limit ? offset ?';
    const entry = { sql, plan: teamSubscriptionReversePlan };

    expect(() => assertOceanBasePlanNoFullTableScan(entry)).toThrow(/TABLE FULL SCAN/i);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(entry, {
        allowedUnfilteredFullScans: {
          reversePagination: [{ table: 'team_subscriptions', indexNames: ['fg_tsub_start_id'] }]
        }
      })
    ).not.toThrow();
    expect(() =>
      assertOceanBasePlanNoFullTableScan(entry, {
        allowedUnfilteredFullScans: { reversePagination: [{ table: 'team_subscriptions' }] }
      })
    ).not.toThrow();
    expect(() =>
      assertOceanBasePlanNoFullTableScan(entry, {
        allowedUnfilteredFullScans: {
          exactCount: [{ table: 'team_subscriptions' }],
          reversePagination: [{ table: 'team_subscriptions', indexNames: ['fg_tsub_start_id'] }]
        }
      })
    ).not.toThrow();
    // 同一张表仅声明 exactCount 时，逆序分页 SQL 不得被 COUNT(*) 例外误放行
    expect(() =>
      assertOceanBasePlanNoFullTableScan(entry, {
        allowedUnfilteredFullScans: { exactCount: [{ table: 'team_subscriptions' }] }
      })
    ).toThrow(/unfiltered COUNT\(\*\) exception/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql: 'select `team_subscriptions`.`_id` from `team_subscriptions` order by `team_subscriptions`.`start_time` desc, `team_subscriptions`.`_id` desc limit 10 offset 10',
          plan: teamSubscriptionReversePlan
        },
        {
          allowedUnfilteredFullScans: {
            reversePagination: [{ table: 'team_subscriptions', indexNames: ['fg_tsub_start_id'] }]
          }
        }
      )
    ).not.toThrow();

    const teamsPlan = [
      '|ID|OPERATOR       |NAME                            |EST.ROWS|EST.TIME(us)|',
      '|0 |TABLE FULL SCAN|teams(fg_teams_create_id,Reverse)|20      |30          |',
      '0 - output([teams._id]), is_index_back=true, limit(20)'
    ].join('\n');
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql: 'SELECT * FROM teams ORDER BY create_time DESC, _id DESC LIMIT 20',
          plan: teamsPlan
        },
        {
          allowedUnfilteredFullScans: {
            reversePagination: [{ table: 'teams', indexNames: ['fg_teams_create_id'] }]
          }
        }
      )
    ).not.toThrow();

    // 带 WHERE（含伪谓词）、缺 _id 稳定副键、非全 DESC、缺 LIMIT 或投影含子查询一律拒绝
    for (const invalidSql of [
      'select `_id` from `team_subscriptions` where `team_id` = ? order by `start_time` desc, `_id` desc limit ? offset ?',
      'select `_id` from `team_subscriptions` where `start_time` is null or `start_time` is not null order by `start_time` desc, `_id` desc limit ? offset ?',
      'select `_id` from `team_subscriptions` order by `start_time` desc limit ? offset ?',
      'select `_id` from `team_subscriptions` order by `start_time` asc, `_id` asc limit ? offset ?',
      'select `_id` from `team_subscriptions` order by `start_time` desc, `_id` asc limit ? offset ?',
      'select `_id` from `team_subscriptions` order by `start_time` desc, `_id` desc',
      'select (select 1) as `x` from `team_subscriptions` order by `start_time` desc, `_id` desc limit ? offset ?'
    ]) {
      expect(() =>
        assertOceanBasePlanNoFullTableScan(
          { sql: invalidSql, plan: teamSubscriptionReversePlan },
          {
            allowedUnfilteredFullScans: { reversePagination: [{ table: 'team_subscriptions' }] }
          }
        )
      ).toThrow(/unfiltered reverse pagination exception/);
    }

    // 非 Reverse 索引扫、缺 limit(N)、SORT、PRIMARY/未登记索引、表不匹配与多算子均拒绝
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql, plan: teamSubscriptionReversePlan.replace(',Reverse', '') },
        {
          allowedUnfilteredFullScans: {
            reversePagination: [{ table: 'team_subscriptions' }]
          }
        }
      )
    ).toThrow(/unfiltered reverse pagination exception/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql, plan: teamSubscriptionReversePlan.replace(', limit(10)', '') },
        {
          allowedUnfilteredFullScans: {
            reversePagination: [{ table: 'team_subscriptions' }]
          }
        }
      )
    ).toThrow(/requires limit\(N\)/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql,
          plan: [
            '|ID|OPERATOR       |NAME                                        |EST.ROWS|EST.TIME(us)|',
            '|0 |SORT           |                                            |10      |80          |',
            '|1 |TABLE FULL SCAN|team_subscriptions(fg_tsub_start_id,Reverse)|10      |55          |',
            '1 - output([team_subscriptions._id]), limit(10), is_index_back=true'
          ].join('\n')
        },
        {
          allowedUnfilteredFullScans: {
            reversePagination: [{ table: 'team_subscriptions' }]
          }
        }
      )
    ).toThrow(/SORT/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql, plan: teamSubscriptionReversePlan.replace('fg_tsub_start_id', 'PRIMARY') },
        {
          allowedUnfilteredFullScans: {
            reversePagination: [{ table: 'team_subscriptions' }]
          }
        }
      )
    ).toThrow(/disallowed TABLE FULL SCAN/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql, plan: teamSubscriptionReversePlan.replace('fg_tsub_start_id', 'fg_tsub_other') },
        {
          allowedUnfilteredFullScans: {
            reversePagination: [{ table: 'team_subscriptions', indexNames: ['fg_tsub_start_id'] }]
          }
        }
      )
    ).toThrow(/disallowed TABLE FULL SCAN/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(entry, {
        allowedUnfilteredFullScans: {
          reversePagination: [{ table: 'teams', indexNames: ['fg_tsub_start_id'] }]
        }
      })
    ).toThrow(/disallowed TABLE FULL SCAN/);

    const duplicateReversePlan = [
      '|ID|OPERATOR       |NAME                                        |EST.ROWS|EST.TIME(us)|',
      '|0 |TABLE FULL SCAN|team_subscriptions(fg_tsub_start_id,Reverse)|10      |55          |',
      '|1 |TABLE FULL SCAN|team_subscriptions(fg_tsub_start_id,Reverse)|10      |55          |',
      '0 - output([team_subscriptions._id]), limit(10), is_index_back=true',
      '1 - output([team_subscriptions._id]), limit(10), is_index_back=true'
    ].join('\n');
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql, plan: duplicateReversePlan },
        {
          allowedUnfilteredFullScans: { reversePagination: [{ table: 'team_subscriptions' }] }
        }
      )
    ).toThrow(/only one TABLE FULL SCAN operator/);
  });

  it('rejects double-space/tab TABLE FULL SCAN consistently across plan and rule assertions', async () => {
    const demoCountPlan = [
      '|ID|OPERATOR        |NAME                      |EST.ROWS|EST.TIME(us)|',
      '|0 |SCALAR GROUP BY |                          |1       |40          |',
      '|1 |└─TABLE  FULL SCAN|demo_items(fg_demo_count) |120     |35          |',
      '1 - output([T_FUN_COUNT(*)]), is_index_back=false, pushdown_aggregation([T_FUN_COUNT(*)])'
    ].join('\n');
    const demoBarePlan = '|0 |TABLE\tFULL\tSCAN | demo_items |10|20|';
    const countSql = 'select count(*) as `count` from `demo_items`';
    const { db } = createMockOceanBaseKysely((query) => {
      if (query.sql.startsWith('EXPLAIN ')) {
        return { rows: [{ 'Query Plan': demoCountPlan }] };
      }
      return { rows: [{ count: '1' }] };
    });
    const { captureNonTx, explainQueries } = createOceanBaseExplainCapture<DemoDatabase>({
      executor: db,
      repoToken: DemoRepoToken
    });
    const captured = await captureNonTx(() =>
      db
        .selectFrom('demo_items')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .execute()
    );

    // 前置校验：多空格/制表符算子同样被识别，不传配置、传空对象或仅声明无关表均拒绝
    expect(() =>
      assertOceanBasePlanNoFullTableScan({ sql: countSql, plan: demoCountPlan })
    ).toThrow(/TABLE FULL SCAN/i);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: countSql, plan: demoCountPlan },
        { allowedUnfilteredFullScans: {} }
      )
    ).toThrow(/TABLE FULL SCAN/i);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: countSql, plan: demoCountPlan },
        { allowedUnfilteredFullScans: { exactCount: [{ table: 'other_table' }] } }
      )
    ).toThrow(/disallowed TABLE FULL SCAN/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: countSql, plan: demoCountPlan },
        { allowedUnfilteredFullScans: { exactCount: [{ table: 'demo_items' }] } }
      )
    ).not.toThrow();

    // 规则断言：自定义 explainQueries 回放双空格计划与带 WHERE 的制表符裸表计划均不得被空配置/无关表配置放行
    const rejectedConfigs = [
      {
        expected: /avoid TABLE FULL SCAN/,
        allowedUnfilteredFullScans: undefined
      },
      { expected: /avoid TABLE FULL SCAN/, allowedUnfilteredFullScans: {} },
      {
        expected: /disallowed TABLE FULL SCAN/,
        allowedUnfilteredFullScans: { exactCount: [{ table: 'other_table' }] }
      }
    ];
    for (const { expected, allowedUnfilteredFullScans } of rejectedConfigs) {
      await expect(
        assertOceanBaseExplainEntries({
          captured,
          explainQueries: async () => [{ sql: countSql, plan: demoCountPlan }],
          label: 'double-space full scan',
          allowedUnfilteredFullScans,
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: 'demo_items', index: 'fg_demo_count' }],
              label: 'double-space full scan'
            }
          ]
        })
      ).rejects.toThrow(expected);

      await expect(
        assertOceanBaseExplainEntries({
          captured,
          explainQueries: async () => [
            { sql: 'select * from `demo_items` where `name` = ?', plan: demoBarePlan }
          ],
          label: 'tab bare full scan',
          allowedUnfilteredFullScans,
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: 'demo_items', index: 'PRIMARY' }],
              label: 'tab bare full scan'
            }
          ]
        })
      ).rejects.toThrow(expected);
    }
    await expect(explainQueries(captured, { allowedUnfilteredFullScans: {} })).rejects.toThrow(
      /TABLE FULL SCAN/i
    );
    await expect(
      explainQueries(captured, {
        allowedUnfilteredFullScans: { exactCount: [{ table: 'other_table' }] }
      })
    ).rejects.toThrow(/disallowed TABLE FULL SCAN/);

    // 正确声明目标表时，多空格计划同样仅把校验通过的全扫算子纳入规则匹配
    await assertOceanBaseExplainEntries({
      captured,
      explainQueries: async () => [{ sql: countSql, plan: demoCountPlan }],
      label: 'double-space count allowed',
      allowedUnfilteredFullScans: { exactCount: [{ table: 'demo_items' }] },
      rules: [
        {
          sqlPrefix: 'select',
          sqlIncludes: /count\(\*\)/i,
          scans: [{ table: 'demo_items', index: 'fg_demo_count' }],
          label: 'double-space count allowed'
        }
      ]
    });
  });

  it('ignores TABLE FULL SCAN text in Outputs & filters for default and empty exception configs', async () => {
    const planWithOutputsMention = [
      '|ID|OPERATOR        |NAME                        |EST.ROWS|EST.TIME(us)|',
      '|0 |TABLE RANGE SCAN|demo_items(fg_demo_name_id) |1       |20          |',
      'Outputs & filters:',
      '  comment mentions TABLE FULL SCAN and TABLE GET | fake_table |'
    ].join('\n');
    const sql = 'select `_id` from `demo_items` where `name` = ?';

    expect(() =>
      assertOceanBasePlanNoFullTableScan({ sql, plan: planWithOutputsMention })
    ).not.toThrow();
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql, plan: planWithOutputsMention },
        { allowedUnfilteredFullScans: {} }
      )
    ).not.toThrow();

    // 计划树段内无法归属到标准算子行的全扫标记仍必须 fail-closed 拒绝
    expect(() =>
      assertOceanBasePlanNoFullTableScan({
        sql,
        plan: '|ID|OPERATOR|\nTABLE FULL SCAN | demo_items |'
      })
    ).toThrow(/unparseable TABLE FULL SCAN/i);

    const { db } = createMockOceanBaseKysely((query) => {
      if (query.sql.startsWith('EXPLAIN ')) {
        return { rows: [{ 'Query Plan': planWithOutputsMention }] };
      }
      return { rows: [] };
    });
    const { captureNonTx, explainQueries } = createOceanBaseExplainCapture<DemoDatabase>({
      executor: db,
      repoToken: DemoRepoToken
    });
    const captured = await captureNonTx(() =>
      db.selectFrom('demo_items').select('_id').where('name', '=', 'alpha').execute()
    );

    for (const allowedUnfilteredFullScans of [
      undefined,
      {},
      { exactCount: [{ table: 'other_table' }] }
    ]) {
      const plans = await explainQueries(captured, { allowedUnfilteredFullScans });
      expect(plans).toHaveLength(1);
      await assertOceanBaseExplainEntries({
        captured,
        explainQueries,
        label: 'outputs mention ignored',
        allowedUnfilteredFullScans,
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: 'demo_items', index: 'fg_demo_name_id' }],
            label: 'outputs mention ignored'
          }
        ]
      });
    }
  });

  it('rejects JSON-serialized plan entries returned by explainCapturedOceanBaseQueries when they contain full scans', async () => {
    const bareFullScanRows = [
      { 'Query Plan': '|ID|OPERATOR        |NAME      |EST.ROWS|EST.TIME(us)|' },
      { 'Query Plan': '|0 |TABLE FULL SCAN|demo_items|200     |50          |' },
      { 'Query Plan': 'Outputs & filters:' },
      {
        'Query Plan':
          '  0 - output([demo_items._id]), filter([demo_items.name = ?]), is_index_back=false'
      }
    ];
    const { db } = createMockOceanBaseKysely((query) => {
      if (query.sql.startsWith('EXPLAIN ')) {
        return { rows: bareFullScanRows };
      }
      return { rows: [] };
    });
    const entries = await explainCapturedOceanBaseQueries({
      db,
      run: async () => {
        await db.selectFrom('demo_items').select('_id').where('name', '=', 'alpha').execute();
        await db.selectFrom('demo_items').select('_id').where('name', 'like', 'a%').execute();
      }
    });
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.plan.startsWith('[')).toBe(true);
      expect(() => assertOceanBasePlanNoFullTableScan(entry)).toThrow(/TABLE FULL SCAN/i);
      expect(() =>
        assertOceanBasePlanNoFullTableScan(entry, { allowedUnfilteredFullScans: {} })
      ).toThrow(/TABLE FULL SCAN/i);
      expect(() =>
        assertOceanBasePlanNoFullTableScan(entry, {
          allowedUnfilteredFullScans: { exactCount: [{ table: 'demo_items' }] }
        })
      ).toThrow(/TABLE FULL SCAN/i);
    }

    // JSON 计划详情段噪声（Outputs & filters 之后）同样不误报
    const rangeRows = [
      { 'Query Plan': '|ID|OPERATOR        |NAME                        |EST.ROWS|EST.TIME(us)|' },
      { 'Query Plan': '|0 |TABLE RANGE SCAN|demo_items(fg_demo_name_id) |1       |20          |' },
      { 'Query Plan': 'Outputs & filters:' },
      { 'Query Plan': '  comment mentions TABLE FULL SCAN and TABLE GET | fake_table |' }
    ];
    const { db: rangeDb } = createMockOceanBaseKysely((query) => {
      if (query.sql.startsWith('EXPLAIN ')) {
        return { rows: rangeRows };
      }
      return { rows: [] };
    });
    const [rangeEntry] = await explainCapturedOceanBaseQueries({
      db: rangeDb,
      run: () =>
        rangeDb.selectFrom('demo_items').select('_id').where('name', '=', 'alpha').execute()
    });
    expect(rangeEntry).toBeDefined();
    expect(() => assertOceanBasePlanNoFullTableScan(rangeEntry!)).not.toThrow();
    expect(() =>
      assertOceanBasePlanNoFullTableScan(rangeEntry!, { allowedUnfilteredFullScans: {} })
    ).not.toThrow();
  });

  it('plumbs allowedUnfilteredFullScans through explainQueries and assertOceanBaseExplainEntries', async () => {
    const demoCountPlan = [
      '|ID|OPERATOR        |NAME                      |EST.ROWS|EST.TIME(us)|',
      '|0 |SCALAR GROUP BY |                          |1       |40          |',
      '|1 |└─TABLE FULL SCAN|demo_items(fg_demo_count) |120     |35          |',
      '1 - output([T_FUN_COUNT(*)]), is_index_back=false, pushdown_aggregation([T_FUN_COUNT(*)])'
    ].join('\n');
    const demoReversePlan = [
      '|ID|OPERATOR       |NAME                                 |EST.ROWS|EST.TIME(us)|',
      '|0 |TABLE FULL SCAN|demo_items(fg_demo_name_id,Reverse)  |10      |55          |',
      '0 - output([demo_items._id]), limit(10), is_index_back=true'
    ].join('\n');
    const { db } = createMockOceanBaseKysely((query) => {
      if (query.sql.startsWith('EXPLAIN ')) {
        return {
          rows: [
            {
              'Query Plan': query.sql.includes('count(*)') ? demoCountPlan : demoReversePlan
            }
          ]
        };
      }
      return { rows: [{ count: '1' }] };
    });
    const { captureNonTx, explainQueries } = createOceanBaseExplainCapture<DemoDatabase>({
      executor: db,
      repoToken: DemoRepoToken
    });

    const countCaptured = await captureNonTx(() =>
      db
        .selectFrom('demo_items')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .execute()
    );
    expect(countCaptured.map((query) => query.sql)).toEqual([
      'select count(*) as `count` from `demo_items`'
    ]);
    await expect(explainQueries(countCaptured)).rejects.toThrow(/TABLE FULL SCAN/i);
    const countPlans = await explainQueries(countCaptured, {
      allowedUnfilteredFullScans: {
        exactCount: [{ table: 'demo_items', indexNames: ['fg_demo_count'] }]
      }
    });
    expect(countPlans).toHaveLength(1);
    expect(countPlans[0]?.plan).toContain('fg_demo_count');

    const reverseCaptured = await captureNonTx(() =>
      db
        .selectFrom('demo_items')
        .select(['_id', 'name'])
        .orderBy('name', 'desc')
        .orderBy('_id', 'desc')
        .limit(10)
        .offset(0)
        .execute()
    );
    await expect(explainQueries(reverseCaptured)).rejects.toThrow(/TABLE FULL SCAN/i);
    const reversePlans = await explainQueries(reverseCaptured, {
      allowedUnfilteredFullScans: {
        reversePagination: [{ table: 'demo_items', indexNames: ['fg_demo_name_id'] }]
      }
    });
    expect(reversePlans).toHaveLength(1);
    expect(reversePlans[0]?.plan).toContain('fg_demo_name_id,Reverse');

    await assertOceanBaseExplainEntries({
      captured: countCaptured,
      explainQueries,
      label: 'unfiltered count exception',
      allowedUnfilteredFullScans: {
        exactCount: [{ table: 'demo_items', indexNames: ['fg_demo_count'] }]
      },
      rules: [
        {
          sqlPrefix: 'select',
          sqlIncludes: /count\(\*\)/i,
          scans: [{ table: 'demo_items', index: 'fg_demo_count' }],
          label: 'unfiltered count exception'
        }
      ]
    });
    await assertOceanBaseExplainEntries({
      captured: reverseCaptured,
      explainQueries,
      label: 'unfiltered reverse pagination exception',
      allowedUnfilteredFullScans: {
        reversePagination: [{ table: 'demo_items', indexNames: ['fg_demo_name_id'] }]
      },
      rules: [
        {
          sqlPrefix: 'select',
          sqlIncludes: /order by/i,
          scans: [{ table: 'demo_items', index: 'fg_demo_name_id' }],
          label: 'unfiltered reverse pagination exception'
        }
      ]
    });

    // 同一表格同时声明 exactCount（不带 indexNames）与 reversePagination 时必须同时支持计数与逆序分页
    const combinedCaptured = await captureNonTx(async () => {
      await db
        .selectFrom('demo_items')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .execute();
      await db
        .selectFrom('demo_items')
        .select(['_id', 'name'])
        .orderBy('name', 'desc')
        .orderBy('_id', 'desc')
        .limit(10)
        .offset(0)
        .execute();
    });
    const combinedOptions = {
      exactCount: [{ table: 'demo_items' }],
      reversePagination: [{ table: 'demo_items', indexNames: ['fg_demo_name_id'] }]
    };
    const combinedPlans = await explainQueries(combinedCaptured, {
      allowedUnfilteredFullScans: combinedOptions
    });
    expect(combinedPlans).toHaveLength(2);
    await assertOceanBaseExplainEntries({
      captured: combinedCaptured,
      explainQueries,
      label: 'combined unfiltered exceptions',
      allowedUnfilteredFullScans: combinedOptions,
      rules: [
        {
          sqlPrefix: 'select',
          sqlIncludes: /count\(\*\)/i,
          scans: [{ table: 'demo_items', index: 'fg_demo_count' }],
          label: 'combined unfiltered count'
        },
        {
          sqlPrefix: 'select',
          sqlIncludes: /order by/i,
          scans: [{ table: 'demo_items', index: 'fg_demo_name_id' }],
          label: 'combined unfiltered reverse pagination'
        }
      ]
    });

    // 自定义 explainQueries 不能绕过窄例外详情校验；未声明例外时仍必须拒绝
    await expect(
      assertOceanBaseExplainEntries({
        captured: countCaptured,
        explainQueries: async () => [
          {
            sql: 'select count(*) as `count` from `demo_items`',
            plan: demoCountPlan.replace(', pushdown_aggregation([T_FUN_COUNT(*)])', '')
          }
        ],
        label: 'custom explain bypass rejected',
        allowedUnfilteredFullScans: {
          exactCount: [{ table: 'demo_items', indexNames: ['fg_demo_count'] }]
        },
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: 'demo_items', index: 'fg_demo_count' }],
            label: 'custom explain bypass rejected'
          }
        ]
      })
    ).rejects.toThrow(/requires pushdown_aggregation/);
    await expect(
      assertOceanBaseExplainEntries({
        captured: countCaptured,
        explainQueries: async () => [
          { sql: 'select count(*) as `count` from `demo_items`', plan: demoCountPlan }
        ],
        label: 'no exception declared',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: 'demo_items', index: 'fg_demo_count' }],
            label: 'no exception declared'
          }
        ]
      })
    ).rejects.toThrow(/avoid TABLE FULL SCAN/);
  });

  it('validates allowedRegexpSubstringFullScans strictly without allowing anchored or undeclared full scans', async () => {
    const baseSql =
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where REGEXP_LIKE(`t`.`name`, CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin, 'c')";
    const regexpCoveringPlan = [
      '|ID|OPERATOR           |NAME                    |EST.ROWS|EST.TIME(us)|',
      '|0 |SCALAR GROUP BY    |                        |1       |7           |',
      '|1 |└─MERGE JOIN       |                        |2       |7           |',
      '|2 |  ├─TABLE FULL SCAN|t                       |1       |4           |',
      '|3 |  └─TABLE FULL SCAN|a(fg_app_team_update_id)|45      |3           |',
      '3 - output([a.team_id]), is_index_back=false'
    ].join('\n');

    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: baseSql, plan: regexpCoveringPlan },
        {
          allowedRegexpSubstringFullScans: {
            regexpFilters: [{ table: 't', column: 'name' }],
            coveringIndexes: [{ table: 'a', indexNames: ['fg_app_team_update_id'] }]
          }
        }
      )
    ).not.toThrow();

    // 带 team_id / _id 锚点（含 base.ts 绑定原语、子查询 LIMIT/WHERE 干扰）或缺 REGEXP_LIKE 均必须拒绝
    for (const badSql of [
      `${baseSql} and \`t\`.\`_id\` = ?`,
      `${baseSql} and \`a\`.\`team_id\` in (?, ?)`,
      `${baseSql} and \`t\`.\`team_id\` = CONVERT(X'3132' USING utf8mb4) COLLATE utf8mb4_bin`,
      `${baseSql} and CAST(\`t\`.\`team_id\` AS BINARY) = X'3132'`,
      `${baseSql} and \`t\`.\`team_id\` <=> ?`,
      `${baseSql} and \`t\`.\`team_id\` = UNHEX(?)`,
      `${baseSql} and EXISTS (select 1 from \`apps\` as \`x\` limit 1) and \`t\`.\`team_id\` = ?`,
      `select (select 1 from \`apps\` as \`x\` where \`x\`.\`team_id\` = \`t\`.\`_id\` limit 1) from \`teams\` as \`t\` inner join \`apps\` as \`a\` on \`a\`.\`team_id\` = \`t\`.\`_id\` where REGEXP_LIKE(\`t\`.\`name\`, ?, 'c') and \`t\`.\`team_id\` = ?`,
      `with cte as (select 1) ${baseSql}`,
      `${baseSql} union ${baseSql}`,
      `${baseSql} group by \`t\`.\`_id\` union all ${baseSql}`,
      `${baseSql} having count(*) > 0 union ${baseSql}`,
      `${baseSql} order by \`t\`.\`_id\` desc intersect ${baseSql}`,
      `${baseSql} limit 10 except ${baseSql}`,
      `${baseSql} limit 10; select 1`,
      `${baseSql} for update`,
      `${baseSql} /* trailing comment */`,
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` and `a`.`team_id` = ? where REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on (`a`.`team_id` = `t`.`_id` and `a`.`team_id` = ?) where REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where REGEXP_LIKE(`t`.`name`, ?, 'c') having `t`.`_id` = ?",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` and `a`.`team_id` = `t`.`_id` + 0 where REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` and COALESCE(`a`.`team_id`, '') = `t`.`_id` where REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where REGEXP_LIKE(`t`.`name`, ?, 'c') and ? = `t`.`team_id`",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where REGEXP_LIKE(`t`.`name`, ?, 'c') and `t`.`team_id` = '660000000000000000000001'",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where REGEXP_LIKE(`t`.`name`, ?, 'c') and `t`.`team_id` = _utf8mb4'660000000000000000000001'",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where NOT REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where NOT (REGEXP_LIKE(`t`.`name`, ?, 'c'))",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where !REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where !(REGEXP_LIKE(`t`.`name`, ?, 'c'))",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where REGEXP_LIKE(`t`.`name`, ?, 'c') = 0",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where EXISTS (select 1 from `teams` as `x` where REGEXP_LIKE(`t`.`name`, ?, 'c'))",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where EXISTS (select 1 from `teams` as `x` where REGEXP_LIKE(`t`.`name`, ?, 'c') and `x`.`_id` = `a`.`team_id`)",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where EXISTS (select 1 from `teams` as `x` where `x`.`_id` = `a`.`team_id` and REGEXP_LIKE(`t`.`name`, ?, 'c'))",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` and EXISTS (select 1 from `teams` as `x` where `x`.`_id` = `t`.`_id`) where REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where REGEXP_LIKE(`t`.`name`, ?, 'c') having EXISTS (select 1 from `teams` as `x` where `x`.`_id` = `t`.`_id`)",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where `t`.`name` = 'REGEXP_LIKE(t.name, ?, c)'",
      "select count(*) as `count` from (select `_id`, `name` from `teams`) as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select count(*) as `count` from (`teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` and `a`.`team_id` = ?) where REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select `t`.`_id` from `teams` as `t` join `apps` as `a` using (`team_id`), (select 1 from `teams` where `team_id` = ?) as `x` where REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select `t`.`_id` from `teams` as `t` cross join `apps` as `a`, (select 1 from `teams` where `team_id` = ?) as `x` where REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select `t`.`_id` from `teams` as `t` join `apps` as `a` using (`team_id`), (`teams` as `t2` join `apps` as `a2` on `a2`.`team_id` = ?) where REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select `t`.`_id` from `teams` as `t` join `apps` as `a` on `a`.`team_id` = `t`.`_id`, (select 1 union select 2) as `x` where REGEXP_LIKE(`t`.`name`, ?, 'c')",
      'select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where `t`.`name` = ?'
    ]) {
      expect(() =>
        assertOceanBasePlanNoFullTableScan(
          { sql: badSql, plan: regexpCoveringPlan },
          {
            allowedRegexpSubstringFullScans: {
              regexpFilters: [{ table: 't', column: 'name' }],
              coveringIndexes: [{ table: 'a', indexNames: ['fg_app_team_update_id'] }]
            }
          }
        )
      ).toThrow(/allowedRegexpSubstringFullScans/);
    }

    // 子查询条件换序反例经 assertOceanBaseExplainEntries 公共入口同样必须拒绝
    const existsSwappedSql =
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where EXISTS (select 1 from `teams` as `x` where `x`.`_id` = `a`.`team_id` and REGEXP_LIKE(`t`.`name`, ?, 'c'))";
    await expect(
      assertOceanBaseExplainEntries({
        captured: [CompiledQuery.raw(existsSwappedSql, ['foo'])],
        explainQueries: async () => [{ sql: existsSwappedSql, plan: regexpCoveringPlan }],
        label: 'swapped subquery condition rejected',
        allowedRegexpSubstringFullScans: {
          regexpFilters: [{ table: 't', column: 'name' }],
          coveringIndexes: [{ table: 'a', indexNames: ['fg_app_team_update_id'] }]
        },
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              { table: 't', index: 'PRIMARY' },
              { table: 'a', index: 'fg_app_team_update_id' }
            ],
            label: 'swapped subquery condition rejected'
          }
        ]
      })
    ).rejects.toThrow(/allowedRegexpSubstringFullScans/);

    // 字符串字面量内含关键字（含 select）或正常列间等值关联（含 GROUP BY / ORDER BY / LIMIT 与括号）均应放行
    for (const allowedSql of [
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on (`a`.`team_id` = `t`.`_id`) where REGEXP_LIKE(`t`.`name`, 'union all', 'c')",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on (`a`.`team_id` = `t`.`_id`) where REGEXP_LIKE(`t`.`name`, 'select 1', 'c')",
      "select count(*) as `count` from `teams` as `t` inner join `apps` as `a` on (`a`.`team_id` = `t`.`_id`) where NOT (`a`.`team_id` = `t`.`_id` and 1 = 0) and (REGEXP_LIKE(`t`.`name`, ?, 'c'))",
      "select count(*) as `count` from `teams` as `t`, `apps` as `a` where `a`.`team_id` = `t`.`_id` and REGEXP_LIKE(`t`.`name`, ?, 'c')",
      "select `t`.`_id` from `teams` as `t` inner join `apps` as `a` on `a`.`team_id` = `t`.`_id` where REGEXP_LIKE(`t`.`name`, '/* ok */', 'c') group by `t`.`_id` order by `t`.`_id` desc limit 10 offset 0"
    ]) {
      expect(() =>
        assertOceanBasePlanNoFullTableScan(
          { sql: allowedSql, plan: regexpCoveringPlan },
          {
            allowedRegexpSubstringFullScans: {
              regexpFilters: [{ table: 't', column: 'name' }],
              coveringIndexes: [{ table: 'a', indexNames: ['fg_app_team_update_id'] }]
            }
          }
        )
      ).not.toThrow();
    }

    // 覆盖索引回表、未登记表与非 fg_* 索引均拒绝
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql: baseSql,
          plan: regexpCoveringPlan.replace('is_index_back=false', 'is_index_back=true')
        },
        {
          allowedRegexpSubstringFullScans: {
            regexpFilters: [{ table: 't', column: 'name' }],
            coveringIndexes: [{ table: 'a', indexNames: ['fg_app_team_update_id'] }]
          }
        }
      )
    ).toThrow(/is_index_back=false/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql: baseSql,
          plan: [
            '|ID|OPERATOR        |NAME|EST.ROWS|EST.TIME(us)|',
            '|0 |NESTED-LOOP JOIN|    |2       |7           |',
            '|1 |├─TABLE FULL SCAN|t  |1       |4           |',
            '|2 |└─TABLE FULL SCAN|a  |45      |3           |'
          ].join('\n')
        },
        {
          allowedRegexpSubstringFullScans: {
            regexpFilters: [{ table: 't', column: 'name' }],
            coveringIndexes: [{ table: 'a', indexNames: ['fg_app_team_update_id'] }]
          }
        }
      )
    ).toThrow(/disallowed TABLE FULL SCAN on "a"/);

    // `a(Reverse)` 裸主键逆序扫描应解析为 table='a', indexName=undefined, isReverse=true 并要求 limit(N)
    const reverseLimitSql =
      "select `a`.`_id` from `users` as `u` inner join `apps` as `a` on `a`.`team_id` = `u`.`_id` where REGEXP_LIKE(`u`.`username`, ?, 'c') order by `a`.`_id` desc limit ?";
    const reverseLimitPlan = [
      '|ID|OPERATOR             |NAME      |EST.ROWS|EST.TIME(us)|',
      '|0 |LIMIT                |          |10      |846         |',
      '|1 |└─NESTED-LOOP JOIN   |          |10      |846         |',
      '|2 |  ├─TABLE FULL SCAN  |a(Reverse)|19      |245         |',
      '|3 |  └─TABLE GET        |u         |1       |16          |',
      '0 - output([a._id]), limit(10), offset(0)',
      '2 - output([a._id]), is_index_back=false'
    ].join('\n');
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: reverseLimitSql, plan: reverseLimitPlan },
        {
          allowedRegexpSubstringFullScans: {
            regexpFilters: [{ table: 'u', column: 'username' }],
            reverseLimits: [{ table: 'a', indexName: 'PRIMARY' }]
          }
        }
      )
    ).not.toThrow();
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql: reverseLimitSql,
          plan: reverseLimitPlan
            .replace('|0 |LIMIT                |          |10      |846         |\n', '')
            .replace('0 - output([a._id]), limit(10), offset(0)\n', '')
        },
        {
          allowedRegexpSubstringFullScans: {
            regexpFilters: [{ table: 'u', column: 'username' }],
            reverseLimits: [{ table: 'a', indexName: 'PRIMARY' }]
          }
        }
      )
    ).toThrow(/requires limit\(N\)/);
    // 仅有非根（如子查询）LIMIT 算子时不得放行外层 Reverse 全扫
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        {
          sql: reverseLimitSql,
          plan:
            reverseLimitPlan
              .replace(
                '|0 |LIMIT                |          |10      |846         |',
                '|0 |NESTED-LOOP JOIN     |          |10      |846         |'
              )
              .replace('0 - output([a._id]), limit(10), offset(0)', '0 - output([a._id])')
              .replace(
                '|3 |  └─TABLE GET        |u         |1       |16          |',
                '|3 |  └─LIMIT            |          |1       |16          |'
              ) + '\n3 - output([u._id]), limit(1), offset(0)'
        },
        {
          allowedRegexpSubstringFullScans: {
            regexpFilters: [{ table: 'u', column: 'username' }],
            reverseLimits: [{ table: 'a', indexName: 'PRIMARY' }]
          }
        }
      )
    ).toThrow(/requires limit\(N\)/);

    // hashJoinTables 仅在目标全扫算子自身的最近 JOIN 算子为 HASH JOIN 时放行，否则拒绝
    const hashJoinSql =
      "select `s`.`_id` from `users` as `u` inner join `teams` as `t` on `t`.`owner_id` = `u`.`_id` inner join `team_subscriptions` as `s` on `s`.`team_id` = `t`.`_id` where REGEXP_LIKE(`u`.`username`, ?, 'c')";
    const hashJoinPlan = [
      '|ID|OPERATOR        |NAME|EST.ROWS|EST.TIME(us)|',
      '|0 |HASH JOIN       |    |22      |514         |',
      '|1 |├─TABLE FULL SCAN|u  |22      |432         |',
      '|2 |└─TABLE FULL SCAN|s  |42      |26          |'
    ].join('\n');
    const nestedThreeTableHashJoinPlan = [
      '|ID|OPERATOR            |NAME|EST.ROWS|EST.TIME(us)|',
      '|0 |LIMIT               |    |10      |600         |',
      '|1 |└─TOP-N SORT        |    |10      |590         |',
      '|2 |  └─HASH RIGHT OUTER JOIN| |22   |514         |',
      '|3 |    ├─HASH JOIN     |    |22      |432         |',
      '|4 |    │ ├─TABLE FULL SCAN|u|22      |200         |',
      '|5 |    │ └─TABLE FULL SCAN|t|42      |120         |',
      '|6 |    └─TABLE FULL SCAN|s  |42      |26          |'
    ].join('\n');
    const mixedNljOutsideHashJoinPlan = [
      '|ID|OPERATOR            |NAME|EST.ROWS|EST.TIME(us)|',
      '|0 |NESTED-LOOP JOIN    |    |22      |514         |',
      '|1 |├─HASH JOIN         |    |22      |432         |',
      '|2 |│ ├─TABLE FULL SCAN |u   |22      |200         |',
      '|3 |│ └─TABLE FULL SCAN |t   |42      |120         |',
      '|4 |└─TABLE FULL SCAN   |s   |42      |26          |'
    ].join('\n');
    const mixedHashOutsideNljPlan = [
      '|ID|OPERATOR            |NAME|EST.ROWS|EST.TIME(us)|',
      '|0 |HASH JOIN           |    |22      |514         |',
      '|1 |├─NESTED-LOOP JOIN  |    |22      |432         |',
      '|2 |│ ├─TABLE FULL SCAN |t   |22      |200         |',
      '|3 |│ └─TABLE FULL SCAN |s   |42      |120         |',
      '|4 |└─TABLE FULL SCAN   |u   |42      |26          |'
    ].join('\n');
    const subplanFilterUnderHashJoinPlan = [
      '|ID|OPERATOR            |NAME|EST.ROWS|EST.TIME(us)|',
      '|0 |HASH JOIN           |    |22      |514         |',
      '|1 |├─TABLE FULL SCAN   |u   |22      |200         |',
      '|2 |└─SUBPLAN FILTER    |    |42      |120         |',
      '|3 |  ├─TABLE FULL SCAN |t   |22      |60          |',
      '|4 |  └─TABLE FULL SCAN |s   |42      |60          |'
    ].join('\n');
    const unparentedFullScanWithHashJoinPlan = [
      '|ID|OPERATOR        |NAME|EST.ROWS|EST.TIME(us)|',
      '|0 |HASH JOIN       |    |22      |514         |',
      '|1 |├─TABLE FULL SCAN|u  |22      |432         |',
      '|2 |└─TABLE FULL SCAN|t  |42      |26          |',
      '|3 |TABLE FULL SCAN |s   |42      |26          |'
    ].join('\n');
    const hashJoinWithSingleChildWrapperPlan = [
      '|ID|OPERATOR        |NAME|EST.ROWS|EST.TIME(us)|',
      '|0 |HASH JOIN       |    |22      |514         |',
      '|1 |├─TABLE FULL SCAN|u  |22      |432         |',
      '|2 |└─MATERIAL      |    |42      |100         |',
      '|3 |  └─TABLE FULL SCAN|s|42      |26          |'
    ].join('\n');
    const hashJoinWithSingleChildJoinPlan = [
      '|ID|OPERATOR        |NAME|EST.ROWS|EST.TIME(us)|',
      '|0 |HASH JOIN       |    |22      |514         |',
      '|1 |└─TABLE FULL SCAN|s  |42      |26          |'
    ].join('\n');
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: hashJoinSql, plan: hashJoinPlan },
        {
          allowedRegexpSubstringFullScans: {
            regexpFilters: [{ table: 'u', column: 'username' }],
            hashJoinTables: ['s']
          }
        }
      )
    ).not.toThrow();
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: hashJoinSql, plan: nestedThreeTableHashJoinPlan },
        {
          allowedRegexpSubstringFullScans: {
            regexpFilters: [{ table: 'u', column: 'username' }],
            hashJoinTables: ['t', 's']
          }
        }
      )
    ).not.toThrow();
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: hashJoinSql, plan: hashJoinWithSingleChildWrapperPlan },
        {
          allowedRegexpSubstringFullScans: {
            regexpFilters: [{ table: 'u', column: 'username' }],
            hashJoinTables: ['s']
          }
        }
      )
    ).not.toThrow();
    for (const [label, badPlan, expectedTarget] of [
      [
        'nested-loop replaces hash join',
        hashJoinPlan.replace('HASH JOIN', 'NESTED-LOOP JOIN'),
        '"s"'
      ],
      ['nested-loop wraps hash join and bare s', mixedNljOutsideHashJoinPlan, '"s"'],
      ['hash join wraps nested-loop over t and s', mixedHashOutsideNljPlan, '"t"'],
      ['subplan filter blocks hash join inheritance', subplanFilterUnderHashJoinPlan, '"t"'],
      ['unparented full scan with unrelated hash join', unparentedFullScanWithHashJoinPlan, '"s"'],
      ['malformed single-child hash join', hashJoinWithSingleChildJoinPlan, '"s"']
    ] as const) {
      expect(
        () =>
          assertOceanBasePlanNoFullTableScan(
            { sql: hashJoinSql, plan: badPlan },
            {
              allowedRegexpSubstringFullScans: {
                regexpFilters: [{ table: 'u', column: 'username' }],
                hashJoinTables: ['t', 's']
              }
            }
          ),
        label
      ).toThrow(
        new RegExp(`${expectedTarget} requires its owning JOIN operator to be a HASH JOIN`)
      );
    }

    // 配置校验 fail-closed：非空子列表但缺失 regexpFilters / 非 fg_* 索引 / 非法标识符
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: baseSql, plan: regexpCoveringPlan },
        { allowedRegexpSubstringFullScans: { regexpFilters: [], hashJoinTables: ['s'] } }
      )
    ).toThrow(/requires at least one regexpFilters entry/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: baseSql, plan: regexpCoveringPlan },
        {
          allowedRegexpSubstringFullScans: {
            regexpFilters: [{ table: 't', column: 'name' }],
            coveringIndexes: [{ table: 'a', indexNames: ['PRIMARY'] }]
          }
        }
      )
    ).toThrow(/only allows managed fg_\* secondary indexes/);
    expect(() =>
      assertOceanBasePlanNoFullTableScan(
        { sql: baseSql, plan: regexpCoveringPlan },
        {
          allowedRegexpSubstringFullScans: {
            regexpFilters: [{ table: 't;drop', column: 'name' }]
          }
        }
      )
    ).toThrow(/must be a simple identifier/);
  });
});
