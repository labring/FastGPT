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

const extractPlanTreeSection = (plan: string): string => {
  const outputsIdx = plan.search(/^[ \t]*Outputs[ \t]*&[ \t]*filters[ \t]*:/im);
  return outputsIdx === -1 ? plan : plan.slice(0, outputsIdx);
};

const extractPlanScans = (
  planTree: string
): { fullScans: string[]; scans: Array<{ table: string; index: string }> } => {
  const fullScans: string[] = [];
  const scans: Array<{ table: string; index: string }> = [];
  for (const line of planTree.split(/\r?\n/)) {
    // 严格锚定 SeekDB/OceanBase 计划树算子行，忽略非算子文本与 Outputs & filters。
    if (!/^\|[ \t]*\d+[ \t]*\|/.test(line)) {
      continue;
    }
    const cols = line.split('|');
    const operator = (cols[2] ?? '').trim();
    const name = (cols[3] ?? '').trim();
    if (/\bTABLE[ \t]+FULL[ \t]+SCAN\b/i.test(operator)) {
      fullScans.push(line.trim());
      continue;
    }
    if (/\bTABLE[ \t]+(?:GET|RANGE[ \t]+SCAN|SKIP[ \t]+SCAN)\b/i.test(operator)) {
      const match = name.match(/^([A-Za-z0-9_$]+)(?:\(([A-Za-z0-9_$]+)(?:[ \t]*,[^)]*)?\))?$/);
      if (match !== null && match[1] !== undefined) {
        scans.push({
          table: match[1],
          index: match[2] ?? 'PRIMARY'
        });
      }
    }
  }
  return { fullScans, scans };
};

const matchesScanRule = (
  actual: { table: string; index: string },
  rule: OceanBaseExplainScanRule
): boolean => {
  const expectedIndexes = Array.isArray(rule.index) ? rule.index : [rule.index];
  return actual.table === rule.table && expectedIndexes.includes(actual.index);
};

/**
 * 校验捕获到的非 `INSERT` SQL 数量、语句前缀及可选正则约束，并逐条核实 SeekDB/OceanBase 执行计划：
 * - 校验 `rules.length > 0` 与非空 `table` / `index`；
 * - 仅解析计划树算子行（截断 `Outputs & filters:`），显式拒绝 `TABLE FULL SCAN`；
 * - 双向核对预期与实际扫描算子，严禁漏声明或放行多余表扫描。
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
  expect(rules.length, `Expected ${label} to declare at least one EXPLAIN rule`).toBeGreaterThan(0);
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
      rule.scans.length,
      `Expected ${rule.label} to declare at least one table/index scan rule`
    ).toBeGreaterThan(0);
    for (const scan of rule.scans) {
      expect(
        scan.table.trim().length,
        `Expected ${rule.label} scan rule table name to be non-empty`
      ).toBeGreaterThan(0);
      const expectedIndexes = Array.isArray(scan.index) ? scan.index : [scan.index];
      expect(
        expectedIndexes.length,
        `Expected ${rule.label} scan rule for ${scan.table} to declare at least one index`
      ).toBeGreaterThan(0);
      for (const indexName of expectedIndexes) {
        expect(
          indexName.trim().length,
          `Expected ${rule.label} scan rule index name for ${scan.table} to be non-empty`
        ).toBeGreaterThan(0);
      }
    }

    const planTree = extractPlanTreeSection(entry.plan);
    const { fullScans, scans: actualScans } = extractPlanScans(planTree);
    expect(
      fullScans,
      `Expected ${rule.label} EXPLAIN to avoid TABLE FULL SCAN, got:\n${entry.plan}`
    ).toEqual([]);
    expect(
      actualScans.length,
      `Expected ${rule.label} EXPLAIN plan tree to contain at least one scan operator, got:\n${entry.plan}`
    ).toBeGreaterThan(0);

    for (const scan of rule.scans) {
      const expectedIndexes = Array.isArray(scan.index) ? scan.index : [scan.index];
      const matched = actualScans.some((actual) => matchesScanRule(actual, scan));
      expect(
        matched,
        `Expected ${rule.label} EXPLAIN to scan ${scan.table} using ${expectedIndexes.join(' | ')}, got:\n${entry.plan}`
      ).toBe(true);
    }

    const undeclaredScans = actualScans.filter(
      (actual) => !rule.scans.some((scan) => matchesScanRule(actual, scan))
    );
    expect(
      undeclaredScans,
      `Expected ${rule.label} EXPLAIN to declare all scan operators, got undeclared ${JSON.stringify(undeclaredScans)} in:\n${entry.plan}`
    ).toEqual([]);
  }

  return plans;
};
