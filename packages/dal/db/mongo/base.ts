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
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import { RepositoryBase } from '../base';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../errors';
import {
  clampQueryLimit,
  clampQueryOffset,
  PersistedDateSchema,
  resolveEntityIdScope,
  validUniqueEntityIds
} from '../parse';
import { getDbRuntime, type DbRuntime } from '../runtime';
import { unwrapNativeDbSession } from '../transaction';
import type { DbDatasource, DbSession, DbTransactionRunner } from '../types';
import { deriveMongoIndexName, type MongoCollectionDefinition } from './collection';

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

const isNonNullObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null;

const collectMongoErrorChain = (error: unknown, maxDepth = 3): object[] => {
  const chain: object[] = [];
  const visited = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    if (!isNonNullObject(current) || visited.has(current)) {
      break;
    }
    visited.add(current);
    chain.push(current);
    if ('cause' in current && current.cause !== undefined && current.cause !== current) {
      current = current.cause;
    } else {
      break;
    }
  }
  return chain;
};

const extractMongoKeyPattern = (error: unknown, depth = 0): object | undefined => {
  if (depth > 3 || !isNonNullObject(error)) {
    return undefined;
  }

  if ('keyPattern' in error && isNonNullObject(error.keyPattern)) {
    return error.keyPattern;
  }

  if ('err' in error && isNonNullObject(error.err)) {
    const nested = extractMongoKeyPattern(error.err, depth + 1);
    if (nested !== undefined) {
      return nested;
    }
  }

  if ('errorResponse' in error && isNonNullObject(error.errorResponse)) {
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

const extractMongoDuplicateIndexNameFromMessage = (message: string): string | undefined => {
  // MongoDB E11000 固定格式：`... collection: <ns> index: <indexName> dup key: <value>`。
  // 严格截取首个 ` dup key:` 之前的服务端元数据前缀，彻底隔离用户键值文本中的引号、花括号或伪造片段。
  const dupKeyIdx = message.indexOf(' dup key:');
  const prefix = dupKeyIdx >= 0 ? message.slice(0, dupKeyIdx) : message;
  const marker = ' index: ';
  const markerIdx = prefix.indexOf(marker);
  if (markerIdx < 0) {
    return undefined;
  }
  const tail = prefix.slice(markerIdx + marker.length).trim();
  if (tail.length === 0) {
    return undefined;
  }
  const spaceIdx = tail.search(/\s/);
  const indexName = spaceIdx >= 0 ? tail.slice(0, spaceIdx) : tail;
  return indexName.length > 0 ? indexName : undefined;
};

const extractMongoDuplicateIndexName = (error: unknown, depth = 0): string | undefined => {
  if (depth > 3 || !isNonNullObject(error)) {
    return undefined;
  }

  if ('errmsg' in error && typeof error.errmsg === 'string') {
    const parsed = extractMongoDuplicateIndexNameFromMessage(error.errmsg);
    if (parsed !== undefined) {
      return parsed;
    }
  }

  if ('message' in error && typeof error.message === 'string') {
    const parsed = extractMongoDuplicateIndexNameFromMessage(error.message);
    if (parsed !== undefined) {
      return parsed;
    }
  }

  if ('err' in error && isNonNullObject(error.err)) {
    const nested = extractMongoDuplicateIndexName(error.err, depth + 1);
    if (nested !== undefined) {
      return nested;
    }
  }

  if ('errorResponse' in error && isNonNullObject(error.errorResponse)) {
    const nested = extractMongoDuplicateIndexName(error.errorResponse, depth + 1);
    if (nested !== undefined) {
      return nested;
    }
  }

  if ('cause' in error && error.cause !== undefined && error.cause !== error) {
    return extractMongoDuplicateIndexName(error.cause, depth + 1);
  }

  return undefined;
};

const matchesUniqueConflictTarget = ({
  error,
  fields,
  indexNames,
  fallbackWhenUnknown
}: {
  error: unknown;
  fields: readonly string[];
  indexNames?: readonly string[];
  fallbackWhenUnknown: boolean;
}): boolean => {
  // 1. 优先使用驱动提供的结构化 keyPattern 做精确字段集合比对。
  const keyPattern = extractMongoKeyPattern(error);
  if (keyPattern !== undefined) {
    const targetFields = new Set(fields);
    const patternFields = Object.keys(keyPattern);
    return (
      patternFields.length === targetFields.size &&
      patternFields.every((field) => targetFields.has(field))
    );
  }

  // 2. 缺失 keyPattern（如真实 bulkWrite / insertMany 的 writeErrors[]）时，精确匹配服务端报告的目标索引名。
  const conflictIndexName = extractMongoDuplicateIndexName(error);
  if (conflictIndexName !== undefined) {
    if (indexNames !== undefined && indexNames.length > 0) {
      return indexNames.includes(conflictIndexName);
    }
    if (conflictIndexName === '_id_') {
      return fields.length === 1 && fields[0] === '_id';
    }
  }

  return fallbackWhenUnknown;
};

/**
 * 判断 MongoDB 唯一索引冲突的 `keyPattern` 或服务端报告的目标索引名是否与目标唯一键精确匹配
 * （用于区分唯一键竞争与非目标唯一索引冲突）。若单文档驱动异常缺失索引元信息，保持保守兼容返回 `true`。
 */
export const isMongoUniqueConflictOnFields = ({
  error,
  fields,
  indexNames
}: {
  error: unknown;
  fields: readonly string[];
  indexNames?: readonly string[];
}): boolean => {
  if (fields.length === 0 || !isDbUniqueConflictError(error)) {
    return false;
  }
  return matchesUniqueConflictTarget({
    error,
    fields,
    indexNames,
    fallbackWhenUnknown: true
  });
};

const getMongoWriteErrorCode = (entry: unknown): unknown => {
  if (!isNonNullObject(entry)) {
    return undefined;
  }
  if ('code' in entry && entry.code !== undefined) {
    return entry.code;
  }
  if ('err' in entry && isNonNullObject(entry.err) && 'code' in entry.err) {
    return entry.err.code;
  }
  return undefined;
};

const getErrorResultObject = (node: object): object | undefined =>
  'result' in node && isNonNullObject(node.result) ? node.result : undefined;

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

const hasNodeWriteConcernError = (node: object): boolean => {
  if (hasWriteConcernFields(node)) {
    return true;
  }
  if (
    'errorResponse' in node &&
    isNonNullObject(node.errorResponse) &&
    hasWriteConcernFields(node.errorResponse)
  ) {
    return true;
  }
  const result = getErrorResultObject(node);
  if (result !== undefined) {
    if (hasWriteConcernFields(result)) {
      return true;
    }
    if ('getWriteConcernError' in result && typeof result.getWriteConcernError === 'function') {
      const writeConcernError: unknown = result.getWriteConcernError();
      if (writeConcernError !== null && writeConcernError !== undefined) {
        return true;
      }
    }
  }
  return false;
};

const hasNodeMongooseValidationError = (node: object): boolean => {
  if ('name' in node && (node.name === 'ValidationError' || node.name === 'CastError')) {
    return true;
  }
  if (
    'mongoose' in node &&
    isNonNullObject(node.mongoose) &&
    'validationErrors' in node.mongoose &&
    Array.isArray(node.mongoose.validationErrors) &&
    node.mongoose.validationErrors.length > 0
  ) {
    return true;
  }
  if ('results' in node && Array.isArray(node.results)) {
    for (const item of node.results) {
      if (item instanceof Error && getMongoWriteErrorCode(item) !== 11000) {
        return true;
      }
      if (
        isNonNullObject(item) &&
        ('errmsg' in item ||
          ('name' in item && (item.name === 'ValidationError' || item.name === 'CastError'))) &&
        getMongoWriteErrorCode(item) !== 11000
      ) {
        return true;
      }
    }
  }
  return false;
};

const getNodeBulkWriteErrors = (node: object): unknown[] | undefined => {
  if ('writeErrors' in node && Array.isArray(node.writeErrors) && node.writeErrors.length > 0) {
    return node.writeErrors;
  }
  const result = getErrorResultObject(node);
  if (result !== undefined) {
    if (
      'writeErrors' in result &&
      Array.isArray(result.writeErrors) &&
      result.writeErrors.length > 0
    ) {
      return result.writeErrors;
    }
    if (
      'result' in result &&
      isNonNullObject(result.result) &&
      'writeErrors' in result.result &&
      Array.isArray(result.result.writeErrors) &&
      result.result.writeErrors.length > 0
    ) {
      return result.result.writeErrors;
    }
    if ('getWriteErrors' in result && typeof result.getWriteErrors === 'function') {
      const resultWriteErrors: unknown = result.getWriteErrors();
      if (Array.isArray(resultWriteErrors) && resultWriteErrors.length > 0) {
        return resultWriteErrors;
      }
    }
  }
  return undefined;
};

/**
 * 仅当批量写入异常完全由 MongoDB 唯一索引冲突（11000）引起，且因果链中不含写关注错误、
 * Mongoose 预校验错误（`mongoose.validationErrors` / `results`）或非 11000 错误时返回 `true`，
 * 供 `insertMany(..., { ordered: false })` 与批量 upsert 路径统一复用，防止误吞校验、写关注或网络故障。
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
    if ('errno' in node && node.errno !== undefined && node.errno !== 11000) {
      return false;
    }

    const writeErrors = getNodeBulkWriteErrors(node);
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

/**
 * 判断纯 MongoDB 批量唯一键冲突（11000）的所有冲突项是否均明确命中目标唯一索引。
 * 严格 fail-closed：优先比对结构化 `keyPattern`，缺失时按服务端报告的精确索引名匹配 `indexNames`，
 * 绝不解析用户键值文本，防止真实 `bulkWrite`/`insertMany` 的 `_id_` 冲突或特殊字符值导致误判。
 */
export const isPureMongoDuplicateKeyBulkErrorOnFields = ({
  error,
  fields,
  indexNames
}: {
  error: unknown;
  fields: readonly string[];
  indexNames?: readonly string[];
}): boolean => {
  if (fields.length === 0 || !isPureMongoDuplicateKeyBulkError(error)) {
    return false;
  }

  const chain = collectMongoErrorChain(error);
  let sawWriteErrors = false;
  for (const node of chain) {
    const writeErrors = getNodeBulkWriteErrors(node);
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
};

/**
 * 从 MongoDB `insertMany({ ordered: false })` 的纯重复键异常中提取本批次实际插入条数。
 * 沿异常因果链依次读取 `result.insertedCount`、`insertedCount`、`insertedDocs.length`
 * 与 `writeErrors`（含 `result.writeErrors` / `result.getWriteErrors()`），兼容多版本驱动形态。
 */
export const extractMongoBulkInsertedCount = ({
  error,
  attemptedCount
}: {
  error: unknown;
  attemptedCount: number;
}): number => {
  for (const node of collectMongoErrorChain(error)) {
    const result = getErrorResultObject(node);
    if (
      result !== undefined &&
      'insertedCount' in result &&
      typeof result.insertedCount === 'number' &&
      Number.isInteger(result.insertedCount) &&
      result.insertedCount >= 0
    ) {
      return result.insertedCount;
    }
    if (
      'insertedCount' in node &&
      typeof node.insertedCount === 'number' &&
      Number.isInteger(node.insertedCount) &&
      node.insertedCount >= 0
    ) {
      return node.insertedCount;
    }
    if ('insertedDocs' in node && Array.isArray(node.insertedDocs)) {
      return node.insertedDocs.length;
    }
    const writeErrors = getNodeBulkWriteErrors(node);
    if (writeErrors !== undefined) {
      return Math.max(0, attemptedCount - writeErrors.length);
    }
  }
  return 0;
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

  /** 根据集合显式声明的唯一索引推导与 `fields` 精确匹配的 MongoDB 索引名集合（复用 `deriveMongoIndexName`）。 */
  protected resolveUniqueIndexNamesForFields(fields: readonly string[]): string[] {
    const targetFields = new Set(fields);
    if (targetFields.size === 0) {
      return [];
    }
    const indexNames: string[] = [];
    if (targetFields.size === 1 && targetFields.has('_id')) {
      indexNames.push('_id_');
    }
    const declaredIndexes = [
      ...this.collection.indexes,
      ...(this.collection.resolveDynamicIndexes?.() ?? [])
    ];
    for (const idx of declaredIndexes) {
      if (idx.options?.unique !== true) {
        continue;
      }
      const idxFields = Object.keys(idx.key as Record<string, unknown>);
      if (
        idxFields.length === targetFields.size &&
        idxFields.every((field) => targetFields.has(field))
      ) {
        indexNames.push(deriveMongoIndexName(idx));
      }
    }
    return indexNames;
  }

  /** 判断批量唯一键冲突（11000）的所有写错误是否均命中当前集合与 `fields` 对应的目标唯一索引。 */
  protected isPureBulkUniqueConflictOnFields({
    error,
    fields
  }: {
    error: unknown;
    fields: readonly string[];
  }): boolean {
    return isPureMongoDuplicateKeyBulkErrorOnFields({
      error,
      fields,
      indexNames: this.resolveUniqueIndexNamesForFields(fields)
    });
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
    return validUniqueEntityIds(ids).map((id) => new Types.ObjectId(id));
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
   * - 活跃事务内强制透传 `session` 且忽略 `useReadReplica` / `forcePrimary`，保证读己之写；
   * - 非事务且开启 `useReadReplica` 时附带 `readPreference: 'secondaryPreferred'`；
   * - 非事务未开从库且显式要求 `forcePrimary` 时附带 `readPreference: 'primary'`。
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

  protected async deleteOneCount(filter: FilterQuery<TDoc>, txOpts: MongoTxOpts): Promise<number> {
    const res = await this.model.deleteOne(filter, txOpts);
    return res.deletedCount ?? 0;
  }

  protected async deleteManyCount(filter: FilterQuery<TDoc>, txOpts: MongoTxOpts): Promise<number> {
    const res = await this.model.deleteMany(filter, txOpts);
    return res.deletedCount ?? 0;
  }

  /**
   * 对可能超出单批上限的集合值按分片执行 `deleteMany`（单元素自动退化为等值，避免大 `$in` 与跨库参数上限问题）。
   */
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
    assertValidMongoChunkSize(chunkSize);
    if (values.length === 0) {
      return 0;
    }

    let deleted = 0;
    for (let offset = 0; offset < values.length; offset += chunkSize) {
      const chunk = values.slice(offset, offset + chunkSize);
      deleted += await this.deleteManyCount(buildFilter(buildEqOrInFilter(chunk)), txOpts);
    }
    return deleted;
  }

  /**
   * 通用单条文档创建原语：封装 Mongoose `create([doc], txOpts)` 数组约定、唯一键冲突映射与写后 Fail-Fast `parseRow`。
   */
  protected async createOne<
    TInsert extends Record<string, unknown>,
    TSchema extends z.ZodTypeAny = TReadSchema
  >({
    doc,
    tx,
    readSchema,
    transformRaw,
    constraint,
    message
  }: {
    doc: TInsert;
    tx?: DbSession;
    readSchema?: TSchema;
    transformRaw?: (raw: unknown) => unknown;
    constraint?: string;
    message?: string;
  }): Promise<z.output<TSchema>> {
    const txOpts = this.txOpts(tx);
    const [created] = await this.withUniqueConflict(() => this.model.create([doc], txOpts), {
      constraint,
      message
    });
    const raw = created.toObject();
    return this.parseRow(transformRaw !== undefined ? transformRaw(raw) : raw, readSchema);
  }

  /**
   * 通用偏移量分页查询原语（`countDocuments` + `find` 成对执行）：
   * 统一钳制 `offset` / `limit`、事务感知串行/并发执行、显式投影与出口 `parseList`。
   */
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
    useReadReplica = false,
    forcePrimary = false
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
    useReadReplica?: boolean;
    forcePrimary?: boolean;
  }): Promise<{ total: number; list: z.output<TSchema>[] }> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary });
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

  /**
   * 通用有界过期记录分批清理原语：
   * - 沿指定时间索引有序投影 `_id` 防止全表扫描与内存 `SORT`，并钳制批次上限防 OOM；
   * - 删除时可选二次附带 `dateField <= cutoff` 守卫，防止读批与删批间隙被原地续期/抢占的记录遭误删。
   */
  protected async deleteExpiredBatch({
    dateField,
    before,
    limit,
    defaultLimit,
    maxLimit = MAX_MONGO_DELETE_BATCH_LIMIT,
    recheckDateOnDelete = true,
    tx
  }: {
    dateField: keyof TDoc & string;
    before?: Date;
    limit?: number;
    defaultLimit: number;
    maxLimit?: number;
    recheckDateOnDelete?: boolean;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const validBefore = before !== undefined ? PersistedDateSchema.parse(before) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
      return 0;
    }
    const safeLimit = clampQueryLimit(limit, { defaultLimit, maxLimit });
    const cutoff = validBefore ?? (await this.getServerTime());

    const expiredFilter = { [dateField]: { $lte: cutoff } } as FilterQuery<TDoc>;
    const expiredDocs = await this.model
      .find(
        expiredFilter,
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

    const expiredIds = expiredDocs.map((doc) => doc._id);
    return this.deleteManyByInChunks({
      values: expiredIds,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      txOpts,
      buildFilter: (idFilter) =>
        (recheckDateOnDelete
          ? { _id: idFilter, [dateField]: { $lte: cutoff } }
          : { _id: idFilter }) as FilterQuery<TDoc>
    });
  }

  /**
   * 按固定分片大小顺序执行 `insertMany({ ordered: true })`，统一映射唯一冲突并通过 `parseRow` Fail-Fast 归一化返回。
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
    assertValidMongoChunkSize(chunkSize);
    if (docs.length === 0) {
      return [];
    }

    const parsedDocs: z.output<TSchema>[] = [];
    for (let offset = 0; offset < docs.length; offset += chunkSize) {
      const chunk = docs.slice(offset, offset + chunkSize);
      const inserted = await this.withUniqueConflict(() =>
        this.model.insertMany(chunk, { ...txOpts, ordered: true })
      );
      // 刚写入的新行必须走 Fail-Fast（parseRow），防止写/读契约漂移被静默吞掉导致残缺事务提交。
      for (const doc of inserted) {
        parsedDocs.push(this.parseRow(doc.toObject(), readSchema));
      }
    }

    return parsedDocs;
  }

  /**
   * 无水合分片批量写入（返回插入条数），适用于大批量入库且调用方不消费返回 DTO 的场景（如万行同义词入库）。
   * 跳过 Mongoose 文档实例化与出口逐行 ReadSchema 校验，调用方必须在写入前完成 WriteSchema 校验与 BSON 类型构造。
   */
  protected async insertChunkedCount<TInsert extends Record<string, unknown>>({
    docs,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    tx
  }: {
    docs: readonly TInsert[];
    chunkSize?: number;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    assertValidMongoChunkSize(chunkSize);
    if (docs.length === 0) {
      return 0;
    }

    let insertedCount = 0;
    for (let offset = 0; offset < docs.length; offset += chunkSize) {
      const chunk = docs.slice(offset, offset + chunkSize);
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

  /**
   * 分片批量幂等 upsert（`bulkWrite` + `updateOne({ upsert: true })`）：
   * - 活跃事务内采用 `ordered: true`，命中目标唯一键冲突转抛可重试 `DbTransactionConflictError`；
   * - 非事务路径采用 `ordered: false`，命中目标唯一键并发竞争时做有限次收敛重试（对齐 `upsertRow` 与 OceanBase `ON DUPLICATE KEY UPDATE`）；
   * - 非目标唯一索引冲突映射为 `DbUniqueConflictError`，写关注或混合错误原样上抛。
   */
  protected async bulkUpsertChunked({
    operations,
    uniqueKeyFields,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    maxNonTxAttempts = DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS,
    tx
  }: {
    operations: readonly {
      filter: FilterQuery<TDoc>;
      update: Record<string, unknown> | Record<string, unknown>[];
    }[];
    uniqueKeyFields: readonly string[];
    chunkSize?: number;
    maxNonTxAttempts?: number;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    assertValidMongoChunkSize(chunkSize);
    if (!Number.isInteger(maxNonTxAttempts) || maxNonTxAttempts < 1) {
      throw new RangeError(`maxNonTxAttempts must be a positive integer, got ${maxNonTxAttempts}`);
    }
    if (uniqueKeyFields.length === 0) {
      throw new RangeError('bulkUpsertChunked uniqueKeyFields must not be empty');
    }
    if (operations.length === 0) {
      return;
    }

    const inActiveTransaction = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTransaction ? 1 : maxNonTxAttempts;

    for (let offset = 0; offset < operations.length; offset += chunkSize) {
      const chunk = operations.slice(offset, offset + chunkSize);
      const bulkOps: AnyBulkWriteOperation<Record<string, unknown>>[] = chunk.map((operation) => ({
        updateOne: {
          filter: operation.filter as Record<string, unknown>,
          update: operation.update,
          upsert: true
        }
      }));

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          await this.model.bulkWrite<Record<string, unknown>>(bulkOps, {
            ...txOpts,
            // 活跃事务内任何 E11000 都会中止事务，使用 ordered: true 避免无意义后续分派。
            ordered: inActiveTransaction
          });
          break;
        } catch (error) {
          if (this.isPureBulkUniqueConflictOnFields({ error, fields: uniqueKeyFields })) {
            if (inActiveTransaction) {
              throw new DbTransactionConflictError(
                error,
                `${this.tableName} concurrent bulk upsert conflict inside transaction`
              );
            }
            if (attempt + 1 < maxAttempts) {
              continue;
            }
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent bulk upsert exceeded retry attempts`
            );
          }
          if (isPureMongoDuplicateKeyBulkError(error)) {
            throw new DbUniqueConflictError({ table: this.tableName, cause: error });
          }
          throw error;
        }
      }
    }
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
        if (
          isMongoUniqueConflictOnFields({
            error,
            fields: uniqueKeyFields,
            indexNames: this.resolveUniqueIndexNamesForFields(uniqueKeyFields)
          })
        ) {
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
