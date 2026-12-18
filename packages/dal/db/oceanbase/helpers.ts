import type { Kysely } from 'kysely';
import { DbConfigurationError } from '../errors';
import { getConfiguredDbRuntime, type DbRuntime } from '../runtime';
import { runInTransaction } from '../transaction';
import type { DbDatasource, DbSession } from '../types';
import { getOceanBaseExecutor } from './base';

/** 解析 OceanBase / mysql2 返回的 JSON 列（兼容驱动已反序列化对象或原始 JSON 文本双态）。 */
export const parseOceanBaseJsonColumn = (value: unknown): unknown => {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

/**
 * 统一执行 OceanBase 写事务并保证复用受管错误分类：
 * - 调用前需已通过 `this.db(tx)` 完成运行时开启状态、方言与数据源校验，并把返回值作为 `initialDb` 传入；
 * - 已传入 `tx` 时直接复用外部事务与 `initialDb`；
 * - 未传 `tx` 时校验仓储绑定的是当前活跃 OceanBase 运行时（防非活动 runtime 逃逸到裸 `db.transaction()`），
 *   再经 `runInTransaction` 统一处理可重试并发冲突与 `DbTransactionOutcomeUnknownError`。
 */
export const runInOceanBaseWriteTx = async <TDatabase extends Record<string, any>, T>({
  tx,
  initialDb,
  runtime,
  datasource,
  tableName,
  fn
}: {
  tx: DbSession | undefined;
  initialDb: Kysely<TDatabase>;
  runtime: DbRuntime;
  datasource: DbDatasource;
  tableName: string;
  fn: (executor: Kysely<TDatabase>) => Promise<T>;
}): Promise<T> => {
  if (tx !== undefined) {
    return await fn(initialDb);
  }
  if (getConfiguredDbRuntime('oceanbase') !== runtime) {
    throw new DbConfigurationError(
      `Cannot open implicit OceanBase transaction for "${tableName}" when repository is bound to a non-active DbRuntime`
    );
  }
  return await runInTransaction(
    (activeTx) =>
      fn(
        getOceanBaseExecutor<TDatabase>({
          datasource,
          tx: activeTx,
          runtime
        })
      ),
    {
      dialect: 'oceanbase',
      datasource
    }
  );
};
