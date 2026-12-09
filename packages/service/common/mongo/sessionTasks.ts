import type { ClientSession } from './index';

type MongoSessionTask<T = unknown> = () => Promise<T> | T;
type MongoSessionTaskResults<TTasks extends readonly MongoSessionTask[]> = {
  -readonly [K in keyof TTasks]: Awaited<ReturnType<TTasks[K]>>;
};

/**
 * 在可能携带存量 Mongoose `ClientSession` 的读取/查询边界执行一组惰性任务：
 * - 携带 `session` 时严格按顺序串行执行，避免同一 MongoDB 事务会话内并发操作触发驱动状态机竞态、
 *   `251 NoSuchTransaction` 或负载均衡单连接 Pinning 报错；
 * - 无 `session`（`undefined` / `null`）时并发执行（`Promise.all`）以保持最小查询延迟。
 *
 * 注意：必须传入惰性 thunk（`() => query()`），禁止先触发查询再传入已启动的 `Promise[]`。
 * 新迁入 DAL 的 `DbSession` 链路请使用 `@fastgpt/dal/db/base` 的 `runTransactionalReadPair` / `this.runReadPair`。
 */
export const runMongoSessionTasks = async <const TTasks extends readonly MongoSessionTask[]>(
  session: ClientSession | null | undefined,
  tasks: TTasks
): Promise<MongoSessionTaskResults<TTasks>> => {
  if (session !== null && session !== undefined) {
    const results: unknown[] = [];
    for (const task of tasks) {
      results.push(await task());
    }
    return results as MongoSessionTaskResults<TTasks>;
  }
  // 用 async 包装每个 thunk，确保后序 thunk 同步抛错时也被收口到 Promise.all，避免先发 Promise 产生 unhandledRejection
  return (await Promise.all(tasks.map(async (task) => task()))) as MongoSessionTaskResults<TTasks>;
};
