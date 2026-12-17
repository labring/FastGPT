import { Types, type FilterQuery } from 'mongoose';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';

export const DEFAULT_MONGO_INSERT_CHUNK_SIZE = 500;
export const MAX_MONGO_INSERT_CHUNK_SIZE = 1000;
export const DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS = 3;
export const MAX_MONGO_DELETE_BATCH_LIMIT = 10_000;

export const assertValidMongoChunkSize = (chunkSize: number): void => {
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

export const isValidMongoFieldPath = (field: string): boolean => {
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

export const hasFieldPathOverlap = (fieldA: string, fieldB: string): boolean =>
  fieldA === fieldB || fieldA.startsWith(`${fieldB}.`) || fieldB.startsWith(`${fieldA}.`);

export type MongoUpsertKeyValue = Types.ObjectId | string | number | boolean | Date;

export type MongoUpsertPrimaryKey = {
  _id: Types.ObjectId | string;
};

export type MongoUpsertBusinessKey = Record<string, MongoUpsertKeyValue> & {
  _id?: never;
};

export type MongoUpsertUniqueKey = MongoUpsertPrimaryKey | MongoUpsertBusinessKey;

export type MongoBulkUpsertOperation<TDoc = Record<string, unknown>> = {
  filter: FilterQuery<TDoc>;
  update: Record<string, unknown> | Record<string, unknown>[];
};

export const isValidUpsertKeyScalar = (value: unknown): value is MongoUpsertKeyValue => {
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

/**
 * 基于单次查询投影的 `__dbNow` 判定文档是否已到达或超过服务端过期时间；
 * 缺省或 `undefined` 过期时间视为永不过期。
 */
export const isMongoDocExpiredByProjectedNow = (
  rawDoc: unknown,
  expiredAt: Date | undefined
): boolean => expiredAt !== undefined && expiredAt <= extractMongoProjectedNow(rawDoc);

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
