import { CompiledQuery, type Kysely } from 'kysely';
import { vi } from 'vitest';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbDatasource, DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';

export type OceanBaseExplainPlanEntry = {
  sql: string;
  plan: string;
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
