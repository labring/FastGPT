import {
  Types,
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
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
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

export const DEFAULT_MONGO_INSERT_CHUNK_SIZE = 500;
export const MAX_MONGO_INSERT_CHUNK_SIZE = 1000;
export const DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS = 3;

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
 * 判断 MongoDB 唯一索引冲突的 `keyPattern` 是否与目标唯一键字段集合精确匹配（用于区分唯一键竞争与非目标唯一索引冲突）。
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
  const targetFields = new Set(fields);
  const patternFields = Object.keys(keyPattern);
  return (
    patternFields.length === targetFields.size &&
    patternFields.every((field) => targetFields.has(field))
  );
};

const getMongoWriteErrorCode = (entry: unknown): unknown => {
  if (entry === null || entry === undefined || typeof entry !== 'object') {
    return undefined;
  }
  if ('code' in entry && entry.code !== undefined) {
    return entry.code;
  }
  if (
    'err' in entry &&
    entry.err !== null &&
    entry.err !== undefined &&
    typeof entry.err === 'object' &&
    'code' in entry.err
  ) {
    return entry.err.code;
  }
  return undefined;
};

const hasWriteConcernFields = (obj: object): boolean => {
  if (
    'writeConcernError' in obj &&
    obj.writeConcernError !== null &&
    obj.writeConcernError !== undefined
  ) {
    return true;
  }
  if (
    'writeConcernErrors' in obj &&
    Array.isArray(obj.writeConcernErrors) &&
    obj.writeConcernErrors.length > 0
  ) {
    return true;
  }
  return false;
};

const hasMongoWriteConcernError = (error: unknown): boolean => {
  if (error === null || error === undefined || typeof error !== 'object') {
    return false;
  }
  if (hasWriteConcernFields(error)) {
    return true;
  }
  if (
    'result' in error &&
    error.result !== null &&
    error.result !== undefined &&
    typeof error.result === 'object'
  ) {
    if (hasWriteConcernFields(error.result)) {
      return true;
    }
    if (
      'getWriteConcernError' in error.result &&
      typeof error.result.getWriteConcernError === 'function'
    ) {
      const writeConcernError: unknown = error.result.getWriteConcernError();
      if (writeConcernError !== null && writeConcernError !== undefined) {
        return true;
      }
    }
  }
  return false;
};

const getMongoBulkWriteErrors = (error: unknown): unknown[] | undefined => {
  if (error === null || error === undefined || typeof error !== 'object') {
    return undefined;
  }
  if ('writeErrors' in error && Array.isArray(error.writeErrors) && error.writeErrors.length > 0) {
    return error.writeErrors;
  }
  if (
    'result' in error &&
    error.result !== null &&
    error.result !== undefined &&
    typeof error.result === 'object'
  ) {
    if (
      'writeErrors' in error.result &&
      Array.isArray(error.result.writeErrors) &&
      error.result.writeErrors.length > 0
    ) {
      return error.result.writeErrors;
    }
    if ('getWriteErrors' in error.result && typeof error.result.getWriteErrors === 'function') {
      const resultWriteErrors: unknown = error.result.getWriteErrors();
      if (Array.isArray(resultWriteErrors) && resultWriteErrors.length > 0) {
        return resultWriteErrors;
      }
    }
  }
  return undefined;
};

/**
 * 仅当批量写入异常完全由 MongoDB 唯一索引冲突（11000）引起且不含写关注或非重复键错误时返回 `true`，
 * 供 `insertMany(..., { ordered: false })` 等批量容忍重复路径统一复用，防止误吞校验、写关注或网络故障。
 */
export const isPureMongoDuplicateKeyBulkError = (error: unknown): boolean => {
  if (!isDbUniqueConflictError(error) || hasMongoWriteConcernError(error)) {
    return false;
  }
  const writeErrors = getMongoBulkWriteErrors(error);
  if (writeErrors !== undefined) {
    return writeErrors.every((entry) => getMongoWriteErrorCode(entry) === 11000);
  }
  return true;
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

  /**
   * 计算单 ID 与 ID 列表的作用域过滤条件（同时传入时求交集，避免互相覆盖）：
   * - 均未传入返回 `undefined`（调用方按需忽略该字段或按空作用域早退）；
   * - 任一输入非法或交集为空返回 `null`（调用方短路返回空结果 / `0`）。
   */
  protected buildEntityScopeFilter({
    singleId,
    multiIds
  }: {
    singleId?: string;
    multiIds?: readonly string[];
  }): Types.ObjectId | { $in: Types.ObjectId[] } | undefined | null {
    let singleOid: Types.ObjectId | undefined;
    if (singleId !== undefined) {
      const parsed = this.tryOid(singleId);
      if (parsed === null) {
        return null;
      }
      singleOid = parsed;
    }

    let validMulti: Types.ObjectId[] | undefined;
    if (multiIds !== undefined) {
      validMulti = this.validUniqueOids(multiIds);
      if (validMulti.length === 0) {
        return null;
      }
    }

    if (singleOid !== undefined && validMulti !== undefined) {
      const singleHex = singleOid.toHexString();
      return validMulti.some((item) => item.toHexString() === singleHex) ? singleOid : null;
    }
    if (singleOid !== undefined) {
      return singleOid;
    }
    if (validMulti !== undefined) {
      return buildEqOrInFilter(validMulti);
    }
    return undefined;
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
   * 按固定分片大小顺序执行 `insertMany({ ordered: true })`，统一映射唯一冲突并通过 `parseList` 归一化返回。
   * 即使在活跃事务内也严格顺序分片，避免同一 `ClientSession` 并发写入触发驱动异常。
   */
  protected async insertChunked<
    TInsert extends Record<string, unknown>,
    TSchema extends z.ZodTypeAny = TReadSchema
  >({
    docs,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    readSchema,
    tx
  }: {
    docs: readonly TInsert[];
    chunkSize?: number;
    readSchema?: TSchema;
    tx?: DbSession;
  }): Promise<z.output<TSchema>[]> {
    const txOpts = this.txOpts(tx);
    if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_MONGO_INSERT_CHUNK_SIZE) {
      throw new RangeError(
        `chunkSize must be an integer between 1 and ${MAX_MONGO_INSERT_CHUNK_SIZE}, got ${chunkSize}`
      );
    }
    if (docs.length === 0) {
      return [];
    }

    const plainDocs: unknown[] = [];
    for (let offset = 0; offset < docs.length; offset += chunkSize) {
      const chunk = docs.slice(offset, offset + chunkSize);
      const inserted = await this.withUniqueConflict(() =>
        this.model.insertMany(chunk, { ...txOpts, ordered: true })
      );
      for (const doc of inserted) {
        plainDocs.push(doc.toObject());
      }
    }

    return this.parseList(plainDocs, readSchema);
  }

  /**
   * 原子 `findOneAndUpdate({ upsert: true, returnDocument: 'after' })` 封装：
   * - 入口仅接受等值唯一键对象 `uniqueKey`（主键模式 `{ _id }` 或业务唯一键平铺标量对象），单一来源构造查询条件与冲突重试字段集合；需要附加状态/归属条件的更新应保留在领域仓储显式实现；
   * - 冲突更新禁止覆盖既有 `_id` 或篡改 `uniqueKey` 字段（`set` / `unset` / `setOnInsert` 与之重叠时 fail-fast 拒绝）；
   * - 区分活跃事务（禁止复用已中止会话重试，目标键精确竞争转抛 `DbTransactionConflictError`）与普通会话（允许有限次收敛重试）；
   * - 非预期唯一索引或次级唯一键冲突统一映射为 `DbUniqueConflictError`。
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
    tx
  }: {
    uniqueKey: MongoUpsertUniqueKey;
    set?: Record<string, unknown>;
    unset?: Record<string, 1 | '' | true>;
    setOnInsert?: Record<string, unknown>;
    insertId?: string;
    projection?: ProjectionType<TDoc>;
    readSchema?: TSchema;
    maxNonTxAttempts?: number;
    tx?: DbSession;
  }): Promise<z.output<TSchema>> {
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

    const txOpts = this.txOpts(tx);
    if (!Number.isInteger(maxNonTxAttempts) || maxNonTxAttempts < 1) {
      throw new RangeError(`maxNonTxAttempts must be a positive integer, got ${maxNonTxAttempts}`);
    }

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

    const inActiveTransaction = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTransaction ? 1 : maxNonTxAttempts;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const doc = await this.model
          .findOneAndUpdate(filter, updateDoc, {
            ...txOpts,
            upsert: true,
            returnDocument: 'after',
            ...(projection !== undefined ? { projection } : {})
          })
          .lean();

        return this.parseRow(doc, readSchema);
      } catch (error) {
        if (isMongoUniqueConflictOnFields({ error, fields: uniqueKeyFields })) {
          if (inActiveTransaction) {
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent upsert conflict inside transaction`
            );
          }
          if (attempt + 1 < maxAttempts) {
            continue;
          }
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent upsert exceeded retry attempts`
          );
        }
        if (isDbUniqueConflictError(error)) {
          throw new DbUniqueConflictError({ table: this.tableName, cause: error });
        }
        throw error;
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} concurrent upsert exceeded retry attempts`
    );
  }
}
