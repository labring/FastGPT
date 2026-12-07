import { isDbUniqueConflictError } from '../errors';
import { deriveMongoIndexName, type MongoCollectionDefinition } from './collection';

export const isNonNullObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null;

const getErrorResult = (node: object): object | undefined =>
  'result' in node && isNonNullObject(node.result) ? node.result : undefined;

/** 沿标准 `Error.cause` 链收集至多 `maxDepth` 层错误对象（含循环引用防护）。 */
export const collectMongoErrorChain = (error: unknown, maxDepth = 3): object[] => {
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

const findInErrorWrapper = <T>(
  error: unknown,
  extract: (node: object) => T | undefined,
  depth = 0
): T | undefined => {
  if (depth > 3 || !isNonNullObject(error)) {
    return undefined;
  }
  const direct = extract(error);
  if (direct !== undefined) {
    return direct;
  }
  for (const key of ['err', 'errorResponse', 'cause'] as const) {
    if (key in error) {
      const next: unknown = Reflect.get(error, key);
      if (next !== error && isNonNullObject(next)) {
        const nested = findInErrorWrapper(next, extract, depth + 1);
        if (nested !== undefined) {
          return nested;
        }
      }
    }
  }
  return undefined;
};

const extractMongoKeyPattern = (error: unknown): object | undefined =>
  findInErrorWrapper(error, (node) =>
    'keyPattern' in node && isNonNullObject(node.keyPattern) ? node.keyPattern : undefined
  );

/**
 * 从 MongoDB E11000 错误文本中提取服务端索引名。
 * 固定格式：`... collection: <ns> index: <indexName> dup key: <value>`；
 * 严格截取首个 ` dup key:` 之前的前缀，隔离用户键值中的引号、花括号或伪造片段。
 */
const extractDuplicateIndexNameFromMessage = (message: string): string | undefined => {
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
  return spaceIdx >= 0 ? tail.slice(0, spaceIdx) : tail;
};

const extractMongoDuplicateIndexName = (error: unknown): string | undefined =>
  findInErrorWrapper(error, (node) => {
    for (const key of ['errmsg', 'message'] as const) {
      if (key in node) {
        const raw: unknown = Reflect.get(node, key);
        if (typeof raw === 'string') {
          const parsed = extractDuplicateIndexNameFromMessage(raw);
          if (parsed !== undefined) {
            return parsed;
          }
        }
      }
    }
    return undefined;
  });

/** 精确比对 MongoDB 唯一索引冲突的 `keyPattern` 或服务端索引名是否命中目标唯一键。 */
export const matchesUniqueConflictTarget = ({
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
  const keyPattern = extractMongoKeyPattern(error);
  if (keyPattern !== undefined) {
    const targetFields = new Set(fields);
    const patternFields = Object.keys(keyPattern);
    return (
      patternFields.length === targetFields.size &&
      patternFields.every((field) => targetFields.has(field))
    );
  }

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

export const getMongoWriteErrorCode = (entry: unknown): unknown => {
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

const hasWriteConcernFields = (obj: object): boolean =>
  ('writeConcernError' in obj &&
    obj.writeConcernError !== null &&
    obj.writeConcernError !== undefined) ||
  ('writeConcernErrors' in obj &&
    Array.isArray(obj.writeConcernErrors) &&
    obj.writeConcernErrors.length > 0);

export const hasNodeWriteConcernError = (node: object): boolean => {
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
  const result = getErrorResult(node);
  if (result === undefined) {
    return false;
  }
  if (hasWriteConcernFields(result)) {
    return true;
  }
  if ('getWriteConcernError' in result && typeof result.getWriteConcernError === 'function') {
    const wcErr: unknown = result.getWriteConcernError();
    return wcErr !== null && wcErr !== undefined;
  }
  return false;
};

/**
 * 识别 Mongoose 批量写入（`insertMany` 与 `bulkWrite` 无序模式）混入的预校验/类型转换错误：
 * - `insertMany({ ordered: false })` 在顶层挂载 `error.results`；
 * - `bulkWrite({ ordered: false })` 在 `error.mongoose.validationErrors` 挂载校验错误（顶层无 `results`）。
 */
export const hasNodeMongooseValidationError = (node: object): boolean => {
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
    return node.results.some((item) => {
      if (item instanceof Error && getMongoWriteErrorCode(item) !== 11000) {
        return true;
      }
      return (
        isNonNullObject(item) &&
        ('errmsg' in item ||
          ('name' in item && (item.name === 'ValidationError' || item.name === 'CastError'))) &&
        getMongoWriteErrorCode(item) !== 11000
      );
    });
  }
  return false;
};

/** 从 `MongoBulkWriteError` / Mongoose 批量异常中提取非空 `writeErrors` 列表。 */
export const getMongoBulkWriteErrors = (node: object): unknown[] | undefined => {
  if ('writeErrors' in node && Array.isArray(node.writeErrors) && node.writeErrors.length > 0) {
    return node.writeErrors;
  }
  const result = getErrorResult(node);
  if (result === undefined) {
    return undefined;
  }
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
    const writeErrors: unknown = result.getWriteErrors();
    if (Array.isArray(writeErrors) && writeErrors.length > 0) {
      return writeErrors;
    }
  }
  return undefined;
};

/** 根据集合显式声明的唯一索引推导与 `fields` 精确匹配的 MongoDB 索引名集合。 */
export const resolveUniqueIndexNamesForFields = <TDoc>(
  collection: MongoCollectionDefinition<TDoc>,
  fields: readonly string[]
): string[] => {
  const targetFields = new Set(fields);
  if (targetFields.size === 0) {
    return [];
  }
  const indexNames: string[] = [];
  if (targetFields.size === 1 && targetFields.has('_id')) {
    indexNames.push('_id_');
  }
  const declaredIndexes = [...collection.indexes, ...(collection.resolveDynamicIndexes?.() ?? [])];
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
};

/**
 * 判断单文档 MongoDB 唯一索引冲突的 `keyPattern` 是否与目标唯一键精确匹配
 * （用于区分唯一键竞争与 `_id_` 等其他唯一索引冲突）。缺失索引元信息时默认保守返回 `true`。
 */
export const isMongoUniqueConflictOnFields = ({
  error,
  fields,
  indexNames,
  fallbackWhenUnknown = true
}: {
  error: unknown;
  fields: readonly string[];
  indexNames?: readonly string[];
  fallbackWhenUnknown?: boolean;
}): boolean => {
  if (fields.length === 0 || !isDbUniqueConflictError(error)) {
    return false;
  }
  return matchesUniqueConflictTarget({
    error,
    fields,
    indexNames,
    fallbackWhenUnknown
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

/**
 * 从批量写入异常因果链中提取合法、去重且升序的冲突操作下标列表；
 * 若任意 `writeErrors` 项缺失合法下标或越界（`< 0` / `>= batchLength`）返回 `null`（fail-closed），
 * 防止在 `$inc` 等非幂等操作下盲目全片重试导致重复累加。
 */
export const extractCollidingBulkIndices = (
  error: unknown,
  batchLength: number
): number[] | null => {
  if (!Number.isInteger(batchLength) || batchLength <= 0) {
    return null;
  }

  const indices = new Set<number>();
  for (const node of collectMongoErrorChain(error)) {
    const writeErrors = getMongoBulkWriteErrors(node);
    if (writeErrors === undefined) {
      continue;
    }
    for (const entry of writeErrors) {
      if (
        !isNonNullObject(entry) ||
        getMongoWriteErrorCode(entry) !== 11000 ||
        !('index' in entry) ||
        typeof entry.index !== 'number' ||
        !Number.isInteger(entry.index) ||
        entry.index < 0 ||
        entry.index >= batchLength
      ) {
        return null;
      }
      indices.add(entry.index);
    }
  }

  if (indices.size === 0) {
    return null;
  }
  return Array.from(indices).sort((a, b) => a - b);
};
