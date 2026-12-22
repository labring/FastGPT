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
import { createMongoRuntimeDeps, DAL_MANAGED_MONGO_MODEL_SYMBOL } from '../db/mongo/runtime';
import { readMongoServerTime } from '../db/mongo/session';
import {
  closeDbRuntime,
  configureDbRuntime,
  getConfiguredDbRuntime,
  getDbRuntime,
  type DbFallbackMongoConfig,
  type DbRuntime
} from '../db/runtime';
import { createManagedDbSession, runInTransaction } from '../db/transaction';
import type {
  DbDatasource,
  DbDialect,
  DbLogMode,
  DbSession,
  DbTransactionRunner,
  DialectAwareRepoToken
} from '../db/types';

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
  sort?: Record<string, unknown>;
  collation?: MongoExplainCollationOptions;
  explain: InspectedMongoExplain;
}> => {
  let capturedFilter: Record<string, unknown> | undefined;
  let capturedSort: Record<string, unknown> | undefined;
  let capturedCollation: MongoExplainCollationOptions | undefined;

  const original = model[method] as (...args: unknown[]) => unknown;
  const patched = function (this: unknown, ...args: unknown[]) {
    const isFirstCall = capturedFilter === undefined;
    if (isFirstCall) {
      capturedFilter = isPlainRecord(args[0]) ? { ...args[0] } : {};
      const optionsArg = method === 'find' || method === 'findOne' ? args[2] : args[1];
      if (isPlainRecord(optionsArg) && isPlainRecord(optionsArg.sort)) {
        capturedSort = { ...optionsArg.sort };
      }
      if (isPlainRecord(optionsArg) && isMongoCollationOptions(optionsArg.collation)) {
        capturedCollation = { ...optionsArg.collation };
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

  const explainQuery = model.find(
    capturedFilter,
    { _id: 1 },
    capturedSort !== undefined ? { sort: capturedSort } : {}
  );
  if (capturedCollation !== undefined) {
    explainQuery.collation(capturedCollation);
  }
  const rawExplain = await explainQuery.explain('executionStats');

  return {
    filter: capturedFilter,
    ...(capturedSort !== undefined ? { sort: capturedSort } : {}),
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

export type OceanBaseExplainQueriesOptions = {
  includePrefixes?: readonly string[];
  allowedCoveringIndexes?: readonly OceanBaseAllowedFullScanIndex[];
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

/**
 * 校验单条 OceanBase/SeekDB `EXPLAIN` 计划文本未触发未豁免的 `TABLE FULL SCAN`。
 * 仅在显式提供 `allowedCoveringIndexes` 时，允许目标表上无回表（`is_index_back=false`）的窄覆盖二级索引扫描，
 * 始终拒绝裸基表全扫、未登记索引全扫以及无法解析的 `TABLE FULL SCAN` 文本。
 */
export const assertOceanBasePlanNoFullTableScan = (
  entry: OceanBaseExplainPlanEntry,
  options?: { allowedCoveringIndexes?: readonly OceanBaseAllowedFullScanIndex[] }
): void => {
  if (entry.plan.trim().length === 0) {
    throw new Error(`OceanBase EXPLAIN returned an empty plan for SQL:\n${entry.sql}`);
  }
  if (!/TABLE FULL SCAN/i.test(entry.plan)) {
    return;
  }

  const allowed = options?.allowedCoveringIndexes ?? [];
  if (allowed.length === 0) {
    throw new Error(
      `OceanBase EXPLAIN detected TABLE FULL SCAN for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
    );
  }

  // SeekDB 计划表形如 `|1 |TABLE FULL SCAN |table(index_name[,Reverse]) |...|`，
  // 详情段以 `<id> - ` 开头，仅允许显式登记的窄覆盖二级索引且 `is_index_back=false`。
  const lines = entry.plan.split('\n');
  let matchedOperatorLine = false;
  for (const line of lines) {
    if (!/TABLE FULL SCAN/i.test(line)) {
      continue;
    }
    const rowMatch = line.match(/^\|\s*(\d+)\s*\|[\s│├└─]*TABLE FULL SCAN\s*\|\s*([^|\s]+)\s*\|/i);
    if (rowMatch === null || rowMatch[1] === undefined || rowMatch[2] === undefined) {
      throw new Error(
        `OceanBase EXPLAIN contains unparseable TABLE FULL SCAN for SQL:\n${entry.sql}\nLine: ${line}\nPlan:\n${entry.plan}`
      );
    }
    matchedOperatorLine = true;
    const opId = rowMatch[1];
    const scanTarget = rowMatch[2];
    const targetMatch = scanTarget.match(/^([A-Za-z0-9_]+)\(([A-Za-z0-9_]+)(?:,Reverse)?\)$/);
    const targetTable = targetMatch?.[1];
    const targetIndex = targetMatch?.[2];
    const isAllowedIndex =
      targetTable !== undefined &&
      targetIndex !== undefined &&
      allowed.some((item) => item.table === targetTable && item.indexNames.includes(targetIndex));
    if (!isAllowedIndex) {
      throw new Error(
        `OceanBase EXPLAIN detected disallowed TABLE FULL SCAN on "${scanTarget}" for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
      );
    }

    const detailStartIdx = lines.findIndex((candidate) =>
      new RegExp(`^\\s*${opId}\\s*-\\s`).test(candidate)
    );
    if (detailStartIdx === -1) {
      throw new Error(
        `OceanBase EXPLAIN missing operator detail block for TABLE FULL SCAN op ${opId} on "${scanTarget}"\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
      );
    }
    const detailLines: string[] = [];
    for (let idx = detailStartIdx; idx < lines.length; idx += 1) {
      if (idx > detailStartIdx && /^\s*\d+\s*-\s/.test(lines[idx]!)) {
        break;
      }
      detailLines.push(lines[idx]!);
    }
    if (!/is_index_back=false\b/i.test(detailLines.join('\n'))) {
      throw new Error(
        `OceanBase EXPLAIN TABLE FULL SCAN on "${scanTarget}" is missing is_index_back=false\nSQL:\n${entry.sql}\nPlan:\n${entry.plan}`
      );
    }
  }

  if (!matchedOperatorLine) {
    throw new Error(
      `OceanBase EXPLAIN detected unexpected TABLE FULL SCAN text for SQL:\n${entry.sql}\nPlan:\n${entry.plan}`
    );
  }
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
        allowedCoveringIndexes: options?.allowedCoveringIndexes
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
  if (rules.length === 0) {
    throw new Error(`Expected ${label} to declare at least one EXPLAIN rule`);
  }
  const plans = await explainQueries(captured);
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

    const planTree = extractPlanTreeSection(entry.plan);
    const { fullScans, scans: actualScans } = extractPlanScans(planTree);
    if (fullScans.length > 0) {
      throw new Error(
        `Expected ${rule.label} EXPLAIN to avoid TABLE FULL SCAN, got:\n${entry.plan}`
      );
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
