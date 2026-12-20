import { CompiledQuery, type Kysely } from 'kysely';
import { expect, vi } from 'vitest';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbDatasource, DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';

export type OceanBaseExplainPlanEntry = {
  sql: string;
  plan: string;
};

export type OceanBaseExplainScanRule = {
  /** OceanBase 执行计划中出现的目标表名或 SQL 别名。 */
  table: string;
  /** 期望命中的索引名（`PRIMARY` 或 `fg_*`），支持传入多个可接受候选。 */
  index: string | readonly string[];
};

export type OceanBaseExplainPlanRule = {
  sqlPrefix: 'select' | 'update' | 'delete';
  /** 至少声明一条目标表/别名索引断言，严禁空规则放行。 */
  scans: readonly OceanBaseExplainScanRule[];
  sqlIncludes?: RegExp;
  sqlExcludes?: RegExp;
  label: string;
};

export type OceanBaseExplainCapture = {
  captureNonTx: (run: () => Promise<unknown>) => Promise<CompiledQuery[]>;
  captureRolledBackTx: (run: (tx: DbSession) => Promise<unknown>) => Promise<CompiledQuery[]>;
  explainQueries: (captured: readonly CompiledQuery[]) => Promise<OceanBaseExplainPlanEntry[]>;
};

class RollbackCaptureSentinel extends Error {}

const collectExecutedQueries = async <TDatabase>(
  targetDb: Kysely<TDatabase>,
  run: () => Promise<unknown>
): Promise<CompiledQuery[]> => {
  const executeSpy = vi.spyOn(targetDb.getExecutor(), 'executeQuery');
  const captured: CompiledQuery[] = [];
  try {
    await run();
    for (const call of executeSpy.mock.calls) {
      if (call[0] !== undefined) {
        captured.push(call[0]);
      }
    }
  } finally {
    executeSpy.mockRestore();
  }
  return captured;
};

/**
 * 创建 OceanBase/SeekDB 契约测试共用的 SQL 捕获与 `EXPLAIN` 夹具。
 * - `captureNonTx`：捕获非事务执行器发出的真实编译 SQL，并在 `finally` 中恢复 spy；
 * - `captureRolledBackTx`：在声明目标仓储的事务内捕获真实 SQL，仅吞掉内部回滚哨兵异常，其余异常原样上抛；
 * - `explainQueries`：跳过 `INSERT`，携带原始绑定参数执行 `EXPLAIN` 并拼装 `Query Plan` 文本。
 */
export const createOceanBaseExplainCapture = <TDatabase>({
  executor,
  repoToken,
  datasource = 'main'
}: {
  executor: Kysely<TDatabase>;
  repoToken: DialectAwareRepoToken;
  datasource?: DbDatasource;
}): OceanBaseExplainCapture => {
  const captureNonTx = (run: () => Promise<unknown>): Promise<CompiledQuery[]> =>
    collectExecutedQueries(executor, run);

  const captureRolledBackTx = async (
    run: (tx: DbSession) => Promise<unknown>
  ): Promise<CompiledQuery[]> => {
    let captured: CompiledQuery[] = [];
    try {
      await runInTransaction(
        async (tx) => {
          const txDb = getOceanBaseExecutor<TDatabase>({
            datasource,
            tx
          });
          // 每次事务尝试单独收集，避免冲突重试时混入上一轮已回滚尝试的 SQL。
          captured = await collectExecutedQueries(txDb, () => run(tx));
          throw new RollbackCaptureSentinel('rollback explain capture');
        },
        { repos: [repoToken] }
      );
    } catch (error) {
      if (!(error instanceof RollbackCaptureSentinel)) {
        throw error;
      }
    }
    return captured;
  };

  const explainQueries = async (
    captured: readonly CompiledQuery[]
  ): Promise<OceanBaseExplainPlanEntry[]> => {
    const results: OceanBaseExplainPlanEntry[] = [];
    for (const query of captured) {
      if (/^\s*insert\b/i.test(query.sql)) {
        continue;
      }
      const explainRes = await executor.executeQuery<Record<string, unknown>>(
        CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
      );
      const plan = explainRes.rows.map((row) => String(row['Query Plan'] ?? '')).join('\n');
      results.push({ sql: query.sql, plan });
    }
    return results;
  };

  return {
    captureNonTx,
    captureRolledBackTx,
    explainQueries
  };
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const matchesOceanBaseExplainScan = (plan: string, table: string, indexName: string): boolean => {
  const escapedTable = escapeRegExp(table);
  if (indexName === 'PRIMARY') {
    const primaryRegex = new RegExp(
      `TABLE (?:GET|RANGE SCAN|SKIP SCAN)\\s*\\|\\s*${escapedTable}(?:\\(PRIMARY(?:,[^)]*)?\\))?(?:\\s|\\||$)`
    );
    return primaryRegex.test(plan);
  }
  const escapedIndex = escapeRegExp(indexName);
  const secondaryRegex = new RegExp(
    `TABLE (?:GET|RANGE SCAN|SKIP SCAN)\\s*\\|\\s*${escapedTable}\\(${escapedIndex}(?:,[^)]*)?\\)`
  );
  return secondaryRegex.test(plan);
};

/**
 * 校验捕获到的非 `INSERT` SQL 数量、语句前缀及可选正则约束，并逐条核实 SeekDB/OceanBase 执行计划：
 * - 显式拒绝 `TABLE FULL SCAN`；
 * - 按 `table`（或 SQL 别名）严格锚定预期 `PRIMARY` / `fg_*` 索引命中。
 */
export const assertOceanBaseExplainEntries = async ({
  captured,
  explainQueries,
  rules,
  label
}: {
  captured: readonly CompiledQuery[];
  explainQueries: OceanBaseExplainCapture['explainQueries'];
  rules: readonly OceanBaseExplainPlanRule[];
  label: string;
}): Promise<OceanBaseExplainPlanEntry[]> => {
  const plans = await explainQueries(captured);
  expect(
    plans.length,
    `Expected ${label} to capture ${rules.length} non-INSERT SQL statements, got ${plans.length}:\n${plans.map((p) => p.sql).join('\n---\n')}`
  ).toBe(rules.length);

  for (const [idx, rule] of rules.entries()) {
    const entry = plans[idx];
    expect(
      entry.sql.trimStart().toLowerCase().startsWith(rule.sqlPrefix),
      `Expected ${rule.label} SQL to start with ${rule.sqlPrefix}, got:\n${entry.sql}`
    ).toBe(true);
    if (rule.sqlIncludes !== undefined) {
      expect(
        entry.sql,
        `Expected ${rule.label} SQL to match ${rule.sqlIncludes}, got:\n${entry.sql}`
      ).toMatch(rule.sqlIncludes);
    }
    if (rule.sqlExcludes !== undefined) {
      expect(
        entry.sql,
        `Expected ${rule.label} SQL not to match ${rule.sqlExcludes}, got:\n${entry.sql}`
      ).not.toMatch(rule.sqlExcludes);
    }
    expect(
      entry.plan,
      `Expected ${rule.label} EXPLAIN to avoid TABLE FULL SCAN, got:\n${entry.plan}`
    ).not.toMatch(/TABLE FULL SCAN/i);
    expect(
      rule.scans.length,
      `Expected ${rule.label} to declare at least one table/index scan rule`
    ).toBeGreaterThan(0);

    for (const scan of rule.scans) {
      const expectedIndexes = Array.isArray(scan.index) ? scan.index : [scan.index];
      const matched = expectedIndexes.some((indexName) =>
        matchesOceanBaseExplainScan(entry.plan, scan.table, indexName)
      );
      expect(
        matched,
        `Expected ${rule.label} EXPLAIN to scan ${scan.table} using ${expectedIndexes.join(' | ')}, got:\n${entry.plan}`
      ).toBe(true);
    }
  }

  return plans;
};
