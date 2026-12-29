import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type {
  CompiledQuery,
  DatabaseConnection,
  Driver,
  Kysely,
  LogConfig,
  QueryResult
} from 'kysely';
import { Mongoose, type ConnectOptions, type Model } from 'mongoose';
import z from 'zod';
import { DbConfigurationError } from '../db/errors';
import type { MongoCollectionDefinition, MongoCollectionIndexDef } from '../db/mongo/collection';
import type { LiveMongoIndexSpec, MongoIndexSyncReport } from '../db/mongo/indexSync';
import {
  createMongoRuntimeDeps,
  DAL_MANAGED_MONGO_MODEL_SYMBOL,
  getSharedMongoConnection,
  getSharedMongoLogConnection
} from '../db/mongo/runtime';
import { readMongoServerTime } from '../db/mongo/session';
import {
  closeDbRuntime,
  configureDbRuntime,
  getConfiguredDbRuntime,
  getDbRuntime,
  type DbFallbackMongoConfig,
  type DbRuntime
} from '../db/runtime';
import { createManagedDbSession, runInTransaction, unwrapNativeDbSession } from '../db/transaction';
import type {
  DbDatasource,
  DbDialect,
  DbLogMode,
  DbSession,
  DbTransactionRunner,
  DialectAwareRepoToken
} from '../db/types';
import {
  parseOceanBaseCreateTableNames,
  stripOceanBaseSqlCommentsAndStrings
} from './oceanbaseSql';

// 延迟加载 `kysely` 供同步桩构造器按需使用，避免纯 Mongo 测试导入 `@fastgpt/dal/testing` 时静态加载 MySQL/Kysely 模块图。
const requireFromDalTesting = createRequire(import.meta.url);
const loadKyselySync = (): typeof import('kysely') =>
  requireFromDalTesting('kysely') as typeof import('kysely');

export type MongoTestHarnessConnectOptions = {
  readPreference?: ConnectOptions['readPreference'];
  readConcern?: { level: 'local' | 'majority' };
  monitorCommands?: boolean;
};

export type MongoTestHarness = {
  client: Mongoose;
  logClient?: Mongoose;
  getModel: <TDoc>(collection: MongoCollectionDefinition<TDoc>) => Model<TDoc>;
  /** 绕过 Mongoose Schema 校验直接写入原始文档，用于契约测试验证历史空值与脏数据兜底。 */
  insertRawRow: (params: {
    collection: string;
    doc: Record<string, unknown>;
    datasource?: DbDatasource;
  }) => Promise<void>;
  clearAll: () => Promise<void>;
  close: () => Promise<void>;
};

export type OceanBaseTestHarness = {
  db: Kysely<any>;
  logDb: Kysely<any>;
  /** 使用无表级 DDL 锁的 `DELETE FROM` 清理目标表，避免 OceanBase 元数据锁争用。 */
  clearAll: () => Promise<void>;
  insertRawRow: (params: {
    table: string;
    row: Record<string, unknown>;
    datasource?: DbDatasource;
  }) => Promise<void>;
  close: () => Promise<void>;
};

const getWorkerToken = (): string => {
  const raw = process.env.VITEST_POOL_ID ?? process.env.VITEST_WORKER_ID ?? '0';
  const cleaned = raw.replace(/[^a-zA-Z0-9]/g, '');
  return cleaned.length > 0 ? cleaned : '0';
};

/** 生成按 Vitest Worker 隔离的随机数据库名，防止并发测试互清或锁冲突。 */
export const buildWorkerIsolatedDatabaseName = (prefix: string): string => {
  const safePrefix = prefix.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
  return `${safePrefix}_w${getWorkerToken()}_${suffix}`;
};

const withDatabaseNameInUrl = (rawUri: string, dbName: string): string => {
  const parsed = new URL(rawUri);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
};

const isMongoNamespaceExistsError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (('code' in error && (error as { code?: unknown }).code === 48) ||
    ('codeName' in error && (error as { codeName?: unknown }).codeName === 'NamespaceExists'));

const startMongoMemoryReplSetWithRetry = async (maxAttempts = 3) => {
  const { MongoMemoryReplSet } = await import('mongodb-memory-server');
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : String(error);
      if (!/already in use/i.test(msg) || attempt === maxAttempts) {
        throw error;
      }
    }
  }

  throw lastError;
};

const closeOwnedDbRuntime = async (ownedRuntime: DbRuntime): Promise<void> => {
  if (getConfiguredDbRuntime() === ownedRuntime) {
    await closeDbRuntime();
    return;
  }
  await ownedRuntime.close();
};

const createMongoBackedTestHarness = async ({
  collections,
  logCollections = [],
  logMode = 'shared',
  uri,
  connectOptions,
  registerRuntime
}: {
  collections: readonly MongoCollectionDefinition<any>[];
  logCollections?: readonly MongoCollectionDefinition<any>[];
  logMode?: DbLogMode;
  uri?: string;
  connectOptions?: MongoTestHarnessConnectOptions;
  registerRuntime: (params: {
    baseUri: string;
    hasSeparateLog: boolean;
    mongoDeps: ReturnType<typeof createMongoRuntimeDeps>;
  }) => { primaryRuntime: DbRuntime; mongoRuntime: DbRuntime };
}): Promise<MongoTestHarness> => {
  await closeDbRuntime();

  const externalUri = uri ?? process.env.FASTGPT_TEST_MONGODB_URI;
  const hasExternalUri = externalUri !== undefined && externalUri.trim().length > 0;
  let replSet: { stop: () => Promise<boolean> } | undefined;
  let mainClient: Mongoose | undefined;
  let logClient: Mongoose | undefined;
  let ownedPrimaryRuntime: DbRuntime | undefined;

  const cleanupResources = async (): Promise<void> => {
    if (hasExternalUri) {
      if (mainClient?.connection.readyState === 1) {
        await mainClient.connection.dropDatabase().catch(() => undefined);
      }
      if (logClient?.connection.readyState === 1) {
        await logClient.connection.dropDatabase().catch(() => undefined);
      }
    }
    await mainClient?.disconnect().catch(() => undefined);
    await logClient?.disconnect().catch(() => undefined);
    if (replSet !== undefined) {
      await replSet.stop().catch(() => undefined);
    }
  };

  try {
    const baseUri = await (async () => {
      if (hasExternalUri) {
        return externalUri.trim();
      }
      const started = await startMongoMemoryReplSetWithRetry();
      replSet = started;
      return started.getUri();
    })();

    const mainDbName = buildWorkerIsolatedDatabaseName('fg_dal_main');
    const logDbName =
      logMode === 'separate' ? buildWorkerIsolatedDatabaseName('fg_dal_log') : undefined;

    mainClient = new Mongoose();
    mainClient.set('strictQuery', 'throw');
    mainClient.set('autoIndex', false);
    await mainClient.connect(baseUri, {
      monitorCommands: true,
      ...connectOptions,
      dbName: mainDbName
    });

    if (logDbName !== undefined) {
      logClient = new Mongoose();
      logClient.set('strictQuery', 'throw');
      logClient.set('autoIndex', false);
      await logClient.connect(baseUri, {
        monitorCommands: true,
        ...connectOptions,
        dbName: logDbName
      });
    }

    const activeMainClient = mainClient;
    const activeLogClient = logClient;
    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => activeMainClient,
      getLogClient: () => activeLogClient
    });

    const { primaryRuntime, mongoRuntime } = registerRuntime({
      baseUri,
      hasSeparateLog: logDbName !== undefined,
      mongoDeps
    });
    ownedPrimaryRuntime = primaryRuntime;

    const activeCollections = [...collections, ...logCollections];
    const boundModels = activeCollections.map((col) =>
      mongoRuntime.bindMongoModel<any, Model<any>>(col)
    );
    for (const model of boundModels) {
      try {
        await model.createCollection();
      } catch (error) {
        if (!isMongoNamespaceExistsError(error)) {
          throw error;
        }
      }
      await model.createIndexes();
    }

    let closePromise: Promise<void> | undefined;

    return {
      client: activeMainClient,
      logClient: activeLogClient,
      getModel: <TDoc>(collection: MongoCollectionDefinition<TDoc>) =>
        mongoRuntime.bindMongoModel<TDoc, Model<TDoc>>(collection),
      insertRawRow: async ({ collection, doc, datasource = 'main' }) => {
        const targetClient =
          datasource === 'log' && activeLogClient !== undefined
            ? activeLogClient
            : activeMainClient;
        const db = targetClient.connection.db;
        if (db === undefined) {
          throw new DbConfigurationError('Mongo test harness connection is not ready');
        }
        await db.collection(collection).insertOne(doc);
      },
      clearAll: async () => {
        for (const model of boundModels) {
          await model.deleteMany({});
        }
      },
      close: () => {
        if (closePromise !== undefined) {
          return closePromise;
        }
        closePromise = (async () => {
          try {
            await closeOwnedDbRuntime(primaryRuntime);
          } finally {
            await cleanupResources();
          }
        })();
        return closePromise;
      }
    };
  } catch (error) {
    if (ownedPrimaryRuntime !== undefined) {
      await closeOwnedDbRuntime(ownedPrimaryRuntime).catch(() => undefined);
    }
    await cleanupResources();
    throw error;
  }
};

/**
 * 为 `@fastgpt/dal` 独立契约测试创建零业务依赖的 MongoDB 副本集沙盒，并注册 `DbRuntime`。
 */
export const createMongoTestHarness = async ({
  collections,
  logCollections = [],
  logMode = 'shared',
  uri,
  connectOptions
}: {
  collections: readonly MongoCollectionDefinition<any>[];
  logCollections?: readonly MongoCollectionDefinition<any>[];
  logMode?: DbLogMode;
  uri?: string;
  connectOptions?: MongoTestHarnessConnectOptions;
}): Promise<MongoTestHarness> =>
  createMongoBackedTestHarness({
    collections,
    logCollections,
    logMode,
    uri,
    connectOptions,
    registerRuntime: ({ baseUri, hasSeparateLog, mongoDeps }) => {
      const primaryRuntime = configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: baseUri,
        ...(hasSeparateLog ? { logWriteUrl: baseUri } : {}),
        ...mongoDeps
      });
      return { primaryRuntime, mongoRuntime: primaryRuntime };
    }
  });

const DEFAULT_HYBRID_OCEANBASE_MAIN_WRITE_URL = 'mysql://root@127.0.0.1:2881/fastgpt_hybrid_test';

/**
 * 为 OceanBase 混合迁移模式（主 `oceanbase` + 伴生 `fallbackMongo`）创建隔离测试沙盒。
 *
 * 与 `createMongoTestHarness` 共享按 Worker 隔离的 MongoDB 副本集初始化与销毁链路，
 * 直接注册主 `oceanbase` + 伴生 `fallbackMongo` 的混合 `DbRuntime` 并绑定自身运行时实例；
 * `close()` 仅释放本沙盒拥有的运行时注册与连接，不干扰后续新建的沙盒，且在外置 URI 模式下删除隔离库。
 */
export const createHybridOceanBaseMongoTestHarness = async ({
  collections,
  logCollections = [],
  logMode = 'shared',
  uri,
  oceanBaseMainWriteUrl = DEFAULT_HYBRID_OCEANBASE_MAIN_WRITE_URL,
  oceanBaseTransactionRunner
}: {
  collections: readonly MongoCollectionDefinition<any>[];
  logCollections?: readonly MongoCollectionDefinition<any>[];
  logMode?: DbLogMode;
  uri?: string;
  oceanBaseMainWriteUrl?: string;
  /** 可选 OceanBase 主方言事务执行器（用于在混合模式测试中注入伪 OceanBase `DbSession`，验证 Mongo-only 仓储在会话边界拒绝跨方言事务）。 */
  oceanBaseTransactionRunner?: DbTransactionRunner;
}): Promise<MongoTestHarness> =>
  createMongoBackedTestHarness({
    collections,
    logCollections,
    logMode,
    uri,
    registerRuntime: ({ baseUri, hasSeparateLog, mongoDeps }) => {
      const primaryRuntime = configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: oceanBaseMainWriteUrl,
        ...(oceanBaseTransactionRunner !== undefined
          ? { transactionRunner: oceanBaseTransactionRunner }
          : {}),
        fallbackMongo: {
          mainWriteUrl: baseUri,
          ...(hasSeparateLog ? { logWriteUrl: baseUri } : {}),
          ...mongoDeps
        }
      });
      return {
        primaryRuntime,
        mongoRuntime: getDbRuntime('mongo')
      };
    }
  });

/**
 * 为真实 OceanBase（4.3+ / SeekDB）实例创建按 Worker 隔离的独立测试库并注册 `DbRuntime`。
 */
export const createOceanBaseTestHarness = async ({
  uri,
  tables,
  ddls = [],
  logMode = 'shared',
  fallbackMongo
}: {
  uri: string;
  tables: readonly string[];
  ddls?: readonly string[];
  logMode?: DbLogMode;
  /** 可选挂载伴生 Mongo Runtime，用于在真实 OceanBase 隔离库上验证混合迁移模式。 */
  fallbackMongo?: DbFallbackMongoConfig;
}): Promise<OceanBaseTestHarness> => {
  await closeDbRuntime();

  const [{ createPool }, { createOceanBaseRuntimeDeps }, { sql }] = await Promise.all([
    import('mysql2'),
    import('../db/oceanbase/runtime'),
    import('kysely')
  ]);
  const mainDbName = buildWorkerIsolatedDatabaseName('fg_ob_main');
  const logDbName =
    logMode === 'separate' ? buildWorkerIsolatedDatabaseName('fg_ob_log') : undefined;
  const adminPool = createPool({ uri, connectionLimit: 2 }).promise();
  let ownedPrimaryRuntime: DbRuntime | undefined;

  try {
    await adminPool.query(
      `CREATE DATABASE IF NOT EXISTS \`${mainDbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
    );
    if (logDbName !== undefined) {
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${logDbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );
    }

    const mainWriteUrl = withDatabaseNameInUrl(uri, mainDbName);
    const logWriteUrl = logDbName !== undefined ? withDatabaseNameInUrl(uri, logDbName) : undefined;
    const deps = createOceanBaseRuntimeDeps({ mainWriteUrl, logWriteUrl });

    const primaryRuntime = configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl,
      ...(logWriteUrl !== undefined ? { logWriteUrl } : {}),
      ...(fallbackMongo !== undefined ? { fallbackMongo } : {}),
      ...deps
    });
    ownedPrimaryRuntime = primaryRuntime;

    const mainDb = deps.oceanBaseExecutorResolver({ datasource: 'main' });
    const logDb = deps.oceanBaseExecutorResolver({ datasource: 'log' });

    for (const ddl of ddls) {
      await sql.raw(ddl).execute(mainDb);
    }

    const clearTables = async (targetDb: Kysely<any>) => {
      for (const table of tables) {
        await sql
          .raw(`DELETE FROM \`${table}\``)
          .execute(targetDb)
          .catch(() => undefined);
      }
    };

    let closePromise: Promise<void> | undefined;

    return {
      db: mainDb,
      logDb,
      clearAll: async () => {
        await clearTables(mainDb);
        if (logDb !== mainDb) {
          await clearTables(logDb);
        }
      },
      insertRawRow: async ({ table, row, datasource = 'main' }) => {
        const target = datasource === 'log' ? logDb : mainDb;
        await target.insertInto(table).values(row).execute();
      },
      close: () => {
        if (closePromise !== undefined) {
          return closePromise;
        }
        closePromise = (async () => {
          try {
            await closeOwnedDbRuntime(primaryRuntime);
          } finally {
            await adminPool
              .query(`DROP DATABASE IF EXISTS \`${mainDbName}\``)
              .catch(() => undefined);
            if (logDbName !== undefined) {
              await adminPool
                .query(`DROP DATABASE IF EXISTS \`${logDbName}\``)
                .catch(() => undefined);
            }
            await adminPool.end().catch(() => undefined);
          }
        })();
        return closePromise;
      }
    };
  } catch (error) {
    if (ownedPrimaryRuntime !== undefined) {
      await closeOwnedDbRuntime(ownedPrimaryRuntime).catch(() => undefined);
    }
    await adminPool.query(`DROP DATABASE IF EXISTS \`${mainDbName}\``).catch(() => undefined);
    if (logDbName !== undefined) {
      await adminPool.query(`DROP DATABASE IF EXISTS \`${logDbName}\``).catch(() => undefined);
    }
    await adminPool.end().catch(() => undefined);
    throw error;
  }
};

export type OceanBaseQueryInterceptor = <R>(params: {
  query: CompiledQuery<R>;
  execute: () => Promise<QueryResult<R>>;
}) => Promise<QueryResult<R>>;

/**
 * 为指定的 `Kysely` 执行器临时挂载类型安全的 `executeQuery<R>` 拦截器，
 * 完整保留泛型 `<R>` 与 `options` 透传，并在回调返回还原描述符。
 */
const patchOceanBaseExecutor = (
  executor: ReturnType<Kysely<any>['getExecutor']>,
  interceptor: OceanBaseQueryInterceptor
): (() => void) => {
  const ownDescriptor = Object.getOwnPropertyDescriptor(executor, 'executeQuery');
  const originalExecuteQuery = executor.executeQuery.bind(executor);
  const patched: typeof executor.executeQuery = <R>(
    compiledQuery: CompiledQuery<R>,
    options?: Parameters<typeof executor.executeQuery>[1]
  ): Promise<QueryResult<R>> =>
    interceptor({
      query: compiledQuery,
      execute: () => originalExecuteQuery(compiledQuery, options)
    });

  executor.executeQuery = patched;
  return () => {
    if (ownDescriptor !== undefined) {
      Object.defineProperty(executor, 'executeQuery', ownDescriptor);
    } else {
      Reflect.deleteProperty(executor, 'executeQuery');
    }
  };
};

/**
 * 拦截当前 `DbRuntime` 解析出的 OceanBase 查询执行器（覆盖隐式/显式事务连接与普通连接），
 * 保留 `executeQuery<R>` 泛型与 `options` 透传，并在 `finally` 中恢复所有已修改执行器及 resolver。
 */
export const withOceanBaseQueryInterceptor = async <TResult>({
  runtime = getDbRuntime('oceanbase'),
  txOnly = false,
  onQuery,
  run
}: {
  runtime?: DbRuntime;
  txOnly?: boolean;
  onQuery: OceanBaseQueryInterceptor;
  run: () => Promise<TResult>;
}): Promise<TResult> => {
  const originalGetResolver = runtime.getOceanBaseExecutorResolver;
  const boundGetResolver = originalGetResolver.bind(runtime);
  const restorers: Array<() => void> = [];
  const wrappedExecutors = new WeakSet<object>();

  runtime.getOceanBaseExecutorResolver = () => {
    const realResolver = boundGetResolver();
    return (args) => {
      const db = realResolver(args) as Kysely<any>;
      if (!txOnly || args.nativeTx !== undefined) {
        const executor = db.getExecutor();
        if (!wrappedExecutors.has(executor)) {
          wrappedExecutors.add(executor);
          restorers.push(patchOceanBaseExecutor(executor, onQuery));
        }
      }
      return db;
    };
  };

  try {
    return await run();
  } finally {
    runtime.getOceanBaseExecutorResolver = originalGetResolver;
    for (let index = restorers.length - 1; index >= 0; index -= 1) {
      restorers[index]?.();
    }
  }
};

/**
 * 轻量内存级 OceanBase Kysely 桩执行器（供无 Docker 本地 L0 单测验证编译 SQL、参数绑定与迁移流程）。
 */
export const createMockOceanBaseKysely = (
  handler: (query: CompiledQuery) => Promise<QueryResult<any>> | QueryResult<any>,
  options?: { log?: LogConfig }
): { db: Kysely<any>; queries: CompiledQuery[] } => {
  const queries: CompiledQuery[] = [];

  const connection: DatabaseConnection = {
    executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiledQuery);
      return (await handler(compiledQuery)) as QueryResult<R>;
    },
    streamQuery: async function* () {
      return;
    }
  };

  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined
  };

  const { Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler } = loadKyselySync();
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (innerDb) => new MysqlIntrospector(innerDb),
      createQueryCompiler: () => new MysqlQueryCompiler()
    },
    ...(options?.log !== undefined ? { log: options.log } : {})
  });

  return { db, queries };
};

export type ContractBackendContext = {
  dialect: DbDialect;
  insertRawRow: (params: {
    table: string;
    row: Record<string, unknown>;
    datasource?: DbDatasource;
  }) => Promise<void>;
  clearAll: () => Promise<void>;
};

export type ContractBackendEntry = {
  name: string;
  dialect: DbDialect;
  setup: () => Promise<ContractBackendContext>;
  teardown: () => Promise<void>;
};

export type ContractBackendsOceanBaseConfig =
  | {
      oceanBaseTables?: undefined;
      oceanBaseDdls?: undefined;
    }
  | {
      oceanBaseTables: readonly string[];
      oceanBaseDdls: readonly string[];
    };

export type CreateContractBackendsOptions = {
  mongoCollections: readonly MongoCollectionDefinition<any>[];
  env?: Record<string, string | undefined>;
} & ContractBackendsOceanBaseConfig;

/**
 * 构建 MongoDB + 可选真实 OceanBase/SeekDB 契约测试后端列表。
 *
 * - Phase 1A 仅验证 MongoDB 仓储时同时省略 `oceanBaseTables` 与 `oceanBaseDdls`，仅返回 `mongo` 后端，
 *   避免 CI 启用 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 时误阻断；
 * - 启用 OceanBase 契约后端时（如 Pilot 0 `AppRegistration` 及 Phase 1B 双引擎仓储），
 *   `oceanBaseTables` 与 `oceanBaseDdls` 必须作为同一份后端配置齐全且均非空（否则在注册后端前立即抛错），
 *   且设置 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 却缺少 `FASTGPT_TEST_OCEANBASE_URI` 时立即抛错防静默跳过。
 */
export const createContractBackends = ({
  mongoCollections,
  oceanBaseTables,
  oceanBaseDdls,
  env = process.env
}: CreateContractBackendsOptions): ContractBackendEntry[] => {
  const backends: ContractBackendEntry[] = [];

  let mongoHarness: MongoTestHarness | undefined;
  backends.push({
    name: 'mongo',
    dialect: 'mongo',
    setup: async () => {
      mongoHarness = await createMongoTestHarness({ collections: mongoCollections });
      const active = mongoHarness;
      return {
        dialect: 'mongo',
        insertRawRow: ({ table, row, datasource }) =>
          active.insertRawRow({ collection: table, doc: row, datasource }),
        clearAll: () => active.clearAll()
      };
    },
    teardown: async () => {
      await mongoHarness?.close();
      mongoHarness = undefined;
    }
  });

  if (oceanBaseTables === undefined && oceanBaseDdls === undefined) {
    return backends;
  }

  const hasValidOceanBaseTables =
    oceanBaseTables !== undefined &&
    oceanBaseTables.length > 0 &&
    oceanBaseTables.every((table) => table.trim().length > 0);
  const hasValidOceanBaseDdls =
    oceanBaseDdls !== undefined &&
    oceanBaseDdls.length > 0 &&
    oceanBaseDdls.every((ddl) => ddl.trim().length > 0);

  if (
    !hasValidOceanBaseTables ||
    !hasValidOceanBaseDdls ||
    oceanBaseTables === undefined ||
    oceanBaseDdls === undefined
  ) {
    const missingFields = [
      ...(!hasValidOceanBaseTables ? ['non-empty oceanBaseTables'] : []),
      ...(!hasValidOceanBaseDdls ? ['non-empty oceanBaseDdls'] : [])
    ];
    throw new DbConfigurationError(
      `createContractBackends requires ${missingFields.join(' and ')} when OceanBase backend is enabled`
    );
  }

  const obUri = env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
  const requireOb = env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';
  if (requireOb && obUri.length === 0) {
    throw new DbConfigurationError(
      'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
    );
  }

  if (obUri.length > 0) {
    let obHarness: OceanBaseTestHarness | undefined;
    backends.push({
      name: 'oceanbase',
      dialect: 'oceanbase',
      setup: async () => {
        obHarness = await createOceanBaseTestHarness({
          uri: obUri,
          tables: oceanBaseTables,
          ddls: oceanBaseDdls
        });
        const active = obHarness;
        return {
          dialect: 'oceanbase',
          insertRawRow: ({ table, row, datasource }) =>
            active.insertRawRow({ table, row, datasource }),
          clearAll: () => active.clearAll()
        };
      },
      teardown: async () => {
        await obHarness?.close();
        obHarness = undefined;
      }
    });
  }

  return backends;
};

// ============================================================================
// 共享 MongoDB explain 计划提取辅助（供契约与索引测试统一复用）
// ============================================================================

export type MongoExplainStage = {
  stage: string;
  indexName?: string;
};

export const MongoExplainStatsSchema = z.object({
  queryPlanner: z.object({
    winningPlan: z.looseObject({
      queryPlan: z.unknown().optional()
    })
  }),
  executionStats: z.object({
    nReturned: z.number(),
    totalKeysExamined: z.number(),
    totalDocsExamined: z.number()
  })
});
export type MongoExplainStats = z.infer<typeof MongoExplainStatsSchema>;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const MONGO_EXPLAIN_PLAN_CHILD_KEYS = [
  'queryPlan',
  'inputStage',
  'inputStages',
  'outerStage',
  'innerStage',
  'thenStage',
  'elseStage',
  'shards',
  'winningPlan'
] as const;

/**
 * 递归提取 MongoDB explain 计划树中的 stage 节点（含可选 `indexName`）。
 * 同时兼容经典计划、MongoDB 7/8 SBE `queryPlan`、分片 `shards` 与 MongoDB 8 `EXPRESS_IXSCAN`。
 */
export const collectMongoExplainStages = (node: unknown): MongoExplainStage[] => {
  if (Array.isArray(node)) {
    return node.flatMap(collectMongoExplainStages);
  }
  if (!isPlainRecord(node)) {
    return [];
  }

  const stages: MongoExplainStage[] = [];
  if (typeof node.stage === 'string') {
    stages.push(
      typeof node.indexName === 'string'
        ? { stage: node.stage, indexName: node.indexName }
        : { stage: node.stage }
    );
  }
  for (const key of MONGO_EXPLAIN_PLAN_CHILD_KEYS) {
    if (key in node) {
      stages.push(...collectMongoExplainStages(node[key]));
    }
  }
  return stages;
};

/**
 * 从 `explain('executionStats')` 获胜逻辑计划提取全部 stage 节点
 *（兼容经典 `winningPlan`、MongoDB 7/8 SBE `winningPlan.queryPlan` 与 MongoDB 8 `EXPRESS_IXSCAN`）。
 */
export const collectMongoWinningPlanStages = (explain: MongoExplainStats): MongoExplainStage[] =>
  collectMongoExplainStages(
    explain.queryPlanner.winningPlan.queryPlan ?? explain.queryPlanner.winningPlan
  );

/** 兼容 MongoDB 6/7 `IXSCAN` 与 MongoDB 8.0 唯一索引单行快速路径 `EXPRESS_IXSCAN`。 */
export const isMongoIndexScanStage = (stage: MongoExplainStage, indexName: string): boolean =>
  (stage.stage === 'IXSCAN' || stage.stage === 'EXPRESS_IXSCAN') && stage.indexName === indexName;

export type InspectedMongoExplain = {
  explain: MongoExplainStats;
  stages: MongoExplainStage[];
  hasStage: (stageName: string) => boolean;
  usesIndex: (indexName: string) => boolean;
  hasCollscan: boolean;
  hasSort: boolean;
};

/**
 * 统一解析 MongoDB `find` 或 `aggregate` 的 `explain('executionStats')` 结果，
 * 消除各契约测试重复解包 `stages[0].$cursor`、校验 `MongoExplainStatsSchema` 与扫描阶段遍历逻辑。
 */
export const inspectMongoExplainResult = (rawExplain: unknown): InspectedMongoExplain => {
  const rawStages =
    isPlainRecord(rawExplain) && Array.isArray(rawExplain.stages) ? rawExplain.stages : undefined;
  const firstStage: unknown = rawStages?.[0];
  const cursorExplain: unknown =
    isPlainRecord(firstStage) && '$cursor' in firstStage ? firstStage.$cursor : rawExplain;
  const explain = MongoExplainStatsSchema.parse(cursorExplain);
  const stages = collectMongoWinningPlanStages(explain);
  // 聚合管道 stages[0].$cursor 之后的顶层 `$sort` 阶段不在 winningPlan 树内，必须一并检测。
  const hasPipelineSort =
    rawStages !== undefined &&
    rawStages.slice(1).some((stage) => isPlainRecord(stage) && '$sort' in stage);

  return {
    explain,
    stages,
    hasStage: (stageName) => stages.some((stage) => stage.stage === stageName),
    usesIndex: (indexName) => stages.some((stage) => isMongoIndexScanStage(stage, indexName)),
    hasCollscan: stages.some((stage) => stage.stage === 'COLLSCAN'),
    hasSort: stages.some((stage) => stage.stage === 'SORT') || hasPipelineSort
  };
};

export type CapturableMongoModelMethod =
  | 'find'
  | 'findOne'
  | 'countDocuments'
  | 'updateOne'
  | 'updateMany'
  | 'deleteOne'
  | 'deleteMany'
  | 'findOneAndUpdate';

type MongoExplainCollationOptions = Parameters<ReturnType<Model<unknown>['find']>['collation']>[0];

const isMongoCollationOptions = (value: unknown): value is MongoExplainCollationOptions =>
  isPlainRecord(value) && typeof value.locale === 'string';

/**
 * 拦截真实发出的 Mongoose 查询/更新命令，提取真实 `filter`（及可选 `sort`、`collation`）并执行 `explain('executionStats')`，
 * 防止手抄伪造 filter 导致索引测试失真。
 */
export const captureAndExplainMongoQuery = async <TDoc>({
  model,
  method,
  run
}: {
  model: Model<TDoc>;
  method: CapturableMongoModelMethod;
  run: () => Promise<unknown>;
}): Promise<{
  filter: Record<string, unknown>;
  projection?: Record<string, unknown>;
  sort?: Record<string, unknown>;
  limit?: number;
  collation?: MongoExplainCollationOptions;
  explain: InspectedMongoExplain;
}> => {
  let capturedFilter: Record<string, unknown> | undefined;
  let capturedProjection: Record<string, unknown> | undefined;
  let capturedSort: Record<string, unknown> | undefined;
  let capturedLimit: number | undefined;
  let capturedCollation: MongoExplainCollationOptions | undefined;
  let capturedHint: Record<string, unknown> | string | undefined;

  const original = model[method] as (...args: unknown[]) => unknown;
  const patched = function (this: unknown, ...args: unknown[]) {
    const isFirstCall = capturedFilter === undefined;
    if (isFirstCall) {
      capturedFilter = isPlainRecord(args[0]) ? { ...args[0] } : {};
      if ((method === 'find' || method === 'findOne') && isPlainRecord(args[1])) {
        capturedProjection = { ...args[1] };
      }
      const optionsArg = method === 'find' || method === 'findOne' ? args[2] : args[1];
      if (isPlainRecord(optionsArg) && isPlainRecord(optionsArg.sort)) {
        capturedSort = { ...optionsArg.sort };
      }
      if (
        isPlainRecord(optionsArg) &&
        typeof optionsArg.limit === 'number' &&
        Number.isInteger(optionsArg.limit) &&
        optionsArg.limit >= 0
      ) {
        capturedLimit = optionsArg.limit;
      }
      if (isPlainRecord(optionsArg) && isMongoCollationOptions(optionsArg.collation)) {
        capturedCollation = { ...optionsArg.collation };
      }
      if (
        isPlainRecord(optionsArg) &&
        (isPlainRecord(optionsArg.hint) || typeof optionsArg.hint === 'string')
      ) {
        capturedHint = isPlainRecord(optionsArg.hint) ? { ...optionsArg.hint } : optionsArg.hint;
      }
    }
    const result = original.apply(this, args);
    if ((method === 'find' || method === 'findOne') && isPlainRecord(result)) {
      if (typeof result.sort === 'function') {
        const originalSort = result.sort as (...sortArgs: unknown[]) => unknown;
        result.sort = function (this: unknown, ...sortArgs: unknown[]) {
          if (isFirstCall && capturedSort === undefined && isPlainRecord(sortArgs[0])) {
            capturedSort = { ...sortArgs[0] };
          }
          return originalSort.apply(this, sortArgs);
        };
      }
      if (typeof result.limit === 'function') {
        const originalLimit = result.limit as (...limitArgs: unknown[]) => unknown;
        result.limit = function (this: unknown, ...limitArgs: unknown[]) {
          if (
            isFirstCall &&
            capturedLimit === undefined &&
            typeof limitArgs[0] === 'number' &&
            Number.isInteger(limitArgs[0]) &&
            limitArgs[0] >= 0
          ) {
            capturedLimit = limitArgs[0];
          }
          return originalLimit.apply(this, limitArgs);
        };
      }
      if (typeof result.collation === 'function') {
        const originalCollation = result.collation as (...collationArgs: unknown[]) => unknown;
        result.collation = function (this: unknown, ...collationArgs: unknown[]) {
          if (
            isFirstCall &&
            capturedCollation === undefined &&
            isMongoCollationOptions(collationArgs[0])
          ) {
            capturedCollation = { ...collationArgs[0] };
          }
          return originalCollation.apply(this, collationArgs);
        };
      }
      if (typeof result.hint === 'function') {
        const originalHint = result.hint as (...hintArgs: unknown[]) => unknown;
        result.hint = function (this: unknown, ...hintArgs: unknown[]) {
          if (
            isFirstCall &&
            capturedHint === undefined &&
            (isPlainRecord(hintArgs[0]) || typeof hintArgs[0] === 'string')
          ) {
            capturedHint = isPlainRecord(hintArgs[0]) ? { ...hintArgs[0] } : hintArgs[0];
          }
          return originalHint.apply(this, hintArgs);
        };
      }
    }
    return result;
  };

  Object.defineProperty(model, method, {
    value: patched,
    configurable: true,
    writable: true
  });

  try {
    await run();
  } finally {
    Object.defineProperty(model, method, {
      value: original,
      configurable: true,
      writable: true
    });
  }

  if (capturedFilter === undefined) {
    throw new Error(`captureAndExplainMongoQuery: expected model.${method}() to be invoked`);
  }

  const explainOptions: Record<string, unknown> = {
    ...(capturedSort !== undefined ? { sort: capturedSort } : {}),
    ...(capturedLimit !== undefined ? { limit: capturedLimit } : {})
  };
  const explainQuery = model.find(capturedFilter, capturedProjection ?? { _id: 1 }, explainOptions);
  if (capturedCollation !== undefined) {
    explainQuery.collation(capturedCollation);
  }
  if (capturedHint !== undefined) {
    explainQuery.hint(capturedHint);
  }
  const rawExplain = await explainQuery.explain('executionStats');

  return {
    filter: capturedFilter,
    ...(capturedProjection !== undefined ? { projection: capturedProjection } : {}),
    ...(capturedSort !== undefined ? { sort: capturedSort } : {}),
    ...(capturedLimit !== undefined ? { limit: capturedLimit } : {}),
    ...(capturedCollation !== undefined ? { collation: capturedCollation } : {}),
    explain: inspectMongoExplainResult(rawExplain)
  };
};

const captureOrderedExecutorQueries = async <TDatabase>(
  targetDb: Kysely<TDatabase>,
  run: () => Promise<unknown>
): Promise<CompiledQuery[]> => {
  const executor = targetDb.getExecutor();
  const originalExecuteDescriptor = Object.getOwnPropertyDescriptor(executor, 'executeQuery');
  const originalStreamDescriptor = Object.getOwnPropertyDescriptor(executor, 'stream');
  const originalExecuteQuery = executor.executeQuery as (...args: unknown[]) => unknown;
  const originalStream = executor.stream as (...args: unknown[]) => unknown;
  const orderedCalls: Array<{ order: number; query: CompiledQuery }> = [];
  let nextOrder = 0;

  const restoreMethod = (
    name: 'executeQuery' | 'stream',
    descriptor: PropertyDescriptor | undefined
  ) => {
    if (descriptor !== undefined) {
      Object.defineProperty(executor, name, descriptor);
    } else {
      Reflect.deleteProperty(executor, name);
    }
  };

  Object.defineProperty(executor, 'executeQuery', {
    value: function (this: unknown, compiledQuery: CompiledQuery, ...rest: unknown[]) {
      if (compiledQuery !== undefined) {
        nextOrder += 1;
        orderedCalls.push({ order: nextOrder, query: compiledQuery });
      }
      return originalExecuteQuery.call(this, compiledQuery, ...rest);
    },
    configurable: true,
    writable: true
  });

  Object.defineProperty(executor, 'stream', {
    value: function (this: unknown, compiledQuery: CompiledQuery, ...rest: unknown[]) {
      if (compiledQuery !== undefined) {
        nextOrder += 1;
        orderedCalls.push({ order: nextOrder, query: compiledQuery });
      }
      return originalStream.call(this, compiledQuery, ...rest);
    },
    configurable: true,
    writable: true
  });

  try {
    await run();
  } finally {
    restoreMethod('stream', originalStreamDescriptor);
    restoreMethod('executeQuery', originalExecuteDescriptor);
  }

  orderedCalls.sort((a, b) => a.order - b.order);
  return orderedCalls.map((entry) => entry.query);
};

const runCapturedOceanBaseExplains = async ({
  db,
  explainDb = db,
  run,
  selectOnly = false,
  stripForUpdate = false
}: {
  db: Kysely<any>;
  explainDb?: Kysely<any>;
  run: () => Promise<unknown>;
  selectOnly?: boolean;
  stripForUpdate?: boolean;
}): Promise<{
  queries: CompiledQuery[];
  entries: Array<{ sql: string; plan: string }>;
}> => {
  const captured = await captureOrderedExecutorQueries(db, run);

  const { CompiledQuery: CompiledQueryClass } = loadKyselySync();
  const entries: Array<{ sql: string; plan: string }> = [];
  for (const query of captured) {
    if (selectOnly && !query.sql.trimStart().toLowerCase().startsWith('select')) continue;
    const explainSql = stripForUpdate
      ? query.sql.replace(/\s+for update(?:\s+skip locked)?\s*$/i, '')
      : query.sql;
    const explainResult = await explainDb.executeQuery<Record<string, unknown>>(
      CompiledQueryClass.raw(`EXPLAIN ${explainSql}`, [...query.parameters])
    );
    entries.push({ sql: query.sql, plan: JSON.stringify(explainResult.rows) });
  }

  return { queries: captured, entries };
};

export type OceanBaseExplainPlanEntry = {
  sql: string;
  plan: string;
};

export type OceanBaseAllowedFullScanIndex = {
  table: string;
  indexNames: readonly string[];
};

/**
 * 无筛选 `TABLE FULL SCAN` 窄例外允许的目标表（及可选托管二级索引白名单）。
 * 仅在 SQL 形态、执行计划算子与详情段均满足对应窄例外时生效。
 */
export type OceanBaseAllowedUnfilteredFullScan = {
  table: string;
  /** 可选 `fg_*` 二级索引白名单；省略时接受该目标表上任意托管 `fg_*` 二级索引。 */
  indexNames?: readonly string[];
};

/**
 * OceanBase CE 5.0.1.0 / SeekDB 结构性输出带索引后缀的 `TABLE FULL SCAN` 的两类窄例外。
 * 必须显式声明目标表（及可选 `fg_*` 索引）后才生效，其他任何全表扫描仍严格拒绝。
 */
export type OceanBaseAllowedUnfilteredFullScans = {
  /**
   * 例外 1：无 `WHERE`/`GROUP BY`/`JOIN` 的单表精确 `SELECT COUNT(*) [AS alias] FROM <table>`，
   * 允许覆盖二级索引下推聚合（`is_index_back=false, pushdown_aggregation([T_FUN_COUNT(*)])`，无 `SORT`）。
   */
  exactCount?: readonly OceanBaseAllowedUnfilteredFullScan[];
  /**
   * 例外 2：无 `WHERE` 的单表稳定逆序分页 `ORDER BY <col1> DESC [, <col2> DESC ...], _id DESC LIMIT n [OFFSET m]`，
   * 允许 `fg_*` 二级索引反向扫描（`table(index,Reverse)`，详情含 `limit(N)`，无 `SORT`）。
   */
  reversePagination?: readonly OceanBaseAllowedUnfilteredFullScan[];
};

/**
 * 无 `teamId`/`_id` 锚点的无索引子串 `REGEXP_LIKE` 管理检索窄例外（维护者拍板方案 A，见 `oceanbase.md` §5.1）。
 * 仅当单条平坦 `SELECT` 的 `WHERE` 实际含 `regexpFilters` 声明列的 `REGEXP_LIKE(<table>.<col>, ...)`，
 * 且完整语句的 `ON` / `WHERE` / `HAVING` 均不含 `team_id`/`_id` 绑定锚点或未确认复杂表达式（仅保留纯列间等值关联）时生效。
 */
export type OceanBaseAllowedRegexpSubstringFullScans = {
  /** 允许裸表全扫的无索引文本过滤基表与列名（如 `{ table: 't', column: 'name' }`）。 */
  regexpFilters: readonly { table: string; column: string }[];
  /** 允许关联表走 `fg_*` 覆盖二级索引扫描（要求 `is_index_back=false`）。 */
  coveringIndexes?: readonly { table: string; indexNames: readonly string[] }[];
  /** 允许无筛选联表逆序 `LIMIT` 驱动扫描（要求 `Reverse` 且 `LIMIT` 算子或扫描详情含 `limit(N)`；`indexName` 仅允许 `'PRIMARY'` 或 `fg_*`）。 */
  reverseLimits?: readonly { table: string; indexName: string }[];
  /** 允许优化器在无 `teamId` 检索中选择 `HASH JOIN` 的显式登记关联裸表（该全扫算子自身所属的最近 `JOIN` 算子须为 `HASH [(LEFT|RIGHT|FULL) OUTER] JOIN`）。 */
  hashJoinTables?: readonly string[];
};

export type OceanBaseExplainFullScanOptions = {
  /**
   * 兼容既有覆盖索引扫描白名单（`is_index_back=false`）；与 `allowedUnfilteredFullScans` 取并集，
   * 且旧覆盖索引分支优先匹配（同时声明不会收紧旧白名单）。
   */
  allowedCoveringIndexes?: readonly OceanBaseAllowedFullScanIndex[];
  /** 两类无筛选窄例外白名单；与 `allowedCoveringIndexes` 取并集。空配置等同未启用。 */
  allowedUnfilteredFullScans?: OceanBaseAllowedUnfilteredFullScans;
  /** 无 `teamId`/`_id` 锚点的无索引 `REGEXP_LIKE` 管理检索窄例外白名单（须逐条 SQL 独立显式声明）。 */
  allowedRegexpSubstringFullScans?: OceanBaseAllowedRegexpSubstringFullScans;
};

export type OceanBaseExplainQueriesOptions = OceanBaseExplainFullScanOptions & {
  includePrefixes?: readonly string[];
};

export type OceanBaseExplainCapture = {
  captureNonTx: (run: () => Promise<unknown>) => Promise<CompiledQuery[]>;
  captureRolledBackTx: (run: (tx: DbSession) => Promise<unknown>) => Promise<CompiledQuery[]>;
  explainQueries: (
    captured: readonly CompiledQuery[],
    options?: OceanBaseExplainQueriesOptions
  ) => Promise<OceanBaseExplainPlanEntry[]>;
};

class RollbackCaptureSentinel extends Error {}

export type OceanBasePlanScan = {
  table: string;
  index: string;
};

export type OceanBasePlanFullScanOperator = {
  opId: string;
  scanTarget: string;
  table?: string;
  indexName?: string;
  isReverse: boolean;
  isOwnedByHashJoin: boolean;
};

export type ParsedOceanBasePlan = {
  lines: readonly string[];
  scans: readonly OceanBasePlanScan[];
  fullScanOperators: readonly OceanBasePlanFullScanOperator[];
  limitOpIds: readonly string[];
  hasSortOperator: boolean;
  hasUnparseableFullScan: boolean;
};

/**
 * 同包 `explainCapturedOceanBaseQueries` 等工具返回 `JSON.stringify(explainResult.rows)` 形式的一行计划；
 * 若识别为行对象数组（含 `Query Plan` 字段或字符串行），归一化为换行文本供统一解析。
 * 无法识别时原样返回，由计划树未解析全扫守卫兜底拒绝。
 */
const normalizeOceanBaseExplainPlanText = (plan: string): string => {
  const trimmed = plan.trim();
  if (!trimmed.startsWith('[')) {
    return plan;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return plan;
    }
    const planLines: string[] = [];
    for (const row of parsed) {
      const line =
        typeof row === 'string'
          ? row
          : typeof row === 'object' && row !== null && 'Query Plan' in row
            ? row['Query Plan']
            : undefined;
      if (typeof line !== 'string') {
        return plan;
      }
      planLines.push(line);
    }
    return planLines.join('\n');
  } catch {
    return plan;
  }
};

/**
 * 一次性解析计划树算子行与详情文本来源，供全扫例外校验与规则断言共用同一份解析结果。
 * - 支持换行文本计划及同包捕获工具返回的 JSON 行数组计划；
 * - 仅严格锚定 `|id |operator|name|...|` 计划树行（忽略 `Outputs & filters:` 及之后的文本），
 *   并统一识别多空格/制表符分隔的 `TABLE FULL SCAN` 算子；
 * - 计划树段内出现无法归属到标准算子行的全扫标记时标记 `hasUnparseableFullScan`，由校验器 fail-closed 拒绝。
 */
const OPERATOR_TREE_PREFIX_RE = /^[ \t│├└─┌┐┘┴┬┼]*/;
const HASH_JOIN_OPERATOR_RE = /\bHASH[ \t]+(?:(?:LEFT|RIGHT|FULL)[ \t]+OUTER[ \t]+)?JOIN\b/i;
const NON_TRANSPARENT_JOIN_ANCESTOR_RE =
  /\b(?:JOIN|SUBPLAN[ \t]+FILTER|UNION|INTERSECT|EXCEPT|MINUS)\b/i;

export const parseOceanBaseExplainPlan = (plan: string): ParsedOceanBasePlan => {
  const lines = normalizeOceanBaseExplainPlanText(plan).split(/\r?\n/);
  const outputsIdx = lines.findIndex((line) =>
    /^[ \t]*Outputs[ \t]*&[ \t]*filters[ \t]*:/i.test(line)
  );
  const planTreeEnd = outputsIdx === -1 ? lines.length : outputsIdx;
  const fullScanOperators: OceanBasePlanFullScanOperator[] = [];
  const fullScanNodeIndices: number[] = [];
  const treeNodes: Array<{
    operator: string;
    indent: number;
    parentIndex: number | null;
    childCount: number;
  }> = [];
  const nodeStack: number[] = [];
  const scans: OceanBasePlanScan[] = [];
  const limitOpIds: string[] = [];
  let hasSortOperator = false;
  let hasUnparseableFullScan = false;

  for (let idx = 0; idx < planTreeEnd; idx += 1) {
    const line = lines[idx]!;
    if (!/^\|[ \t]*\d+[ \t]*\|/.test(line)) {
      if (/\bTABLE[ \t]+FULL[ \t]+SCAN\b/i.test(line)) {
        hasUnparseableFullScan = true;
      }
      continue;
    }
    const cols = line.split('|');
    const opId = (cols[1] ?? '').trim();
    const rawOperator = cols[2] ?? '';
    const prefix = rawOperator.match(OPERATOR_TREE_PREFIX_RE)?.[0] ?? '';
    const indent = prefix.replace(/\t/g, '  ').length;
    const operator = rawOperator.slice(prefix.length).trim();
    const name = (cols[3] ?? '').trim();

    while (nodeStack.length > 0 && treeNodes[nodeStack.at(-1)!]!.indent >= indent) {
      nodeStack.pop();
    }
    const parentIndex = nodeStack.at(-1) ?? null;
    const nodeIndex = treeNodes.length;
    treeNodes.push({ operator, indent, parentIndex, childCount: 0 });
    if (parentIndex !== null) {
      treeNodes[parentIndex]!.childCount += 1;
    }
    nodeStack.push(nodeIndex);

    if (/\bSORT\b/i.test(operator)) {
      hasSortOperator = true;
    }
    if (/\bLIMIT\b/i.test(operator)) {
      limitOpIds.push(opId);
    }
    if (/\bTABLE[ \t]+FULL[ \t]+SCAN\b/i.test(operator)) {
      // 兼容 `u`、`a(Reverse)`、`a(fg_idx)`、`t(fg_idx,Reverse)` 四种 SeekDB 写法，避免将 `Reverse` 误作索引名。
      const targetMatch = name.match(
        /^([A-Za-z0-9_]+)(?:\((?:(Reverse)|([A-Za-z0-9_]+)(?:,\s*(Reverse))?)\))?$/i
      );
      fullScanNodeIndices.push(nodeIndex);
      fullScanOperators.push({
        opId,
        scanTarget: name,
        table: targetMatch?.[1],
        indexName: targetMatch?.[3],
        isReverse: targetMatch?.[2] !== undefined || targetMatch?.[4] !== undefined,
        isOwnedByHashJoin: false
      });
      continue;
    }
    if (/\bTABLE[ \t]+FULL[ \t]+SCAN\b/i.test(line)) {
      hasUnparseableFullScan = true;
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

  // 沿树向上查找每个全扫算子所属的最近 JOIN / 多子边界算子；仅单子透明包装可穿透，
  // 遇到 NESTED-LOOP/MERGE JOIN、SUBPLAN FILTER、集合算子或无法定位归属时一律 fail-closed。
  const isNodeOwnedByHashJoin = (nodeIndex: number): boolean => {
    let currentIndex = treeNodes[nodeIndex]!.parentIndex;
    while (currentIndex !== null) {
      const node = treeNodes[currentIndex]!;
      if (HASH_JOIN_OPERATOR_RE.test(node.operator)) {
        return node.childCount === 2;
      }
      if (NON_TRANSPARENT_JOIN_ANCESTOR_RE.test(node.operator) || node.childCount !== 1) {
        return false;
      }
      currentIndex = node.parentIndex;
    }
    return false;
  };
  for (let i = 0; i < fullScanOperators.length; i += 1) {
    fullScanOperators[i]!.isOwnedByHashJoin = isNodeOwnedByHashJoin(fullScanNodeIndices[i]!);
  }

  return {
    lines,
    scans,
    fullScanOperators,
    limitOpIds,
    hasSortOperator,
    hasUnparseableFullScan
  };
};

type UnfilteredFullScanExceptionKind = keyof OceanBaseAllowedUnfilteredFullScans;

const SIMPLE_SQL_IDENTIFIER_SOURCE = '(?:`[A-Za-z0-9_]+`|[A-Za-z0-9_]+)';
const SIMPLE_SQL_COLUMN_REF_SOURCE = `(?:${SIMPLE_SQL_IDENTIFIER_SOURCE}\\.)?(?:\\*|${SIMPLE_SQL_IDENTIFIER_SOURCE})`;
const SIMPLE_SQL_PROJECTION_RE = new RegExp(
  `^(?:\\*|${SIMPLE_SQL_COLUMN_REF_SOURCE}(?:\\s+as\\s+${SIMPLE_SQL_IDENTIFIER_SOURCE})?(?:\\s*,\\s*${SIMPLE_SQL_COLUMN_REF_SOURCE}(?:\\s+as\\s+${SIMPLE_SQL_IDENTIFIER_SOURCE})?)*)$`,
  'i'
);
const UNFILTERED_EXACT_COUNT_SQL_RE =
  /^select\s+count\(\s*\*\s*\)(?:\s+as\s+(?:`([A-Za-z0-9_]+)`|([A-Za-z0-9_]+)))?\s+from\s+(?:`([A-Za-z0-9_]+)`|([A-Za-z0-9_]+))\s*;?$/i;
const UNFILTERED_REVERSE_PAGINATION_SQL_RE =
  /^select\s+(.+?)\s+from\s+(?:`([A-Za-z0-9_]+)`|([A-Za-z0-9_]+))\s+order\s+by\s+(.+?)\s+limit\s+(?:\?|\d+)(?:\s+offset\s+(?:\?|\d+))?\s*;?$/i;
const UNFILTERED_COUNT_PUSHDOWN_RE =
  /\bpushdown_aggregation\(\s*\[[^\]]*T_FUN_COUNT\(\s*\*\s*\)[^\]]*\]\s*\)/i;

const normalizeSqlForExceptionMatch = (sql: string): string => sql.trim().replace(/\s+/g, ' ');

const parseExactCountExceptionSql = (sql: string): { table: string } | null => {
  const match = normalizeSqlForExceptionMatch(sql).match(UNFILTERED_EXACT_COUNT_SQL_RE);
  if (match === null) {
    return null;
  }
  const table = match[3] ?? match[4];
  return table === undefined ? null : { table };
};

const parseDescOrderByColumn = (rawItem: string, table: string): string | null => {
  const match = rawItem.match(
    /^(?:(?:`([A-Za-z0-9_]+)`|([A-Za-z0-9_]+))\.)?(?:`([A-Za-z0-9_]+)`|([A-Za-z0-9_]+))\s+desc$/i
  );
  if (match === null) {
    return null;
  }
  const qualifier = match[1] ?? match[2];
  const column = match[3] ?? match[4];
  if (column === undefined) {
    return null;
  }
  if (qualifier !== undefined && qualifier !== table) {
    return null;
  }
  return column;
};

const parseReversePaginationExceptionSql = (
  sql: string
): { table: string; orderColumns: readonly string[] } | null => {
  const match = normalizeSqlForExceptionMatch(sql).match(UNFILTERED_REVERSE_PAGINATION_SQL_RE);
  if (match === null) {
    return null;
  }
  const projection = match[1]?.trim() ?? '';
  const table = match[2] ?? match[3];
  const orderByClause = match[4]?.trim() ?? '';
  if (table === undefined || !SIMPLE_SQL_PROJECTION_RE.test(projection)) {
    return null;
  }
  const orderColumns: string[] = [];
  for (const rawItem of orderByClause.split(',')) {
    const column = parseDescOrderByColumn(rawItem.trim(), table);
    if (column === null) {
      return null;
    }
    orderColumns.push(column);
  }
  // 稳定分页必须携带唯一副键 `_id DESC` 且所有排序列均为反向（与全升序 fg_* 索引倒扫一致）。
  if (orderColumns.length < 2 || orderColumns.at(-1) !== '_id') {
    return null;
  }
  return { table, orderColumns };
};

const normalizeUnfilteredFullScanTargets = (
  rawTargets: readonly OceanBaseAllowedUnfilteredFullScan[] | undefined,
  kind: UnfilteredFullScanExceptionKind
): readonly OceanBaseAllowedUnfilteredFullScan[] => {
  if (rawTargets === undefined || rawTargets.length === 0) {
    return [];
  }
  return rawTargets.map((target) => {
    const table = target.table.trim();
    if (table.length === 0) {
      throw new Error(
        `OceanBase EXPLAIN allowedUnfilteredFullScans.${kind} requires non-empty table name`
      );
    }
    if (target.indexNames === undefined) {
      return { table };
    }
    if (target.indexNames.length === 0) {
      throw new Error(
        `OceanBase EXPLAIN allowedUnfilteredFullScans.${kind} for "${table}" must declare at least one fg_* index`
      );
    }
    const indexNames = target.indexNames.map((rawIndexName) => {
      const indexName = rawIndexName.trim();
      if (indexName.length === 0) {
        throw new Error(
          `OceanBase EXPLAIN allowedUnfilteredFullScans.${kind} for "${table}" has an empty index name`
        );
      }
      if (!/^fg_/.test(indexName)) {
        throw new Error(
          `OceanBase EXPLAIN allowedUnfilteredFullScans.${kind} for "${table}" only allows managed fg_* secondary indexes, got "${indexName}"`
        );
      }
      return indexName;
    });
    return { table, indexNames };
  });
};

const matchesUnfilteredFullScanTarget = (
  target: OceanBaseAllowedUnfilteredFullScan,
  scan: Pick<OceanBasePlanFullScanOperator, 'table' | 'indexName'>
): boolean =>
  scan.table !== undefined &&
  scan.indexName !== undefined &&
  target.table === scan.table &&
  scan.indexName.startsWith('fg_') &&
  (target.indexNames === undefined || target.indexNames.includes(scan.indexName));

const extractTableFullScanDetail = (lines: readonly string[], opId: string): string | null => {
  const detailStartIdx = lines.findIndex((candidate) =>
    new RegExp(`^\\s*${opId}\\s*-\\s`).test(candidate)
  );
  if (detailStartIdx === -1) {
    return null;
  }
  const detailLines: string[] = [];
  for (let idx = detailStartIdx; idx < lines.length; idx += 1) {
    if (idx > detailStartIdx && /^\s*\d+\s*-\s/.test(lines[idx]!)) {
      break;
    }
    detailLines.push(lines[idx]!);
  }
  return detailLines.join('\n');
};

const SIMPLE_IDENT_RE = /^[A-Za-z0-9_]+$/;
const LIMIT_DETAIL_RE = /\blimit\(\s*[1-9]\d*\s*\)/i;
const FORBIDDEN_TOP_LEVEL_SQL_RE =
  /^(?:union|intersect|except|minus|with|into|for\s+(?:update|share)|lock\s+in\s+share\s+mode)\b/i;
const JOIN_START_SQL_RE =
  /^(?:(?:left|right|full)\s+(?:outer\s+)?join|inner\s+join|cross\s+join|natural\s+(?:(?:left|right)\s+(?:outer\s+)?)?join|straight_join|join)\b/i;
const SQL_NON_COLUMN_KEYWORDS = new Set([
  'NULL',
  'TRUE',
  'FALSE',
  'UNKNOWN',
  'DEFAULT',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'CURRENT_TIMESTAMP',
  'LOCALTIME',
  'LOCALTIMESTAMP',
  'CURRENT_USER',
  'SESSION_USER',
  'SYSTEM_USER',
  'USER',
  'BINARY',
  'CAST',
  'CONVERT',
  'UNHEX',
  'IN',
  'IS',
  'LIKE',
  'REGEXP',
  'RLIKE',
  'AND',
  'OR',
  'XOR',
  'NOT',
  'BETWEEN',
  'EXISTS',
  'SELECT',
  'FROM',
  'WHERE',
  'ON',
  'USING',
  'GROUP',
  'BY',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'AS',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'COLLATE',
  'ESCAPE',
  'DISTINCT',
  'ALL',
  'ANY',
  'SOME',
  'ASC',
  'DESC'
]);
const PREDICATE_LEFT_KEYWORDS = new Set(['ON', 'WHERE', 'HAVING', 'AND', 'OR', 'XOR', 'NOT']);
const PREDICATE_RIGHT_KEYWORDS = new Set([
  'AND',
  'OR',
  'XOR',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET'
]);

type SqlPredicateToken =
  | { kind: 'col'; parts: readonly string[]; quoted: boolean }
  | { kind: 'keyword'; upper: string }
  | { kind: 'literal' }
  | { kind: 'number' }
  | { kind: 'param' }
  | { kind: 'op'; value: string }
  | { kind: 'lparen' }
  | { kind: 'rparen' }
  | { kind: 'comma' }
  | { kind: 'symbol'; value: string };

type RegexpPredicateClauses = {
  onClauses: readonly string[];
  whereClause: string;
  havingClauses: readonly string[];
};

const assertSimpleSqlIdent = (raw: string, label: string): string => {
  const value = raw.trim();
  if (!SIMPLE_IDENT_RE.test(value)) {
    throw new Error(`OceanBase EXPLAIN ${label} must be a simple identifier, got "${raw}"`);
  }
  return value;
};

const isSqlIdentChar = (ch: string | undefined): boolean =>
  ch !== undefined && /[A-Za-z0-9_$]/.test(ch);

const isSqlCommentStart = (sql: string, idx: number): boolean => {
  const ch = sql[idx];
  return ch === '#' || (ch === '-' && sql[idx + 1] === '-') || (ch === '/' && sql[idx + 1] === '*');
};

/**
 * 跳过引号字面量或反引号标识符，返回闭合引号索引；未闭合时返回 `null`（fail-closed）。
 */
const findQuotedLiteralEnd = (sql: string, startIdx: number): number | null => {
  const quote = sql[startIdx]!;
  for (let idx = startIdx + 1; idx < sql.length; idx += 1) {
    if (sql[idx] === '\\' && quote !== '`') {
      idx += 1;
      continue;
    }
    if (sql[idx] === quote) {
      if (sql[idx + 1] === quote) {
        idx += 1;
        continue;
      }
      return idx;
    }
  }
  return null;
};

/**
 * 提取单条平坦 `SELECT` 完整顶层语句中的全部 `ON`、`WHERE`、`HAVING` 谓词子句。
 * 判定表：
 * - 必须以 `SELECT` 开头并扫至 EOF（不在 `GROUP BY`/`HAVING`/`ORDER BY`/`LIMIT` 处早停）；
 * - 顶层拒绝：`UNION`/`INTERSECT`/`EXCEPT`/`MINUS`、`WITH`/CTE、`INTO`、`FOR UPDATE`/`FOR SHARE`、`LOCK IN SHARE MODE`、
 *   注释（`--`/`#`/`/*`）、多语句 `;`、未闭合引号/括号、派生表或括号联表（`FROM (` / `JOIN (`）；
 * - 子句顺序严格受控：`SELECT -> FROM -> [JOIN [ON]]* -> WHERE(必选且唯一) -> [GROUP BY] -> [HAVING] -> [ORDER BY] -> [LIMIT [OFFSET]] -> [;]`；
 * - 明确不解析 `SELECT`/`GROUP BY`/`ORDER BY` 内的标量子查询、`WINDOW` 子句或外层 `NOT (... OR ...)` 布尔反演（计划树守卫仍独立拒绝任何未登记的额外 `TABLE FULL SCAN`）。
 */
const extractRegexpPredicateClauses = (sql: string): RegexpPredicateClauses | null => {
  const trimmed = sql.trimStart();
  if (!/^select\b/i.test(trimmed)) {
    return null;
  }

  const matchesTopLevelKeyword = (idx: number, keywordRe: RegExp): number => {
    if (isSqlIdentChar(trimmed[idx - 1])) {
      return 0;
    }
    const match = keywordRe.exec(trimmed.slice(idx));
    if (match === null || match.index !== 0) {
      return 0;
    }
    return isSqlIdentChar(trimmed[idx + match[0].length]) ? 0 : match[0].length;
  };

  type SqlClauseStage =
    | 'select'
    | 'from'
    | 'join'
    | 'on'
    | 'where'
    | 'group_by'
    | 'having'
    | 'order_by'
    | 'limit'
    | 'offset';

  let depth = 0;
  let stage: SqlClauseStage = 'select';
  let expectTableSource = false;
  let predicateStart: number | null = null;
  const onClauses: string[] = [];
  const whereClauses: string[] = [];
  const havingClauses: string[] = [];

  const flushPredicate = (endIdx: number): boolean => {
    if (predicateStart === null) {
      return true;
    }
    const text = trimmed.slice(predicateStart, endIdx).trim();
    if (text.length === 0) {
      return false;
    }
    if (stage === 'on') {
      onClauses.push(text);
    } else if (stage === 'where') {
      whereClauses.push(text);
    } else if (stage === 'having') {
      havingClauses.push(text);
    }
    predicateStart = null;
    return true;
  };

  for (let idx = 0; idx < trimmed.length; idx += 1) {
    const ch = trimmed[idx]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      if (depth === 0 && expectTableSource) {
        expectTableSource = false;
      }
      const endIdx = findQuotedLiteralEnd(trimmed, idx);
      if (endIdx === null) {
        return null;
      }
      idx = endIdx;
      continue;
    }
    if (isSqlCommentStart(trimmed, idx)) {
      return null;
    }
    if (ch === '(') {
      if (depth === 0 && expectTableSource) {
        // 拒绝派生表 `FROM (SELECT ...)` 与括号联表 `FROM (t JOIN s ON ...)`，防止隐藏顶层 ON/WHERE。
        return null;
      }
      depth += 1;
      continue;
    }
    if (ch === ')') {
      if (depth === 0) {
        return null;
      }
      depth -= 1;
      continue;
    }
    if (depth !== 0) {
      continue;
    }
    if (ch === ';') {
      if (!flushPredicate(idx) || trimmed.slice(idx + 1).trim().length > 0) {
        return null;
      }
      break;
    }
    if (ch === ',' && (stage === 'from' || stage === 'join' || stage === 'on')) {
      if (!flushPredicate(idx)) {
        return null;
      }
      stage = 'from';
      expectTableSource = true;
      continue;
    }
    if (!/\s/.test(ch) && expectTableSource) {
      expectTableSource = false;
    }
    if (matchesTopLevelKeyword(idx, FORBIDDEN_TOP_LEVEL_SQL_RE) > 0) {
      return null;
    }

    const fromLen = matchesTopLevelKeyword(idx, /^from\b/i);
    if (fromLen > 0) {
      if (stage !== 'select') {
        return null;
      }
      stage = 'from';
      expectTableSource = true;
      idx += fromLen - 1;
      continue;
    }

    const joinLen = matchesTopLevelKeyword(idx, JOIN_START_SQL_RE);
    if (joinLen > 0) {
      if (stage !== 'from' && stage !== 'join' && stage !== 'on') {
        return null;
      }
      if (!flushPredicate(idx)) {
        return null;
      }
      stage = 'join';
      expectTableSource = true;
      idx += joinLen - 1;
      continue;
    }

    const onLen = matchesTopLevelKeyword(idx, /^on\b/i);
    if (onLen > 0) {
      if (stage !== 'join') {
        return null;
      }
      stage = 'on';
      predicateStart = idx + onLen;
      idx += onLen - 1;
      continue;
    }

    const whereLen = matchesTopLevelKeyword(idx, /^where\b/i);
    if (whereLen > 0) {
      if (stage !== 'from' && stage !== 'join' && stage !== 'on') {
        return null;
      }
      if (!flushPredicate(idx)) {
        return null;
      }
      stage = 'where';
      predicateStart = idx + whereLen;
      idx += whereLen - 1;
      continue;
    }

    const groupByLen = matchesTopLevelKeyword(idx, /^group\s+by\b/i);
    if (groupByLen > 0) {
      if (stage !== 'where') {
        return null;
      }
      if (!flushPredicate(idx)) {
        return null;
      }
      stage = 'group_by';
      idx += groupByLen - 1;
      continue;
    }

    const havingLen = matchesTopLevelKeyword(idx, /^having\b/i);
    if (havingLen > 0) {
      if (stage !== 'where' && stage !== 'group_by') {
        return null;
      }
      if (!flushPredicate(idx)) {
        return null;
      }
      stage = 'having';
      predicateStart = idx + havingLen;
      idx += havingLen - 1;
      continue;
    }

    const orderByLen = matchesTopLevelKeyword(idx, /^order\s+by\b/i);
    if (orderByLen > 0) {
      if (stage !== 'where' && stage !== 'group_by' && stage !== 'having') {
        return null;
      }
      if (!flushPredicate(idx)) {
        return null;
      }
      stage = 'order_by';
      idx += orderByLen - 1;
      continue;
    }

    const limitLen = matchesTopLevelKeyword(idx, /^limit\b/i);
    if (limitLen > 0) {
      if (stage !== 'where' && stage !== 'group_by' && stage !== 'having' && stage !== 'order_by') {
        return null;
      }
      if (!flushPredicate(idx)) {
        return null;
      }
      stage = 'limit';
      idx += limitLen - 1;
      continue;
    }

    const offsetLen = matchesTopLevelKeyword(idx, /^offset\b/i);
    if (offsetLen > 0) {
      if (stage !== 'limit') {
        return null;
      }
      stage = 'offset';
      idx += offsetLen - 1;
    }
  }

  if (depth !== 0 || !flushPredicate(trimmed.length) || whereClauses.length !== 1) {
    return null;
  }
  return {
    onClauses,
    whereClause: whereClauses[0]!,
    havingClauses
  };
};

/**
 * 将 `ON`/`WHERE`/`HAVING` 谓词文本切分为 Token 序列（含括号内嵌套表达式）。
 * 引号字面量、字符集前缀串、十六进制/位字面量统一归为 `literal`；未闭合引号、注释或未引用的独立 `SELECT` 关键字（子查询）返回 `null`。
 */
const tokenizeSqlPredicate = (clause: string): SqlPredicateToken[] | null => {
  const tokens: SqlPredicateToken[] = [];
  const readIdentSegment = (
    startIdx: number
  ): { value: string; quoted: boolean; nextIdx: number } | null => {
    const ch = clause[startIdx];
    if (ch === '`') {
      const endIdx = findQuotedLiteralEnd(clause, startIdx);
      if (endIdx === null) {
        return null;
      }
      const value = clause.slice(startIdx + 1, endIdx).replace(/``/g, '`');
      return value.length === 0 ? null : { value, quoted: true, nextIdx: endIdx + 1 };
    }
    if (ch === undefined || !/[A-Za-z_]/.test(ch)) {
      return null;
    }
    let endIdx = startIdx + 1;
    while (endIdx < clause.length && isSqlIdentChar(clause[endIdx])) {
      endIdx += 1;
    }
    return { value: clause.slice(startIdx, endIdx), quoted: false, nextIdx: endIdx };
  };

  let idx = 0;
  while (idx < clause.length) {
    const ch = clause[idx]!;
    if (/\s/.test(ch)) {
      idx += 1;
      continue;
    }
    if (isSqlCommentStart(clause, idx)) {
      return null;
    }
    if (ch === "'" || ch === '"') {
      const endIdx = findQuotedLiteralEnd(clause, idx);
      if (endIdx === null) {
        return null;
      }
      tokens.push({ kind: 'literal' });
      idx = endIdx + 1;
      continue;
    }
    // 识别字符集/十六进制/位串前缀字面量（如 X'3132'、N'abc'、_utf8mb4'abc'）。
    const prefixedLiteralMatch = /^(?:[xXbBnN]|_[A-Za-z0-9]+)(?=['"])/.exec(clause.slice(idx));
    if (prefixedLiteralMatch !== null) {
      const quoteStart = idx + prefixedLiteralMatch[0].length;
      const endIdx = findQuotedLiteralEnd(clause, quoteStart);
      if (endIdx === null) {
        return null;
      }
      tokens.push({ kind: 'literal' });
      idx = endIdx + 1;
      continue;
    }
    const hexOrBitMatch = /^0(?:[xX][0-9a-fA-F]+|[bB][01]+)(?![A-Za-z0-9_$])/.exec(
      clause.slice(idx)
    );
    if (hexOrBitMatch !== null) {
      tokens.push({ kind: 'literal' });
      idx += hexOrBitMatch[0].length;
      continue;
    }
    if (ch === '?') {
      tokens.push({ kind: 'param' });
      idx += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      idx += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      idx += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma' });
      idx += 1;
      continue;
    }
    const opMatch = /^(?:<=>|<>|!=|<=|>=|\|\||&&|=|<|>)/.exec(clause.slice(idx));
    if (opMatch !== null) {
      tokens.push({ kind: 'op', value: opMatch[0] });
      idx += opMatch[0].length;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let endIdx = idx + 1;
      while (endIdx < clause.length && /[0-9.]/.test(clause[endIdx]!)) {
        endIdx += 1;
      }
      tokens.push({ kind: 'number' });
      idx = endIdx;
      continue;
    }
    const firstSegment = readIdentSegment(idx);
    if (firstSegment !== null) {
      const parts = [firstSegment.value];
      let nextIdx = firstSegment.nextIdx;
      while (nextIdx < clause.length) {
        let probe = nextIdx;
        while (probe < clause.length && /\s/.test(clause[probe]!)) {
          probe += 1;
        }
        if (clause[probe] !== '.') {
          break;
        }
        probe += 1;
        while (probe < clause.length && /\s/.test(clause[probe]!)) {
          probe += 1;
        }
        const segment = readIdentSegment(probe);
        if (segment === null) {
          break;
        }
        parts.push(segment.value);
        nextIdx = segment.nextIdx;
      }
      if (
        parts.length === 1 &&
        !firstSegment.quoted &&
        SQL_NON_COLUMN_KEYWORDS.has(parts[0]!.toUpperCase())
      ) {
        const upper = parts[0]!.toUpperCase();
        // 拒绝 ON/WHERE/HAVING 中的未引用子查询，防止内层条件伪装外层 REGEXP_LIKE 或隐藏 ID 锚点。
        if (upper === 'SELECT') {
          return null;
        }
        tokens.push({ kind: 'keyword', upper });
      } else {
        tokens.push({ kind: 'col', parts, quoted: firstSegment.quoted });
      }
      idx = nextIdx;
      continue;
    }
    if (ch === '`') {
      return null;
    }
    tokens.push({ kind: 'symbol', value: ch });
    idx += 1;
  }
  return tokens;
};

/**
 * 校验谓词 Token 中不存在 `team_id` / `_id` 绑定锚点或复杂表达式；
 * 仅允许左右均处于独立布尔边界内的纯列间等值关联（如 `s.team_id = t._id`、`m.user_id = u._id`）。
 */
const hasNoDisallowedIdBinding = (tokens: readonly SqlPredicateToken[]): boolean => {
  const isTargetIdColumn = (token: SqlPredicateToken | undefined): boolean => {
    if (token?.kind !== 'col') {
      return false;
    }
    const columnName = token.parts.at(-1)?.toLowerCase();
    return columnName === 'team_id' || columnName === '_id';
  };
  const isValidLeftBoundary = (idx: number): boolean => {
    let cursor = idx - 1;
    while (cursor >= 0 && tokens[cursor]?.kind === 'lparen') {
      cursor -= 1;
    }
    const prev = cursor < 0 ? undefined : tokens[cursor];
    return (
      prev === undefined || (prev.kind === 'keyword' && PREDICATE_LEFT_KEYWORDS.has(prev.upper))
    );
  };
  const isValidRightBoundary = (idx: number): boolean => {
    let cursor = idx + 1;
    while (cursor < tokens.length && tokens[cursor]?.kind === 'rparen') {
      cursor += 1;
    }
    const next = cursor >= tokens.length ? undefined : tokens[cursor];
    return (
      next === undefined || (next.kind === 'keyword' && PREDICATE_RIGHT_KEYWORDS.has(next.upper))
    );
  };
  const isPureColumnEquality = (idx: number): boolean => {
    const lhs = tokens[idx];
    const op = tokens[idx + 1];
    const rhs = tokens[idx + 2];
    return (
      lhs?.kind === 'col' &&
      op?.kind === 'op' &&
      (op.value === '=' || op.value === '<=>') &&
      rhs?.kind === 'col' &&
      isValidLeftBoundary(idx) &&
      isValidRightBoundary(idx + 2)
    );
  };

  for (let idx = 0; idx < tokens.length; idx += 1) {
    if (isPureColumnEquality(idx)) {
      idx += 2;
      continue;
    }
    if (isTargetIdColumn(tokens[idx])) {
      return false;
    }
  }
  return true;
};

const hasRegexpLikeOnColumn = ({
  whereTokens,
  table,
  column
}: {
  whereTokens: readonly SqlPredicateToken[];
  table: string;
  column: string;
}): boolean => {
  const expectedTable = table.toLowerCase();
  const expectedColumn = column.toLowerCase();
  for (let idx = 0; idx + 3 < whereTokens.length; idx += 1) {
    const fnToken = whereTokens[idx];
    const lparen = whereTokens[idx + 1];
    const colToken = whereTokens[idx + 2];
    const comma = whereTokens[idx + 3];
    if (
      fnToken?.kind !== 'col' ||
      fnToken.quoted ||
      fnToken.parts.length !== 1 ||
      fnToken.parts[0]!.toLowerCase() !== 'regexp_like' ||
      lparen?.kind !== 'lparen' ||
      colToken?.kind !== 'col' ||
      colToken.parts.length !== 2 ||
      colToken.parts[0]!.toLowerCase() !== expectedTable ||
      colToken.parts[1]!.toLowerCase() !== expectedColumn ||
      comma?.kind !== 'comma'
    ) {
      continue;
    }
    // 跳过紧邻的左括号以拦截 `NOT (REGEXP_LIKE(...))`、`!REGEXP_LIKE(...)`、`!(REGEXP_LIKE(...))`；子查询已在分词阶段拒绝。
    let prevIdx = idx - 1;
    while (prevIdx >= 0 && whereTokens[prevIdx]?.kind === 'lparen') {
      prevIdx -= 1;
    }
    const prev = prevIdx < 0 ? undefined : whereTokens[prevIdx];
    const isAllowedBefore =
      prev === undefined ||
      (prev.kind === 'keyword' &&
        (prev.upper === 'AND' || prev.upper === 'OR' || prev.upper === 'XOR'));
    if (!isAllowedBefore) {
      continue;
    }
    let depth = 1;
    let closeIdx = idx + 2;
    while (closeIdx < whereTokens.length && depth > 0) {
      const tok = whereTokens[closeIdx]!;
      if (tok.kind === 'lparen') {
        depth += 1;
      } else if (tok.kind === 'rparen') {
        depth -= 1;
      }
      closeIdx += 1;
    }
    if (depth !== 0) {
      continue;
    }
    while (closeIdx < whereTokens.length && whereTokens[closeIdx]?.kind === 'rparen') {
      closeIdx += 1;
    }
    const next = closeIdx >= whereTokens.length ? undefined : whereTokens[closeIdx];
    const isAllowedAfter =
      next === undefined ||
      (next.kind === 'keyword' &&
        (next.upper === 'AND' || next.upper === 'OR' || next.upper === 'XOR'));
    if (isAllowedAfter) {
      return true;
    }
  }
  return false;
};

type NormalizedRegexpSubstringFullScans = {
  regexpFilters: readonly { table: string; column: string }[];
  coveringIndexes: readonly { table: string; indexNames: readonly string[] }[];
  reverseLimits: readonly { table: string; indexName: string }[];
  hashJoinTables: readonly string[];
};

const normalizeRegexpSubstringFullScans = (
  raw?: OceanBaseAllowedRegexpSubstringFullScans
): NormalizedRegexpSubstringFullScans | null => {
  if (raw === undefined) {
    return null;
  }
  const hasAnySubList =
    raw.regexpFilters.length > 0 ||
    (raw.coveringIndexes?.length ?? 0) > 0 ||
    (raw.reverseLimits?.length ?? 0) > 0 ||
    (raw.hashJoinTables?.length ?? 0) > 0;
  if (!hasAnySubList) {
    return null;
  }
  if (raw.regexpFilters.length === 0) {
    throw new Error(
      'OceanBase EXPLAIN allowedRegexpSubstringFullScans requires at least one regexpFilters entry'
    );
  }
  const regexpFilters = raw.regexpFilters.map((item) => ({
    table: assertSimpleSqlIdent(item.table, 'allowedRegexpSubstringFullScans.regexpFilters.table'),
    column: assertSimpleSqlIdent(
      item.column,
      'allowedRegexpSubstringFullScans.regexpFilters.column'
    )
  }));
  const coveringIndexes = (raw.coveringIndexes ?? []).map((item) => {
    const table = assertSimpleSqlIdent(
      item.table,
      'allowedRegexpSubstringFullScans.coveringIndexes.table'
    );
    if (item.indexNames.length === 0) {
      throw new Error(
        `OceanBase EXPLAIN allowedRegexpSubstringFullScans.coveringIndexes for "${table}" must declare at least one fg_* index`
      );
    }
    const indexNames = item.indexNames.map((rawIdx) => {
      const indexName = assertSimpleSqlIdent(
        rawIdx,
        `allowedRegexpSubstringFullScans.coveringIndexes["${table}"].indexNames`
      );
      if (!indexName.startsWith('fg_')) {
        throw new Error(
          `OceanBase EXPLAIN allowedRegexpSubstringFullScans.coveringIndexes for "${table}" only allows managed fg_* secondary indexes, got "${indexName}"`
        );
      }
      return indexName;
    });
    return { table, indexNames };
  });
  const reverseLimits = (raw.reverseLimits ?? []).map((item) => {
    const table = assertSimpleSqlIdent(
      item.table,
      'allowedRegexpSubstringFullScans.reverseLimits.table'
    );
    const indexName = assertSimpleSqlIdent(
      item.indexName,
      `allowedRegexpSubstringFullScans.reverseLimits["${table}"].indexName`
    );
    if (indexName !== 'PRIMARY' && !indexName.startsWith('fg_')) {
      throw new Error(
        `OceanBase EXPLAIN allowedRegexpSubstringFullScans.reverseLimits for "${table}" only allows PRIMARY or managed fg_* indexes, got "${indexName}"`
      );
    }
    return { table, indexName };
  });
  const hashJoinTables = (raw.hashJoinTables ?? []).map((table) =>
    assertSimpleSqlIdent(table, 'allowedRegexpSubstringFullScans.hashJoinTables')
  );
  return { regexpFilters, coveringIndexes, reverseLimits, hashJoinTables };
};

type NormalizedOceanBaseFullScanOptions = {
  allowedCoveringIndexes: readonly OceanBaseAllowedFullScanIndex[];
  exactCountTargets: readonly OceanBaseAllowedUnfilteredFullScan[];
  reversePaginationTargets: readonly OceanBaseAllowedUnfilteredFullScan[];
  regexpSubstringFullScans: NormalizedRegexpSubstringFullScans | null;
  hasUnfilteredExceptionTargets: boolean;
};

const normalizeOceanBaseFullScanOptions = (
  options?: OceanBaseExplainFullScanOptions
): NormalizedOceanBaseFullScanOptions => {
  const exactCountTargets = normalizeUnfilteredFullScanTargets(
    options?.allowedUnfilteredFullScans?.exactCount,
    'exactCount'
  );
  const reversePaginationTargets = normalizeUnfilteredFullScanTargets(
    options?.allowedUnfilteredFullScans?.reversePagination,
    'reversePagination'
  );
  const regexpSubstringFullScans = normalizeRegexpSubstringFullScans(
    options?.allowedRegexpSubstringFullScans
  );
  return {
    allowedCoveringIndexes: options?.allowedCoveringIndexes ?? [],
    exactCountTargets,
    reversePaginationTargets,
    regexpSubstringFullScans,
    hasUnfilteredExceptionTargets:
      exactCountTargets.length > 0 || reversePaginationTargets.length > 0
  };
};

/**
 * 校验已解析计划中的全部 `TABLE FULL SCAN` 算子，仅返回逐个校验通过的扫描记录供规则匹配。
 */
const validateOceanBasePlanFullScans = ({
  entry,
  parsedPlan,
  options
}: {
  entry: OceanBaseExplainPlanEntry;
  parsedPlan: ParsedOceanBasePlan;
  options: NormalizedOceanBaseFullScanOptions;
}): readonly OceanBasePlanScan[] => {
  if (parsedPlan.hasUnparseableFullScan) {
    throw new Error(
      `OceanBase EXPLAIN contains unparseable TABLE FULL SCAN for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
    );
  }
  if (parsedPlan.fullScanOperators.length === 0) {
    return [];
  }

  const {
    allowedCoveringIndexes,
    exactCountTargets,
    reversePaginationTargets,
    regexpSubstringFullScans
  } = options;
  if (
    allowedCoveringIndexes.length === 0 &&
    !options.hasUnfilteredExceptionTargets &&
    regexpSubstringFullScans === null
  ) {
    throw new Error(
      `OceanBase EXPLAIN detected TABLE FULL SCAN for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
    );
  }

  const exactCountSql = parseExactCountExceptionSql(entry.sql);
  const reversePaginationSql = parseReversePaginationExceptionSql(entry.sql);
  let regexpSqlChecked = false;
  const assertRegexpSqlEligible = (): void => {
    if (regexpSubstringFullScans === null || regexpSqlChecked) {
      return;
    }
    const clauses = extractRegexpPredicateClauses(entry.sql);
    if (clauses === null) {
      throw new Error(
        `OceanBase EXPLAIN allowedRegexpSubstringFullScans requires a single flat SELECT ... WHERE REGEXP_LIKE(...) SQL, got:\n${entry.sql}\nPlan:\n${entry.plan}`
      );
    }
    const whereTokens = tokenizeSqlPredicate(clauses.whereClause);
    if (whereTokens === null) {
      throw new Error(
        `OceanBase EXPLAIN allowedRegexpSubstringFullScans failed to parse WHERE predicate for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
      );
    }
    const predicateTokenGroups: Array<{ label: string; tokens: readonly SqlPredicateToken[] }> = [
      { label: 'WHERE', tokens: whereTokens }
    ];
    for (const onClause of clauses.onClauses) {
      const onTokens = tokenizeSqlPredicate(onClause);
      if (onTokens === null) {
        throw new Error(
          `OceanBase EXPLAIN allowedRegexpSubstringFullScans failed to parse ON predicate for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
      predicateTokenGroups.push({ label: 'ON', tokens: onTokens });
    }
    for (const havingClause of clauses.havingClauses) {
      const havingTokens = tokenizeSqlPredicate(havingClause);
      if (havingTokens === null) {
        throw new Error(
          `OceanBase EXPLAIN allowedRegexpSubstringFullScans failed to parse HAVING predicate for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
      predicateTokenGroups.push({ label: 'HAVING', tokens: havingTokens });
    }
    for (const group of predicateTokenGroups) {
      if (!hasNoDisallowedIdBinding(group.tokens)) {
        throw new Error(
          `OceanBase EXPLAIN allowedRegexpSubstringFullScans forbids team_id/_id binding anchors or unverified expressions in ${group.label} for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
    }
    for (const filter of regexpSubstringFullScans.regexpFilters) {
      if (!hasRegexpLikeOnColumn({ whereTokens, table: filter.table, column: filter.column })) {
        throw new Error(
          `OceanBase EXPLAIN allowedRegexpSubstringFullScans requires WHERE REGEXP_LIKE(${filter.table}.${filter.column}, ...) for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
    }
    regexpSqlChecked = true;
  };
  const hasRootLimitDetail = (): boolean =>
    parsedPlan.limitOpIds.some((limitOpId) => {
      if (limitOpId !== '0') {
        return false;
      }
      const detail = extractTableFullScanDetail(parsedPlan.lines, limitOpId);
      return detail !== null && LIMIT_DETAIL_RE.test(detail);
    });
  const validatedFullScans: OceanBasePlanScan[] = [];
  let usedUnfilteredException = false;

  for (const operator of parsedPlan.fullScanOperators) {
    const { opId, scanTarget, table: targetTable, indexName: targetIndex, isReverse } = operator;
    const getDetailBlock = (): string => {
      const detailBlock = extractTableFullScanDetail(parsedPlan.lines, opId);
      if (detailBlock === null) {
        throw new Error(
          `OceanBase EXPLAIN missing operator detail block for TABLE FULL SCAN op ${opId} on "${scanTarget}"\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
      return detailBlock;
    };
    const recordValidatedScan = (): void => {
      if (targetTable !== undefined) {
        validatedFullScans.push({ table: targetTable, index: targetIndex ?? 'PRIMARY' });
      }
    };

    const isAllowedCoveringIndex =
      targetTable !== undefined &&
      targetIndex !== undefined &&
      allowedCoveringIndexes.some(
        (item) => item.table === targetTable && item.indexNames.includes(targetIndex)
      );
    const coveringDetailBlock = isAllowedCoveringIndex ? getDetailBlock() : null;
    if (coveringDetailBlock !== null && /\bis_index_back=false\b/i.test(coveringDetailBlock)) {
      recordValidatedScan();
      continue;
    }

    const exactCountTargetMatched = exactCountTargets.some((item) =>
      matchesUnfilteredFullScanTarget(item, operator)
    );
    const reversePaginationTargetMatched = reversePaginationTargets.some((item) =>
      matchesUnfilteredFullScanTarget(item, operator)
    );
    const isExactCountSqlShape = exactCountSql !== null && exactCountSql.table === targetTable;
    const isReversePaginationSqlShape =
      reversePaginationSql !== null && reversePaginationSql.table === targetTable;

    if (exactCountTargetMatched && isExactCountSqlShape) {
      // 例外 1：仅允许无 WHERE/GROUP BY/JOIN 的精确 COUNT(*) 覆盖二级索引下推。
      if (isReverse) {
        throw new Error(
          `OceanBase EXPLAIN unfiltered COUNT(*) exception only allows unfiltered SELECT COUNT(*) FROM "${targetTable}" with a non-Reverse covering index scan for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
      const detailBlock = getDetailBlock();
      if (parsedPlan.hasSortOperator) {
        throw new Error(
          `OceanBase EXPLAIN TABLE FULL SCAN on "${scanTarget}" contains disallowed SORT operator under unfiltered COUNT(*) exception\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
      if (!/\bis_index_back=false\b/i.test(detailBlock)) {
        throw new Error(
          `OceanBase EXPLAIN TABLE FULL SCAN on "${scanTarget}" under unfiltered COUNT(*) exception requires is_index_back=false\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
      if (!UNFILTERED_COUNT_PUSHDOWN_RE.test(detailBlock)) {
        throw new Error(
          `OceanBase EXPLAIN TABLE FULL SCAN on "${scanTarget}" under unfiltered COUNT(*) exception requires pushdown_aggregation([T_FUN_COUNT(*)])\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
      usedUnfilteredException = true;
      recordValidatedScan();
      continue;
    }

    if (reversePaginationTargetMatched && isReversePaginationSqlShape) {
      // 例外 2：仅允许无 WHERE（禁止伪谓词）的稳定逆序分页走 fg_* 索引倒扫 + limit 下推且无 SORT。
      if (!isReverse) {
        throw new Error(
          `OceanBase EXPLAIN unfiltered reverse pagination exception only allows unfiltered SELECT ... FROM "${targetTable}" ORDER BY <col1> DESC [, <col2> DESC ...], _id DESC LIMIT n [OFFSET m] with a Reverse index scan for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
      const detailBlock = getDetailBlock();
      if (parsedPlan.hasSortOperator) {
        throw new Error(
          `OceanBase EXPLAIN TABLE FULL SCAN on "${scanTarget}" contains disallowed SORT operator under unfiltered reverse pagination exception\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
      if (!/\blimit\(\s*[1-9]\d*\s*\)/i.test(detailBlock)) {
        throw new Error(
          `OceanBase EXPLAIN TABLE FULL SCAN on "${scanTarget}" under unfiltered reverse pagination exception requires limit(N) in operator details\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
        );
      }
      usedUnfilteredException = true;
      recordValidatedScan();
      continue;
    }

    if (regexpSubstringFullScans !== null && targetTable !== undefined) {
      assertRegexpSqlEligible();
      const isBarePrimaryScan = targetIndex === undefined || targetIndex === 'PRIMARY';
      const isRegexpFilterTable =
        isBarePrimaryScan &&
        !isReverse &&
        regexpSubstringFullScans.regexpFilters.some((item) => item.table === targetTable);
      if (isRegexpFilterTable) {
        recordValidatedScan();
        continue;
      }

      const isRegexpCoveringIndex =
        targetIndex !== undefined &&
        regexpSubstringFullScans.coveringIndexes.some(
          (item) => item.table === targetTable && item.indexNames.includes(targetIndex)
        );
      if (isRegexpCoveringIndex) {
        const detailBlock = getDetailBlock();
        if (!/\bis_index_back=false\b/i.test(detailBlock)) {
          throw new Error(
            `OceanBase EXPLAIN allowedRegexpSubstringFullScans covering index "${scanTarget}" requires is_index_back=false\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
          );
        }
        recordValidatedScan();
        continue;
      }

      const isRegexpReverseLimit =
        isReverse &&
        regexpSubstringFullScans.reverseLimits.some(
          (item) =>
            item.table === targetTable &&
            (item.indexName === 'PRIMARY' ? isBarePrimaryScan : item.indexName === targetIndex)
        );
      if (isRegexpReverseLimit) {
        const detailBlock = getDetailBlock();
        if (!LIMIT_DETAIL_RE.test(detailBlock) && !hasRootLimitDetail()) {
          throw new Error(
            `OceanBase EXPLAIN allowedRegexpSubstringFullScans reverse limit scan "${scanTarget}" requires limit(N) in LIMIT or scan operator details\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
          );
        }
        recordValidatedScan();
        continue;
      }

      const isRegexpHashJoinTable =
        isBarePrimaryScan &&
        !isReverse &&
        regexpSubstringFullScans.hashJoinTables.includes(targetTable);
      if (isRegexpHashJoinTable) {
        if (!operator.isOwnedByHashJoin) {
          throw new Error(
            `OceanBase EXPLAIN allowedRegexpSubstringFullScans hashJoinTables "${scanTarget}" requires its owning JOIN operator to be a HASH JOIN\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
          );
        }
        recordValidatedScan();
        continue;
      }
    }

    if (exactCountTargetMatched || reversePaginationTargetMatched) {
      const matchedKinds = [
        ...(exactCountTargetMatched ? ['unfiltered COUNT(*) exception'] : []),
        ...(reversePaginationTargetMatched ? ['unfiltered reverse pagination exception'] : [])
      ].join(' / ');
      throw new Error(
        `OceanBase EXPLAIN ${matchedKinds} target matched "${scanTarget}" but SQL shape is invalid for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
      );
    }

    if (isAllowedCoveringIndex) {
      throw new Error(
        `OceanBase EXPLAIN TABLE FULL SCAN on "${scanTarget}" is missing is_index_back=false\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
      );
    }

    throw new Error(
      `OceanBase EXPLAIN detected disallowed TABLE FULL SCAN on "${scanTarget}" for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
    );
  }

  if (usedUnfilteredException && parsedPlan.fullScanOperators.length > 1) {
    throw new Error(
      `OceanBase EXPLAIN allowedUnfilteredFullScans allows only one TABLE FULL SCAN operator for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
    );
  }
  return validatedFullScans;
};

/**
 * 校验单条 OceanBase/SeekDB `EXPLAIN` 计划文本未触发未豁免的 `TABLE FULL SCAN`。
 * - 显式提供 `allowedCoveringIndexes` 时，允许目标表上无回表（`is_index_back=false`）的窄覆盖二级索引扫描；
 * - 显式提供 `allowedUnfilteredFullScans` 时，仅允许两类固化窄例外：
 *   无 `WHERE` 精确 `COUNT(*)` 覆盖索引下推（`is_index_back=false, pushdown_aggregation([T_FUN_COUNT(*)])`，无 `SORT`）
 *   与无 `WHERE` 稳定逆序分页 `fg_*` 索引倒扫（`Reverse`、`limit(N)`、无 `SORT`）；
 * - 仅解析计划树算子行（忽略 `Outputs & filters:` 文本），始终拒绝裸基表全扫、`PRIMARY` 全扫与未登记索引全扫。
 */
export const assertOceanBasePlanNoFullTableScan = (
  entry: OceanBaseExplainPlanEntry,
  options?: OceanBaseExplainFullScanOptions
): void => {
  if (entry.plan.trim().length === 0) {
    throw new Error(`OceanBase EXPLAIN returned an empty plan for SQL:\n${entry.sql}`);
  }
  const normalizedOptions = normalizeOceanBaseFullScanOptions(options);
  const parsedPlan = parseOceanBaseExplainPlan(entry.plan);
  validateOceanBasePlanFullScans({ entry, parsedPlan, options: normalizedOptions });
};

/**
 * 创建 OceanBase/SeekDB 契约测试共用的 SQL 捕获与 `EXPLAIN` 夹具（同时按调用顺序捕获 `executeQuery` 与 `stream`）。
 * - `captureNonTx`：捕获非事务执行器发出的真实编译 SQL，并在 `finally` 中恢复原执行器方法；
 * - `captureRolledBackTx`：在声明目标仓储的事务内捕获真实 SQL，仅吞掉内部回滚哨兵异常，其余异常原样上抛；
 * - `explainQueries`：默认跳过 `INSERT`（或按 `includePrefixes` 筛选），携带原始绑定参数执行 `EXPLAIN` 并逐条强制校验无未豁免 `TABLE FULL SCAN`。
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
    captureOrderedExecutorQueries(executor, run);

  const captureRolledBackTx = async (
    run: (tx: DbSession) => Promise<unknown>
  ): Promise<CompiledQuery[]> => {
    const { getOceanBaseExecutor } = await import('../db/oceanbase/base');
    let captured: CompiledQuery[] = [];
    try {
      await runInTransaction(
        async (tx) => {
          const txDb = getOceanBaseExecutor<TDatabase>({
            datasource,
            tx
          });
          // 每次事务尝试单独收集，避免冲突重试时混入上一轮已回滚尝试的 SQL。
          captured = await captureOrderedExecutorQueries(txDb, () => run(tx));
          throw new RollbackCaptureSentinel('rollback explain capture');
        },
        { repos: [repoToken], datasource }
      );
    } catch (error) {
      if (!(error instanceof RollbackCaptureSentinel)) {
        throw error;
      }
    }
    return captured;
  };

  const explainQueries = async (
    captured: readonly CompiledQuery[],
    options?: OceanBaseExplainQueriesOptions
  ): Promise<OceanBaseExplainPlanEntry[]> => {
    const { CompiledQuery: CompiledQueryClass } = loadKyselySync();
    const prefixes = options?.includePrefixes?.map((prefix) => prefix.toLowerCase());
    const results: OceanBaseExplainPlanEntry[] = [];
    for (const query of captured) {
      if (prefixes !== undefined) {
        const lowered = query.sql.trimStart().toLowerCase();
        if (!prefixes.some((prefix) => lowered.startsWith(prefix))) {
          continue;
        }
      } else if (/^\s*insert\b/i.test(query.sql)) {
        continue;
      }
      const explainRes = await executor.executeQuery<Record<string, unknown>>(
        CompiledQueryClass.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
      );
      const plan = explainRes.rows.map((row) => String(row['Query Plan'] ?? '')).join('\n');
      const entry: OceanBaseExplainPlanEntry = { sql: query.sql, plan };
      assertOceanBasePlanNoFullTableScan(entry, {
        allowedCoveringIndexes: options?.allowedCoveringIndexes,
        allowedUnfilteredFullScans: options?.allowedUnfilteredFullScans,
        allowedRegexpSubstringFullScans: options?.allowedRegexpSubstringFullScans
      });
      results.push(entry);
    }
    return results;
  };

  return {
    captureNonTx,
    captureRolledBackTx,
    explainQueries
  };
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

const matchesScanRule = (actual: OceanBasePlanScan, rule: OceanBaseExplainScanRule): boolean => {
  const expectedIndexes = Array.isArray(rule.index) ? rule.index : [rule.index];
  return actual.table === rule.table && expectedIndexes.includes(actual.index);
};

/**
 * 校验捕获到的非 `INSERT` SQL 数量、语句前缀及可选正则约束，并逐条核实 SeekDB/OceanBase 执行计划：
 * - 校验 `rules.length > 0` 与非空 `table` / `index`；
 * - 共用 `parseOceanBaseExplainPlan` 仅解析计划树算子行（忽略 `Outputs & filters:` 文本）：
 *   默认拒绝任何 `TABLE FULL SCAN`，仅当声明了有效 `allowedUnfilteredFullScans` 时才把逐个校验通过的全扫算子纳入规则匹配
 *   （`{}` / 空数组等同未启用，配置无关表或遗漏目标仍一律拒绝）；
 * - 双向核对预期与实际扫描算子，严禁漏声明或放行多余表扫描。
 */
export const assertOceanBaseExplainEntries = async ({
  captured,
  explainQueries,
  rules,
  label,
  allowedUnfilteredFullScans,
  allowedRegexpSubstringFullScans
}: {
  captured: readonly CompiledQuery[];
  explainQueries: OceanBaseExplainCapture['explainQueries'];
  rules: readonly OceanBaseExplainPlanRule[];
  label: string;
  allowedUnfilteredFullScans?: OceanBaseAllowedUnfilteredFullScans;
  allowedRegexpSubstringFullScans?: OceanBaseAllowedRegexpSubstringFullScans;
}): Promise<OceanBaseExplainPlanEntry[]> => {
  if (rules.length === 0) {
    throw new Error(`Expected ${label} to declare at least one EXPLAIN rule`);
  }
  const normalizedOptions = normalizeOceanBaseFullScanOptions(
    allowedUnfilteredFullScans === undefined && allowedRegexpSubstringFullScans === undefined
      ? undefined
      : { allowedUnfilteredFullScans, allowedRegexpSubstringFullScans }
  );
  const plans = await explainQueries(
    captured,
    normalizedOptions.hasUnfilteredExceptionTargets ||
      normalizedOptions.regexpSubstringFullScans !== null
      ? { allowedUnfilteredFullScans, allowedRegexpSubstringFullScans }
      : undefined
  );
  if (plans.length !== rules.length) {
    throw new Error(
      `Expected ${label} to capture ${rules.length} non-INSERT SQL statements, got ${plans.length}:\n${plans.map((p) => p.sql).join('\n---\n')}`
    );
  }

  for (const [idx, rule] of rules.entries()) {
    const entry = plans[idx]!;
    if (!entry.sql.trimStart().toLowerCase().startsWith(rule.sqlPrefix)) {
      throw new Error(
        `Expected ${rule.label} SQL to start with ${rule.sqlPrefix}, got:\n${entry.sql}`
      );
    }
    if (rule.sqlIncludes !== undefined && !rule.sqlIncludes.test(entry.sql)) {
      throw new Error(
        `Expected ${rule.label} SQL to match ${rule.sqlIncludes}, got:\n${entry.sql}`
      );
    }
    if (rule.sqlExcludes !== undefined && rule.sqlExcludes.test(entry.sql)) {
      throw new Error(
        `Expected ${rule.label} SQL not to match ${rule.sqlExcludes}, got:\n${entry.sql}`
      );
    }
    if (rule.scans.length === 0) {
      throw new Error(`Expected ${rule.label} to declare at least one table/index scan rule`);
    }
    for (const scan of rule.scans) {
      if (scan.table.trim().length === 0) {
        throw new Error(`Expected ${rule.label} scan rule table name to be non-empty`);
      }
      const expectedIndexes = Array.isArray(scan.index) ? scan.index : [scan.index];
      if (expectedIndexes.length === 0) {
        throw new Error(
          `Expected ${rule.label} scan rule for ${scan.table} to declare at least one index`
        );
      }
      for (const indexName of expectedIndexes) {
        if (indexName.trim().length === 0) {
          throw new Error(
            `Expected ${rule.label} scan rule index name for ${scan.table} to be non-empty`
          );
        }
      }
    }

    const parsedPlan = parseOceanBaseExplainPlan(entry.plan);
    let actualScans: readonly OceanBasePlanScan[] = parsedPlan.scans;
    if (parsedPlan.hasUnparseableFullScan || parsedPlan.fullScanOperators.length > 0) {
      if (
        !normalizedOptions.hasUnfilteredExceptionTargets &&
        normalizedOptions.regexpSubstringFullScans === null
      ) {
        throw new Error(
          `Expected ${rule.label} EXPLAIN to avoid TABLE FULL SCAN, got:\n${entry.plan}`
        );
      }
      // 即使调用方传入自定义 explainQueries，也仅把逐个校验通过的全扫算子交给规则匹配。
      const validatedFullScans = validateOceanBasePlanFullScans({
        entry,
        parsedPlan,
        options: normalizedOptions
      });
      actualScans = [...actualScans, ...validatedFullScans];
    }
    if (actualScans.length === 0) {
      throw new Error(
        `Expected ${rule.label} EXPLAIN plan tree to contain at least one scan operator, got:\n${entry.plan}`
      );
    }

    for (const scan of rule.scans) {
      const expectedIndexes = Array.isArray(scan.index) ? scan.index : [scan.index];
      const matched = actualScans.some((actual) => matchesScanRule(actual, scan));
      if (!matched) {
        throw new Error(
          `Expected ${rule.label} EXPLAIN to scan ${scan.table} using ${expectedIndexes.join(' | ')}, got:\n${entry.plan}`
        );
      }
    }

    const undeclaredScans = actualScans.filter(
      (actual) => !rule.scans.some((scan) => matchesScanRule(actual, scan))
    );
    if (undeclaredScans.length > 0) {
      throw new Error(
        `Expected ${rule.label} EXPLAIN to declare all scan operators, got undeclared ${JSON.stringify(undeclaredScans)} in:\n${entry.plan}`
      );
    }
  }

  return plans;
};

/**
 * 捕获回调函数执行期间经指定 OceanBase Kysely 实例发出的全部编译后 SQL（含绑定参数），
 * 恢复原执行器后逐条执行 `EXPLAIN` 并返回 `{ sql, plan }[]`。
 */
export const explainCapturedOceanBaseQueries = async ({
  db,
  run
}: {
  db: Kysely<any>;
  run: () => Promise<unknown>;
}): Promise<Array<{ sql: string; plan: string }>> => {
  const { entries } = await runCapturedOceanBaseExplains({ db, run });
  return entries;
};

/**
 * 拦截 Kysely 执行器真实发出的 SQL 查询，筛选 SELECT 语句并在指定库上按原始参数回放 `EXPLAIN`，
 * 防止契约测试手抄伪造 SQL 导致执行计划断言失真。
 *
 * - 显式事务内验证时可传 `db: txDb, explainDb: obDb, stripForUpdate: true`；
 * - 始终返回捕获到的全部编译查询与对应 SELECT 的 JSON 序列化执行计划，便于同时核验投影列与索引命中。
 */
export const captureAndExplainOceanBaseQueries = async ({
  db,
  explainDb = db,
  run,
  stripForUpdate = false
}: {
  db: Kysely<any>;
  explainDb?: Kysely<any>;
  run: () => Promise<unknown>;
  stripForUpdate?: boolean;
}): Promise<{
  queries: CompiledQuery[];
  plans: string[];
}> => {
  const { queries, entries } = await runCapturedOceanBaseExplains({
    db,
    explainDb,
    run,
    selectOnly: true,
    stripForUpdate
  });
  return { queries, plans: entries.map((entry) => entry.plan) };
};

/**
 * 在已有 OceanBase 事务会话上临时启用 `NO_BACKSLASH_ESCAPES` 执行测试回调，
 * 并在 `finally` 中恢复该连接原有的 `@@SESSION.sql_mode`；不改变外层事务边界与提交/回滚语义。
 */
export const withOceanBaseNoBackslashEscapesInTx = async <T>({
  tx,
  datasource = 'main',
  run
}: {
  tx: DbSession;
  datasource?: DbDatasource;
  run: () => Promise<T>;
}): Promise<T> => {
  const { sql } = loadKyselySync();
  const txDb = unwrapNativeDbSession<Kysely<Record<string, unknown>>>(tx, {
    dialect: 'oceanbase',
    datasource
  });
  if (txDb === undefined) {
    throw new DbConfigurationError(
      'withOceanBaseNoBackslashEscapesInTx requires an active OceanBase DbSession'
    );
  }
  const modeRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(txDb);
  const originalMode = modeRow.rows[0]?.mode ?? '';
  const hasNoBackslashEscapes = originalMode
    .split(',')
    .map((item) => item.trim())
    .includes('NO_BACKSLASH_ESCAPES');
  const strictMode = hasNoBackslashEscapes
    ? originalMode
    : originalMode.length > 0
      ? `${originalMode},NO_BACKSLASH_ESCAPES`
      : 'NO_BACKSLASH_ESCAPES';
  await sql`SET SESSION sql_mode = ${strictMode}`.execute(txDb);
  try {
    return await run();
  } finally {
    await sql`SET SESSION sql_mode = ${originalMode}`.execute(txDb);
  }
};

/**
 * 在真实 Mongo 集合上验证存量旧索引原地升级兼容性：
 * 清空非 `_id_` 索引 → 写入历史存量索引 → 执行 `syncMongoCollectionIndexes` →
 * 校验零错误/零漂移告警、全部存量索引名原样保留、且新增托管索引已就绪。
 */
export const assertLegacyMongoIndexUpgradeInPlace = async ({
  client,
  collection,
  legacyIndexes,
  expectedCreatedIndexNames = []
}: {
  client: Mongoose;
  collection: MongoCollectionDefinition<any>;
  legacyIndexes: readonly MongoCollectionIndexDef[];
  expectedCreatedIndexNames?: readonly string[];
}): Promise<{
  report: MongoIndexSyncReport;
  liveIndexes: LiveMongoIndexSpec[];
}> => {
  const db = client.connection.db;
  if (db === undefined) {
    throw new DbConfigurationError('MongoDB connection is not established');
  }

  const mongoCol = db.collection(collection.name);
  await mongoCol.dropIndexes().catch((error: unknown) => {
    const code = isPlainRecord(error) ? error.code : undefined;
    if (code !== 26) {
      throw error;
    }
  });

  const legacyNames: string[] = [];
  for (const def of legacyIndexes) {
    const createdName = await mongoCol.createIndex(
      def.key as Record<string, 1 | -1>,
      def.options as Record<string, unknown> | undefined
    );
    legacyNames.push(createdName);
  }

  const { syncMongoCollectionIndexes } = await import('../db/mongo/indexSync');
  const report = await syncMongoCollectionIndexes({
    client,
    collections: [collection],
    datasource: collection.datasource
  });

  if (report.errors.length > 0) {
    throw new Error(
      `Expected zero index sync errors on "${collection.name}", got: ${JSON.stringify(report.errors)}`
    );
  }
  if (report.optionDriftWarnings.length > 0) {
    throw new Error(
      `Expected zero index option drift warnings on "${collection.name}", got: ${JSON.stringify(report.optionDriftWarnings)}`
    );
  }

  const liveIndexes = (await mongoCol.indexes()) as LiveMongoIndexSpec[];
  const liveNames = new Set(liveIndexes.map((idx) => idx.name));

  for (const legacyName of legacyNames) {
    if (!liveNames.has(legacyName)) {
      throw new Error(
        `Expected legacy index "${legacyName}" on "${collection.name}" to be preserved in-place`
      );
    }
  }
  for (const createdName of expectedCreatedIndexNames) {
    if (!liveNames.has(createdName)) {
      throw new Error(
        `Expected managed index "${createdName}" on "${collection.name}" to be created`
      );
    }
  }

  return { report, liveIndexes };
};

/**
 * 校验 Phase 1A 仓储在纯 OceanBase 方言（未配置 `fallbackMongo`）下所有给定调用均同步或异步 fail-closed 为 `DbConfigurationError`，
 * 并在退出时保证清理测试运行时状态。
 */
export const assertPhase1APureOceanBaseFailClosed = async ({
  invocations,
  expectedMessagePattern
}: {
  invocations: readonly (() => unknown)[];
  expectedMessagePattern?: RegExp;
}): Promise<void> => {
  await closeDbRuntime();
  configureDbRuntime({
    dialect: 'oceanbase',
    mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
  });

  try {
    for (const [index, invoke] of invocations.entries()) {
      let caught: unknown;
      try {
        await invoke();
      } catch (error) {
        caught = error;
      }
      if (!(caught instanceof DbConfigurationError)) {
        throw new Error(
          `Expected invocation #${index} to fail closed with DbConfigurationError, got: ${String(caught)}`
        );
      }
      if (expectedMessagePattern !== undefined && !expectedMessagePattern.test(caught.message)) {
        throw new Error(
          `Expected invocation #${index} DbConfigurationError message "${caught.message}" to match ${String(expectedMessagePattern)}`
        );
      }
    }
  } finally {
    await closeDbRuntime();
  }
};

/**
 * 在 OceanBase 混合模式（主 `oceanbase` + 伴生 `fallbackMongo`）下运行 Phase 1A 拓扑验证：
 * 自动挂载隔离混合沙盒、统计 OceanBase 事务执行次数、托管跨方言 OceanBase `DbSession` 并在 `finally` 确定性 `dispose`，
 * 同时提供 `assertRejectsOceanBaseTx` 校验真实 OceanBase 事务会话被 fail-closed 拒绝，并在结束后断言零意外 OB 事务调用。
 */
export const runPhase1AHybridVerification = async <T>({
  collections,
  logCollections = [],
  logMode = 'shared',
  datasource = 'main',
  uri,
  verify
}: {
  collections: readonly MongoCollectionDefinition<any>[];
  logCollections?: readonly MongoCollectionDefinition<any>[];
  logMode?: DbLogMode;
  datasource?: DbDatasource;
  uri?: string;
  verify: (ctx: {
    harness: MongoTestHarness;
    foreignOceanBaseSession: DbSession;
    getOceanBaseTxCalls: () => number;
    /** 在真实 OceanBase 事务上下文中执行待测调用，断言抛出 `DbSession dialect mismatch` 且将该次预期 OB 事务调用计入豁免计数。 */
    assertRejectsOceanBaseTx: (
      action: (obTx: DbSession) => Promise<unknown>,
      options?: { datasource?: DbDatasource; messagePattern?: RegExp }
    ) => Promise<void>;
  }) => Promise<T>;
}): Promise<T> => {
  let oceanBaseTxCalls = 0;
  let expectedOceanBaseTxCalls = 0;
  const harness = await createHybridOceanBaseMongoTestHarness({
    collections,
    logCollections,
    logMode,
    uri,
    oceanBaseTransactionRunner: async ({ execute }) => {
      oceanBaseTxCalls += 1;
      return execute({ engine: 'oceanbase-mock' });
    }
  });

  const foreignManaged = createManagedDbSession({
    dialect: 'oceanbase',
    datasource,
    nativeTx: { engine: 'oceanbase-mock' }
  });

  const assertRejectsOceanBaseTx = async (
    action: (obTx: DbSession) => Promise<unknown>,
    options?: { datasource?: DbDatasource; messagePattern?: RegExp }
  ): Promise<void> => {
    const targetDatasource = options?.datasource ?? datasource;
    const pattern = options?.messagePattern ?? /DbSession dialect mismatch/i;
    expectedOceanBaseTxCalls += 1;
    let caught: unknown;
    try {
      await runInTransaction((obTx) => action(obTx), {
        dialect: 'oceanbase',
        datasource: targetDatasource
      });
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof DbConfigurationError)) {
      throw new Error(
        `Expected DbConfigurationError from foreign OceanBase tx, got ${
          caught instanceof Error ? `${caught.name}: ${caught.message}` : String(caught)
        }`
      );
    }
    if (!pattern.test(caught.message)) {
      throw new Error(
        `Expected OceanBase tx rejection message "${caught.message}" to match ${String(pattern)}`
      );
    }
  };

  try {
    const result = await verify({
      harness,
      foreignOceanBaseSession: foreignManaged.session,
      getOceanBaseTxCalls: () => oceanBaseTxCalls,
      assertRejectsOceanBaseTx
    });

    if (oceanBaseTxCalls !== expectedOceanBaseTxCalls) {
      throw new Error(
        `Expected ${expectedOceanBaseTxCalls} OceanBase transaction runner call(s) in Phase 1A fallback verification, got ${oceanBaseTxCalls}`
      );
    }

    return result;
  } finally {
    foreignManaged.dispose('aborted');
    await harness.close();
  }
};

/** 读取指定 Mongoose 连接所在 MongoDB 服务端当前时钟（`hello: 1` -> `localTime`）。 */
export const getMongoServerTime = async (client: Mongoose): Promise<Date> =>
  readMongoServerTime(client.connection);

/** 读取当前已配置 `DbRuntime` 绑定集合所在 MongoDB 服务端当前时钟（兼容纯 Mongo 与混合模式）。 */
export const getCurrentMongoServerTime = async (
  collection: MongoCollectionDefinition<any>
): Promise<Date> => {
  const boundModel = getDbRuntime('mongo').bindMongoModel<any, Model<any>>(collection);
  return readMongoServerTime(boundModel.db);
};

// ============================================================================
// 共享测试态 MongoDB 索引就绪屏障与脏集合精准清理（主仓、Pro 与集成测试统一入口）
// ============================================================================

type SavedMethodDescriptor = {
  key: PropertyKey;
  hadOwn: boolean;
  descriptor?: PropertyDescriptor;
};

type CommandStartedEventLike = {
  commandName?: unknown;
  databaseName?: unknown;
  command?: unknown;
};

type MonitorableMongoClientLike = {
  monitorCommands: true;
  on: (event: string, listener: (event: CommandStartedEventLike) => void) => unknown;
  off?: (event: string, listener: (event: CommandStartedEventLike) => void) => unknown;
  removeListener?: (event: string, listener: (event: CommandStartedEventLike) => void) => unknown;
};

type TestMongoIndexReadinessState = {
  readyModels: WeakSet<Model<any>>;
  inFlight: WeakMap<Model<any>, Promise<void>>;
  collectionModels: Map<object, Set<Model<any>>>;
  wrappedReadinessCollections: Map<object, SavedMethodDescriptor[]>;
  dirtyCollectionNames: Set<string>;
  needsFullDatabaseCleanup: boolean;
  hasEverDirtied: boolean;
  cleaningDepth: number;
  commandMonitor?: {
    mongoClient: MonitorableMongoClientLike;
    listener: (event: CommandStartedEventLike) => void;
  };
  originalModelFn: Mongoose['model'];
};

const testReadinessStates = new WeakMap<Mongoose, TestMongoIndexReadinessState>();

const TEST_MONGO_COLLECTION_ASYNC_BARRIER_METHODS = [
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'replaceOne',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'bulkWrite',
  'findOne',
  'countDocuments',
  'distinct',
  'deleteOne',
  'deleteMany'
] as const;

const TEST_MONGO_COLLECTION_CURSOR_BARRIER_METHODS = ['find', 'aggregate'] as const;

const TEST_MONGO_READONLY_WIRE_COMMANDS = new Set<string>([
  'ping',
  'hello',
  'ismaster',
  'buildinfo',
  'serverstatus',
  'listcollections',
  'listindexes',
  'collstats',
  'dbstats',
  'replsetgetstatus',
  'hostinfo',
  'whatsmyuri',
  'getparameter',
  'find',
  'count',
  'distinct',
  'explain',
  'getmore',
  'killcursors',
  'endsessions',
  'startsession',
  'aborttransaction',
  'committransaction',
  'saslstart',
  'saslcontinue',
  'connectionstatus',
  'validate',
  'datasize',
  'top'
]);

const TEST_MONGO_SINGLE_COLLECTION_WRITE_COMMANDS = new Set<string>([
  'insert',
  'update',
  'delete',
  'findandmodify'
]);

const hasAggregateWriteStage = (pipeline: unknown): boolean => {
  if (!Array.isArray(pipeline)) {
    return false;
  }
  for (const stage of pipeline) {
    if (stage !== null && stage !== undefined && typeof stage === 'object') {
      if ('$out' in stage || '$merge' in stage) {
        return true;
      }
    }
  }
  return false;
};

const TEST_MONGO_CURSOR_CONSUME_METHODS: readonly PropertyKey[] = [
  'toArray',
  'next',
  'hasNext',
  'tryNext',
  'forEach',
  'count',
  Symbol.asyncIterator
];

const dedupeMongoClients = (clients: readonly (Mongoose | undefined)[]): Mongoose[] =>
  Array.from(new Set(clients.filter((client): client is Mongoose => client !== undefined)));

const markCollectionDirty = (state: TestMongoIndexReadinessState, name: unknown): void => {
  if (typeof name === 'string' && name.length > 0 && !name.startsWith('system.')) {
    state.dirtyCollectionNames.add(name);
    state.hasEverDirtied = true;
  }
};

const restoreSavedDescriptors = (
  target: Record<PropertyKey, unknown>,
  savedDescriptors: readonly SavedMethodDescriptor[]
): void => {
  for (const entry of savedDescriptors) {
    if (entry.hadOwn && entry.descriptor !== undefined) {
      Object.defineProperty(target, entry.key, entry.descriptor);
    } else {
      Reflect.deleteProperty(target, entry.key);
    }
  }
};

const isNamespaceNotFoundError = (error: unknown): boolean => {
  if (!isPlainRecord(error)) return false;
  return error.code === 26 || error.codeName === 'NamespaceNotFound';
};

const ensureModelIndexesReady = ({
  client,
  state,
  model
}: {
  client: Mongoose;
  state: TestMongoIndexReadinessState;
  model: Model<any>;
}): Promise<void> => {
  if (state.readyModels.has(model) || model.schema.get('autoIndex') === false) {
    return Promise.resolve();
  }
  if (client.connection.readyState !== 1) {
    return Promise.resolve();
  }

  let task = state.inFlight.get(model);
  if (task === undefined) {
    task = model
      .createIndexes()
      .then(() => {
        state.readyModels.add(model);
        state.inFlight.delete(model);
      })
      .catch((error) => {
        state.inFlight.delete(model);
        throw error;
      });
    state.inFlight.set(model, task);
  }
  return task;
};

const invokeMethodAfterReady = ({
  receiver,
  method,
  args,
  waitReady
}: {
  receiver: unknown;
  method: (...a: unknown[]) => unknown;
  args: unknown[];
  waitReady: () => Promise<void>;
}): unknown => {
  const lastArg = args[args.length - 1];
  if (typeof lastArg === 'function') {
    const callback = lastArg as (error: unknown) => void;
    void waitReady().then(
      () => {
        method.apply(receiver, args);
      },
      (error) => {
        callback(error);
      }
    );
    return undefined;
  }
  return waitReady().then(() => method.apply(receiver, args));
};

const createReadyAsyncIterator = ({
  receiver,
  method,
  args,
  waitReady
}: {
  receiver: unknown;
  method: (...a: unknown[]) => AsyncIterableIterator<unknown>;
  args: unknown[];
  waitReady: () => Promise<void>;
}): AsyncIterableIterator<unknown> => {
  let innerIteratorPromise: Promise<AsyncIterableIterator<unknown>> | undefined;
  const getInnerIterator = () => {
    innerIteratorPromise ??= waitReady().then(() => method.apply(receiver, args));
    return innerIteratorPromise;
  };
  return {
    async next() {
      return (await getInnerIterator()).next();
    },
    async return(value?: unknown) {
      if (innerIteratorPromise === undefined) {
        return { done: true, value };
      }
      const inner = await innerIteratorPromise;
      return inner.return ? inner.return(value) : { done: true, value };
    },
    async throw(error?: unknown) {
      if (innerIteratorPromise === undefined) {
        throw error;
      }
      const inner = await innerIteratorPromise;
      if (inner.throw) {
        return inner.throw(error);
      }
      throw error;
    },
    [Symbol.asyncIterator]() {
      return this;
    }
  };
};

const wrapCursorForTestReadiness = ({
  cursor,
  waitReady
}: {
  cursor: unknown;
  waitReady: () => Promise<void>;
}): unknown => {
  if (cursor === null || typeof cursor !== 'object') {
    return cursor;
  }
  const target = cursor as Record<PropertyKey, unknown>;

  for (const consumeMethod of TEST_MONGO_CURSOR_CONSUME_METHODS) {
    const originalConsume = target[consumeMethod];
    if (typeof originalConsume !== 'function') {
      continue;
    }

    if (consumeMethod === Symbol.asyncIterator) {
      target[consumeMethod] = function (this: unknown, ...args: unknown[]) {
        return createReadyAsyncIterator({
          receiver: this,
          method: originalConsume as (...a: unknown[]) => AsyncIterableIterator<unknown>,
          args,
          waitReady
        });
      };
      continue;
    }

    target[consumeMethod] = function (this: unknown, ...args: unknown[]) {
      return invokeMethodAfterReady({
        receiver: this,
        method: originalConsume as (...a: unknown[]) => unknown,
        args,
        waitReady
      });
    };
  }

  return cursor;
};

const isModelLike = (value: unknown): value is Model<any> =>
  value !== undefined &&
  value !== null &&
  (typeof value === 'function' || typeof value === 'object');

/**
 * 解析集合实例方法调用目标：
 * - 包装前即为实例自有属性时，调用捕获的原始自有方法；
 * - 包装前为原型继承方法时，执行期动态回溯原型链，确保测试后续通过 `vi.spyOn(proto, method)` 安装的监听与替身不被遮蔽。
 */
const resolveCollectionMethodTarget = ({
  receiver,
  collection,
  methodName,
  hadOwn,
  original
}: {
  receiver: unknown;
  collection: object;
  methodName: string;
  hadOwn: boolean;
  original: (...args: unknown[]) => unknown;
}): ((...args: unknown[]) => unknown) => {
  if (hadOwn) {
    return original;
  }
  const targetObj =
    receiver !== null && receiver !== undefined && typeof receiver === 'object'
      ? receiver
      : collection;
  const proto: unknown = Object.getPrototypeOf(targetObj);
  if (proto !== null && proto !== undefined && typeof proto === 'object') {
    const protoMethod: unknown = Reflect.get(proto, methodName, targetObj);
    if (typeof protoMethod === 'function') {
      return protoMethod as (...args: unknown[]) => unknown;
    }
  }
  return original;
};

/**
 * 通过 MongoDB 驱动原生 `commandStarted` 事件在协议层统一追踪写入集合：
 * - 天然覆盖全部写入入口（Mongoose Model、缓存句柄、`aggregate` 的 `$out`/`$merge`/`.out()`/`.clone().out()`/`options.out`、`db.command`、`renameCollection` 等），无须枚举包装集合或游标方法；
 * - 仅当底层 `MongoClient` 建连时已启用 `monitorCommands: true` 时挂载；未开启的外部连接会在清理阶段自动退化为全库清理保证安全。
 */
const isMonitorableMongoClient = (value: unknown): value is MonitorableMongoClientLike =>
  value !== null &&
  value !== undefined &&
  typeof value === 'object' &&
  Reflect.get(value, 'monitorCommands') === true &&
  typeof Reflect.get(value, 'on') === 'function';

const attachCommandStartedDirtyTracker = ({
  client,
  state
}: {
  client: Mongoose;
  state: TestMongoIndexReadinessState;
}): void => {
  if (state.commandMonitor !== undefined) {
    return;
  }
  const connectionObj: unknown = client.connection;
  if (connectionObj === null || connectionObj === undefined || typeof connectionObj !== 'object') {
    return;
  }
  const getClientFn: unknown = Reflect.get(connectionObj, 'getClient');
  const rawMongoClient: unknown =
    typeof getClientFn === 'function' ? Reflect.apply(getClientFn, connectionObj, []) : undefined;
  if (!isMonitorableMongoClient(rawMongoClient)) {
    return;
  }
  const mongoClient = rawMongoClient;

  const listener = (event: CommandStartedEventLike): void => {
    if (state.cleaningDepth > 0) {
      return;
    }
    const commandName = typeof event.commandName === 'string' ? event.commandName : '';
    if (!commandName) {
      return;
    }
    const lowerName = commandName.toLowerCase();
    const targetDbName = client.connection.db?.databaseName;
    const eventDbName = typeof event.databaseName === 'string' ? event.databaseName : undefined;
    const command = isPlainRecord(event.command) ? event.command : undefined;

    // renameCollection 通过 admin 库下发，按 `<dbName>.<collection>` 精确识别源/目标集合。
    if (lowerName === 'renamecollection' && targetDbName !== undefined) {
      const prefix = `${targetDbName}.`;
      const to = typeof command?.to === 'string' ? command.to : undefined;
      const from =
        typeof command?.renameCollection === 'string' ? command.renameCollection : undefined;
      if (to?.startsWith(prefix)) {
        markCollectionDirty(state, to.slice(prefix.length));
      }
      if (from?.startsWith(prefix)) {
        markCollectionDirty(state, from.slice(prefix.length));
      }
      return;
    }

    // MongoClient.bulkWrite / Connection.bulkWrite 通过 admin 库下发，目标集合位于 `nsInfo[].ns`。
    if (lowerName === 'bulkwrite') {
      const nsInfo = command?.nsInfo;
      if (targetDbName !== undefined && Array.isArray(nsInfo)) {
        const prefix = `${targetDbName}.`;
        let hasUnresolvedNamespace = false;
        for (const entry of nsInfo) {
          const ns = isPlainRecord(entry) && typeof entry.ns === 'string' ? entry.ns : undefined;
          if (ns === undefined) {
            hasUnresolvedNamespace = true;
            break;
          }
          if (ns.startsWith(prefix)) {
            markCollectionDirty(state, ns.slice(prefix.length));
          }
        }
        if (!hasUnresolvedNamespace) {
          return;
        }
      }
      state.needsFullDatabaseCleanup = true;
      state.hasEverDirtied = true;
      return;
    }

    if (targetDbName !== undefined && eventDbName !== undefined && eventDbName !== targetDbName) {
      return;
    }

    if (TEST_MONGO_READONLY_WIRE_COMMANDS.has(lowerName)) {
      return;
    }

    if (lowerName === 'aggregate') {
      if (hasAggregateWriteStage(command?.pipeline)) {
        state.needsFullDatabaseCleanup = true;
        state.hasEverDirtied = true;
      }
      return;
    }

    if (lowerName === 'createindexes' || lowerName === 'create') {
      state.hasEverDirtied = true;
      return;
    }

    if (TEST_MONGO_SINGLE_COLLECTION_WRITE_COMMANDS.has(lowerName)) {
      const targetCollection = command?.[commandName];
      if (typeof targetCollection === 'string' && targetCollection.length > 0) {
        markCollectionDirty(state, targetCollection);
        return;
      }
    }

    // 其余未知或跨集合写命令保守降级为本例全库清理，避免跨用例数据残留。
    state.needsFullDatabaseCleanup = true;
    state.hasEverDirtied = true;
  };

  mongoClient.on('commandStarted', listener);
  state.commandMonitor = { mongoClient, listener };
};

const wrapModelCollectionForTestReadiness = ({
  client,
  state,
  model
}: {
  client: Mongoose;
  state: TestMongoIndexReadinessState;
  model: Model<any>;
}): void => {
  const collection: unknown = model.collection;
  if (collection === undefined || collection === null || typeof collection !== 'object') {
    return;
  }

  if (model.schema.get('autoIndex') !== false) {
    let boundModels = state.collectionModels.get(collection);
    if (boundModels === undefined) {
      boundModels = new Set<Model<any>>();
      state.collectionModels.set(collection, boundModels);
    }
    boundModels.add(model);
  }

  if (state.wrappedReadinessCollections.has(collection)) {
    return;
  }

  const savedDescriptors: SavedMethodDescriptor[] = [];
  const getPendingModels = (): Model<any>[] => {
    const models = state.collectionModels.get(collection);
    if (models === undefined) {
      return [];
    }
    return Array.from(models).filter(
      (boundModel) =>
        boundModel.schema.get('autoIndex') !== false && !state.readyModels.has(boundModel)
    );
  };

  const isFastPathReady = () =>
    testReadinessStates.get(client) !== state ||
    client.connection.readyState !== 1 ||
    getPendingModels().length === 0;

  const waitReady = async (): Promise<void> => {
    const pending = getPendingModels();
    if (pending.length === 0) {
      return;
    }
    await Promise.all(
      pending.map((pendingModel) => ensureModelIndexesReady({ client, state, model: pendingModel }))
    );
  };

  for (const methodName of TEST_MONGO_COLLECTION_ASYNC_BARRIER_METHODS) {
    const original: unknown = Reflect.get(collection, methodName);
    if (typeof original !== 'function') {
      continue;
    }
    const hadOwn = Object.prototype.hasOwnProperty.call(collection, methodName);
    savedDescriptors.push({
      key: methodName,
      hadOwn,
      descriptor: hadOwn ? Object.getOwnPropertyDescriptor(collection, methodName) : undefined
    });
    Reflect.set(collection, methodName, function (this: unknown, ...args: unknown[]) {
      const target = resolveCollectionMethodTarget({
        receiver: this,
        collection,
        methodName,
        hadOwn,
        original: original as (...a: unknown[]) => unknown
      });
      if (isFastPathReady()) {
        return target.apply(this, args);
      }
      return invokeMethodAfterReady({
        receiver: this,
        method: target,
        args,
        waitReady
      });
    });
  }

  for (const methodName of TEST_MONGO_COLLECTION_CURSOR_BARRIER_METHODS) {
    const original: unknown = Reflect.get(collection, methodName);
    if (typeof original !== 'function') {
      continue;
    }
    const hadOwn = Object.prototype.hasOwnProperty.call(collection, methodName);
    savedDescriptors.push({
      key: methodName,
      hadOwn,
      descriptor: hadOwn ? Object.getOwnPropertyDescriptor(collection, methodName) : undefined
    });
    Reflect.set(collection, methodName, function (this: unknown, ...args: unknown[]) {
      const target = resolveCollectionMethodTarget({
        receiver: this,
        collection,
        methodName,
        hadOwn,
        original: original as (...a: unknown[]) => unknown
      });
      if (isFastPathReady()) {
        return target.apply(this, args);
      }
      if (typeof args[args.length - 1] === 'function') {
        return invokeMethodAfterReady({
          receiver: this,
          method: target,
          args,
          waitReady
        });
      }
      const result = target.apply(this, args);
      if (
        result !== null &&
        typeof result === 'object' &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        return waitReady().then(() => result);
      }
      return wrapCursorForTestReadiness({ cursor: result, waitReady });
    });
  }

  state.wrappedReadinessCollections.set(collection, savedDescriptors);
};

const wrapClientModelForTestReadiness = ({
  client,
  state
}: {
  client: Mongoose;
  state: TestMongoIndexReadinessState;
}): void => {
  const wrappedModelFn = new Proxy(state.originalModelFn, {
    apply(target, thisArg, argArray) {
      const model: unknown = Reflect.apply(target, thisArg, argArray);
      if (isModelLike(model)) {
        wrapModelCollectionForTestReadiness({ client, state, model });
        if (model.schema?.get('autoIndex') !== false && client.connection.readyState === 1) {
          void ensureModelIndexesReady({ client, state, model }).catch(() => undefined);
        }
      }
      return model;
    }
  });

  (client as { model: Mongoose['model'] }).model = wrappedModelFn;
};

/** 为测试客户端显式确保当前已注册模型的索引全部就绪；若已启用就绪屏障则自动跳过已完成模型。 */
export const ensureTestMongoIndexes = async (
  clients: readonly (Mongoose | undefined)[]
): Promise<void> => {
  const uniqueClients = dedupeMongoClients(clients);
  const tasks: Promise<void>[] = [];

  for (const client of uniqueClients) {
    if (client.connection.readyState !== 1) {
      continue;
    }
    const state = testReadinessStates.get(client);
    for (const model of Object.values(client.models)) {
      if (model.schema.get('autoIndex') === false) {
        continue;
      }
      if (state !== undefined) {
        wrapModelCollectionForTestReadiness({ client, state, model });
        tasks.push(ensureModelIndexesReady({ client, state, model }));
      } else {
        tasks.push(model.createIndexes().then(() => undefined));
      }
    }
  }

  await Promise.all(tasks);
};

/** 启用共享的测试态 Mongo 索引就绪契约与脏集合追踪（主仓、Pro 与集成测试装配层统一入口）。 */
export const enableTestMongoIndexReadiness = async (
  clients: readonly (Mongoose | undefined)[]
): Promise<void> => {
  const uniqueClients = dedupeMongoClients(clients);

  for (const client of uniqueClients) {
    let state = testReadinessStates.get(client);
    if (state === undefined) {
      state = {
        readyModels: new WeakSet<Model<any>>(),
        inFlight: new WeakMap<Model<any>, Promise<void>>(),
        collectionModels: new Map<object, Set<Model<any>>>(),
        wrappedReadinessCollections: new Map<object, SavedMethodDescriptor[]>(),
        dirtyCollectionNames: new Set<string>(),
        needsFullDatabaseCleanup: false,
        hasEverDirtied: false,
        cleaningDepth: 0,
        originalModelFn: client.model
      };
      testReadinessStates.set(client, state);
      wrapClientModelForTestReadiness({ client, state });
    }
    attachCommandStartedDirtyTracker({ client, state });
    for (const model of Object.values(client.models)) {
      wrapModelCollectionForTestReadiness({ client, state, model });
    }
  }

  await ensureTestMongoIndexes(uniqueClients);
};

const clearCollectionDocuments = async ({
  collection,
  onCleared
}: {
  collection: { deleteMany: (filter: Record<string, never>) => Promise<unknown> };
  onCleared?: () => void;
}): Promise<void> => {
  try {
    await collection.deleteMany({});
    onCleared?.();
  } catch (error: unknown) {
    if (isNamespaceNotFoundError(error)) {
      onCleared?.();
      return;
    }
    throw error;
  }
};

/**
 * 仅清理本用例实际发生写入的脏集合文档，避免每个用例结束调用 `listCollections()` 与全库空删。
 * 若客户端未启用 `monitorCommands` 或执行了跨集合/聚合写入，则安全降级为当前隔离库全量清理；
 * 忽略 `NamespaceNotFound`（集合尚未落盘），其他清理错误直接抛出并保留脏态以便重试。
 */
export const clearTestMongoDirtyCollections = async (
  clients: readonly (Mongoose | undefined)[]
): Promise<void> => {
  const uniqueClients = dedupeMongoClients(clients);

  await Promise.all(
    uniqueClients.map(async (client) => {
      const database = client.connection.db;
      if (!database || client.connection.readyState !== 1) return;

      const state = testReadinessStates.get(client);
      const runFullDatabaseCleanup = async (): Promise<void> => {
        const collections = await database.collections();
        await Promise.all(
          collections
            .filter((collection) => !collection.collectionName.startsWith('system.'))
            .map((collection) => clearCollectionDocuments({ collection }))
        );
      };

      if (state === undefined || state.commandMonitor === undefined) {
        await runFullDatabaseCleanup();
        return;
      }

      state.cleaningDepth += 1;
      try {
        if (state.needsFullDatabaseCleanup) {
          await runFullDatabaseCleanup();
          state.needsFullDatabaseCleanup = false;
          state.dirtyCollectionNames.clear();
          return;
        }

        if (state.dirtyCollectionNames.size === 0) {
          return;
        }

        const dirtyNames = Array.from(state.dirtyCollectionNames);
        await Promise.all(
          dirtyNames.map((name) =>
            clearCollectionDocuments({
              collection: database.collection(name),
              // 仅在清理成功后移出脏集合，避免异常后残留数据被静默跳过。
              onCleared: () => {
                state.dirtyCollectionNames.delete(name);
              }
            })
          )
        );
      } finally {
        state.cleaningDepth -= 1;
      }
    })
  );
};

/** 返回指定客户端自启用追踪以来是否发生过写入或建表/建索引（未启用命令监听时保守返回 `true`），用于跳过无写入测试文件的 `dropDatabase()`。 */
export const hasTestMongoEverDirtied = (clients: readonly (Mongoose | undefined)[]): boolean => {
  for (const client of dedupeMongoClients(clients)) {
    const state = testReadinessStates.get(client);
    if (state === undefined || state.commandMonitor === undefined || state.hasEverDirtied) {
      return true;
    }
  }
  return false;
};

/** 清理并恢复测试客户端上的 `client.model`、集合索引就绪拦截与 `commandStarted` 监听。 */
export const disableTestMongoIndexReadiness = (
  clients: readonly (Mongoose | undefined)[]
): void => {
  for (const client of dedupeMongoClients(clients)) {
    const state = testReadinessStates.get(client);
    if (state === undefined) {
      continue;
    }
    if (state.commandMonitor !== undefined) {
      const { mongoClient, listener } = state.commandMonitor;
      if (typeof mongoClient.off === 'function') {
        mongoClient.off('commandStarted', listener);
      } else if (typeof mongoClient.removeListener === 'function') {
        mongoClient.removeListener('commandStarted', listener);
      }
      state.commandMonitor = undefined;
    }
    for (const [collection, savedDescriptors] of state.wrappedReadinessCollections) {
      restoreSavedDescriptors(collection as Record<PropertyKey, unknown>, savedDescriptors);
    }
    state.wrappedReadinessCollections.clear();
    state.collectionModels.clear();
    state.dirtyCollectionNames.clear();
    (client as { model: Mongoose['model'] }).model = state.originalModelFn;
    testReadinessStates.delete(client);
  }
};

/**
 * 清理指定 `Mongoose` 客户端上由 `@fastgpt/dal` `mongoModelBinder` 注册的 Model，
 * 供测试在 `vi.resetModules()` 重载 Schema 声明时同步重置连接上的模型生命周期，
 * 避免持久连接残留旧 Schema 实例导致跨模块图冲突，且不影响 `beforeAll` 注册的存量模型。
 */
export const clearTestDalMongoModels = (clients: readonly (Mongoose | undefined)[]): void => {
  for (const client of dedupeMongoClients(clients)) {
    const state = testReadinessStates.get(client);
    for (const [modelName, model] of Object.entries(client.models)) {
      if (Reflect.get(model, DAL_MANAGED_MONGO_MODEL_SYMBOL) !== true) {
        continue;
      }
      if (state !== undefined) {
        const collection: unknown = model.collection;
        if (collection !== undefined && collection !== null && typeof collection === 'object') {
          state.collectionModels.get(collection)?.delete(model);
        }
      }
      client.deleteModel(modelName);
    }
  }
};

/**
 * 递归收集错误对象及其 `cause` / `writeErrors` / `errors` 子节点上的驱动错误码（`code` / `errno`），
 * 供契约测试对 Mongo / OceanBase 原生驱动异常断言具体错误码与主键冲突归因。
 */
export const collectTestErrorCodes = (value: unknown): unknown[] => {
  const codes: unknown[] = [];
  const seen = new Set<unknown>();
  const visit = (current: unknown): void => {
    if (
      current === null ||
      current === undefined ||
      typeof current !== 'object' ||
      seen.has(current)
    ) {
      return;
    }
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (record.code !== undefined) codes.push(record.code);
    if (record.errno !== undefined) codes.push(record.errno);
    if (Array.isArray(record.writeErrors)) {
      for (const writeError of record.writeErrors) visit(writeError);
    }
    if (Array.isArray(record.errors)) {
      for (const nestedError of record.errors) visit(nestedError);
    }
    if (record.cause !== undefined) visit(record.cause);
  };
  visit(value);
  return codes;
};

// ============================================================================
// 测试底座双引擎参数化（FASTGPT_TEST_DB_DIALECT=mongo|oceanbase）与隔离套件管理
// ============================================================================

export type TestDbDialectConfig =
  | {
      dialect: 'mongo';
      oceanBaseUri?: string;
      oceanBaseLogUri?: string;
      requireOceanBase: boolean;
      eagerOceanBaseDdls: boolean;
    }
  | {
      dialect: 'oceanbase';
      oceanBaseUri: string;
      oceanBaseLogUri?: string;
      requireOceanBase: boolean;
      eagerOceanBaseDdls: boolean;
    };

/**
 * 解析并严格校验测试数据库方言环境变量（供 `globalSetup`、`setup` 与测试夹具统一复用）。
 *
 * - `FASTGPT_TEST_DB_DIALECT` 缺省或为空时默认为 `'mongo'`，保持存量测试 100% 兼容；
 * - 非法方言值（含大小写不一致如 `'MONGO'` 或未知引擎）立即抛 `DbConfigurationError`；
 * - `FASTGPT_TEST_DB_DIALECT=oceanbase` 或 `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 缺少非空
 *   `FASTGPT_TEST_OCEANBASE_URI` 时 fail-closed 抛 `DbConfigurationError`；
 * - 可选读取 `FASTGPT_TEST_OCEANBASE_LOG_URI`（与主 URI 不同则启用 `separate` 日志库）
 *   与 `FASTGPT_TEST_OCEANBASE_EAGER_DDL=1`（关闭按需惰性建表，改为初始化时全量建表）。
 */
export const resolveTestDbDialectConfig = (
  env: Record<string, string | undefined> = process.env
): TestDbDialectConfig => {
  const rawDialect = env.FASTGPT_TEST_DB_DIALECT?.trim() ?? '';
  const oceanBaseUri = env.FASTGPT_TEST_OCEANBASE_URI?.trim() || undefined;
  const oceanBaseLogUri = env.FASTGPT_TEST_OCEANBASE_LOG_URI?.trim() || undefined;
  const requireOceanBase = env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';
  const eagerOceanBaseDdls = env.FASTGPT_TEST_OCEANBASE_EAGER_DDL === '1';

  if (rawDialect !== '' && rawDialect !== 'mongo' && rawDialect !== 'oceanbase') {
    throw new DbConfigurationError(
      `Invalid FASTGPT_TEST_DB_DIALECT "${rawDialect}". Expected "mongo" or "oceanbase".`
    );
  }

  if (rawDialect === 'oceanbase') {
    if (oceanBaseUri === undefined) {
      throw new DbConfigurationError(
        'FASTGPT_TEST_DB_DIALECT=oceanbase requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
      );
    }
    return {
      dialect: 'oceanbase',
      oceanBaseUri,
      oceanBaseLogUri,
      requireOceanBase,
      eagerOceanBaseDdls
    };
  }

  if (requireOceanBase && oceanBaseUri === undefined) {
    throw new DbConfigurationError(
      'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
    );
  }

  return {
    dialect: 'mongo',
    oceanBaseUri,
    oceanBaseLogUri,
    requireOceanBase,
    eagerOceanBaseDdls
  };
};

const SAFE_OB_IDENTIFIER_RE = /^[a-z0-9_]+$/;
const MAX_OB_IDENTIFIER_BYTES = 64;

const assertSafeOceanBaseIdentifier = (value: string, label: string): string => {
  if (
    !SAFE_OB_IDENTIFIER_RE.test(value) ||
    Buffer.byteLength(value, 'utf8') > MAX_OB_IDENTIFIER_BYTES
  ) {
    throw new DbConfigurationError(
      `Invalid OceanBase test identifier for ${label}: expected /^[a-z0-9_]+$/ within ${MAX_OB_IDENTIFIER_BYTES} bytes`
    );
  }
  return value;
};

const TEST_SUITE_TABLE_REF_RE =
  /\b(?:FROM|JOIN|INTO|UPDATE|TABLE|DESCRIBE|DESC)\s+(?:(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)?(?:`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))/gi;
const TEST_SUITE_CLAUSE_STOP_RE =
  /\b(?:WHERE|SET|ON|USING|JOIN|INNER|LEFT|RIGHT|CROSS|NATURAL|GROUP|HAVING|ORDER|LIMIT|UNION|VALUES|SELECT)\b|[);]/i;
const TEST_SUITE_COMMA_TABLE_ITEM_RE =
  /^\s*(?:(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)?(?:`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))/;
const TEST_SUITE_MUTATING_KEYWORDS = new Set([
  'INSERT',
  'REPLACE',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'LOAD'
]);

const buildOceanBaseDdlMap = (ddls: readonly string[]): Map<string, string[]> => {
  const map = new Map<string, string[]>();
  for (const ddl of ddls) {
    const trimmed = ddl.trim();
    if (trimmed.length === 0) continue;
    for (const tableName of parseOceanBaseCreateTableNames(trimmed)) {
      const existing = map.get(tableName) ?? [];
      if (!existing.includes(trimmed)) {
        existing.push(trimmed);
      }
      map.set(tableName, existing);
    }
  }
  return map;
};

const extractCommaSeparatedTables = (
  segment: string,
  knownTables: ReadonlySet<string>,
  target: Set<string>
): void => {
  const stopMatch = TEST_SUITE_CLAUSE_STOP_RE.exec(segment);
  const clause = stopMatch ? segment.slice(0, stopMatch.index) : segment;
  for (const part of clause.split(',')) {
    const match = TEST_SUITE_COMMA_TABLE_ITEM_RE.exec(part);
    const tableName = match?.[1] ?? match?.[2];
    if (tableName && knownTables.has(tableName)) {
      target.add(tableName);
    }
  }
};

const extractReferencedOceanBaseTables = (
  strippedSql: string,
  knownTables: ReadonlySet<string>
): string[] => {
  const found = new Set<string>();
  for (const match of strippedSql.matchAll(TEST_SUITE_TABLE_REF_RE)) {
    const tableName = match[1] ?? match[2];
    if (tableName && knownTables.has(tableName)) {
      found.add(tableName);
    }
  }
  for (const match of strippedSql.matchAll(/\bFROM\s+/gi)) {
    extractCommaSeparatedTables(
      strippedSql.slice((match.index ?? 0) + match[0].length),
      knownTables,
      found
    );
  }
  for (const match of strippedSql.matchAll(/\bUPDATE\s+(?:LOW_PRIORITY\s+)?(?:IGNORE\s+)?/gi)) {
    extractCommaSeparatedTables(
      strippedSql.slice((match.index ?? 0) + match[0].length),
      knownTables,
      found
    );
  }
  return Array.from(found);
};

const analyzeOceanBaseMutation = (
  sqlText: string,
  knownTables: ReadonlySet<string>
): { mutating: boolean; tables: string[] } => {
  const stripped = stripOceanBaseSqlCommentsAndStrings(sqlText).trimStart();
  const leadingKeyword = stripped.match(/^([A-Za-z]+)/)?.[1]?.toUpperCase();
  if (leadingKeyword === undefined) {
    return { mutating: false, tables: [] };
  }

  if (leadingKeyword === 'WITH') {
    if (!/\b(?:INSERT|REPLACE|UPDATE|DELETE)\b/i.test(stripped)) {
      return { mutating: false, tables: [] };
    }
    return { mutating: true, tables: extractReferencedOceanBaseTables(stripped, knownTables) };
  }

  if (!TEST_SUITE_MUTATING_KEYWORDS.has(leadingKeyword)) {
    return { mutating: false, tables: [] };
  }

  if (leadingKeyword === 'INSERT' || leadingKeyword === 'REPLACE') {
    const match = stripped.match(
      /^(?:INSERT|REPLACE)(?:\s+(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY|IGNORE))*\s+(?:INTO\s+)?(?:(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)?(?:`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))/i
    );
    const tableName = match?.[1] ?? match?.[2];
    return {
      mutating: true,
      tables: tableName && knownTables.has(tableName) ? [tableName] : []
    };
  }

  if (leadingKeyword === 'TRUNCATE') {
    const match = stripped.match(
      /^TRUNCATE\s+(?:TABLE\s+)?(?:(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)?(?:`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))/i
    );
    const tableName = match?.[1] ?? match?.[2];
    return {
      mutating: true,
      tables: tableName && knownTables.has(tableName) ? [tableName] : []
    };
  }

  if (leadingKeyword === 'LOAD') {
    const match = stripped.match(
      /\bINTO\s+TABLE\s+(?:(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)?(?:`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))/i
    );
    const tableName = match?.[1] ?? match?.[2];
    return {
      mutating: true,
      tables: tableName && knownTables.has(tableName) ? [tableName] : []
    };
  }

  if (leadingKeyword === 'UPDATE') {
    const body = stripped.replace(/^UPDATE(?:\s+(?:LOW_PRIORITY|IGNORE))*\s+/i, '');
    const setIdx = body.search(/\bSET\b/i);
    const tableSlice = setIdx >= 0 ? body.slice(0, setIdx) : body;
    const found = new Set<string>();
    extractCommaSeparatedTables(tableSlice, knownTables, found);
    for (const match of tableSlice.matchAll(
      /\bJOIN\s+(?:(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)?(?:`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))/gi
    )) {
      const tableName = match[1] ?? match[2];
      if (tableName && knownTables.has(tableName)) {
        found.add(tableName);
      }
    }
    return { mutating: true, tables: Array.from(found) };
  }

  // DELETE（兼容单表、多表别名 `DELETE a FROM t1 a JOIN t2 b` 与 `USING` 语法）
  const fromMatch = /\b(?:FROM|USING)\s+/i.exec(stripped);
  if (!fromMatch) {
    return { mutating: true, tables: [] };
  }
  const rest = stripped.slice(fromMatch.index + fromMatch[0].length);
  const stopIdx = rest.search(/\b(?:WHERE|ORDER|GROUP|HAVING|LIMIT)\b|;/i);
  const tableSlice = stopIdx >= 0 ? rest.slice(0, stopIdx) : rest;
  return {
    mutating: true,
    tables: extractReferencedOceanBaseTables(`FROM ${tableSlice}`, knownTables)
  };
};

const isOceanBaseTableNotFoundError = (error: unknown): boolean => {
  const codes = collectTestErrorCodes(error);
  return codes.includes(1146) || codes.includes('ER_NO_SUCH_TABLE');
};

const patchOceanBaseSuiteExecutor = (
  executor: ReturnType<Kysely<any>['getExecutor']>,
  beforeQuery: (compiledQuery: CompiledQuery) => Promise<void>
): (() => void) => {
  const execDescriptor = Object.getOwnPropertyDescriptor(executor, 'executeQuery');
  const streamDescriptor = Object.getOwnPropertyDescriptor(executor, 'stream');
  const originalExecuteQuery = executor.executeQuery.bind(executor);
  const originalStream = executor.stream.bind(executor);

  const patchedExecuteQuery: typeof executor.executeQuery = async <R>(
    compiledQuery: CompiledQuery<R>,
    options?: Parameters<typeof executor.executeQuery>[1]
  ): Promise<QueryResult<R>> => {
    await beforeQuery(compiledQuery);
    return originalExecuteQuery(compiledQuery, options);
  };

  const patchedStream: typeof executor.stream = async function* <R>(
    compiledQuery: CompiledQuery,
    chunkSize: number,
    options?: Parameters<typeof executor.stream>[2]
  ): AsyncIterableIterator<QueryResult<R>> {
    await beforeQuery(compiledQuery);
    yield* originalStream<R>(compiledQuery, chunkSize, options);
  };

  executor.executeQuery = patchedExecuteQuery;
  executor.stream = patchedStream;

  return () => {
    if (execDescriptor !== undefined) {
      Object.defineProperty(executor, 'executeQuery', execDescriptor);
    } else {
      Reflect.deleteProperty(executor, 'executeQuery');
    }
    if (streamDescriptor !== undefined) {
      Object.defineProperty(executor, 'stream', streamDescriptor);
    } else {
      Reflect.deleteProperty(executor, 'stream');
    }
  };
};

export type OceanBaseProvisionedTestRun = {
  dbPrefix: string;
  teardown: () => Promise<void>;
};

const dropOceanBaseDatabasesByPrefix = async ({
  uri,
  dbPrefix,
  escapeLike,
  poolLabel
}: {
  uri: string;
  dbPrefix: string;
  escapeLike: (value: string) => string;
  poolLabel: string;
}): Promise<void> => {
  const { createPool } = await import('mysql2');
  const pool = createPool({ uri, connectionLimit: 2 }).promise();
  const failedDrops: string[] = [];
  const dropErrors: unknown[] = [];
  try {
    const likePattern = `${escapeLike(`${dbPrefix}_`)}%`;
    const [rows] = await pool.query(
      "SELECT SCHEMA_NAME AS schema_name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ? OR SCHEMA_NAME LIKE ? ESCAPE '!'",
      [dbPrefix, likePattern]
    );
    const records = Array.isArray(rows) ? rows : [];
    for (const row of records) {
      const schemaName =
        isPlainRecord(row) && typeof row.schema_name === 'string' ? row.schema_name : '';
      if (
        (schemaName === dbPrefix || schemaName.startsWith(`${dbPrefix}_`)) &&
        SAFE_OB_IDENTIFIER_RE.test(schemaName)
      ) {
        try {
          await pool.query(`DROP DATABASE IF EXISTS \`${schemaName}\``);
        } catch (error) {
          // 单库删除失败时继续尝试其余目标库，全部完成后统一上报残留。
          failedDrops.push(`${poolLabel}.${schemaName}`);
          dropErrors.push(error);
        }
      }
    }
  } finally {
    await pool.end().catch(() => undefined);
  }
  if (failedDrops.length > 0) {
    throw new AggregateError(
      dropErrors,
      `Failed to drop OceanBase test databases for prefix "${dbPrefix}": ${failedDrops.join(', ')}`
    );
  }
};

/**
 * 在 Vitest `globalSetup` 阶段校验 OceanBase/SeekDB 连通性并分配本轮测试运行专属数据库前缀；
 * `teardown()` 按精确前缀枚举并删除本轮所有 Worker 主/日志隔离库，避免残留或误删其他库。
 */
export const provisionOceanBaseTestRun = async ({
  uri,
  logUri
}: {
  uri: string;
  logUri?: string;
}): Promise<OceanBaseProvisionedTestRun> => {
  const normalizedUri = uri.trim();
  if (normalizedUri.length === 0) {
    throw new DbConfigurationError('OceanBase test uri must be a non-empty string');
  }
  const normalizedLogUri = logUri?.trim() || undefined;
  const distinctLogUri =
    normalizedLogUri !== undefined && normalizedLogUri !== normalizedUri
      ? normalizedLogUri
      : undefined;

  const [{ createPool }, { escapeOceanBaseLikePattern }] = await Promise.all([
    import('mysql2'),
    import('../db/oceanbase/base')
  ]);

  const probeServer = async (targetUri: string, envLabel: string): Promise<void> => {
    const pool = createPool({ uri: targetUri, connectionLimit: 1 }).promise();
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new DbConfigurationError(
        `Failed to connect to OceanBase test server (${envLabel})`,
        error
      );
    } finally {
      await pool.end().catch(() => undefined);
    }
  };

  await probeServer(normalizedUri, 'FASTGPT_TEST_OCEANBASE_URI');
  if (distinctLogUri !== undefined) {
    await probeServer(distinctLogUri, 'FASTGPT_TEST_OCEANBASE_LOG_URI');
  }

  const dbPrefix = assertSafeOceanBaseIdentifier(
    buildWorkerIsolatedDatabaseName('fg_t_ob'),
    'dbPrefix'
  );

  const teardownTargets: Array<{ poolLabel: string; uri: string }> = [
    { poolLabel: 'main', uri: normalizedUri },
    ...(distinctLogUri !== undefined ? [{ poolLabel: 'log', uri: distinctLogUri }] : [])
  ];

  let teardownPromise: Promise<void> | undefined;
  const teardown = (): Promise<void> => {
    if (teardownPromise === undefined) {
      const current = (async () => {
        const failures: Array<{ poolLabel: string; error: unknown }> = [];
        for (const target of teardownTargets) {
          try {
            await dropOceanBaseDatabasesByPrefix({
              uri: target.uri,
              dbPrefix,
              escapeLike: escapeOceanBaseLikePattern,
              poolLabel: target.poolLabel
            });
          } catch (error) {
            failures.push({ poolLabel: target.poolLabel, error });
          }
        }
        const [singleFailure] = failures;
        if (failures.length === 1 && singleFailure !== undefined) {
          throw singleFailure.error;
        }
        if (failures.length > 1) {
          throw new AggregateError(
            failures.map((item) => item.error),
            `Failed to tear down OceanBase test databases for prefix "${dbPrefix}" across pools: ${failures.map((item) => item.poolLabel).join(', ')}`
          );
        }
      })();
      teardownPromise = current;
      // 清理失败时不固化 rejected Promise，便于故障解除后再次调用补清；成功后仍复用结果保持幂等。
      current.catch(() => {
        if (teardownPromise === current) {
          teardownPromise = undefined;
        }
      });
    }
    return teardownPromise;
  };

  return { dbPrefix, teardown };
};

export type CreateOceanBaseTestSuiteOptions = {
  uri: string;
  dbPrefix: string;
  ddls: readonly string[];
  logUri?: string;
  eagerCreateDdls?: boolean;
  maxConnections?: number;
};

export type OceanBaseTestSuiteHandle = {
  dialect: 'oceanbase';
  mainDbName: string;
  logDbName?: string;
  mainWriteUrl: string;
  logWriteUrl?: string;
  /** 在非事务引导连接上幂等建表（不会隐式提交测试活跃事务）。 */
  ensureTables: (tables: readonly string[], datasource?: DbDatasource) => Promise<void>;
  /** 仅清空本用例实际写入过的脏表（与 `clearTestMongoDirtyCollections` 对称）；单表清理失败保留脏态并抛出。 */
  clearDirtyTables: () => Promise<void>;
  /** 通过当前测试套执行器写入原始行，自动触发惰性建表与脏表追踪。 */
  insertRawRow: (params: {
    table: string;
    row: Record<string, unknown>;
    datasource?: DbDatasource;
  }) => Promise<void>;
  getCreatedTables: (datasource?: DbDatasource) => string[];
  getDirtyTables: (datasource?: DbDatasource) => string[];
  close: () => Promise<void>;
};

/**
 * 为 `test/setup.ts` 与 `pro/admin/test/support/setup.ts` 装配纯 OceanBase 测试运行态（零 `fallbackMongo`）：
 * - 按 Vitest Worker 分配 `${dbPrefix}_p<worker>` 隔离库（独立 `logUri` 时额外分配 `_log_p<worker>`）；
 * - 拦截 `executeQuery` 与 `stream`（含 `runInTransaction` 活跃事务连接），在非事务引导池上按需惰性建表
 *   （避免每轮测试无谓全量执行 100+ `CREATE TABLE` 且不在测试事务内触发隐式提交）；
 * - 仅追踪写语句命中的脏表，`onTestFinished` 精准 `DELETE FROM` 并在 `close()` 释放全部句柄（由 `globalSetup` 统一删库）。
 */
export const createOceanBaseTestSuite = async ({
  uri,
  dbPrefix,
  ddls,
  logUri,
  eagerCreateDdls = false,
  maxConnections = 10
}: CreateOceanBaseTestSuiteOptions): Promise<OceanBaseTestSuiteHandle> => {
  await closeDbRuntime();

  const normalizedUri = uri.trim();
  const normalizedLogUri = logUri?.trim() || undefined;
  const distinctLogUri =
    normalizedLogUri !== undefined && normalizedLogUri !== normalizedUri
      ? normalizedLogUri
      : undefined;
  const safePrefix = assertSafeOceanBaseIdentifier(dbPrefix, 'dbPrefix');
  const workerToken = getWorkerToken().toLowerCase();
  const mainDbName = assertSafeOceanBaseIdentifier(`${safePrefix}_p${workerToken}`, 'mainDbName');
  const logDbName =
    distinctLogUri !== undefined
      ? assertSafeOceanBaseIdentifier(`${safePrefix}_log_p${workerToken}`, 'logDbName')
      : undefined;

  const [{ createPool }, { createOceanBaseRuntimeDeps }, { sql }] = await Promise.all([
    import('mysql2'),
    import('../db/oceanbase/runtime'),
    import('kysely')
  ]);

  const ensureDatabaseExists = async (serverUri: string, targetDbName: string): Promise<void> => {
    const adminPool = createPool({ uri: serverUri, connectionLimit: 1 }).promise();
    try {
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${targetDbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );
    } finally {
      await adminPool.end().catch(() => undefined);
    }
  };

  await ensureDatabaseExists(normalizedUri, mainDbName);
  if (distinctLogUri !== undefined && logDbName !== undefined) {
    await ensureDatabaseExists(distinctLogUri, logDbName);
  }

  const mainWriteUrl = withDatabaseNameInUrl(normalizedUri, mainDbName);
  const logWriteUrl =
    distinctLogUri !== undefined && logDbName !== undefined
      ? withDatabaseNameInUrl(distinctLogUri, logDbName)
      : undefined;

  const ddlByTable = buildOceanBaseDdlMap(ddls);
  const knownTables = new Set<string>(ddlByTable.keys());

  const bootstrapDeps = createOceanBaseRuntimeDeps({
    mainWriteUrl,
    logWriteUrl,
    maxConnections: 2
  });
  const runtimeDeps = createOceanBaseRuntimeDeps({
    mainWriteUrl,
    logWriteUrl,
    maxConnections
  });

  const bootstrapDbs: Record<DbDatasource, Kysely<any>> = {
    main: bootstrapDeps.oceanBaseExecutorResolver({ datasource: 'main' }),
    log: bootstrapDeps.oceanBaseExecutorResolver({ datasource: 'log' })
  };

  const createdByDs: Record<DbDatasource, Set<string>> = {
    main: new Set<string>(),
    log: new Set<string>()
  };
  const dirtyByDs: Record<DbDatasource, Set<string>> = {
    main: new Set<string>(),
    log: new Set<string>()
  };
  const needsFullCleanupByDs: Record<DbDatasource, boolean> = {
    main: false,
    log: false
  };
  const inFlightCreates = new Map<string, Promise<void>>();
  let cleaningDepth = 0;

  const resolvePhysicalDs = (datasource: DbDatasource): DbDatasource =>
    datasource === 'log' && logWriteUrl !== undefined ? 'log' : 'main';

  const ensureTables = async (
    tables: readonly string[],
    datasource: DbDatasource = 'main'
  ): Promise<void> => {
    const physicalDs = resolvePhysicalDs(datasource);
    const createdSet = createdByDs[physicalDs];
    const targetDb = bootstrapDbs[physicalDs];

    for (const tableName of tables) {
      if (createdSet.has(tableName)) continue;
      const tableDdls = ddlByTable.get(tableName);
      if (!tableDdls || tableDdls.length === 0) continue;

      const flightKey = `${physicalDs}:${tableName}`;
      let pending = inFlightCreates.get(flightKey);
      if (pending === undefined) {
        pending = (async () => {
          for (const ddl of tableDdls) {
            await sql.raw(ddl).execute(targetDb);
          }
          createdSet.add(tableName);
        })().finally(() => {
          inFlightCreates.delete(flightKey);
        });
        inFlightCreates.set(flightKey, pending);
      }
      await pending;
    }
  };

  let primaryRuntime: DbRuntime | undefined;
  let originalGetResolver: DbRuntime['getOceanBaseExecutorResolver'] | undefined;
  const restorers: Array<() => void> = [];
  const wrappedExecutors = new WeakSet<object>();

  try {
    primaryRuntime = configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl,
      ...(logWriteUrl !== undefined ? { logWriteUrl } : {}),
      ...runtimeDeps
    });

    originalGetResolver = primaryRuntime.getOceanBaseExecutorResolver;
    const boundGetResolver = originalGetResolver.bind(primaryRuntime);

    primaryRuntime.getOceanBaseExecutorResolver = () => {
      const realResolver = boundGetResolver();
      return (args) => {
        const physicalDs = resolvePhysicalDs(args.datasource);
        const db = realResolver(args) as Kysely<any>;
        const executor = db.getExecutor();
        if (!wrappedExecutors.has(executor)) {
          wrappedExecutors.add(executor);
          const restore = patchOceanBaseSuiteExecutor(executor, async (compiledQuery) => {
            const stripped = stripOceanBaseSqlCommentsAndStrings(compiledQuery.sql);
            const referenced = extractReferencedOceanBaseTables(stripped, knownTables);
            if (referenced.length > 0) {
              await ensureTables(referenced, physicalDs);
            }
            if (cleaningDepth === 0) {
              const mutation = analyzeOceanBaseMutation(compiledQuery.sql, knownTables);
              if (mutation.mutating) {
                if (mutation.tables.length > 0) {
                  for (const table of mutation.tables) {
                    dirtyByDs[physicalDs].add(table);
                  }
                } else {
                  needsFullCleanupByDs[physicalDs] = true;
                }
              }
            }
          });
          // 仅持有池级执行器的恢复句柄，避免高频事务测试滞留已关闭的 trx 实例直至 afterAll。
          if (args.nativeTx === undefined) {
            restorers.push(restore);
          }
        }
        return db;
      };
    };

    if (eagerCreateDdls) {
      await ensureTables(Array.from(knownTables), 'main');
      if (logWriteUrl !== undefined) {
        await ensureTables(Array.from(knownTables), 'log');
      }
    }

    const clearDatasourceDirtyTables = async (physicalDs: DbDatasource): Promise<void> => {
      const dirtySet = dirtyByDs[physicalDs];
      const targets = needsFullCleanupByDs[physicalDs]
        ? Array.from(createdByDs[physicalDs])
        : Array.from(dirtySet);
      if (targets.length === 0) {
        needsFullCleanupByDs[physicalDs] = false;
        return;
      }

      const targetDb = bootstrapDbs[physicalDs];
      let firstError: unknown;
      for (const table of targets) {
        try {
          await sql.raw(`DELETE FROM \`${table}\``).execute(targetDb);
          dirtySet.delete(table);
        } catch (error) {
          if (isOceanBaseTableNotFoundError(error)) {
            dirtySet.delete(table);
            continue;
          }
          // 保留失败表的脏状态，防止静默跳过残留数据。
          firstError ??= error;
        }
      }
      if (firstError !== undefined) {
        throw firstError;
      }
      if (needsFullCleanupByDs[physicalDs]) {
        needsFullCleanupByDs[physicalDs] = false;
      }
    };

    const clearDirtyTables = async (): Promise<void> => {
      cleaningDepth += 1;
      try {
        await clearDatasourceDirtyTables('main');
        if (logWriteUrl !== undefined) {
          await clearDatasourceDirtyTables('log');
        }
      } finally {
        cleaningDepth -= 1;
      }
    };

    const insertRawRow: OceanBaseTestSuiteHandle['insertRawRow'] = async ({
      table,
      row,
      datasource = 'main'
    }) => {
      const physicalDs = resolvePhysicalDs(datasource);
      await ensureTables([table], physicalDs);
      const targetDb = runtimeDeps.oceanBaseExecutorResolver({ datasource: physicalDs });
      if (knownTables.has(table)) {
        dirtyByDs[physicalDs].add(table);
      } else {
        needsFullCleanupByDs[physicalDs] = true;
      }
      await targetDb.insertInto(table).values(row).execute();
    };

    let closePromise: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closePromise ??= (async () => {
        let cleanupError: unknown;
        try {
          await clearDirtyTables();
        } catch (error) {
          cleanupError = error;
        }
        if (primaryRuntime !== undefined && originalGetResolver !== undefined) {
          primaryRuntime.getOceanBaseExecutorResolver = originalGetResolver;
        }
        for (let index = restorers.length - 1; index >= 0; index -= 1) {
          restorers[index]?.();
        }
        restorers.length = 0;

        const closeResults = await Promise.allSettled([
          primaryRuntime !== undefined ? closeOwnedDbRuntime(primaryRuntime) : Promise.resolve(),
          bootstrapDeps.closeHandler()
        ]);
        if (cleanupError !== undefined) {
          throw cleanupError;
        }
        const firstRejected = closeResults.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        );
        if (firstRejected !== undefined) {
          throw firstRejected.reason;
        }
      })();
      return closePromise;
    };

    return {
      dialect: 'oceanbase',
      mainDbName,
      logDbName,
      mainWriteUrl,
      logWriteUrl,
      ensureTables,
      clearDirtyTables,
      insertRawRow,
      getCreatedTables: (datasource = 'main') =>
        Array.from(createdByDs[resolvePhysicalDs(datasource)]),
      getDirtyTables: (datasource = 'main') => Array.from(dirtyByDs[resolvePhysicalDs(datasource)]),
      close
    };
  } catch (error) {
    if (primaryRuntime !== undefined && originalGetResolver !== undefined) {
      primaryRuntime.getOceanBaseExecutorResolver = originalGetResolver;
    }
    for (let index = restorers.length - 1; index >= 0; index -= 1) {
      restorers[index]?.();
    }
    if (primaryRuntime !== undefined) {
      await closeOwnedDbRuntime(primaryRuntime).catch(() => undefined);
    } else {
      await runtimeDeps.closeHandler().catch(() => undefined);
    }
    await bootstrapDeps.closeHandler().catch(() => undefined);
    throw error;
  }
};

/**
 * 获取当前测试进程活跃的数据库方言：优先读取已配置 `DbRuntime`，未配置时回退解析 `FASTGPT_TEST_DB_DIALECT`。
 */
export const getActiveTestDbDialect = (): DbDialect =>
  getConfiguredDbRuntime()?.dialect ?? resolveTestDbDialectConfig().dialect;

/**
 * 在当前共享测试运行态（MongoDB 或 OceanBase）写入单条原始行，供脏数据/历史兼容及跨引擎测试复用。
 *
 * - MongoDB 下写入共享连接 `collection`，自动触发 `monitorCommands` 脏集合清理；
 * - OceanBase 下通过活跃 `DbRuntime` 执行器写入 `table`，自动触发惰性建表与脏表清理；
 * - 使用独立 `createMongoTestHarness` / `createOceanBaseTestHarness` 的契约测试应继续使用各自 `harness.insertRawRow`。
 */
export const insertActiveTestRawRow = async ({
  datasource = 'main',
  mongo,
  oceanbase
}: {
  datasource?: DbDatasource;
  mongo: { collection: string; doc: Record<string, unknown> };
  oceanbase: { table: string; row: Record<string, unknown> };
}): Promise<void> => {
  const runtime = getDbRuntime();
  if (runtime.dialect === 'oceanbase') {
    const db = runtime.getOceanBaseExecutorResolver()({ datasource }) as Kysely<any>;
    await db.insertInto(oceanbase.table).values(oceanbase.row).execute();
    return;
  }

  const client =
    datasource === 'log' && runtime.hasSeparateLogDatabase()
      ? getSharedMongoLogConnection()
      : getSharedMongoConnection();
  const db = client.connection.db;
  if (client.connection.readyState !== 1 || db === undefined) {
    throw new DbConfigurationError(
      'Active shared Mongo test connection is not ready; use harness.insertRawRow() inside isolated createMongoTestHarness tests'
    );
  }
  await db.collection(mongo.collection).insertOne(mongo.doc);
};
