import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  buildSafeDbErrorLogFields,
  DbConfigurationError,
  DbTransactionConflictError,
  DbTransactionOutcomeUnknownError,
  isDbTransactionOutcomeUnknownError,
  isDbTransientConflictError
} from './errors';
import { getConfiguredDbRuntime, getDbLogger, getDbRuntime, type DbRuntime } from './runtime';
import type {
  DbDatasource,
  DbDialect,
  DbSession,
  DbTransactionReadConsistency,
  DbTransactionTimeoutScope,
  DbTransactionWriteDurability,
  DialectAwareRepoToken
} from './types';

export const DEFAULT_TRANSACTION_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_CONFLICT_RETRIES = 3;
const DEFAULT_CONFLICT_RETRY_BACKOFF_BASE_MS = 10;

type ManagedSessionState = 'active' | 'committed' | 'aborted';

type InternalSessionRecord = {
  dialect: DbDialect;
  datasource: DbDatasource;
  nativeTx: unknown;
  disposeHooks: Array<() => void>;
};

const NATIVE_SESSION_REGISTRY_SYMBOL = Symbol.for('@fastgpt/dal/native-session-registry');

const getNativeSessionRegistry = (): WeakMap<DbSession, InternalSessionRecord> => {
  const existing = Reflect.get(globalThis, NATIVE_SESSION_REGISTRY_SYMBOL) as
    | WeakMap<DbSession, InternalSessionRecord>
    | undefined;
  if (existing !== undefined) {
    return existing;
  }
  const registry = new WeakMap<DbSession, InternalSessionRecord>();
  Reflect.set(globalThis, NATIVE_SESSION_REGISTRY_SYMBOL, registry);
  return registry;
};

/**
 * 进程共享的私有原生会话映射表（挂载在 `globalThis` Symbol 下以兼容 Next.js 多服务端 chunk）。
 *
 * 通过 WeakMap 隐藏底层 ClientSession / Kysely Transaction，确保业务代码拿到的 DbSession
 * 在运行时无法枚举或篡改底层驱动句柄，跨 chunk 传递 `tx` 仍可稳定解包，并在会话结束后立即摘除自动 GC。
 */
const nativeSessionRegistry = getNativeSessionRegistry();

/**
 * 为已注册的 `DbSession` 挂接销毁通知钩子（仅供事务桥接层清理 `bridgedMongoSessions` 映射，
 * 防止 Mongo 驱动内部重试复用同一 `ClientSession` 时将 `afterCommit` 写入已废弃的首轮会话）。
 */
export const onDbSessionDispose = (tx: DbSession, listener: () => void): void => {
  const record = nativeSessionRegistry.get(tx);
  if (record === undefined) {
    throw new DbConfigurationError('Invalid or unregistered DbSession instance');
  }
  record.disposeHooks.push(listener);
};

type UnbrandedDbSession = Pick<DbSession, 'id' | 'dialect' | 'datasource' | 'afterCommit'>;

const brandDbSession = (raw: UnbrandedDbSession): DbSession => {
  const branded: unknown = raw;
  return branded as DbSession;
};

/**
 * 将底层驱动事务句柄包装为对业务层不透明的 `DbSession`（仅供 DAL 适配层和测试桥接使用）。
 */
export const createManagedDbSession = ({
  dialect,
  datasource,
  nativeTx,
  onAfterCommit
}: {
  dialect: DbDialect;
  datasource: DbDatasource;
  nativeTx: unknown;
  onAfterCommit?: (callback: () => Promise<void> | void) => void;
}): {
  session: DbSession;
  resetAfterCommit: () => void;
  flushAfterCommit: () => Promise<void>;
  dispose: (finalState?: 'committed' | 'aborted') => void;
} => {
  const callbacks: Array<() => Promise<void> | void> = [];
  const sessionId = createEntityId();
  let state: ManagedSessionState = 'active';

  const session = brandDbSession({
    id: sessionId,
    dialect,
    datasource,
    afterCommit: (callback: () => Promise<void> | void) => {
      if (state !== 'active') {
        throw new DbConfigurationError(
          `Cannot register afterCommit callback on ${state} DbSession`
        );
      }
      if (onAfterCommit !== undefined) {
        onAfterCommit(callback);
        return;
      }
      callbacks.push(callback);
    }
  });

  const record: InternalSessionRecord = {
    dialect,
    datasource,
    nativeTx,
    disposeHooks: []
  };
  nativeSessionRegistry.set(session, record);

  const dispose = (finalState: 'committed' | 'aborted' = 'aborted') => {
    if (state !== 'active') {
      return;
    }
    state = finalState;
    if (finalState === 'aborted') {
      callbacks.length = 0;
    }
    nativeSessionRegistry.delete(session);
    const hooks = record.disposeHooks.splice(0, record.disposeHooks.length);
    for (const hook of hooks) {
      try {
        hook();
      } catch {
        // 清理映射钩子异常不影响主事务结果
      }
    }
  };

  return {
    session,
    resetAfterCommit: () => {
      callbacks.length = 0;
    },
    dispose,
    flushAfterCommit: async () => {
      dispose('committed');
      const logger = getDbLogger();
      const pending = callbacks.splice(0, callbacks.length);
      for (const callback of pending) {
        try {
          await callback();
        } catch (error) {
          // 数据库事务已提交成功，afterCommit 异常仅记录高优告警，不中断后续回调也不重跑事务
          logger.error('Database transaction afterCommit callback failed', {
            sessionId,
            dialect,
            datasource,
            error
          });
        }
      }
    }
  };
};

/**
 * 在方言基类内部解包底层驱动事务对象；若传入跨方言、跨数据源或已销毁的会话，立即抛配置异常。
 */
export const unwrapNativeDbSession = <TNative = unknown>(
  tx: DbSession | undefined,
  expected?: { dialect?: DbDialect; datasource?: DbDatasource }
): TNative | undefined => {
  if (tx === undefined) {
    return undefined;
  }

  const record = nativeSessionRegistry.get(tx);
  if (record === undefined) {
    throw new DbConfigurationError('Invalid or unregistered DbSession instance');
  }
  if (expected?.dialect !== undefined && record.dialect !== expected.dialect) {
    throw new DbConfigurationError(
      `DbSession dialect mismatch: expected "${expected.dialect}", received "${record.dialect}"`
    );
  }
  if (expected?.datasource !== undefined && record.datasource !== expected.datasource) {
    throw new DbConfigurationError(
      `DbSession datasource mismatch: expected "${expected.datasource}", received "${record.datasource}"`
    );
  }

  return record.nativeTx as TNative;
};

/**
 * 根据参与事务的仓储 Token 集合自动推导目标事务方言，消除业务编排层硬编码 `{ dialect: 'mongo' }`：
 * - 若所有 Token 均支持主方言（如双引擎仓储在 `oceanbase` 下），自动路由主方言；
 * - 若主方言为 `oceanbase` 且全部 Token 均为 Mongo 专用仓储，当伴生 `fallbackMongo` 已配置时自动路由 `'mongo'`；
 * - 若同一事务混用已切 OceanBase 的双引擎仓储与尚未迁移的 Mongo 专用仓储，立即 fail-closed 抛配置异常。
 */
export const resolveTransactionDialect = (repos: readonly DialectAwareRepoToken[]): DbDialect => {
  const primary = getDbRuntime();
  if (repos.length === 0 || primary.dialect === 'mongo') {
    return primary.dialect;
  }

  const supportingPrimary = repos.filter((token) => token.supportsDialect(primary.dialect));
  if (supportingPrimary.length === repos.length) {
    return primary.dialect;
  }
  if (supportingPrimary.length > 0) {
    const unsupportedNames = repos
      .filter((token) => !token.supportsDialect(primary.dialect))
      .map((token) => token.name)
      .join(', ');
    throw new DbConfigurationError(
      `Cannot mix ${primary.dialect}-capable and mongo-only repositories in a single transaction (mongo-only: ${unsupportedNames})`
    );
  }

  if (getConfiguredDbRuntime('mongo') === undefined) {
    throw new DbConfigurationError(
      `OceanBase ${repos.map((token) => token.name).join(', ')} is not yet implemented`
    );
  }
  return 'mongo';
};

/**
 * 基于参与事务的仓储 Token 推导目标方言并构造 `runInTransaction` 选项：
 * - 仅在推导为 Mongo 时保留原 `timeoutScope: 'commit'` 提交预算；
 * - OceanBase 暂不支持 commit-only 超时范围，省略 `timeoutScope` 改用整笔事务超时；
 * - 混合双引擎与仅 Mongo 仓储由 `resolveTransactionDialect` 提前 fail-closed 抛 `DbConfigurationError`。
 * 直接调用 `runInTransaction` 时显式传入的非法 `timeoutScope` 仍由 DAL 校验拒绝。
 */
export const withMongoCommitTimeout = (
  repos: readonly DialectAwareRepoToken[]
): Pick<RunInTransactionOptions, 'repos' | 'timeoutScope'> => {
  const dialect = resolveTransactionDialect(repos);
  return {
    repos,
    ...(dialect === 'mongo' ? { timeoutScope: 'commit' as const } : {})
  };
};

export type RunInTransactionOptions = {
  datasource?: DbDatasource;
  /**
   * 可选显式指定事务方言（用于渐进迁移混合模式下仍仅依赖 Mongo 专用仓储的领域事务）。
   * 推荐优先通过 `repos` 声明参与事务的仓储 Token 自动推导，避免 Phase 1B 返工。
   */
  dialect?: DbDialect;
  /**
   * 声明本次事务涉及的领域仓储 Token，由 DAL 根据当前运行时方言与 Token 双实现状态自动推导方言；
   * 禁止与 `dialect` 同时传入不一致值。
   */
  repos?: readonly DialectAwareRepoToken[];
  maxConflictRetries?: number;
  timeoutMs?: number;
  /**
   * 事务超时作用范围（默认 `'transaction'` 全程限时；`'commit'` 仅限提交阶段，`maxCommitTimeMS`）。
   * Phase 1A 仅 MongoDB 支持 `'commit'`；路由到 OceanBase 时 fail-closed 抛 `DbConfigurationError`。
   */
  timeoutScope?: DbTransactionTimeoutScope;
  /**
   * 可选事务读一致性级别：`'snapshot'` 由双引擎等价支持
   * （MongoDB `readConcern: snapshot`；OceanBase 事务级 `REPEATABLE READ` 一致快照 + 主库强一致）。
   */
  readConsistency?: DbTransactionReadConsistency;
  /**
   * 可选事务写持久性级别：`'majority'` 由双引擎等价支持
   * （MongoDB `writeConcern: w majority`；OceanBase 主写库强一致事务 + 原生 Paxos 多数派提交）。
   */
  writeDurability?: DbTransactionWriteDurability;
  /** 可选显式数据库运行时（供持有独立 `DbRuntime` 的后台任务复用同一实例执行事务；传入时基于该运行时校验 `dialect` 与 `repos`，不读取全局配置）。 */
  runtime?: DbRuntime;
  /** 可选冲突重试退避基准毫秒数（OceanBase 冲突重试默认 10ms 指数抖动退避，避免锁活锁）。 */
  retryBackoffBaseMs?: number;
};

export type TransactionCompatibilityOptions = Pick<
  RunInTransactionOptions,
  'repos' | 'dialect' | 'timeoutScope' | 'readConsistency' | 'writeDurability' | 'runtime'
>;

/**
 * 解析并校验事务选项是否与当前运行时方言兼容（无写入、不开空事务）。
 * 供 `runInTransaction` 与外部资金操作前的预检入口共用，保证方言推导与 OceanBase 限制单一事实源。
 */
export const resolveValidatedTransactionRuntime = (
  options: TransactionCompatibilityOptions = {}
): DbRuntime => {
  const { repos, dialect, timeoutScope, runtime: explicitRuntime } = options;

  const runtime = (() => {
    // 显式传入 runtime 时直接以其方言校验 dialect 与 repos，绝不读取全局 DbRuntime 配置。
    if (explicitRuntime !== undefined) {
      explicitRuntime.assertOpen('run transaction');
      if (dialect !== undefined && explicitRuntime.dialect !== dialect) {
        throw new DbConfigurationError(
          `Explicit runtime dialect "${explicitRuntime.dialect}" conflicts with transaction dialect "${dialect}"`
        );
      }
      if (repos !== undefined && repos.length > 0) {
        const unsupportedNames = repos
          .filter((token) => !token.supportsDialect(explicitRuntime.dialect))
          .map((token) => token.name);
        if (unsupportedNames.length > 0) {
          throw new DbConfigurationError(
            `Explicit ${explicitRuntime.dialect} runtime does not support repository token(s): ${unsupportedNames.join(', ')}`
          );
        }
      }
      return explicitRuntime;
    }

    const resolvedDialect = (() => {
      if (repos !== undefined && repos.length > 0) {
        const derived = resolveTransactionDialect(repos);
        if (dialect !== undefined && dialect !== derived) {
          throw new DbConfigurationError(
            `Explicit transaction dialect "${dialect}" conflicts with derived dialect "${derived}" for repos`
          );
        }
        return derived;
      }
      return dialect;
    })();

    return resolvedDialect !== undefined ? getDbRuntime(resolvedDialect) : getDbRuntime();
  })();
  // OceanBase 已等价支持 `readConsistency: 'snapshot'` 与 `writeDurability: 'majority'`；
  // 仅提交阶段限时（`timeoutScope: 'commit'`）仍未实现，保持 fail-closed。
  if (runtime.dialect === 'oceanbase' && timeoutScope === 'commit') {
    throw new DbConfigurationError(
      'OceanBase transactions do not support commit-only timeoutScope in Phase 1A'
    );
  }

  return runtime;
};

const sleepWithJitter = (baseMs: number, attempt: number): Promise<void> => {
  if (baseMs <= 0) {
    return Promise.resolve();
  }
  const cappedMs = Math.min(baseMs * 2 ** (attempt - 1), 200);
  const jitteredMs = Math.max(1, Math.round(cappedMs * (0.5 + Math.random() * 0.5)));
  return new Promise((resolve) => {
    setTimeout(resolve, jitteredMs);
  });
};

/**
 * 在显式事务上下文中执行数据库编排逻辑。
 *
 * - 当 `datasource === 'log'` 且 `logMode === 'shared'`（默认回退复用主库）时，底层复用 `main` 连接池，
 *   但会话逻辑数据源仍标记为 `'log'`，防止业务把 `'main'` 与 `'log'` 仓储误混入同一事务；
 * - 命中 `DbTransactionOutcomeUnknownError`（如 OceanBase 6225 / 4012、Mongo `UnknownTransactionCommitResult`）
 *   时拒绝盲目重试，保留原始 cause 向上抛出；
 * - 命中确定已回滚的并发冲突时自动重跑（默认最多 3 次），并在每轮退出或驱动重试时销毁旧 `DbSession` 句柄与回调队列。
 */
export const runInTransaction = async <T>(
  fn: (tx: DbSession) => Promise<T>,
  options: RunInTransactionOptions = {}
): Promise<T> => {
  const {
    datasource = 'main',
    dialect,
    repos,
    maxConflictRetries = DEFAULT_MAX_CONFLICT_RETRIES,
    timeoutMs = DEFAULT_TRANSACTION_TIMEOUT_MS,
    timeoutScope,
    readConsistency,
    writeDurability,
    runtime: explicitRuntime,
    retryBackoffBaseMs = DEFAULT_CONFLICT_RETRY_BACKOFF_BASE_MS
  } = options;

  if (!Number.isInteger(maxConflictRetries) || maxConflictRetries < 0) {
    throw new DbConfigurationError(
      `Invalid maxConflictRetries: expected non-negative integer, received ${String(maxConflictRetries)}`
    );
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new DbConfigurationError(
      `Invalid timeoutMs: expected positive finite number, received ${String(timeoutMs)}`
    );
  }

  const runtime = resolveValidatedTransactionRuntime({
    dialect,
    repos,
    timeoutScope,
    readConsistency,
    writeDurability,
    runtime: explicitRuntime
  });
  const effectiveDatasource = runtime.resolveEffectiveDatasource(datasource);
  const runner = runtime.getTransactionRunner();
  const logger = runtime.getLogger();
  let conflictRetries = 0;

  while (true) {
    let activeManaged: ReturnType<typeof createManagedDbSession> | undefined;

    try {
      const result = await runner({
        datasource: effectiveDatasource,
        timeoutMs,
        ...(timeoutScope !== undefined ? { timeoutScope } : {}),
        ...(readConsistency !== undefined ? { readConsistency } : {}),
        ...(writeDurability !== undefined ? { writeDurability } : {}),
        execute: async (nativeTx) => {
          // 若底层驱动（如 Mongo withTransaction）内部瞬态重试并复用同一 nativeTx 重入 execute，
          // 必须先销毁上一轮 DbSession 及其桥接映射，避免 afterCommit 写入已废弃会话导致丢失。
          activeManaged?.dispose('aborted');
          const managed = createManagedDbSession({
            dialect: runtime.dialect,
            datasource,
            nativeTx
          });
          activeManaged = managed;
          return fn(managed.session);
        }
      });

      await activeManaged?.flushAfterCommit();
      return result;
    } catch (error) {
      activeManaged?.dispose('aborted');

      if (isDbTransactionOutcomeUnknownError(error)) {
        const outcomeError =
          error instanceof DbTransactionOutcomeUnknownError
            ? error
            : new DbTransactionOutcomeUnknownError(error);
        logger.error('Database transaction outcome is unknown; refusing to retry', {
          dialect: runtime.dialect,
          datasource,
          ...buildSafeDbErrorLogFields(outcomeError)
        });
        throw outcomeError;
      }

      // Mongo 驱动内置 `session.withTransaction` 已自带最长 120s 的 TransientTransactionError 重试；
      // 外层在 Mongo 下仅重试业务显式抛出的 `DbTransactionConflictError`（与旧 `mongoSessionRun` 对齐），
      // 避免驱动耗尽后又叠加 3 轮外层重试导致请求被阻塞放大至 4×120s。
      const canRetryOuter =
        runtime.dialect === 'mongo'
          ? error instanceof DbTransactionConflictError
          : isDbTransientConflictError(error);

      if (canRetryOuter && conflictRetries < maxConflictRetries) {
        conflictRetries += 1;
        logger.warn('Database transaction conflict detected, retrying transaction', {
          dialect: runtime.dialect,
          datasource,
          conflictRetries,
          ...buildSafeDbErrorLogFields(error)
        });
        if (runtime.dialect === 'oceanbase') {
          await sleepWithJitter(retryBackoffBaseMs, conflictRetries);
        }
        continue;
      }

      logger.warn('Database transaction failed', {
        dialect: runtime.dialect,
        datasource,
        ...buildSafeDbErrorLogFields(error)
      });
      throw error;
    }
  }
};
