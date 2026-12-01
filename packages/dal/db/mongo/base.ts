import { Types, type ClientSession, type Connection, type Model } from 'mongoose';
import type z from 'zod';
import { DbConfigurationError, isDbUniqueConflictError } from '../errors';
import { parseRepoRow, parseRepoRows } from '../parse';
import { getDbRuntime, type DbRuntime } from '../runtime';
import { unwrapNativeDbSession } from '../transaction';
import type { DbDatasource, DbSession, DbTransactionRunner } from '../types';
import type { MongoCollectionDefinition } from './collection';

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
  return fields.every((field) => Object.hasOwn(keyPattern, field));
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
> {
  protected readonly runtime: DbRuntime;
  protected readonly model: Model<TDoc>;
  protected readonly tableName: string;
  protected readonly readSchema: TReadSchema;
  protected readonly datasource: DbDatasource;

  constructor({
    collection,
    readSchema,
    runtime
  }: {
    collection: MongoCollectionDefinition<TDoc>;
    readSchema: TReadSchema;
    runtime?: DbRuntime;
  }) {
    const activeRuntime = runtime ?? getDbRuntime();
    this.runtime = activeRuntime;
    this.tableName = collection.name;
    this.readSchema = readSchema;
    this.datasource = collection.datasource;
    this.model = activeRuntime.bindMongoModel<TDoc, Model<TDoc>>(collection);
  }

  protected oid(id: string): Types.ObjectId {
    return new Types.ObjectId(id);
  }

  protected oids(ids: readonly string[]): Types.ObjectId[] {
    return ids.map((id) => new Types.ObjectId(id));
  }

  /** 通过 `hello: 1` 读取当前连接所在 MongoDB 服务端权威时钟（`localTime`）。 */
  protected getServerTime(): Promise<Date> {
    return readMongoServerTime(this.model.db);
  }

  protected txOpts(tx?: DbSession): { session?: ClientSession } {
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
  } = {}): { session?: ClientSession; readPreference?: 'secondaryPreferred' } {
    const session = unwrapMongoSession(tx, this.datasource);
    if (session !== undefined) {
      return { session };
    }
    return useReadReplica ? { readPreference: 'secondaryPreferred' } : {};
  }

  protected parseRow<TSchema extends z.ZodTypeAny = TReadSchema>(
    doc: unknown,
    customSchema?: TSchema
  ): z.output<TSchema> {
    return parseRepoRow({
      table: this.tableName,
      schema: (customSchema ?? this.readSchema) as TSchema,
      row: doc,
      logger: this.runtime.getLogger()
    });
  }

  protected parseNullable<TSchema extends z.ZodTypeAny = TReadSchema>(
    doc: unknown,
    customSchema?: TSchema
  ): z.output<TSchema> | null {
    if (doc === null || doc === undefined) {
      return null;
    }
    return this.parseRow(doc, customSchema);
  }

  protected parseList<TSchema extends z.ZodTypeAny = TReadSchema>(
    rows: readonly unknown[],
    customSchema?: TSchema
  ): z.output<TSchema>[] {
    return parseRepoRows({
      table: this.tableName,
      schema: (customSchema ?? this.readSchema) as TSchema,
      rows,
      logger: this.runtime.getLogger()
    });
  }
}
