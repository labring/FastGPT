import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import type {
  CreateOpenApiWriteInput,
  OpenApiDomainDTO
} from '@fastgpt/dal/db/repos/openApi/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';

export const OPEN_API_COLLECTION_NAME = 'openapis';

export type OpenApiRawDocInput = {
  _id?: Types.ObjectId | string;
  teamId: Types.ObjectId | string;
  tmbId: Types.ObjectId | string;
  apiKey: string;
  type?: unknown;
  createTime?: unknown;
  lastUsedTime?: unknown;
  appId?: unknown;
  appName?: unknown;
  tagIds?: unknown;
  authProxy?: unknown;
  disabled?: unknown;
  name?: unknown;
  usagePoints?: unknown;
  limit?: unknown;
};

export type OpenApiRawStoredDoc = Omit<OpenApiRawDocInput, '_id' | 'teamId' | 'tmbId'> & {
  _id: Types.ObjectId;
  teamId: Types.ObjectId | string;
  tmbId: Types.ObjectId | string;
};

const normalizeEntityIdField = (value: Types.ObjectId | string): Types.ObjectId | string =>
  typeof value === 'string' && isValidEntityId(value) ? new Types.ObjectId(value) : value;

const normalizeFilterValue = (value: unknown): unknown => {
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeFilterValue(item));
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Types.ObjectId) &&
    !(value instanceof Date) &&
    !(value instanceof RegExp)
  ) {
    const entries = Object.entries(value).map(([k, v]) => [k, normalizeFilterValue(v)]);
    return Object.fromEntries(entries);
  }
  return value;
};

const normalizeOpenApiFilter = (filter: Record<string, unknown>): Record<string, unknown> => {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' || key === '$and' || key === '$nor') {
      normalized[key] = Array.isArray(value)
        ? value.map((item) =>
            typeof item === 'object' && item !== null && !Array.isArray(item)
              ? normalizeOpenApiFilter(item as Record<string, unknown>)
              : item
          )
        : value;
    } else if (
      key === '_id' ||
      key === 'teamId' ||
      key === 'tmbId' ||
      key === 'appId' ||
      key === 'tagIds'
    ) {
      normalized[key] = normalizeFilterValue(value);
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
};

const toStoredRawDoc = (doc: OpenApiRawDocInput): OpenApiRawStoredDoc => {
  const resolvedId = (() => {
    if (doc._id === undefined) {
      return new Types.ObjectId();
    }
    if (doc._id instanceof Types.ObjectId) {
      return doc._id;
    }
    if (isValidEntityId(doc._id)) {
      return new Types.ObjectId(doc._id);
    }
    throw new RangeError(`Invalid OpenApiRawDocInput._id: "${doc._id}"`);
  })();
  return {
    ...doc,
    _id: resolvedId,
    teamId: normalizeEntityIdField(doc.teamId),
    tmbId: normalizeEntityIdField(doc.tmbId)
  };
};

/** 获取 `openapis` 物理集合句柄（供遗留脏数据构造、物理存储断言与迁移测试使用）。 */
export const getOpenApiCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<OpenApiRawStoredDoc>(OPEN_API_COLLECTION_NAME);
};

/** 清空 `openapis` 物理集合中的所有测试文档。 */
export const clearOpenApiCollection = () => getOpenApiCollection().deleteMany({});

/** 通过 `OpenApiRepoToken` 创建一条经过域契约校验的测试 API Key。 */
export const createOpenApiKey = async (
  data: CreateOpenApiWriteInput,
  tx?: DbSession
): Promise<OpenApiDomainDTO> => injectRepo(OpenApiRepoToken).create({ data, tx });

/** 顺序批量创建经过域契约校验的测试 API Key（兼容事务内复用）。 */
export const createOpenApiKeys = async (
  items: readonly CreateOpenApiWriteInput[],
  tx?: DbSession
): Promise<OpenApiDomainDTO[]> => {
  const repo = injectRepo(OpenApiRepoToken);
  const created: OpenApiDomainDTO[] = [];
  for (const data of items) {
    created.push(await repo.create({ data, tx }));
  }
  return created;
};

/** 通过原生 `openapis` 集合插入原始文档（保留未标准化字段用于历史兼容与脏数据测试）。 */
export const insertRawOpenApiDoc = async (
  doc: OpenApiRawDocInput
): Promise<OpenApiRawStoredDoc> => {
  const stored = toStoredRawDoc(doc);
  await getOpenApiCollection().insertOne(stored);
  return stored;
};

/** 批量插入原始 `openapis` 文档。 */
export const insertRawOpenApiDocs = async (
  docs: readonly OpenApiRawDocInput[]
): Promise<OpenApiRawStoredDoc[]> => {
  const storedList = docs.map((doc) => toStoredRawDoc(doc));
  if (storedList.length > 0) {
    await getOpenApiCollection().insertMany(storedList);
  }
  return storedList;
};

/** 按 ID 从 `openapis` 集合读取原始存储文档。 */
export const findOpenApiDocById = (id: string | Types.ObjectId) => {
  const oid = id instanceof Types.ObjectId ? id : new Types.ObjectId(id);
  return getOpenApiCollection().findOne({ _id: oid });
};

/** 按条件从 `openapis` 集合查询单条原始存储文档（自动归一化 ID 类查询条件）。 */
export const findOneOpenApiDoc = (filter: Record<string, unknown> = {}) =>
  getOpenApiCollection().findOne(normalizeOpenApiFilter(filter));

/** 按条件从 `openapis` 集合查询多条原始存储文档（支持排序与数量限制）。 */
export const findOpenApiDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
) => {
  const cursor = getOpenApiCollection().find(normalizeOpenApiFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

/** 按条件统计 `openapis` 集合中的文档数。 */
export const countOpenApiDocs = (filter: Record<string, unknown> = {}) =>
  getOpenApiCollection().countDocuments(normalizeOpenApiFilter(filter));
