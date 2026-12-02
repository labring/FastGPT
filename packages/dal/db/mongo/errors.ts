import { isDbUniqueConflictError } from '../errors';
import { deriveMongoIndexName, type MongoCollectionDefinition } from './collection';

const isNonNullObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null;

const getErrorResult = (node: object): object | undefined =>
  'result' in node && isNonNullObject(node.result) ? node.result : undefined;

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

const hasWriteConcernFields = (obj: object): boolean =>
  ('writeConcernError' in obj &&
    obj.writeConcernError !== null &&
    obj.writeConcernError !== undefined) ||
  ('writeConcernErrors' in obj &&
    Array.isArray(obj.writeConcernErrors) &&
    obj.writeConcernErrors.length > 0);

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

const hasNodeMongooseValidationError = (node: object): boolean => {
  if ('name' in node && (node.name === 'ValidationError' || node.name === 'CastError')) {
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
 * 仅当批量写入异常完全由 MongoDB 唯一索引冲突（11000）引起，且不含写关注错误、
 * Mongoose 预校验错误（`ValidationError`/`CastError`/`results`）或非 11000 错误时返回 `true`。
 */
export const isPureMongoDuplicateKeyBulkError = (error: unknown): boolean => {
  if (!isNonNullObject(error)) {
    return false;
  }
  const nodes: object[] = [error];
  if ('cause' in error && isNonNullObject(error.cause) && error.cause !== error) {
    nodes.push(error.cause);
  }

  let hasMongoDuplicateKey = false;
  for (const node of nodes) {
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
 * 判断纯 MongoDB 批量唯一键冲突（11000）的所有冲突项是否均明确命中目标唯一索引（严格 fail-closed）。
 * 优先比对 `keyPattern`，缺失时按服务端报告的 `index: <name> dup key:` 匹配 `indexNames`。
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
  if (fields.length === 0 || !isPureMongoDuplicateKeyBulkError(error) || !isNonNullObject(error)) {
    return false;
  }

  const writeErrors =
    getMongoBulkWriteErrors(error) ??
    ('cause' in error && isNonNullObject(error.cause)
      ? getMongoBulkWriteErrors(error.cause)
      : undefined);

  if (writeErrors !== undefined) {
    return writeErrors.every((entry) =>
      matchesUniqueConflictTarget({
        error: entry,
        fields,
        indexNames,
        fallbackWhenUnknown: false
      })
    );
  }

  return matchesUniqueConflictTarget({
    error,
    fields,
    indexNames,
    fallbackWhenUnknown: false
  });
};
