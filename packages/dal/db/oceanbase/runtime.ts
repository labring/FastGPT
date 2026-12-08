import {
  AliasNode,
  Kysely,
  MysqlAdapter,
  MysqlDialect,
  MysqlIntrospector,
  MysqlQueryCompiler,
  TableNode,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type LogEvent,
  type MysqlPool,
  type MysqlPoolConnection,
  type OperationNode,
  type QueryResult,
  type RootOperationNode
} from 'kysely';
import { createPool, type Pool, type PoolConnection } from 'mysql2';
import {
  DbConfigurationError,
  DbTransactionOutcomeUnknownError,
  DbTransactionTimeoutError,
  isDbTransactionOutcomeUnknownError
} from '../errors';
import { getConfiguredDbRuntime, type DbRuntime } from '../runtime';
import { DEFAULT_TRANSACTION_TIMEOUT_MS } from '../transaction';
import type { DbDatasource, DbTransactionRunner, OceanBaseExecutorResolver } from '../types';

export type NormalizedOceanBaseTopologyUrls = {
  mainWriteUrl: string;
  mainReadUrl?: string;
  logWriteUrl?: string;
};

const normalizeOptionalDistinctOceanBaseUrl = (
  mainWriteUrl: string,
  rawUrl?: string
): string | undefined => {
  if (rawUrl === undefined) {
    return undefined;
  }
  const trimmed = rawUrl.trim();
  return trimmed.length > 0 && trimmed !== mainWriteUrl ? trimmed : undefined;
};

/**
 * 统一归一化 OceanBase 连接拓扑（唯一事实源，供上层 `configureDalRuntime` 与 `createOceanBaseRuntimeDeps` 共享）：
 * - `mainWriteUrl` 必填且去除首尾空白；
 * - `mainReadUrl` 与 `logWriteUrl` 为空或与主库 URI 相同时归一为 `undefined`（复用主池）。
 */
export const normalizeOceanBaseTopologyUrls = ({
  mainWriteUrl,
  mainReadUrl,
  logWriteUrl
}: {
  mainWriteUrl?: string;
  mainReadUrl?: string;
  logWriteUrl?: string;
}): NormalizedOceanBaseTopologyUrls => {
  const normalizedMainWriteUrl = mainWriteUrl?.trim() ?? '';
  if (normalizedMainWriteUrl.length === 0) {
    throw new DbConfigurationError('OceanBase mainWriteUrl must be a non-empty string');
  }

  return {
    mainWriteUrl: normalizedMainWriteUrl,
    mainReadUrl: normalizeOptionalDistinctOceanBaseUrl(normalizedMainWriteUrl, mainReadUrl),
    logWriteUrl: normalizeOptionalDistinctOceanBaseUrl(normalizedMainWriteUrl, logWriteUrl)
  };
};

export const DEFAULT_OCEANBASE_POOL_LIMIT = 10;
export const DEFAULT_OCEANBASE_CONNECT_TIMEOUT_MS = 20_000;
export const DEFAULT_OCEANBASE_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_OCEANBASE_KEEP_ALIVE_INITIAL_DELAY_MS = 10_000;
export const DEFAULT_OCEANBASE_QUEUE_LIMIT = 0;
export const DEFAULT_OCEANBASE_QUERY_TIMEOUT_MS = 30_000;
export const DEFAULT_OCEANBASE_TRX_TIMEOUT_MS = DEFAULT_TRANSACTION_TIMEOUT_MS;

export type OceanBasePoolOptions = {
  maxConnections?: number;
  maxIdle?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  keepAliveInitialDelayMs?: number;
  queueLimit?: number;
  queryTimeoutMs?: number;
  trxTimeoutMs?: number;
};

export type OceanBaseMysqlPoolOptions = {
  uri: string;
  connectionLimit: number;
  waitForConnections: true;
  enableKeepAlive: boolean;
  keepAliveInitialDelay?: number;
  connectTimeout?: number;
  idleTimeout?: number;
  maxIdle?: number;
  queueLimit?: number;
  timezone: 'Z';
  charset: 'utf8mb4';
  supportBigNumbers: true;
  bigNumberStrings: true;
};

export type OceanBaseRuntimeDeps = {
  transactionRunner: DbTransactionRunner;
  oceanBaseExecutorResolver: OceanBaseExecutorResolver<Kysely<any>>;
  closeHandler: () => Promise<void>;
};

const assertPositiveIntOption = (name: string, value: number): number => {
  if (!Number.isInteger(value) || value <= 0) {
    throw new DbConfigurationError(
      `Invalid OceanBase ${name}: expected positive integer, received ${String(value)}`
    );
  }
  return value;
};

const assertNonNegativeIntOption = (name: string, value: number): number => {
  if (!Number.isInteger(value) || value < 0) {
    throw new DbConfigurationError(
      `Invalid OceanBase ${name}: expected non-negative integer, received ${String(value)}`
    );
  }
  return value;
};

const parseUrlSearchParamsSafe = (url: string): URLSearchParams | undefined => {
  try {
    return new URL(url).searchParams;
  } catch {
    return undefined;
  }
};

/**
 * 组装 `mysql2` 生产连接池配置（唯一事实源）：
 * - 默认开启 TCP KeepAlive（10s 初次探测）、20s 建连超时、60s 空闲回收；
 * - 当 `connectionLimit > 1` 且未显式指定 `maxIdle` 时默认设为 `Math.max(1, Math.floor(connectionLimit / 2))`，
 *   确保满足 `mysql2` 的 `maxIdle < connectionLimit` 触发条件以真实激活 `idleTimeout` 空闲连接回收定时器；
 * - 未显式传入代码级调优参数时，允许 URI 查询串参数（如 `?idleTimeout=...`）覆盖默认值。
 */
export const buildOceanBaseMysqlPoolOptions = ({
  url,
  maxConnections = DEFAULT_OCEANBASE_POOL_LIMIT,
  maxIdle,
  connectTimeoutMs,
  idleTimeoutMs,
  keepAliveInitialDelayMs,
  queueLimit
}: {
  url: string;
  maxConnections?: number;
  maxIdle?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  keepAliveInitialDelayMs?: number;
  queueLimit?: number;
}): OceanBaseMysqlPoolOptions => {
  const connectionLimit = assertPositiveIntOption('maxConnections', maxConnections);
  const queryParams = parseUrlSearchParamsSafe(url);

  const resolvedConnectTimeout =
    connectTimeoutMs !== undefined
      ? assertPositiveIntOption('connectTimeoutMs', connectTimeoutMs)
      : queryParams?.has('connectTimeout')
        ? undefined
        : DEFAULT_OCEANBASE_CONNECT_TIMEOUT_MS;

  const resolvedIdleTimeout =
    idleTimeoutMs !== undefined
      ? assertPositiveIntOption('idleTimeoutMs', idleTimeoutMs)
      : queryParams?.has('idleTimeout')
        ? undefined
        : DEFAULT_OCEANBASE_IDLE_TIMEOUT_MS;

  const resolvedMaxIdle =
    maxIdle !== undefined
      ? assertNonNegativeIntOption('maxIdle', maxIdle)
      : queryParams?.has('maxIdle')
        ? undefined
        : connectionLimit > 1
          ? Math.max(1, Math.floor(connectionLimit / 2))
          : connectionLimit;

  const resolvedKeepAliveDelay =
    keepAliveInitialDelayMs !== undefined
      ? assertNonNegativeIntOption('keepAliveInitialDelayMs', keepAliveInitialDelayMs)
      : queryParams?.has('keepAliveInitialDelay')
        ? undefined
        : DEFAULT_OCEANBASE_KEEP_ALIVE_INITIAL_DELAY_MS;

  const resolvedQueueLimit =
    queueLimit !== undefined
      ? assertNonNegativeIntOption('queueLimit', queueLimit)
      : queryParams?.has('queueLimit')
        ? undefined
        : DEFAULT_OCEANBASE_QUEUE_LIMIT;

  const rawEnableKeepAlive = queryParams?.get('enableKeepAlive')?.trim().toLowerCase();
  const enableKeepAlive = rawEnableKeepAlive !== 'false' && rawEnableKeepAlive !== '0';

  return {
    uri: url,
    connectionLimit,
    waitForConnections: true,
    enableKeepAlive,
    ...(resolvedKeepAliveDelay !== undefined
      ? { keepAliveInitialDelay: resolvedKeepAliveDelay }
      : {}),
    ...(resolvedConnectTimeout !== undefined ? { connectTimeout: resolvedConnectTimeout } : {}),
    ...(resolvedIdleTimeout !== undefined ? { idleTimeout: resolvedIdleTimeout } : {}),
    ...(resolvedMaxIdle !== undefined ? { maxIdle: resolvedMaxIdle } : {}),
    ...(resolvedQueueLimit !== undefined ? { queueLimit: resolvedQueueLimit } : {}),
    timezone: 'Z',
    charset: 'utf8mb4',
    supportBigNumbers: true,
    bigNumberStrings: true
  };
};

const toPositiveTimeoutMs = (name: string, value: number): number => {
  if (!Number.isFinite(value) || value <= 0) {
    throw new DbConfigurationError(
      `Invalid OceanBase ${name}: expected positive finite number, received ${String(value)}`
    );
  }
  return Math.max(1, Math.trunc(value));
};

/**
 * 构建 OceanBase 会话级查询与事务超时变量设置语句（单位：微秒，`ms * 1000`）。
 * 必须在 `BEGIN` 之前执行，以确保当前事务立即采用新的 `ob_trx_timeout` 预算。
 */
export const buildOceanBaseSessionTimeoutsSql = ({
  queryTimeoutMs,
  trxTimeoutMs
}: {
  queryTimeoutMs: number;
  trxTimeoutMs: number;
}): string => {
  const safeQueryUs = toPositiveTimeoutMs('queryTimeoutMs', queryTimeoutMs) * 1_000;
  const safeTrxUs = toPositiveTimeoutMs('trxTimeoutMs', trxTimeoutMs) * 1_000;
  return `SET SESSION ob_query_timeout = ${safeQueryUs}, SESSION ob_trx_timeout = ${safeTrxUs}`;
};

const KYSELY_KIND_TO_OPERATION: Partial<Record<RootOperationNode['kind'], string>> = {
  SelectQueryNode: 'select',
  InsertQueryNode: 'insert',
  UpdateQueryNode: 'update',
  DeleteQueryNode: 'delete',
  CreateTableNode: 'create_table',
  AlterTableNode: 'alter_table',
  DropTableNode: 'drop_table',
  MergeQueryNode: 'merge'
};

const extractTableNameFromNode = (node: OperationNode | undefined): string | undefined => {
  if (node === undefined) {
    return undefined;
  }
  if (AliasNode.is(node)) {
    return extractTableNameFromNode(node.node);
  }
  if (TableNode.is(node)) {
    return node.table.identifier.name;
  }
  return undefined;
};

const extractTableFromQueryNode = (node: RootOperationNode): string | undefined => {
  switch (node.kind) {
    case 'SelectQueryNode':
    case 'DeleteQueryNode':
      return extractTableNameFromNode(node.from?.froms[0]);
    case 'InsertQueryNode':
      return extractTableNameFromNode(node.into);
    case 'UpdateQueryNode':
      return extractTableNameFromNode(node.table) ?? extractTableNameFromNode(node.from?.froms[0]);
    default:
      return undefined;
  }
};

const SQL_OPERATION_PREFIX_RE =
  /^(select|insert|update|delete|create|alter|drop|replace|with|show|begin|commit|rollback)\b/i;
const SQL_TABLE_FALLBACK_RE =
  /\b(?:from|into|update|table(?:\s+if\s+(?:not\s+)?exists)?)\s+(?:`?([a-zA-Z0-9_]+)`?\.)?`?([a-zA-Z0-9_]+)`?/i;

/** 从 Kysely 编译产物提取表名与操作名（仅用于观测打点，不读取绑定参数）。 */
export const extractOceanBaseQueryMeta = (
  query: CompiledQuery
): { table?: string; operation: string } => {
  const queryNode: RootOperationNode | undefined = query.query;
  const sanitizedSql = query.sql.replace(/^\s*(?:\/\*[\s\S]*?\*\/\s*)*/, '');
  const sqlOpMatch = sanitizedSql.match(SQL_OPERATION_PREFIX_RE);
  const operation =
    (queryNode !== undefined ? KYSELY_KIND_TO_OPERATION[queryNode.kind] : undefined) ??
    sqlOpMatch?.[1]?.toLowerCase() ??
    'query';

  const astTable = queryNode !== undefined ? extractTableFromQueryNode(queryNode) : undefined;
  const sqlTableMatch = sanitizedSql.match(SQL_TABLE_FALLBACK_RE);
  const table = astTable ?? sqlTableMatch?.[2];

  return {
    operation,
    ...(table !== undefined ? { table } : {})
  };
};

/**
 * 构建 Kysely `log` 回调，将 OceanBase SQL 执行耗时与成败直通上报至 `DbRuntime.recordOperation()`。
 * 严格隔离绑定参数（不记录 `query.parameters`）并吞掉观测异常，避免影响主查询。
 */
export const createOceanBaseKyselyLogger = ({
  datasource,
  readReplica = false,
  getRuntime = () => getConfiguredDbRuntime('oceanbase')
}: {
  datasource: DbDatasource;
  readReplica?: boolean;
  getRuntime?: () => DbRuntime | undefined;
}): ((event: LogEvent) => void) => {
  return (event: LogEvent) => {
    try {
      const runtime = getRuntime();
      if (runtime === undefined) {
        return;
      }

      const { table, operation } = extractOceanBaseQueryMeta(event.query);
      const durationMs = Number.isFinite(event.queryDurationMillis)
        ? Math.max(0, event.queryDurationMillis)
        : 0;

      runtime.recordOperation({
        datasource,
        table,
        operation,
        durationMs,
        success: event.level === 'query',
        ...(readReplica ? { readReplica: true } : {})
      });
    } catch {
      // 观测打点异常不得中断数据库执行路径
    }
  };
};

const isOkPacket = (
  value: unknown
): value is { insertId?: number | string; affectedRows?: number; changedRows?: number } =>
  typeof value === 'object' && value !== null && 'insertId' in value && 'affectedRows' in value;

const readErrorNumberField = (
  error: unknown,
  field: 'errno' | 'code'
): number | string | undefined => {
  if (typeof error !== 'object' || error === null || !(field in error)) {
    return undefined;
  }
  const value = Reflect.get(error, field);
  return typeof value === 'number' || typeof value === 'string' ? value : undefined;
};

const isOceanBaseErrno = (error: unknown, expected: number): boolean => {
  const errno = readErrorNumberField(error, 'errno');
  const code = readErrorNumberField(error, 'code');
  return errno === expected || code === expected || code === String(expected);
};

const COMMIT_NETWORK_UNKNOWN_CODES = new Set([
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNABORTED',
  'ERR_SOCKET_CLOSED'
]);

const isCommitNetworkUnknownError = (error: unknown): boolean => {
  const code = readErrorNumberField(error, 'code');
  return typeof code === 'string' && COMMIT_NETWORK_UNKNOWN_CODES.has(code);
};

const queryRawConnection = (
  connection: PoolConnection,
  sqlText: string,
  parameters: readonly unknown[] = []
): Promise<unknown> =>
  new Promise((resolve, reject) => {
    connection.query(sqlText, [...parameters], (err, result) => {
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    });
  });

const destroyRawConnectionSafely = (connection: PoolConnection): void => {
  try {
    connection.destroy();
  } catch {
    // 连接已销毁或底层 socket 已关闭时忽略清理异常
  }
};

const isKyselyMysqlPoolConnection = (value: unknown): value is MysqlPoolConnection =>
  typeof value === 'object' &&
  value !== null &&
  'query' in value &&
  typeof value.query === 'function' &&
  'release' in value &&
  typeof value.release === 'function' &&
  'destroy' in value &&
  typeof value.destroy === 'function';

type ManagedOceanBasePool = MysqlPool & {
  acquireRawConnection: () => Promise<PoolConnection>;
  endAsync: () => Promise<void>;
};

const createManagedOceanBasePool = ({
  poolOptions,
  defaultSessionTimeoutsSql,
  assertOpen
}: {
  poolOptions: OceanBaseMysqlPoolOptions;
  defaultSessionTimeoutsSql: string;
  assertOpen: () => void;
}): ManagedOceanBasePool => {
  assertOpen();
  const rawPool: Pool = createPool(poolOptions);
  const initializedConnections = new WeakSet<PoolConnection>();
  let endPromise: Promise<void> | undefined;

  const acquireWithSessionInit = (
    callback: (error: unknown, connection?: PoolConnection) => void
  ): void => {
    try {
      assertOpen();
    } catch (error) {
      callback(error);
      return;
    }

    rawPool.getConnection((err, connection) => {
      if (err) {
        callback(err);
        return;
      }

      if (initializedConnections.has(connection)) {
        callback(null, connection);
        return;
      }

      // 新建物理连接首次出池前注入 ob_query_timeout / ob_trx_timeout，绕过 Kysely.log 避免污染业务查询统计；
      // 若注入失败则立即销毁连接，规避 Kysely onCreateConnection 抛错导致连接永不归还的泄露风险。
      connection.query(defaultSessionTimeoutsSql, [], (initErr) => {
        if (initErr) {
          destroyRawConnectionSafely(connection);
          callback(initErr);
          return;
        }
        initializedConnections.add(connection);
        callback(null, connection);
      });
    });
  };

  const endAsync = (): Promise<void> => {
    if (endPromise !== undefined) {
      return endPromise;
    }
    endPromise = new Promise<void>((resolve, reject) => {
      rawPool.end((err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
    return endPromise;
  };

  return {
    getConnection(callback) {
      acquireWithSessionInit((error, connection) => {
        if (error || !isKyselyMysqlPoolConnection(connection)) {
          if (!error && connection !== undefined) {
            destroyRawConnectionSafely(connection);
          }
          Reflect.apply(callback, undefined, [
            error ??
              new DbConfigurationError(
                'mysql2 connection does not implement Kysely MysqlPoolConnection'
              )
          ]);
          return;
        }
        callback(null, connection);
      });
    },
    end(callback) {
      void endAsync().then(
        () => callback(null),
        (error) => callback(error)
      );
    },
    acquireRawConnection: () =>
      new Promise<PoolConnection>((resolve, reject) => {
        acquireWithSessionInit((error, connection) => {
          if (error || connection === undefined) {
            reject(error ?? new DbConfigurationError('mysql2 pool returned no connection'));
          } else {
            resolve(connection);
          }
        });
      }),
    endAsync
  };
};

/**
 * 将单条已钉住的 `mysql2` 物理连接封装为仅供单次事务使用的 `Kysely` 实例：
 * - 内部串行化并发查询请求，防止同一物理连接上出现协议交错；
 * - 事务结束（提交、回滚或超时销毁）后立即拒绝残留异步引用，杜绝跨事务污染已归还连接。
 */
const createSingleConnectionTransactionKysely = ({
  connection,
  log,
  isClosed
}: {
  connection: PoolConnection;
  log: (event: LogEvent) => void;
  isClosed: () => boolean;
}): Kysely<any> => {
  const assertTxActive = (): void => {
    if (isClosed()) {
      throw new DbConfigurationError('OceanBase transaction is no longer active');
    }
  };

  const dbConnection: DatabaseConnection = {
    executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
      assertTxActive();
      const result = await queryRawConnection(
        connection,
        compiledQuery.sql,
        compiledQuery.parameters
      );
      if (!isOkPacket(result)) {
        return {
          rows: Array.isArray(result) ? (result as R[]) : []
        };
      }
      return {
        insertId:
          result.insertId !== undefined &&
          result.insertId !== null &&
          result.insertId.toString() !== '0'
            ? BigInt(result.insertId)
            : undefined,
        numAffectedRows:
          result.affectedRows !== undefined && result.affectedRows !== null
            ? BigInt(result.affectedRows)
            : undefined,
        numChangedRows:
          result.changedRows !== undefined && result.changedRows !== null
            ? BigInt(result.changedRows)
            : undefined,
        rows: []
      };
    },
    streamQuery: async function* <R>(
      compiledQuery: CompiledQuery
    ): AsyncIterableIterator<QueryResult<R>> {
      assertTxActive();
      const stream = connection
        .query(compiledQuery.sql, [...compiledQuery.parameters])
        .stream({ objectMode: true });
      for await (const row of stream) {
        assertTxActive();
        yield { rows: [row as R] };
      }
    }
  };

  let locked = false;
  const waiters: Array<() => void> = [];

  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => {
      assertTxActive();
      if (locked) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
        assertTxActive();
      }
      locked = true;
      return dbConnection;
    },
    beginTransaction: async () => {
      throw new DbConfigurationError(
        'Nested transactions are not supported on OceanBase transaction session'
      );
    },
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => {
      const next = waiters.shift();
      if (next !== undefined) {
        next();
      } else {
        locked = false;
      }
    },
    destroy: async () => undefined
  };

  return new Kysely<any>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new MysqlIntrospector(db),
      createQueryCompiler: () => new MysqlQueryCompiler()
    },
    log
  });
};

type OceanBasePoolHandle = {
  db: Kysely<any>;
  runTransaction: <T>(params: {
    timeoutMs: number;
    execute: (nativeTx: Kysely<any>) => Promise<T>;
  }) => Promise<T>;
  destroy: () => Promise<void>;
};

const createOceanBasePoolHandle = ({
  url,
  poolOptions,
  queryTimeoutMs,
  trxTimeoutMs,
  datasource,
  readReplica,
  assertOpen
}: {
  url: string;
  poolOptions: OceanBasePoolOptions;
  queryTimeoutMs: number;
  trxTimeoutMs: number;
  datasource: DbDatasource;
  readReplica: boolean;
  assertOpen: () => void;
}): OceanBasePoolHandle => {
  const mysqlPoolOptions = buildOceanBaseMysqlPoolOptions({
    url,
    ...poolOptions
  });
  const defaultSessionTimeoutsSql = buildOceanBaseSessionTimeoutsSql({
    queryTimeoutMs,
    trxTimeoutMs
  });
  const log = createOceanBaseKyselyLogger({ datasource, readReplica });

  let managedPool: ManagedOceanBasePool | undefined;
  const ensureManagedPool = async (): Promise<ManagedOceanBasePool> => {
    assertOpen();
    if (managedPool === undefined) {
      managedPool = createManagedOceanBasePool({
        poolOptions: mysqlPoolOptions,
        defaultSessionTimeoutsSql,
        assertOpen
      });
    }
    return managedPool;
  };

  const db = new Kysely<any>({
    dialect: new MysqlDialect({
      // 交由 Kysely 驱动在首次执行 SQL 时延迟建池，避免未执行查询即 close() 时跳过 destroy() 泄露连接池与 maxIdle 定时器。
      pool: ensureManagedPool
    }),
    log
  });

  const runTransaction = async <T>({
    timeoutMs,
    execute
  }: {
    timeoutMs: number;
    execute: (nativeTx: Kysely<any>) => Promise<T>;
  }): Promise<T> => {
    assertOpen();
    const effectiveTrxTimeoutMs = toPositiveTimeoutMs('timeoutMs', timeoutMs);
    const effectiveQueryTimeoutMs = Math.min(queryTimeoutMs, effectiveTrxTimeoutMs);
    const needsTimeoutOverride =
      effectiveTrxTimeoutMs !== trxTimeoutMs || effectiveQueryTimeoutMs !== queryTimeoutMs;

    const pool = await ensureManagedPool();
    const connection = await pool.acquireRawConnection();

    let txClosed = false;
    let mustDestroy = false;
    let connectionDestroyed = false;
    let txBegun = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const destroyConnectionOnce = (): void => {
      mustDestroy = true;
      if (!connectionDestroyed) {
        connectionDestroyed = true;
        destroyRawConnectionSafely(connection);
      }
    };

    try {
      // 1. 仅在本次事务预算异于连接池默认值时，于 BEGIN 之前设置会话级超时变量（OceanBase 在 BEGIN 时绑定 ob_trx_timeout）。
      if (needsTimeoutOverride) {
        try {
          await queryRawConnection(
            connection,
            buildOceanBaseSessionTimeoutsSql({
              queryTimeoutMs: effectiveQueryTimeoutMs,
              trxTimeoutMs: effectiveTrxTimeoutMs
            })
          );
        } catch (error) {
          mustDestroy = true;
          throw error;
        }
      }

      // 2. 开启物理事务，并在同一物理连接上建立单连接 Kysely 事务执行器（与普通池共享观测 logger）。
      try {
        await queryRawConnection(connection, 'BEGIN');
        txBegun = true;
      } catch (error) {
        mustDestroy = true;
        throw error;
      }

      const deadlineAt = Date.now() + effectiveTrxTimeoutMs;
      let timedOutBeforeCommit = false;
      let executeCompleted = false;

      const trx = createSingleConnectionTransactionKysely({
        connection,
        log,
        isClosed: () => txClosed
      });

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          if (executeCompleted) {
            return;
          }
          timedOutBeforeCommit = true;
          txClosed = true;
          // 立即销毁物理连接：断开 TCP 会话触发 OceanBase 服务端回滚未提交事务，同时解除 mysql2 在途查询阻塞。
          destroyConnectionOnce();
          reject(
            new DbTransactionTimeoutError({
              message: `OceanBase transaction timed out after ${effectiveTrxTimeoutMs}ms before commit`,
              timeoutMs: effectiveTrxTimeoutMs
            })
          );
        }, effectiveTrxTimeoutMs);
        timer.unref?.();
      });

      let result!: T;
      try {
        const executePromise = Promise.resolve().then(() => execute(trx));
        // 若客户端超时分支先胜出，抑制已中断业务分支后续抛出的连接关闭异常，防止触发未捕获 Rejection。
        executePromise.catch(() => undefined);
        result = await Promise.race([executePromise, timeoutPromise]);
        executeCompleted = true;
      } catch (error) {
        txClosed = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }

        if (timedOutBeforeCommit) {
          throw error;
        }

        if (txBegun && !mustDestroy) {
          try {
            await queryRawConnection(connection, 'ROLLBACK');
          } catch {
            mustDestroy = true;
          }
        }

        // COMMIT 尚未发送且已完成回滚（或已销毁连接），命中 OceanBase 4012 超时时归类为确定已回滚的超时异常，
        // 避免上层误将其当作提交结果未知或瞬态冲突盲目重放。
        if (isOceanBaseErrno(error, 4012)) {
          throw new DbTransactionTimeoutError({
            message: `OceanBase transaction timed out after ${effectiveTrxTimeoutMs}ms before commit`,
            timeoutMs: effectiveTrxTimeoutMs,
            cause: error
          });
        }
        throw error;
      }

      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }

      // 3. 业务回调完成后、发送 COMMIT 前复核预算：若已耗尽则直接回滚，绝不冒然提交或触发 6002 误重试。
      const remainingBeforeCommitMs = deadlineAt - Date.now();
      if (remainingBeforeCommitMs <= 0) {
        txClosed = true;
        try {
          await queryRawConnection(connection, 'ROLLBACK');
        } catch {
          mustDestroy = true;
        }
        throw new DbTransactionTimeoutError({
          message: `OceanBase transaction timed out after ${effectiveTrxTimeoutMs}ms before commit`,
          timeoutMs: effectiveTrxTimeoutMs
        });
      }

      // 4. 提交阶段：严禁在 COMMIT 异常后叠加 ROLLBACK 掩盖歧义错误；超时、4012/6225 或断链一律上报结果未知。
      txClosed = true;
      let commitTimedOut = false;
      const commitTimeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          commitTimedOut = true;
          destroyConnectionOnce();
          reject(
            new DbTransactionOutcomeUnknownError(
              new Error(`OceanBase transaction commit timed out after ${effectiveTrxTimeoutMs}ms`)
            )
          );
        }, remainingBeforeCommitMs);
        timer.unref?.();
      });

      try {
        const commitPromise = queryRawConnection(connection, 'COMMIT');
        commitPromise.catch(() => undefined);
        await Promise.race([commitPromise, commitTimeoutPromise]);
      } catch (commitError) {
        mustDestroy = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (
          commitTimedOut ||
          isDbTransactionOutcomeUnknownError(commitError) ||
          isCommitNetworkUnknownError(commitError)
        ) {
          throw commitError instanceof DbTransactionOutcomeUnknownError
            ? commitError
            : new DbTransactionOutcomeUnknownError(commitError);
        }
        // SeekDB / OceanBase 在事务超过 ob_trx_timeout 后收到 COMMIT 会返回 6002（Transaction rollbacked）；
        // 若已超过本地 timeoutMs 预算，归类为不可重试的超时异常，防止 runInTransaction 将其当作写冲突叠加重试 3 次。
        if (isOceanBaseErrno(commitError, 6002) && Date.now() >= deadlineAt) {
          throw new DbTransactionTimeoutError({
            message: `OceanBase transaction timed out after ${effectiveTrxTimeoutMs}ms`,
            timeoutMs: effectiveTrxTimeoutMs,
            cause: commitError
          });
        }
        throw commitError;
      }

      return result;
    } finally {
      txClosed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (mustDestroy) {
        destroyConnectionOnce();
      } else if (needsTimeoutOverride) {
        // 归还连接前必须恢复连接池默认超时变量；恢复失败则销毁连接，避免污染后续复用该连接的业务请求。
        try {
          await queryRawConnection(connection, defaultSessionTimeoutsSql);
          connection.release();
        } catch {
          destroyConnectionOnce();
        }
      } else {
        connection.release();
      }
    }
  };

  const destroy = async (): Promise<void> => {
    const results = await Promise.allSettled([
      db.destroy(),
      ...(managedPool !== undefined ? [managedPool.endAsync()] : [])
    ]);
    const firstRejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (firstRejected !== undefined) {
      throw firstRejected.reason;
    }
  };

  return { db, runTransaction, destroy };
};

/**
 * 构建基于 `mysql2` + Kysely 的生产级 OceanBase 运行时依赖。
 *
 * - 连接池采用驱动级懒创建策略，并受 Runtime 关闭态同步门禁约束，避免关闭前后泄露或重建 `mysql2` Pool；
 * - 强化 TCP KeepAlive / 建连超时 / 空闲连接回收（`maxIdle < connectionLimit`），并在新建连接出池前注入
 *   `ob_query_timeout` 与 `ob_trx_timeout` 会话级保护；
 * - `transactionRunner` 真实落实 `timeoutMs`（`BEGIN` 前按需覆盖 `ob_trx_timeout` 并叠加本地截止时间保护，
 *   归还前恢复默认会话超时，提交阶段超时/断链严格上报 `DbTransactionOutcomeUnknownError`）；
 * - 遵循日志双态拓扑：配置与主库不同的 `logWriteUrl` 进入独立池，否则透明复用主池；
 * - 支持可选 `mainReadUrl` 只读副本路由（仅非事务且 `useReadReplica: true` 生效，事务内强制走写池）。
 */
export const createOceanBaseRuntimeDeps = ({
  mainWriteUrl,
  mainReadUrl,
  logWriteUrl,
  maxConnections = DEFAULT_OCEANBASE_POOL_LIMIT,
  maxIdle,
  connectTimeoutMs,
  idleTimeoutMs,
  keepAliveInitialDelayMs,
  queueLimit,
  queryTimeoutMs = DEFAULT_OCEANBASE_QUERY_TIMEOUT_MS,
  trxTimeoutMs = DEFAULT_OCEANBASE_TRX_TIMEOUT_MS
}: {
  mainWriteUrl: string;
  mainReadUrl?: string;
  logWriteUrl?: string;
} & OceanBasePoolOptions): OceanBaseRuntimeDeps => {
  const topology = normalizeOceanBaseTopologyUrls({
    mainWriteUrl,
    mainReadUrl,
    logWriteUrl
  });
  const safeQueryTimeoutMs = toPositiveTimeoutMs('queryTimeoutMs', queryTimeoutMs);
  const safeTrxTimeoutMs = toPositiveTimeoutMs('trxTimeoutMs', trxTimeoutMs);
  const poolOptions: OceanBasePoolOptions = {
    maxConnections,
    maxIdle,
    connectTimeoutMs,
    idleTimeoutMs,
    keepAliveInitialDelayMs,
    queueLimit
  };
  // 构造期立即校验连接池参数合法性，避免配置错误延迟到首次查询才暴露。
  buildOceanBaseMysqlPoolOptions({ url: topology.mainWriteUrl, ...poolOptions });

  let closed = false;
  let closePromise: Promise<void> | undefined;
  const pools = new Map<'main' | 'mainRead' | 'log', OceanBasePoolHandle>();

  const assertOpen = (): void => {
    if (closed) {
      throw new DbConfigurationError('OceanBase runtime is closing or has been closed');
    }
  };

  /**
   * 按数据源与读副本意图选择目标池并懒创建：独立日志库优先，其次非事务只读副本，否则统一回退主写池。
   */
  const resolvePoolHandle = ({
    datasource,
    useReadReplica = false
  }: {
    datasource: DbDatasource;
    useReadReplica?: boolean;
  }): OceanBasePoolHandle => {
    const target =
      datasource === 'log' && topology.logWriteUrl !== undefined
        ? {
            key: 'log' as const,
            url: topology.logWriteUrl,
            datasource: 'log' as const,
            readReplica: false
          }
        : useReadReplica && topology.mainReadUrl !== undefined
          ? {
              key: 'mainRead' as const,
              url: topology.mainReadUrl,
              datasource: 'main' as const,
              readReplica: true
            }
          : {
              key: 'main' as const,
              url: topology.mainWriteUrl,
              datasource: 'main' as const,
              readReplica: false
            };

    let handle = pools.get(target.key);
    if (handle === undefined) {
      handle = createOceanBasePoolHandle({
        url: target.url,
        poolOptions,
        queryTimeoutMs: safeQueryTimeoutMs,
        trxTimeoutMs: safeTrxTimeoutMs,
        datasource: target.datasource,
        readReplica: target.readReplica,
        assertOpen
      });
      pools.set(target.key, handle);
    }
    return handle;
  };

  return {
    oceanBaseExecutorResolver: ({ datasource, nativeTx, useReadReplica }) => {
      assertOpen();
      return nativeTx !== undefined
        ? (nativeTx as Kysely<any>)
        : resolvePoolHandle({ datasource, useReadReplica }).db;
    },

    transactionRunner: async ({ datasource, timeoutMs, execute }) => {
      assertOpen();
      return resolvePoolHandle({ datasource, useReadReplica: false }).runTransaction({
        timeoutMs,
        execute
      });
    },

    closeHandler: async () => {
      // 关闭开始即同步拒绝新执行器分配与延迟建池，避免并发关闭或残留回调重建连接池。
      closed = true;
      if (closePromise !== undefined) {
        return closePromise;
      }

      const createdPools = [...pools.values()];
      pools.clear();

      closePromise = (async () => {
        const results = await Promise.allSettled(createdPools.map((handle) => handle.destroy()));
        const firstRejected = results.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        );
        if (firstRejected !== undefined) {
          throw firstRejected.reason;
        }
      })();

      return closePromise;
    }
  };
};
