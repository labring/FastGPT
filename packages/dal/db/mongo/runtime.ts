import { AsyncLocalStorage } from 'node:async_hooks';
import { Mongoose, type Model, type Schema } from 'mongoose';
import { DbConfigurationError } from '../errors';
import { getConfiguredDbRuntime } from '../runtime';
import type {
  DbDatasource,
  DbTransactionRunner,
  MongoCollectionDescriptor,
  MongoModelBinder
} from '../types';
import { createMongoTransactionRunner } from './base';
import type { MongoCollectionDefinition } from './collection';

type GlobalMongoHandles = typeof globalThis & {
  mongodb?: Mongoose;
  mongodbLog?: Mongoose;
};

/**
 * 获取进程共享的 MongoDB 主库 `Mongoose` 实例（HMR 安全，默认禁用 `autoIndex`）。
 *
 * 与存量 `packages/service/common/mongo` 共享同一物理实例，确保渐进迁移期间
 * 旧 Model 与新 `@fastgpt/dal` 仓储共用同一条 `ClientSession` 事务。
 */
export const getSharedMongoConnection = (): Mongoose => {
  const globalHandles = globalThis as GlobalMongoHandles;
  if (globalHandles.mongodb === undefined) {
    const conn = new Mongoose();
    conn.set('autoIndex', false);
    globalHandles.mongodb = conn;
  }
  return globalHandles.mongodb;
};

/**
 * 获取进程共享的独立 MongoDB 日志库 `Mongoose` 实例（仅 `logMode === 'separate'` 时使用）。
 */
export const getSharedMongoLogConnection = (): Mongoose => {
  const globalHandles = globalThis as GlobalMongoHandles;
  if (globalHandles.mongodbLog === undefined) {
    const conn = new Mongoose();
    conn.set('autoIndex', false);
    globalHandles.mongodbLog = conn;
  }
  return globalHandles.mongodbLog;
};

const instrumentedSchemas = new WeakSet<Schema>();
const modelTimingStorage = new AsyncLocalStorage<{ startedAt: number; operation: string }>();
const DAL_MONGO_SCHEMA_FINGERPRINT_SYMBOL = Symbol.for('fastgpt.dal.mongo.schemaFingerprint');

const serializeStableFingerprintValue = (value: unknown): unknown => {
  if (value instanceof Date) {
    return { $date: value.toISOString() };
  }
  if (value instanceof RegExp) {
    return { $regex: value.source, $flags: value.flags };
  }
  if (Array.isArray(value)) {
    return value.map(serializeStableFingerprintValue);
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop !== undefined) {
        out[key] = serializeStableFingerprintValue(prop);
      }
    }
    return out;
  }
  return value;
};

/**
 * 计算 DAL Mongo 集合定义的结构指纹（集合名、数据源、Schema 选项、字段路径与类型、声明索引）。
 *
 * 作用：
 * 1. 允许 Next.js HMR 与 Vitest `vi.resetModules()` 重载同一 `mongo/schema.ts` 时幂等复用既有 Model，
 *    避免将合法模块重载误判为冲突；
 * 2. 依然严格阻断存量旧 `getMongoModel`（无 DAL 指纹标记）与不同 DAL Schema/集合名的同名静默互劫。
 */
const computeDalMongoSchemaFingerprint = (def: MongoCollectionDefinition<any>): string => {
  const paths = Object.keys(def.schema.paths)
    .sort()
    .map((pathName) => {
      const schemaType = def.schema.paths[pathName] as
        | { instance?: string; isRequired?: boolean; options?: { enum?: unknown } }
        | undefined;
      return [
        pathName,
        schemaType?.instance ?? 'unknown',
        Boolean(schemaType?.isRequired),
        serializeStableFingerprintValue(schemaType?.options?.enum)
      ];
    });

  const indexes = def.schema
    .indexes()
    .map(([key, options]) => [
      serializeStableFingerprintValue(key),
      serializeStableFingerprintValue(options)
    ]);

  return JSON.stringify({
    name: def.name,
    datasource: def.datasource,
    options: serializeStableFingerprintValue({
      strict: def.schema.get('strict'),
      versionKey: def.schema.get('versionKey'),
      minimize: def.schema.get('minimize'),
      timestamps: def.schema.get('timestamps')
    }),
    paths,
    indexes
  });
};

const TIMED_MONGO_OPERATIONS = [
  /^find/,
  'save',
  /^update/,
  'replaceOne',
  /^delete/,
  'aggregate',
  'count',
  'countDocuments',
  'estimatedDocumentCount',
  'distinct',
  'insertMany'
] as const;

const resolveMongoOpName = (context: any, fallbackOp?: string): string => {
  if (typeof context?.op === 'string') {
    return context.op;
  }
  if (fallbackOp !== undefined) {
    return fallbackOp;
  }
  if (context?._pipeline !== undefined) {
    return 'aggregate';
  }
  if (context?.constructor?.name === 'model') {
    return 'save/create';
  }
  return typeof context?.constructor?.name === 'string' ? context.constructor.name : 'unknown';
};

/**
 * 为 DAL Mongo Schema 安装统一操作计时与慢查询上报中间件（每 Schema 幂等安装一次）。
 *
 * 上报直通 Mongo `DbRuntime.recordOperation()`（混合模式下亦严格归属 `'mongo'` 而非主 OB 方言），
 * 与 SQL 层共享同一套慢查询告警与 Profiling 指标通道，避免依赖上层 `@fastgpt/service`。
 */
const installDalMongoObservabilityMiddleware = (
  schema: Schema,
  { table, datasource }: { table: string; datasource: DbDatasource }
): void => {
  if (instrumentedSchemas.has(schema)) {
    return;
  }

  const getTiming = (context: any): { startedAt: number; operation?: string } | undefined => {
    if (typeof context === 'function') {
      return modelTimingStorage.getStore();
    }
    return typeof context?._dalStartTime === 'number'
      ? { startedAt: context._dalStartTime }
      : undefined;
  };

  const finishOperation = (context: any, success: boolean): void => {
    const timing = getTiming(context);
    if (context !== null && typeof context === 'object') {
      delete context._dalStartTime;
    }
    if (timing === undefined) {
      return;
    }

    const runtime = getConfiguredDbRuntime('mongo');
    runtime?.recordOperation({
      datasource,
      table,
      operation: resolveMongoOpName(context, timing.operation),
      durationMs: Date.now() - timing.startedAt,
      success
    });
  };

  const rawSchema = schema as any;
  for (const op of TIMED_MONGO_OPERATIONS) {
    rawSchema.pre(op, function (this: any, next: () => void) {
      if (typeof this === 'function') {
        modelTimingStorage.run(
          { startedAt: Date.now(), operation: typeof op === 'string' ? op : 'modelOp' },
          next
        );
        return;
      }
      this._dalStartTime = Date.now();
      next();
    });

    rawSchema.post(op, function (this: any, _result: any, next: () => void) {
      finishOperation(this, true);
      next();
    });

    rawSchema.post(op, function (this: any, error: any, _result: any, next: (err?: any) => void) {
      finishOperation(this, false);
      next(error);
    });
  }

  instrumentedSchemas.add(schema);
};

export type MongoRuntimeDeps = {
  transactionRunner: DbTransactionRunner;
  mongoModelBinder: MongoModelBinder;
  closeHandler?: () => Promise<void>;
};

/**
 * 构建基于 Mongoose 连接的 `@fastgpt/dal` 运行时依赖集合（事务执行器与幂等 Model 绑定器）。
 *
 * - `mongoModelBinder` 遵循 `DbRuntime.resolveEffectiveDatasource` 路由（`shared` 透明绑定主库连接，
 *   `separate` 绑定独立日志库连接），并在目标连接上幂等复用 `connection.models[name]`，彻底规避
 *   `OverwriteModelError` 与模块级 `let cachedModel` 生命周期泄漏。
 */
export const createMongoRuntimeDeps = ({
  getMainClient,
  getLogClient,
  closeHandler
}: {
  getMainClient: () => Mongoose;
  getLogClient?: () => Mongoose | undefined;
  closeHandler?: () => Promise<void>;
}): MongoRuntimeDeps => {
  const resolveClient = (effectiveDatasource: DbDatasource): Mongoose => {
    if (effectiveDatasource === 'log') {
      const logClient = getLogClient?.();
      if (logClient === undefined) {
        throw new DbConfigurationError('Separate log Mongo client is not configured');
      }
      return logClient;
    }
    return getMainClient();
  };

  const mongoModelBinder: MongoModelBinder = <TDoc, TModel = Model<TDoc>>({
    collection,
    datasource
  }: {
    collection: MongoCollectionDescriptor<TDoc>;
    datasource: DbDatasource;
  }): TModel => {
    const def = collection as MongoCollectionDefinition<TDoc>;
    const client = resolveClient(datasource);
    const modelKey = def.modelName ?? def.name;

    const existing = client.models[modelKey];
    if (existing !== undefined) {
      if (existing.schema === def.schema && existing.collection.name === def.name) {
        return existing as unknown as TModel;
      }
      // 兼容 HMR / vi.resetModules() 重载同一 DAL Schema：仅当既有模型同样由 DAL 注册且结构指纹与物理集合名完全一致时幂等复用；
      // 存量旧 getMongoModel（无 DAL 标记）或不同 Schema/集合名撞名一律 fail-closed，严防静默互劫。
      const existingFingerprint = Reflect.get(existing.schema, DAL_MONGO_SCHEMA_FINGERPRINT_SYMBOL);
      const incomingFingerprint = computeDalMongoSchemaFingerprint(def);
      if (
        existing.collection.name === def.name &&
        typeof existingFingerprint === 'string' &&
        existingFingerprint === incomingFingerprint
      ) {
        return existing as unknown as TModel;
      }
      throw new DbConfigurationError(
        `Mongo model key "${modelKey}" is already registered with a different schema or collection ("${existing.collection.name}" vs "${def.name}")`
      );
    }

    Reflect.set(
      def.schema,
      DAL_MONGO_SCHEMA_FINGERPRINT_SYMBOL,
      computeDalMongoSchemaFingerprint(def)
    );

    installDalMongoObservabilityMiddleware(def.schema, {
      table: def.name,
      datasource: def.datasource
    });

    // 显式传入第三参数 collectionName，禁止 Mongoose 自动复数化或改写物理集合名
    const compiled = client.model(modelKey, def.schema, def.name);
    return compiled as unknown as TModel;
  };

  return {
    transactionRunner: createMongoTransactionRunner({
      getMainClient,
      getLogClient
    }),
    mongoModelBinder,
    ...(closeHandler !== undefined ? { closeHandler } : {})
  };
};

/**
 * 使用独立无 `socketTimeoutMS` 超时限制的临时连接执行大表 MongoDB DDL/建索引操作，
 * 避免与业务查询池共用 60s 超时导致大表建索引中途客户端断开。
 */
export const withMongoDdlConnection = async <T>({
  url,
  dbName,
  execute
}: {
  url: string;
  dbName?: string;
  execute: (ddlDb: Mongoose) => Promise<T>;
}): Promise<T> => {
  const ddlDb = new Mongoose();
  ddlDb.set('strictQuery', 'throw');
  ddlDb.set('autoIndex', false);

  await ddlDb.connect(url, {
    ...(dbName !== undefined && dbName.trim().length > 0 ? { dbName: dbName.trim() } : {}),
    bufferCommands: true,
    maxPoolSize: 2,
    minPoolSize: 0,
    connectTimeoutMS: 60_000,
    serverSelectionTimeoutMS: 10_000,
    socketTimeoutMS: 0,
    retryWrites: true,
    retryReads: true
  });

  try {
    return await execute(ddlDb);
  } finally {
    await ddlDb.disconnect().catch(() => undefined);
  }
};
