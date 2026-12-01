import { Types, type ClientSession, type Connection, type FilterQuery, type Model } from 'mongoose';
import type z from 'zod';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { RepositoryBase } from '../base';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../errors';
import { getDbRuntime, type DbRuntime } from '../runtime';
import { unwrapNativeDbSession } from '../transaction';
import type { DbDatasource, DbSession, DbTransactionRunner } from '../types';
import type { MongoCollectionDefinition } from './collection';

export type MongoTxOpts = { session?: ClientSession };
export type MongoReadOpts = {
  session?: ClientSession;
  readPreference?: 'secondaryPreferred';
};

export type MongoSessionStarter = {
  startSession: () => Promise<ClientSession>;
};

const extractMongoKeyPattern = (error: unknown, depth = 0): object | undefined => {
  if (depth > 3 || error === null || error === undefined || typeof error !== 'object') {
    return undefined;
  }

  if ('keyPattern' in error && typeof error.keyPattern === 'object' && error.keyPattern !== null) {
    return error.keyPattern;
  }

  if (
    'errorResponse' in error &&
    typeof error.errorResponse === 'object' &&
    error.errorResponse !== null
  ) {
    const nested = extractMongoKeyPattern(error.errorResponse, depth + 1);
    if (nested !== undefined) {
      return nested;
    }
  }

  if ('cause' in error && error.cause !== undefined && error.cause !== error) {
    return extractMongoKeyPattern(error.cause, depth + 1);
  }

  return undefined;
};

/**
 * 判断 MongoDB 唯一索引冲突是否命中指定业务键集合（用于区分业务唯一键竞争与主键 `_id_` 冲突）。
 * 若底层驱动异常未携带 `keyPattern`，保持保守兼容返回 `true`。
 */
export const isMongoUniqueConflictOnFields = ({
  error,
  fields
}: {
  error: unknown;
  fields: readonly string[];
}): boolean => {
  if (fields.length === 0 || !isDbUniqueConflictError(error)) {
    return false;
  }
  const keyPattern = extractMongoKeyPattern(error);
  if (keyPattern === undefined) {
    return true;
  }
  const patternKeys = Object.keys(keyPattern);
  return (
    patternKeys.length === fields.length &&
    fields.every((field) => Object.hasOwn(keyPattern, field))
  );
};

/** 从查询投影（`__dbNow`）中提取 MongoDB 服务端 `$$NOW` 时间戳，缺失或类型异常时 fail-fast。 */
export const extractMongoProjectedNow = (doc: unknown): Date => {
  if (
    typeof doc === 'object' &&
    doc !== null &&
    '__dbNow' in doc &&
    doc.__dbNow instanceof Date &&
    !Number.isNaN(doc.__dbNow.getTime())
  ) {
    return doc.__dbNow;
  }
  throw new Error('MongoDB projection did not return a valid Date for server $$NOW');
};

/** 将 MongoDB `.lean()` 返回的 BSON `Binary` 实例转为标准 Node.js `Buffer`（仅在 Mongo 仓储内部消解驱动类型）。 */
export const extractMongoBsonBinary = (value: unknown): unknown => {
  if (
    typeof value === 'object' &&
    value !== null &&
    '_bsontype' in value &&
    value._bsontype === 'Binary' &&
    'buffer' in value &&
    value.buffer instanceof Uint8Array
  ) {
    const rawLength =
      'position' in value &&
      typeof value.position === 'number' &&
      Number.isInteger(value.position) &&
      value.position >= 0 &&
      value.position <= value.buffer.byteLength
        ? value.position
        : value.buffer.byteLength;
    return Buffer.from(value.buffer.buffer, value.buffer.byteOffset, rawLength);
  }
  return value;
};

/** 将 `.lean()` 文档中指定字段的 BSON `Binary` 归一化为标准 `Buffer`，非 `Binary` 原样透传。 */
export const normalizeMongoBinaryField = (doc: unknown, field: string): unknown => {
  if (typeof doc !== 'object' || doc === null || !(field in doc)) {
    return doc;
  }
  const record = doc as Record<string, unknown>;
  const normalized = extractMongoBsonBinary(record[field]);
  if (normalized === record[field]) {
    return doc;
  }
  return {
    ...record,
    [field]: normalized
  };
};

/** 过滤空字符串并保序去重（供非 ObjectId 字符串键 `$in` 查询统一复用）。 */
export const dedupeNonEmptyStrings = (values: readonly string[]): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (value.length > 0 && !seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
};

/** 对非空去重数组生成等值或 `$in` 过滤条件（单元素退化为等值以简化索引扫描计划）。 */
export const buildEqOrInFilter = <T>(values: readonly T[]): T | { $in: T[] } =>
  values.length === 1 ? values[0] : { $in: [...values] };

/** 通过 `hello: 1` 读取指定 Mongoose 连接所在 MongoDB 服务端权威时钟（`localTime`）。 */
export const readMongoServerTime = async (connection: Connection): Promise<Date> => {
  const database = connection.db;
  if (database === undefined) {
    throw new Error('MongoDB is not connected');
  }

  const { localTime } = await database.command({ hello: 1 });
  if (!(localTime instanceof Date) || Number.isNaN(localTime.getTime())) {
    throw new Error('MongoDB hello response does not contain valid localTime');
  }

  return localTime;
};

/** 解包绑定在 `DbSession` 上的原生 Mongoose `ClientSession`（仅限 Mongo 仓储内部调用）。 */
export const unwrapMongoSession = (
  tx?: DbSession,
  datasource?: DbDatasource
): ClientSession | undefined =>
  unwrapNativeDbSession<ClientSession>(tx, {
    dialect: 'mongo',
    ...(datasource !== undefined ? { datasource } : {})
  });

/**
 * 构建基于 Mongoose 连接的 `DbTransactionRunner`，供应用启动入口注入 `configureDbRuntime`。
 */
export const createMongoTransactionRunner = ({
  getMainClient,
  getLogClient
}: {
  getMainClient: () => MongoSessionStarter;
  getLogClient?: () => MongoSessionStarter | undefined;
}): DbTransactionRunner => {
  return async ({ datasource, timeoutMs, execute }) => {
    const client = datasource === 'main' ? getMainClient() : getLogClient?.();
    if (client === undefined) {
      throw new DbConfigurationError('Separate log Mongo client is not configured');
    }

    const session = await client.startSession();
    try {
      let txResult!: Awaited<ReturnType<typeof execute>>;
      await session.withTransaction(
        async () => {
          txResult = await execute(session);
        },
        { maxCommitTimeMS: timeoutMs }
      );
      return txResult;
    } finally {
      await session.endSession();
    }
  };
};

/**
 * MongoDB 领域仓储模板方法抽象基类。
 *
 * 在 `constructor` 内绑定当前 `DbRuntime` 并幂等构出 `readonly model`，统一封装 `ObjectId` 转换、
 * 事务会话解包、只读副本路由选项（`readOpts`）与出口 Zod 归一化解析。
 */
export abstract class MongoRepositoryBase<
  TDoc = Record<string, unknown>,
  TReadSchema extends z.ZodTypeAny = z.ZodTypeAny
> extends RepositoryBase<TReadSchema> {
  protected readonly model: Model<TDoc>;

  constructor({
    collection,
    readSchema,
    runtime
  }: {
    collection: MongoCollectionDefinition<TDoc>;
    readSchema: TReadSchema;
    runtime?: DbRuntime;
  }) {
    const activeRuntime = runtime ?? getDbRuntime('mongo');
    super({
      runtime: activeRuntime,
      tableName: collection.name,
      readSchema,
      datasource: collection.datasource
    });
    this.model = activeRuntime.bindMongoModel<TDoc, Model<TDoc>>(collection);
  }

  protected oid(id: string): Types.ObjectId {
    return new Types.ObjectId(id);
  }

  protected oids(ids: readonly string[]): Types.ObjectId[] {
    return ids.map((id) => new Types.ObjectId(id));
  }

  /** 安全转换合法 24-hex 实体 ID 为 `ObjectId`，非法输入返回 `null` 而不抛出底层 `BSONError`。 */
  protected tryOid(id: string): Types.ObjectId | null {
    return isValidEntityId(id) ? new Types.ObjectId(id) : null;
  }

  /** 过滤合法 24-hex ID、按小写保序去重并转换为 `ObjectId[]`（统一 `$in` 查询防重防畸形输入）。 */
  protected validUniqueOids(ids: readonly string[]): Types.ObjectId[] {
    const seen = new Set<string>();
    const result: Types.ObjectId[] = [];
    for (const id of ids) {
      if (!isValidEntityId(id)) {
        continue;
      }
      const normalized = normalizeEntityId(id);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        result.push(new Types.ObjectId(normalized));
      }
    }
    return result;
  }

  /** 通过 `hello: 1` 读取当前连接所在 MongoDB 服务端权威时钟（`localTime`）。 */
  protected getServerTime(): Promise<Date> {
    return readMongoServerTime(this.model.db);
  }

  protected txOpts(tx?: DbSession): MongoTxOpts {
    this.assertRuntimeOpen(`execute write on Mongo collection "${this.tableName}"`);
    const session = unwrapMongoSession(tx, this.datasource);
    return session !== undefined ? { session } : {};
  }

  /**
   * 构造只读查询选项：
   * - 活跃事务内强制透传 `session` 且忽略 `useReadReplica`，保证读己之写；
   * - 非事务且开启 `useReadReplica` 时附带 `readPreference: 'secondaryPreferred'`。
   */
  protected readOpts({
    tx,
    useReadReplica = false
  }: {
    tx?: DbSession;
    useReadReplica?: boolean;
  } = {}): MongoReadOpts {
    this.assertRuntimeOpen(`execute read on Mongo collection "${this.tableName}"`);
    const session = unwrapMongoSession(tx, this.datasource);
    if (session !== undefined) {
      return { session };
    }
    return useReadReplica ? { readPreference: 'secondaryPreferred' } : {};
  }

  protected isInActiveTransaction(txOpts: MongoTxOpts): boolean {
    return txOpts.session?.inTransaction() === true;
  }

  protected async deleteOneCount(filter: FilterQuery<TDoc>, txOpts: MongoTxOpts): Promise<number> {
    const res = await this.model.deleteOne(filter, txOpts);
    return res.deletedCount ?? 0;
  }

  protected async deleteManyCount(filter: FilterQuery<TDoc>, txOpts: MongoTxOpts): Promise<number> {
    const res = await this.model.deleteMany(filter, txOpts);
    return res.deletedCount ?? 0;
  }

  /**
   * 封装业务唯一键 upsert 的并发 E11000 冲突收敛策略：
   * - 命中业务唯一键冲突且处于活跃多文档事务内：服务端事务已被中止，禁止在同会话内重试，立即转为
   *   `DbTransactionConflictError` 交由外层 `runInTransaction` 开新会话重试；
   * - 命中业务唯一键冲突且非事务：按有界次数（默认 2 次）原地重跑幂等 upsert；
   * - 其余唯一键冲突（如主键 `_id_` 或耗尽重试）映射为 `DbUniqueConflictError`。
   */
  protected async runUpsertWithConflictRetry<T>({
    uniqueFields,
    txOpts,
    maxRetries = 2,
    conflictMessage,
    execute
  }: {
    uniqueFields: readonly string[];
    txOpts: MongoTxOpts;
    maxRetries?: number;
    conflictMessage: string;
    execute: (attempt: number) => Promise<T>;
  }): Promise<T> {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await execute(attempt);
      } catch (error) {
        if (isMongoUniqueConflictOnFields({ error, fields: uniqueFields })) {
          if (this.isInActiveTransaction(txOpts)) {
            throw new DbTransactionConflictError(error, conflictMessage);
          }
          if (attempt < maxRetries) {
            continue;
          }
        }
        if (isDbUniqueConflictError(error)) {
          throw new DbUniqueConflictError({ table: this.tableName, cause: error });
        }
        throw error;
      }
    }

    throw new DbUniqueConflictError({ table: this.tableName });
  }
}
