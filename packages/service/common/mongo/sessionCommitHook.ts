import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { onDbSessionDispose } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { getLogger, LogCategories } from '../logger';
import type { ClientSession } from './index';

type AfterCommitCallback = () => Promise<void> | void;

type MongoSessionCommitHookRegistries = {
  managedMongoSessions: WeakSet<ClientSession>;
  pendingMongoAfterCommit: WeakMap<ClientSession, AfterCommitCallback[]>;
  bridgedMongoSessions: WeakMap<ClientSession, DbSession>;
  bridgedWrapperSessions: WeakSet<DbSession>;
};

const MONGO_SESSION_COMMIT_HOOKS_SYMBOL = Symbol.for('@fastgpt/service/mongo-session-commit-hooks');

const getMongoSessionCommitHookRegistries = (): MongoSessionCommitHookRegistries => {
  const existing = Reflect.get(globalThis, MONGO_SESSION_COMMIT_HOOKS_SYMBOL) as
    | Partial<MongoSessionCommitHookRegistries>
    | undefined;
  if (existing !== undefined) {
    existing.managedMongoSessions ??= new WeakSet<ClientSession>();
    existing.pendingMongoAfterCommit ??= new WeakMap<ClientSession, AfterCommitCallback[]>();
    existing.bridgedMongoSessions ??= new WeakMap<ClientSession, DbSession>();
    existing.bridgedWrapperSessions ??= new WeakSet<DbSession>();
    return existing as MongoSessionCommitHookRegistries;
  }
  const registries: MongoSessionCommitHookRegistries = {
    managedMongoSessions: new WeakSet<ClientSession>(),
    pendingMongoAfterCommit: new WeakMap<ClientSession, AfterCommitCallback[]>(),
    bridgedMongoSessions: new WeakMap<ClientSession, DbSession>(),
    bridgedWrapperSessions: new WeakSet<DbSession>()
  };
  Reflect.set(globalThis, MONGO_SESSION_COMMIT_HOOKS_SYMBOL, registries);
  return registries;
};

const getMongoLogger = () => getLogger(LogCategories?.INFRA?.MONGO ?? LogCategories?.SYSTEM);
// 挂载至 globalThis Symbol，避免 Next.js 多服务端 chunk 重复加载时丢失托管会话、包装代理身份与 afterCommit 映射
const {
  managedMongoSessions,
  pendingMongoAfterCommit,
  bridgedMongoSessions,
  bridgedWrapperSessions
} = getMongoSessionCommitHookRegistries();

const runSafeCallback = async (callback: AfterCommitCallback): Promise<void> => {
  try {
    await callback();
  } catch (error) {
    getMongoLogger()?.error?.('Mongo afterCommit callback failed', { error });
  }
};

/** 标记由 `bridgeClientSessionToDbSession` 包装出的代理会话，跨 chunk 与反向映射共享同一生命周期。 */
export const registerBridgedWrapperSession = (tx: DbSession): void => {
  bridgedWrapperSessions.add(tx);
};

/** 判断 `DbSession` 是否为 `bridgeClientSessionToDbSession` 包装出的代理会话。 */
export const isBridgedWrapperSession = (tx: DbSession): boolean => bridgedWrapperSessions.has(tx);

/** 标记由 `mongoSessionRun` 托管生命周期的 MongoDB ClientSession。 */
export const registerManagedMongoSession = (session: ClientSession): void => {
  managedMongoSessions.add(session);
};

/** 判断 `ClientSession` 是否由 `mongoSessionRun` 托管生命周期。 */
export const isManagedMongoSession = (session: ClientSession): boolean =>
  managedMongoSessions.has(session);

/**
 * 将经 `bridgeDbSessionToClientSession` 解包出的 `ClientSession` 关联回外层 `runInTransaction`
 * 持有的 `DbSession`，使存量调用 `afterMongoCommit(session, cb)` 时统一汇入 `tx.afterCommit`。
 *
 * 同步注册 `onDbSessionDispose`：当外层 `runInTransaction` 因驱动内部瞬态重试或事务结束销毁该 `DbSession`
 * 时，立即摘除映射，防止后续重试误将 `afterCommit` 写入已废弃会话导致静默丢失。
 *
 * 已由 `mongoSessionRun` 托管的会话及由正向桥接包装出的代理会话均忽略绑定，避免跨模块往返桥接形成递归。
 */
export const registerBridgedMongoSession = (session: ClientSession, tx: DbSession): void => {
  if (managedMongoSessions.has(session) || bridgedWrapperSessions.has(tx)) {
    return;
  }
  if (bridgedMongoSessions.get(session) === tx) {
    return;
  }
  bridgedMongoSessions.set(session, tx);
  onDbSessionDispose(tx, () => {
    if (bridgedMongoSessions.get(session) === tx) {
      bridgedMongoSessions.delete(session);
    }
  });
};

/** 获取与反向桥接解包出的 `ClientSession` 关联的外层真实 `DbSession`。 */
export const getBridgedMongoSession = (session: ClientSession): DbSession | undefined =>
  bridgedMongoSessions.get(session);

/** 清空某次失败或即将重试的事务尝试期间暂存的回调队列，避免回滚/重跑后重复执行。 */
export const clearPendingMongoAfterCommit = (session: ClientSession): void => {
  pendingMongoAfterCommit.delete(session);
};

/** 在 `session.withTransaction` 成功提交后按注册顺序执行全部后置副作用。 */
export const flushMongoAfterCommit = async (session: ClientSession): Promise<void> => {
  const callbacks = pendingMongoAfterCommit.get(session);
  if (callbacks === undefined || callbacks.length === 0) {
    return;
  }
  pendingMongoAfterCommit.delete(session);
  for (const callback of callbacks) {
    await runSafeCallback(callback);
  }
};

/**
 * 同步校验并登记 MongoDB 提交后副作用回调：
 * - `mongoSessionRun` 托管会话：同步入队等待 `flushMongoAfterCommit`，返回 `'queued'`；
 * - 经 `bridgeDbSessionToClientSession` 桥接自 `runInTransaction` 的会话：同步委托 `tx.afterCommit`，返回 `'queued'`；
 * - 未纳管但正处于活跃事务中的裸 `ClientSession`：**同步**抛 `DbConfigurationError`，确保事务回调在提交前失败回滚，
 *   严禁因异步拒绝被吞导致“事务已提交但提交回调丢失”；
 * - 无会话或非事务态普通会话/单测替身：返回 `'run_now'` 由调用方执行回调。
 */
export const registerMongoAfterCommitSync = (
  session: ClientSession | null | undefined,
  callback: AfterCommitCallback
): 'queued' | 'run_now' => {
  if (session === null || session === undefined) {
    return 'run_now';
  }

  if (managedMongoSessions.has(session)) {
    const queue = pendingMongoAfterCommit.get(session);
    if (queue === undefined) {
      pendingMongoAfterCommit.set(session, [callback]);
      return 'queued';
    }
    queue.push(callback);
    return 'queued';
  }

  const bridgedTx = bridgedMongoSessions.get(session);
  if (bridgedTx !== undefined) {
    bridgedTx.afterCommit(callback);
    return 'queued';
  }

  // 非托管但正处于活跃 Mongo 事务中的裸 ClientSession 绝不能在提交前提前执行副作用或静默吞错，必须同步 fail-closed。
  if (typeof session.inTransaction === 'function' && session.inTransaction()) {
    throw new DbConfigurationError(
      'Cannot register afterMongoCommit on an unmanaged active ClientSession; use mongoSessionRun or runInTransaction'
    );
  }

  return 'run_now';
};

/**
 * 供同步 `DbSession.afterCommit` 桥接入口调用：先同步校验/登记（非托管活跃事务立即同步抛错中断提交），
 * 仅在非事务态下异步触发副作用回调并隔离回调内部异常。
 */
export const scheduleMongoAfterCommitSync = (
  session: ClientSession | null | undefined,
  callback: AfterCommitCallback
): void => {
  if (registerMongoAfterCommitSync(session, callback) === 'run_now') {
    void runSafeCallback(callback);
  }
};

/**
 * 注册在 MongoDB 事务提交后才执行的副作用回调（如 Redis Pub/Sub 广播、队列唤醒）。
 */
export const afterMongoCommit = async (
  session: ClientSession | null | undefined,
  callback: AfterCommitCallback
): Promise<void> => {
  if (registerMongoAfterCommitSync(session, callback) === 'run_now') {
    await runSafeCallback(callback);
  }
};
