import {
  Types,
  type AnyBulkWriteOperation,
  type ClientSession,
  type Connection,
  type FilterQuery,
  type Model,
  type ProjectionType,
  type UpdateQuery
} from 'mongoose';
import type z from 'zod';
import {
  createEntityId,
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { RepositoryBase } from '../base';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  DbTransactionOutcomeUnknownError,
  DbUniqueConflictError,
  isDbTransactionOutcomeUnknownError,
  isDbUniqueConflictError
} from '../errors';
import {
  clampQueryLimit,
  clampQueryOffset,
  PersistedDateSchema,
  resolveEntityIdScope
} from '../parse';
import { getDbRuntime, type DbRuntime } from '../runtime';
import { unwrapNativeDbSession } from '../transaction';
import type { DbDatasource, DbSession, DbTransactionRunner } from '../types';
import type { MongoCollectionDefinition } from './collection';
import {
  collectMongoErrorChain,
  getMongoBulkWriteErrors,
  getMongoWriteErrorCode,
  hasNodeMongooseValidationError,
  hasNodeWriteConcernError,
  matchesUniqueConflictTarget,
  resolveUniqueIndexNamesForFields
} from './errors';

export const DEFAULT_MONGO_INSERT_CHUNK_SIZE = 500;
export const MAX_MONGO_INSERT_CHUNK_SIZE = 1000;
export const DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS = 3;
export const MAX_MONGO_DELETE_BATCH_LIMIT = 10_000;

const assertValidMongoChunkSize = (chunkSize: number): void => {
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_MONGO_INSERT_CHUNK_SIZE) {
    throw new RangeError(
      `chunkSize must be an integer between 1 and ${MAX_MONGO_INSERT_CHUNK_SIZE}, got ${chunkSize}`
    );
  }
};

export type MongoKeysetDirection = 'asc' | 'desc';

export type MongoKeysetCursor =
  | {
      id: string;
      sortField?: undefined;
      sortValue?: undefined;
    }
  | {
      id: string;
      sortField: string;
      sortValue: Date | number | string;
    };

const isValidMongoFieldPath = (field: string): boolean => {
  if (field.length === 0 || field.includes('\0')) {
    return false;
  }
  return field
    .split('.')
    .every(
      (segment) =>
        segment.length > 0 &&
        !segment.startsWith('$') &&
        segment !== '__proto__' &&
        segment !== 'constructor' &&
        segment !== 'prototype'
    );
};

const hasFieldPathOverlap = (fieldA: string, fieldB: string): boolean =>
  fieldA === fieldB || fieldA.startsWith(`${fieldB}.`) || fieldB.startsWith(`${fieldA}.`);

export type MongoUpsertKeyValue = Types.ObjectId | string | number | boolean | Date;

export type MongoUpsertPrimaryKey = {
  _id: Types.ObjectId | string;
};

export type MongoUpsertBusinessKey = Record<string, MongoUpsertKeyValue> & {
  _id?: never;
};

export type MongoUpsertUniqueKey = MongoUpsertPrimaryKey | MongoUpsertBusinessKey;

const isValidUpsertKeyScalar = (value: unknown): value is MongoUpsertKeyValue => {
  if (value instanceof Types.ObjectId) {
    return true;
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  if (value instanceof Date) {
    return !Number.isNaN(value.getTime());
  }
  return false;
};

const isValidKeysetSortValue = (value: Date | number | string): boolean => {
  if (value instanceof Date) {
    return !Number.isNaN(value.getTime());
  }
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  return typeof value === 'string';
};

/**
 * 为 MongoDB 查询条件纯函数叠加 Keyset 游标分页谓词（不原地修改 `filter`）。
 * 支持单键 `_id` 游标及复合 `(sortField, _id)` 游标，并在顶层叠加边界范围以引导优化器走复合索引顺序扫描，避免内存 `SORT`。
 */
export const applyKeysetCursor = <
  TFilter extends Record<string, unknown> = Record<string, unknown>
>({
  filter,
  cursor,
  direction = 'asc'
}: {
  filter: TFilter;
  cursor?: MongoKeysetCursor;
  direction?: MongoKeysetDirection;
}): Record<string, unknown> => {
  if (cursor === undefined) {
    return { ...filter };
  }

  if (!isValidEntityId(cursor.id)) {
    throw new RangeError(`Invalid keyset cursor id: ${cursor.id}`);
  }
  const cursorOid = new Types.ObjectId(normalizeEntityId(cursor.id));
  const strictOp = direction === 'asc' ? '$gt' : '$lt';
  const inclusiveOp = direction === 'asc' ? '$gte' : '$lte';

  if (cursor.sortField === undefined) {
    const predicate: Record<string, unknown> = {
      _id: { [strictOp]: cursorOid }
    };
    if (Object.hasOwn(filter, '_id')) {
      return { $and: [filter, predicate] };
    }
    return { ...filter, ...predicate };
  }

  if (cursor.sortField === '_id' || !isValidMongoFieldPath(cursor.sortField)) {
    throw new RangeError(`Invalid keyset cursor sortField: ${cursor.sortField}`);
  }
  if (!isValidKeysetSortValue(cursor.sortValue)) {
    throw new RangeError(`Invalid keyset cursor sortValue for field "${cursor.sortField}"`);
  }

  const predicate: Record<string, unknown> = {
    [cursor.sortField]: { [inclusiveOp]: cursor.sortValue },
    $or: [
      { [cursor.sortField]: { [strictOp]: cursor.sortValue } },
      { [cursor.sortField]: cursor.sortValue, _id: { [strictOp]: cursorOid } }
    ]
  };

  if (Object.hasOwn(filter, cursor.sortField) || Object.hasOwn(filter, '$or')) {
    return { $and: [filter, predicate] };
  }
  return { ...filter, ...predicate };
};

export type MongoTxOpts = { session?: ClientSession };
export type MongoReadOpts = {
  session?: ClientSession;
  readPreference?: 'primary' | 'secondaryPreferred';
};

export type MongoSessionStarter = {
  startSession: () => Promise<ClientSession>;
};

/**
 * 判断单文档 MongoDB 唯一索引冲突的 `keyPattern` 是否与目标唯一键精确匹配
 * （用于区分唯一键竞争与 `_id_` 等其他唯一索引冲突）。缺失索引元信息时保守返回 `true`。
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
  return matchesUniqueConflictTarget({
    error,
    fields,
    fallbackWhenUnknown: true
  });
};

/**
 * 仅当批量写入异常完全由 MongoDB 唯一索引冲突（11000）引起，且因果链中不含写关注错误、
 * Mongoose 预校验错误（`mongoose.validationErrors` / `results`）或非 11000 错误时返回 `true`。
 */
export const isPureMongoDuplicateKeyBulkError = (error: unknown): boolean => {
  const chain = collectMongoErrorChain(error);
  if (chain.length === 0) {
    return false;
  }

  let hasMongoDuplicateKey = false;
  for (const node of chain) {
    if (hasNodeWriteConcernError(node) || hasNodeMongooseValidationError(node)) {
      return false;
    }
    if ('code' in node && node.code !== undefined && node.code !== 11000) {
      return false;
    }
    const writeErrors = getMongoBulkWriteErrors(node);
    if (writeErrors !== undefined) {
      if (!writeErrors.every((entry) => getMongoWriteErrorCode(entry) === 11000)) {
        return false;
      }
      hasMongoDuplicateKey = true;
    }
    if ('code' in node && node.code === 11000) {
      hasMongoDuplicateKey = true;
    }
  }

  return hasMongoDuplicateKey;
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

const isMongoTimeoutError = (error: unknown): boolean =>
  collectMongoErrorChain(error).some(
    (node) =>
      ('name' in node && node.name === 'MongoOperationTimeoutError') ||
      ('code' in node && node.code === 50) ||
      ('codeName' in node && node.codeName === 'MaxTimeMSExpired')
  );

const CSOT_GET_MORE_GUARDED_SYMBOL = Symbol.for('@fastgpt/dal/mongo-csot-getmore-guarded');

/**
 * 规避 mongodb@6.20.0 在 `session.withTransaction({ timeoutMS })` CSOT 模式下的上游缺陷：
 * `AbstractCursor.cursorInit` 仅按 `cursorOptions.timeoutMS` 设置 `omitMaxTimeMS`，导致事务内超过 101 条
 * 触发 `getMore` 的查询被注入 `maxTimeMS` 并被 MongoDB 服务端以
 * "cannot set maxTimeMS on getMore command for a non-awaitData cursor" 拒绝。
 * 仅对当前会话的 `timeoutContext` 实例跳过非 awaitData `getMore` 命令的 `maxTimeMS` 注入，
 * 完整保留 CSOT 剩余预算对全部读写、`socketTimeout` 与提交重试的约束。
 */
const guardCsotGetMoreOnTimeoutContext = (timeoutContext: unknown): void => {
  if (timeoutContext === null || typeof timeoutContext !== 'object') {
    return;
  }
  if (
    CSOT_GET_MORE_GUARDED_SYMBOL in timeoutContext &&
    timeoutContext[CSOT_GET_MORE_GUARDED_SYMBOL] === true
  ) {
    return;
  }
  if (!('addMaxTimeMSToCommand' in timeoutContext)) {
    return;
  }
  const origAddMaxTimeMS = timeoutContext.addMaxTimeMSToCommand;
  if (typeof origAddMaxTimeMS !== 'function') {
    return;
  }
  Object.defineProperty(timeoutContext, 'addMaxTimeMSToCommand', {
    configurable: true,
    writable: true,
    value: function (this: unknown, command: unknown, options: unknown): void {
      if (
        command !== null &&
        typeof command === 'object' &&
        'getMore' in command &&
        command.getMore !== undefined
      ) {
        return;
      }
      Reflect.apply(origAddMaxTimeMS, this, [command, options]);
    }
  });
  Object.defineProperty(timeoutContext, CSOT_GET_MORE_GUARDED_SYMBOL, {
    configurable: true,
    writable: true,
    value: true
  });
};

/** 构建基于 Mongoose 连接的 `DbTransactionRunner`，供应用启动入口注入 `configureDbRuntime`。 */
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
      let executeCompleted = false;
      try {
        await session.withTransaction(
          async () => {
            if ('timeoutContext' in session) {
              guardCsotGetMoreOnTimeoutContext(session.timeoutContext);
            }
            executeCompleted = false;
            txResult = await execute(session);
            executeCompleted = true;
          },
          { timeoutMS: timeoutMs }
        );
      } catch (error) {
        // 业务回调已执行完毕并在 commitTransaction 阶段超时时，服务端提交结果不可判定，
        // 强制归一化为 DbTransactionOutcomeUnknownError 以禁止外层盲目重放。
        if (
          executeCompleted &&
          (isDbTransactionOutcomeUnknownError(error) || isMongoTimeoutError(error))
        ) {
          throw error instanceof DbTransactionOutcomeUnknownError
            ? error
            : new DbTransactionOutcomeUnknownError(error);
        }
        throw error;
      }
      return txResult;
    } finally {
      await session.endSession();
    }
  };
};

/**
 * MongoDB 领域仓储抽象基类。
 *
 * 负责绑定当前 `DbRuntime` 与 Mongoose `Model`，统一封装：
 * 1. 会话与类型适配（`txOpts` / `readOpts` / `ObjectId` 转换 / 服务端时钟）；
 * 2. 分片与并发重试执行原语（`chunkBatch`、唯一键并发冲突收敛重试）；
 * 3. 高频标准操作（`createOne`、`findOffsetPage`、`delete*`、`deleteExpiredBatch`、`insertChunked*`、`bulkUpsertChunked`、`upsertRow`）。
 */
export abstract class MongoRepositoryBase<
  TDoc = Record<string, unknown>,
  TReadSchema extends z.ZodTypeAny = z.ZodTypeAny
> extends RepositoryBase<TReadSchema> {
  protected readonly collection: MongoCollectionDefinition<TDoc>;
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
    this.collection = collection;
    this.model = activeRuntime.bindMongoModel<TDoc, Model<TDoc>>(collection);
  }

  // ---------------------------------------------------------------------------
  // 1. ID、会话路由与错误归类适配
  // ---------------------------------------------------------------------------

  protected oid(id: string): Types.ObjectId {
    return new Types.ObjectId(id);
  }

  /** 安全转换合法 24-hex 实体 ID 为 `ObjectId`，非法输入返回 `null` 而不抛出底层 `BSONError`。 */
  protected tryOid(id: string): Types.ObjectId | null {
    return isValidEntityId(id) ? new Types.ObjectId(id) : null;
  }

  /** 过滤合法 24-hex ID、按小写保序去重并转换为 `ObjectId[]`（统一 `$in` 查询防重防畸形输入）。 */
  protected validUniqueOids(ids: readonly string[]): Types.ObjectId[] {
    return toUniqueEntityIds(ids).map((id) => new Types.ObjectId(id));
  }

  /**
   * 计算单 ID 与 ID 列表的作用域过滤条件（同时传入时求交集，避免互相覆盖）：
   * - 均未传入返回 `undefined`；任一输入非法或交集为空返回 `null`。
   */
  protected buildEntityScopeFilter({
    singleId,
    multiIds
  }: {
    singleId?: string;
    multiIds?: readonly string[];
  }): Types.ObjectId | { $in: Types.ObjectId[] } | undefined | null {
    const scopeIds = resolveEntityIdScope({ singleId, multiIds });
    if (scopeIds === undefined || scopeIds === null) {
      return scopeIds;
    }
    return buildEqOrInFilter(scopeIds.map((id) => this.oid(id)));
  }

  /** 通过 `hello: 1` 读取当前连接所在 MongoDB 服务端权威时钟（`localTime`）。 */
  protected getServerTime(): Promise<Date> {
    this.assertRuntimeOpen(`read server time on Mongo collection "${this.tableName}"`);
    return readMongoServerTime(this.model.db);
  }

  protected txOpts(tx?: DbSession): MongoTxOpts {
    this.assertRuntimeOpen(`execute write on Mongo collection "${this.tableName}"`);
    const session = unwrapMongoSession(tx, this.datasource);
    return session !== undefined ? { session } : {};
  }

  /**
   * 构造只读查询选项：
   * - 活跃事务内强制透传 `session` 并忽略读写分离，保证读己之写；
   * - 非事务且开启 `useReadReplica` 时附带 `readPreference: 'secondaryPreferred'`；
   * - 非事务未开从库且要求 `forcePrimary` 时附带 `readPreference: 'primary'`。
   */
  protected readOpts({
    tx,
    useReadReplica = false,
    forcePrimary = false
  }: {
    tx?: DbSession;
    useReadReplica?: boolean;
    forcePrimary?: boolean;
  } = {}): MongoReadOpts {
    this.assertRuntimeOpen(`execute read on Mongo collection "${this.tableName}"`);
    const session = unwrapMongoSession(tx, this.datasource);
    if (session !== undefined) {
      return { session };
    }
    if (useReadReplica) {
      return { readPreference: 'secondaryPreferred' };
    }
    return forcePrimary ? { readPreference: 'primary' } : {};
  }

  protected isInActiveTransaction(txOpts: MongoTxOpts): boolean {
    return txOpts.session?.inTransaction() === true;
  }

  /** 按声明的唯一索引名精确判断批量 E11000 是否全部命中目标唯一键（严格 fail-closed）。 */
  protected isPureBulkUniqueConflictOnFields({
    error,
    fields
  }: {
    error: unknown;
    fields: readonly string[];
  }): boolean {
    if (fields.length === 0 || !isPureMongoDuplicateKeyBulkError(error)) {
      return false;
    }

    const indexNames = resolveUniqueIndexNamesForFields(this.collection, fields);
    const chain = collectMongoErrorChain(error);
    let sawWriteErrors = false;
    for (const node of chain) {
      const writeErrors = getMongoBulkWriteErrors(node);
      if (writeErrors !== undefined) {
        sawWriteErrors = true;
        const allMatch = writeErrors.every((entry) =>
          matchesUniqueConflictTarget({
            error: entry,
            fields,
            indexNames,
            fallbackWhenUnknown: false
          })
        );
        if (!allMatch) {
          return false;
        }
      }
    }

    if (sawWriteErrors) {
      return true;
    }

    return matchesUniqueConflictTarget({
      error,
      fields,
      indexNames,
      fallbackWhenUnknown: false
    });
  }

  /** 按安全分片大小切分数组，统一驱动所有批量读写/删除分片循环。 */
  protected chunkBatch<T>(items: readonly T[], chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE): T[][] {
    assertValidMongoChunkSize(chunkSize);
    const chunks: T[][] = [];
    for (let offset = 0; offset < items.length; offset += chunkSize) {
      chunks.push(items.slice(offset, offset + chunkSize));
    }
    return chunks;
  }

  /**
   * 统一单条/批量 upsert 的唯一键并发冲突处理：
   * - 活跃事务内禁止复用已中止会话重试，命中目标键冲突立即转抛 `DbTransactionConflictError`；
   * - 非事务路径命中目标键冲突时做有限次收敛重试，超限转抛 `DbTransactionConflictError`；
   * - 命中非目标唯一索引冲突统一映射为 `DbUniqueConflictError`，其余异常原样上抛。
   */
  private async runWithUniqueConflictRetry<T>({
    txOpts,
    maxNonTxAttempts,
    operationName,
    isTargetConflict,
    isOtherUniqueConflict,
    run
  }: {
    txOpts: MongoTxOpts;
    maxNonTxAttempts: number;
    operationName: string;
    isTargetConflict: (error: unknown) => boolean;
    isOtherUniqueConflict: (error: unknown) => boolean;
    run: (inActiveTransaction: boolean) => Promise<T>;
  }): Promise<T> {
    if (!Number.isInteger(maxNonTxAttempts) || maxNonTxAttempts < 1) {
      throw new RangeError(`maxNonTxAttempts must be a positive integer, got ${maxNonTxAttempts}`);
    }

    const inActiveTransaction = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTransaction ? 1 : maxNonTxAttempts;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await run(inActiveTransaction);
      } catch (error) {
        if (isTargetConflict(error)) {
          if (inActiveTransaction) {
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent ${operationName} conflict inside transaction`
            );
          }
          if (attempt + 1 < maxAttempts) {
            continue;
          }
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent ${operationName} exceeded retry attempts`
          );
        }
        if (isOtherUniqueConflict(error)) {
          throw new DbUniqueConflictError({ table: this.tableName, cause: error });
        }
        throw error;
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} concurrent ${operationName} exceeded retry attempts`
    );
  }

  // ---------------------------------------------------------------------------
  // 2. 标准 CRUD、分页与清理原语（统一接收调用方已校验的 txOpts / readOpts）
  // ---------------------------------------------------------------------------

  /** 单条文档创建：统一 `create([doc], txOpts)` 数组约定、唯一键冲突映射与写后 Fail-Fast `parseRow`。 */
  protected async createOne<TInsert extends Record<string, unknown>>({
    doc,
    txOpts,
    transformRaw
  }: {
    doc: TInsert;
    txOpts: MongoTxOpts;
    transformRaw?: (raw: unknown) => unknown;
  }): Promise<z.output<TReadSchema>> {
    const [created] = await this.withUniqueConflict(() => this.model.create([doc], txOpts));
    const raw = created.toObject();
    return this.parseRow(transformRaw !== undefined ? transformRaw(raw) : raw);
  }

  /** 偏移量分页查询（`countDocuments` + `find`）：复用 `runReadPair` 事务感知调度，统一钳制分页并 `parseList`。 */
  protected async findOffsetPage<TSchema extends z.ZodTypeAny = TReadSchema>({
    filter,
    projection,
    sort,
    offset,
    limit,
    defaultLimit,
    maxLimit,
    readSchema,
    tx,
    readOpts
  }: {
    filter: FilterQuery<TDoc>;
    projection: ProjectionType<TDoc>;
    sort: Record<string, 1 | -1>;
    offset?: number;
    limit?: number;
    defaultLimit: number;
    maxLimit: number;
    readSchema?: TSchema;
    tx?: DbSession;
    readOpts: MongoReadOpts;
  }): Promise<{ total: number; list: z.output<TSchema>[] }> {
    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, { defaultLimit, maxLimit });

    const [total, docs] = await this.runReadPair({
      tx,
      runFirst: () => this.model.countDocuments(filter, readOpts),
      runSecond: () =>
        this.model
          .find(filter, projection, {
            ...readOpts,
            sort,
            skip: safeOffset,
            limit: safeLimit
          })
          .lean()
    });

    return {
      total,
      list: this.parseList(docs, readSchema)
    };
  }

  protected async deleteOneCount(filter: FilterQuery<TDoc>, txOpts: MongoTxOpts): Promise<number> {
    const res = await this.model.deleteOne(filter, txOpts);
    return res.deletedCount ?? 0;
  }

  protected async deleteManyCount(filter: FilterQuery<TDoc>, txOpts: MongoTxOpts): Promise<number> {
    const res = await this.model.deleteMany(filter, txOpts);
    return res.deletedCount ?? 0;
  }

  /** 按分片执行 `$in` 批量删除（单元素自动退化为等值）。 */
  protected async deleteManyByInChunks<TValue>({
    values,
    buildFilter,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    txOpts
  }: {
    values: readonly TValue[];
    buildFilter: (chunkFilter: TValue | { $in: TValue[] }) => FilterQuery<TDoc>;
    chunkSize?: number;
    txOpts: MongoTxOpts;
  }): Promise<number> {
    let deleted = 0;
    for (const chunk of this.chunkBatch(values, chunkSize)) {
      deleted += await this.deleteManyCount(buildFilter(buildEqOrInFilter(chunk)), txOpts);
    }
    return deleted;
  }

  /**
   * 有界过期记录分批清理：
   * 沿时间索引有序投影 `_id` 防全表扫描与内存 `SORT`，删除时可选二次校验 `dateField <= cutoff` 防并发续期误删。
   */
  protected async deleteExpiredBatch({
    dateField,
    before,
    limit,
    defaultLimit,
    maxLimit = MAX_MONGO_DELETE_BATCH_LIMIT,
    recheckDateOnDelete = true,
    txOpts
  }: {
    dateField: keyof TDoc & string;
    before?: Date;
    limit?: number;
    defaultLimit: number;
    maxLimit?: number;
    recheckDateOnDelete?: boolean;
    txOpts: MongoTxOpts;
  }): Promise<number> {
    const validBefore = before !== undefined ? PersistedDateSchema.parse(before) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
      return 0;
    }
    const safeLimit = clampQueryLimit(limit, { defaultLimit, maxLimit });
    const cutoff = validBefore ?? (await this.getServerTime());

    const expiredDocs = await this.model
      .find(
        { [dateField]: { $lte: cutoff } } as FilterQuery<TDoc>,
        { _id: 1 },
        {
          ...txOpts,
          sort: { [dateField]: 1 },
          limit: safeLimit
        }
      )
      .lean();
    if (expiredDocs.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: expiredDocs.map((doc) => doc._id),
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      txOpts,
      buildFilter: (idFilter) =>
        (recheckDateOnDelete
          ? { _id: idFilter, [dateField]: { $lte: cutoff } }
          : { _id: idFilter }) as FilterQuery<TDoc>
    });
  }

  // ---------------------------------------------------------------------------
  // 3. 批量写入与原子 Upsert 原语
  // ---------------------------------------------------------------------------

  /** 顺序分片插入并通过 `parseRow` Fail-Fast 归一化返回（事务内顺序执行防会话并发冲突）。 */
  protected async insertChunked<
    TInsert extends Record<string, unknown>,
    TSchema extends z.ZodTypeAny = TReadSchema
  >({
    docs,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    readSchema,
    tx,
    txOpts
  }: {
    docs: readonly TInsert[];
    chunkSize?: number;
    readSchema?: TSchema;
  } & ({ txOpts: MongoTxOpts; tx?: never } | { tx?: DbSession; txOpts?: never })): Promise<
    z.output<TSchema>[]
  > {
    const resolvedTxOpts = txOpts ?? this.txOpts(tx);
    const parsedDocs: z.output<TSchema>[] = [];
    for (const chunk of this.chunkBatch(docs, chunkSize)) {
      const inserted = await this.withUniqueConflict(() =>
        this.model.insertMany(chunk, { ...resolvedTxOpts, ordered: true })
      );
      for (const doc of inserted) {
        parsedDocs.push(this.parseRow(doc.toObject(), readSchema));
      }
    }
    return parsedDocs;
  }

  /** 无水合分片批量直写（仅返回插入条数），用于大批量写入且调用方不消费 DTO 的场景。 */
  protected async insertChunkedCount<TInsert extends Record<string, unknown>>({
    docs,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    txOpts
  }: {
    docs: readonly TInsert[];
    chunkSize?: number;
    txOpts: MongoTxOpts;
  }): Promise<number> {
    let insertedCount = 0;
    for (const chunk of this.chunkBatch(docs, chunkSize)) {
      const res = await this.withUniqueConflict(() =>
        this.model.collection.insertMany(chunk as Record<string, unknown>[], {
          ...txOpts,
          ordered: true
        })
      );
      insertedCount += res.insertedCount ?? chunk.length;
    }
    return insertedCount;
  }

  /** 分片批量幂等 upsert（复用统一分片与唯一键并发冲突重试策略）。 */
  protected async bulkUpsertChunked({
    operations,
    uniqueKeyFields,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    maxNonTxAttempts = DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS,
    txOpts
  }: {
    operations: readonly {
      filter: FilterQuery<TDoc>;
      update: Record<string, unknown> | Record<string, unknown>[];
    }[];
    uniqueKeyFields: readonly string[];
    chunkSize?: number;
    maxNonTxAttempts?: number;
    txOpts: MongoTxOpts;
  }): Promise<void> {
    if (uniqueKeyFields.length === 0) {
      throw new RangeError('bulkUpsertChunked uniqueKeyFields must not be empty');
    }

    for (const chunk of this.chunkBatch(operations, chunkSize)) {
      const bulkOps: AnyBulkWriteOperation<Record<string, unknown>>[] = chunk.map((operation) => ({
        updateOne: {
          filter: operation.filter as Record<string, unknown>,
          update: operation.update,
          upsert: true
        }
      }));

      await this.runWithUniqueConflictRetry({
        txOpts,
        maxNonTxAttempts,
        operationName: 'bulk upsert',
        isTargetConflict: (error) =>
          this.isPureBulkUniqueConflictOnFields({ error, fields: uniqueKeyFields }),
        isOtherUniqueConflict: isPureMongoDuplicateKeyBulkError,
        run: (inActiveTransaction) =>
          this.model
            .bulkWrite<Record<string, unknown>>(bulkOps, {
              ...txOpts,
              ordered: inActiveTransaction
            })
            .then(() => undefined)
      });
    }
  }

  /**
   * 原子 `findOneAndUpdate({ upsert: true, returnDocument: 'after' })` 封装：
   * 仅接受等值唯一键 `uniqueKey`，防覆写既有 `_id` 或唯一键字段，复用统一唯一键并发冲突重试策略。
   */
  protected async upsertRow<TSchema extends z.ZodTypeAny = TReadSchema>({
    uniqueKey,
    set,
    unset,
    setOnInsert,
    insertId,
    projection,
    readSchema,
    maxNonTxAttempts = DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS,
    tx,
    txOpts
  }: {
    uniqueKey: MongoUpsertUniqueKey;
    set?: Record<string, unknown>;
    unset?: Record<string, 1 | '' | true>;
    setOnInsert?: Record<string, unknown>;
    insertId?: string;
    projection?: ProjectionType<TDoc>;
    readSchema?: TSchema;
    maxNonTxAttempts?: number;
  } & ({ txOpts: MongoTxOpts; tx?: never } | { tx?: DbSession; txOpts?: never })): Promise<
    z.output<TSchema>
  > {
    const parsePrimaryKeyId = (value: unknown): string => {
      if (value instanceof Types.ObjectId) {
        return normalizeEntityId(value.toHexString());
      }
      if (typeof value === 'string' && isValidEntityId(value)) {
        return normalizeEntityId(value);
      }
      throw new RangeError('upsertRow uniqueKey._id must be an ObjectId or valid EntityId');
    };

    const assertNoKeyOverlap = ({
      payload,
      payloadName,
      uniqueKeyFields
    }: {
      payload?: Record<string, unknown>;
      payloadName: 'set' | 'unset' | 'setOnInsert';
      uniqueKeyFields: readonly string[];
    }) => {
      if (payload === undefined) {
        return;
      }
      for (const field of Object.keys(payload)) {
        if (hasFieldPathOverlap(field, '_id')) {
          throw new RangeError(
            payloadName === 'setOnInsert'
              ? 'upsertRow setOnInsert must not include _id; pass insertId or uniqueKey._id instead'
              : `upsertRow ${payloadName} payload must not mutate _id`
          );
        }
        if (uniqueKeyFields.some((keyField) => hasFieldPathOverlap(field, keyField))) {
          throw new RangeError(
            `upsertRow ${payloadName} payload must not overlap uniqueKey field "${field}"`
          );
        }
      }
    };

    const resolvedTxOpts = txOpts ?? this.txOpts(tx);
    const rawUniqueKey: unknown = uniqueKey;
    if (typeof rawUniqueKey !== 'object' || rawUniqueKey === null || Array.isArray(rawUniqueKey)) {
      throw new RangeError('upsertRow uniqueKey must be a plain non-empty object');
    }
    const uniqueKeyProto = Object.getPrototypeOf(rawUniqueKey);
    if (uniqueKeyProto !== Object.prototype && uniqueKeyProto !== null) {
      throw new RangeError('upsertRow uniqueKey must be a plain non-empty object');
    }

    const entries = Object.entries(uniqueKey);
    if (entries.length === 0) {
      throw new RangeError('upsertRow uniqueKey must contain at least one field');
    }

    const filter: Record<string, MongoUpsertKeyValue> = {};
    const uniqueKeyFields: string[] = [];
    let primaryKeyId: string | undefined;

    if (Object.hasOwn(uniqueKey, '_id') && '_id' in uniqueKey) {
      if (entries.length !== 1) {
        throw new RangeError(
          'upsertRow primary-key mode only accepts { _id } without extra fields'
        );
      }
      primaryKeyId = parsePrimaryKeyId(uniqueKey._id);
      filter._id = this.oid(primaryKeyId);
      uniqueKeyFields.push('_id');
    } else {
      for (const [field, value] of entries) {
        if (!isValidMongoFieldPath(field)) {
          throw new RangeError(`Invalid upsertRow uniqueKey field: ${field}`);
        }
        if (!isValidUpsertKeyScalar(value)) {
          throw new RangeError(`Invalid upsertRow uniqueKey scalar value for field "${field}"`);
        }
        filter[field] = value;
        uniqueKeyFields.push(field);
      }
    }

    if (insertId !== undefined && !isValidEntityId(insertId)) {
      throw new RangeError(`Invalid upsertRow insertId: ${insertId}`);
    }
    const normalizedInsertId = insertId !== undefined ? normalizeEntityId(insertId) : undefined;
    if (
      primaryKeyId !== undefined &&
      normalizedInsertId !== undefined &&
      normalizedInsertId !== primaryKeyId
    ) {
      throw new RangeError(
        `upsertRow insertId (${normalizedInsertId}) conflicts with uniqueKey._id (${primaryKeyId})`
      );
    }

    assertNoKeyOverlap({ payload: set, payloadName: 'set', uniqueKeyFields });
    assertNoKeyOverlap({ payload: unset, payloadName: 'unset', uniqueKeyFields });
    assertNoKeyOverlap({ payload: setOnInsert, payloadName: 'setOnInsert', uniqueKeyFields });

    const resolvedInsertId = primaryKeyId ?? normalizedInsertId ?? createEntityId();
    const updateDoc: UpdateQuery<TDoc> = {
      ...(set !== undefined && Object.keys(set).length > 0 ? { $set: set } : {}),
      ...(unset !== undefined && Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      $setOnInsert: {
        ...setOnInsert,
        _id: this.oid(resolvedInsertId)
      }
    };

    return this.runWithUniqueConflictRetry({
      txOpts: resolvedTxOpts,
      maxNonTxAttempts,
      operationName: 'upsert',
      isTargetConflict: (error) =>
        isMongoUniqueConflictOnFields({ error, fields: uniqueKeyFields }),
      isOtherUniqueConflict: isDbUniqueConflictError,
      run: async () => {
        const doc = await this.model
          .findOneAndUpdate(filter, updateDoc, {
            ...resolvedTxOpts,
            upsert: true,
            returnDocument: 'after',
            ...(projection !== undefined ? { projection } : {})
          })
          .lean();
        return this.parseRow(doc, readSchema);
      }
    });
  }
}
