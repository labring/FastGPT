import { Types, type FilterQuery, type PipelineStage } from 'mongoose';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';

/** 只投递同团队中待删子树的根。父级已被清理的孤立子资源自动成为新的根。 */
export const markedDeletionRoots = (
  collection: string,
  scope: Record<string, unknown> = {}
): PipelineStage[] => [
  // 默认过滤 teamId 非空；放在 ...scope 之前以允许按单一 teamId 收敛匹配并命中团队前缀索引。
  { $match: { teamId: { $ne: null }, ...scope, deleteTime: { $type: 'date' } } },
  { $project: { teamId: 1, parentId: 1 } },
  {
    $lookup: {
      from: collection,
      let: { parent: { $ifNull: ['$parentId', null] }, team: '$teamId' },
      pipeline: [
        {
          $match: {
            ...scope,
            deleteTime: { $type: 'date' },
            $expr: {
              $and: [{ $eq: ['$_id', '$$parent'] }, { $eq: ['$teamId', '$$team'] }]
            }
          }
        },
        { $project: { _id: 1 } }
      ],
      as: 'markedParent'
    }
  },
  { $match: { 'markedParent.0': { $exists: false } } },
  { $project: { teamId: 1, parentId: 1 } }
];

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

const assertValidMongoTtlField = (field: string): string => {
  if (!isValidMongoFieldPath(field)) {
    throw new RangeError(`Invalid MongoDB TTL field path: ${field}`);
  }
  return `$${field}`;
};

/** 构造已过期的标量 BSON Date `$expr` 谓词，避免缺失、null 或非 Date 脏值被误判过期。 */
export const buildMongoExpiredDateExpr = (field = 'expireAt') => {
  const fieldRef = assertValidMongoTtlField(field);
  return {
    $and: [{ $eq: [{ $type: fieldRef }, 'date'] }, { $lte: [fieldRef, '$$NOW'] }]
  };
};

/** 构造读路径未过期 `$expr` 谓词：排除已过期标量 Date，保留缺失/null/非 Date 脏值交由读出口 `parseList` 隔离。 */
export const buildMongoNotExpiredDateExpr = (field = 'expireAt') => ({
  $not: buildMongoExpiredDateExpr(field)
});

/** 构造写路径活跃标量 BSON Date `$expr` 谓词：仅命中严格未过期的 Date 文档，避免篡改损坏文档。 */
export const buildMongoActiveDateExpr = (field = 'expireAt') => {
  const fieldRef = assertValidMongoTtlField(field);
  return {
    $and: [{ $eq: [{ $type: fieldRef }, 'date'] }, { $gt: [fieldRef, '$$NOW'] }]
  };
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

const normalizeNegativeZero = (value: number): number => (value === 0 ? 0 : value);

/**
 * 将 MongoDB `.lean()` / `.aggregate()` 返回的 BSON 数值对象（`Decimal128` / `Long` / `Int32` / `Double`）
 * 归一为对应的 JS `number`（并将 `-0` 规整为 `0`），非 BSON 数值原样透传（仅在 Mongo 仓储边界消解驱动类型）。
 */
export const extractMongoBsonNumber = (value: unknown): unknown => {
  if (typeof value !== 'object' || value === null || !('_bsontype' in value)) {
    return value;
  }

  switch (value._bsontype) {
    case 'Decimal128': {
      if (typeof value.toString === 'function' && value.toString !== Object.prototype.toString) {
        return normalizeNegativeZero(Number(value.toString()));
      }
      return value;
    }
    case 'Long': {
      if ('toNumber' in value && typeof value.toNumber === 'function') {
        const parsed: unknown = value.toNumber();
        if (typeof parsed === 'number') {
          return normalizeNegativeZero(parsed);
        }
      }
      return value;
    }
    case 'Int32':
    case 'Double': {
      if ('value' in value && typeof value.value === 'number') {
        return normalizeNegativeZero(value.value);
      }
      return value;
    }
    default:
      return value;
  }
};

/** 将 `.lean()` / `.aggregate()` 文档中指定字段的 BSON 数值对象归一为 JS `number`，无变更时原样返回原对象。 */
export const normalizeMongoNumericFields = (doc: unknown, fields: readonly string[]): unknown => {
  if (!isPlainRecord(doc)) {
    return doc;
  }

  let patched: Record<string, unknown> | undefined;
  for (const field of fields) {
    if (!(field in doc)) {
      continue;
    }
    const raw = doc[field];
    const normalized = extractMongoBsonNumber(raw);
    if (!Object.is(normalized, raw)) {
      patched ??= { ...doc };
      patched[field] = normalized;
    }
  }
  return patched ?? doc;
};

/** 对非空去重数组生成等值或 `$in` 过滤条件（单元素退化为等值以简化索引扫描计划）。 */
export const buildEqOrInFilter = <T>(values: readonly T[]): T | { $in: T[] } =>
  values.length === 1 ? values[0] : { $in: [...values] };

export type MongoDashboardDateGranularity = 'day' | 'month' | 'quarter';

/** 生成按当地日历分桶的日期字符串；季度从 1/4/7/10 月开始，保留旧版 MongoDB 兼容性。 */
export const getDashboardDateExpression = ({
  date,
  timezone,
  granularity = 'day'
}: {
  date: string;
  timezone: string;
  granularity?: MongoDashboardDateGranularity;
}) => {
  if (granularity === 'quarter') {
    const month = { $month: { date, timezone } };
    return {
      $dateToString: {
        format: '%Y-%m-%d',
        date: {
          $dateFromParts: {
            year: { $year: { date, timezone } },
            month: { $subtract: [month, { $mod: [{ $subtract: [month, 1] }, 3] }] },
            day: 1
          }
        },
        timezone: 'UTC'
      }
    };
  }
  return {
    $dateToString: {
      format: granularity === 'month' ? '%Y-%m-01' : '%Y-%m-%d',
      date,
      timezone
    }
  };
};
