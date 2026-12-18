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

/** 按 OceanBase `utf8mb4_bin` UTF-8 字节序比较两个字符串。 */
export const compareUtf8Bin = (a: string, b: string): number =>
  Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

/**
 * 跨多个严格互斥的有序分片流执行受界 K 路归并分页：
 * - 调用方必须保证各 `partitions` 产出的数据集两两互斥（无重复项）且单分片内部按与 `compare` 一致的顺序单调产出；
 * - 每轮按全局比较器选出队首最小项（`compare(a, b) < 0` 排在前面），仅在当前流缓冲耗尽时串行拉取下一批（兼容活跃 `DbSession` 事务）；
 * - 不在内存中记录已跳过前缀（无全程去重集合），内存占用严格有界于 $O(\text{partitions} \times \text{batchSize} + \text{limit})$，不受 `offset` 大小影响。
 */
export const mergeSortedPartitionWindow = async <TPartition, TItem>({
  partitions,
  offset,
  limit,
  batchSize,
  compare,
  fetchBatch
}: {
  partitions: readonly TPartition[];
  offset: number;
  limit: number;
  batchSize: number;
  compare: (a: TItem, b: TItem) => number;
  fetchBatch: (params: {
    partition: TPartition;
    lastItem: TItem | undefined;
    fetchedCount: number;
    limit: number;
  }) => Promise<readonly TItem[]>;
}): Promise<TItem[]> => {
  const safeOffset = Number.isFinite(offset) && offset > 0 ? Math.trunc(offset) : 0;
  const safeLimit = Number.isFinite(limit) ? Math.trunc(limit) : 0;
  if (partitions.length === 0 || safeLimit <= 0) {
    return [];
  }

  const safeBatchSize = Math.max(1, Math.trunc(batchSize));

  type StreamState = {
    partition: TPartition;
    buffer: readonly TItem[];
    cursor: number;
    lastItem: TItem | undefined;
    fetchedCount: number;
    exhausted: boolean;
  };

  const streams: StreamState[] = partitions.map((partition) => ({
    partition,
    buffer: [],
    cursor: 0,
    lastItem: undefined,
    fetchedCount: 0,
    exhausted: false
  }));

  const refillIfNeeded = async (stream: StreamState): Promise<void> => {
    if (stream.exhausted || stream.cursor < stream.buffer.length) {
      return;
    }
    const nextRows = await fetchBatch({
      partition: stream.partition,
      lastItem: stream.lastItem,
      fetchedCount: stream.fetchedCount,
      limit: safeBatchSize
    });
    stream.buffer = nextRows;
    stream.cursor = 0;
    stream.fetchedCount += nextRows.length;
    if (nextRows.length > 0) {
      stream.lastItem = nextRows[nextRows.length - 1];
    }
    if (nextRows.length < safeBatchSize) {
      stream.exhausted = true;
    }
  };

  const targetCount = safeOffset + safeLimit;
  const collected: TItem[] = [];
  let emittedCount = 0;

  while (emittedCount < targetCount) {
    let bestStream: StreamState | undefined;
    let bestItem: TItem | undefined;

    for (const stream of streams) {
      await refillIfNeeded(stream);
      if (stream.cursor >= stream.buffer.length) {
        continue;
      }
      const candidate = stream.buffer[stream.cursor]!;
      if (bestItem === undefined || compare(candidate, bestItem) < 0) {
        bestItem = candidate;
        bestStream = stream;
      }
    }

    if (bestStream === undefined || bestItem === undefined) {
      break;
    }

    bestStream.cursor += 1;

    if (emittedCount >= safeOffset) {
      collected.push(bestItem);
    }
    emittedCount += 1;
  }

  return collected;
};
