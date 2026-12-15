import type { AppModelIssue } from '@fastgpt/global/core/ai/model/issue';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';

export const APP_COLLECTION_NAME = 'apps';

export type AppRawDocInput = {
  _id?: Types.ObjectId | string;
  parentId?: Types.ObjectId | string | null;
  ancestorIds?: Array<Types.ObjectId | string>;
  teamId?: Types.ObjectId | string;
  tmbId?: Types.ObjectId | string;
  name?: string;
  type?: AppTypeEnum | string;
  version?: 'v1' | 'v2' | string;
  avatar?: string | null;
  intro?: string | null;
  templateId?: string;
  updateTime?: Date | null;
  createTime?: Date | null;
  modules?: unknown[];
  edges?: unknown[];
  chatConfig?: Record<string, unknown>;
  resourceRefs?: Record<string, unknown>;
  pluginData?: Record<string, unknown>;
  scheduledTriggerConfig?: Record<string, unknown>;
  scheduledTriggerNextTime?: Date;
  publishedVersionId?: Types.ObjectId | string | null;
  modelIssues?: AppModelIssue[];
  inheritPermission?: boolean;
  favourite?: boolean;
  quick?: boolean;
  isPinned?: boolean;
  pinnedAt?: Date;
  defaultPermission?: number;
  inited?: boolean;
  deleteTime?: Date | null;
};

export type AppRawStoredDoc = {
  _id: Types.ObjectId;
  parentId: Types.ObjectId | string | null;
  ancestorIds?: Array<Types.ObjectId | string>;
  teamId?: Types.ObjectId | string;
  tmbId?: Types.ObjectId | string;
  name: string;
  type: AppTypeEnum | string;
  version?: string;
  avatar?: string | null;
  intro?: string | null;
  templateId?: string;
  updateTime?: Date | null;
  createTime?: Date | null;
  modules?: unknown[];
  edges?: unknown[];
  chatConfig?: Record<string, unknown>;
  resourceRefs?: Record<string, unknown>;
  pluginData?: Record<string, unknown>;
  scheduledTriggerConfig?: Record<string, unknown>;
  scheduledTriggerNextTime?: Date;
  publishedVersionId?: Types.ObjectId | string | null;
  modelIssues?: AppModelIssue[];
  inheritPermission?: boolean;
  favourite?: boolean;
  quick?: boolean;
  isPinned?: boolean;
  pinnedAt?: Date;
  defaultPermission?: number;
  inited?: boolean;
  deleteTime: Date | null;
};

const ID_FILTER_KEYS = new Set([
  '_id',
  'parentId',
  'ancestorIds',
  'teamId',
  'tmbId',
  'publishedVersionId'
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Types.ObjectId) &&
  !(value instanceof Date) &&
  !(value instanceof RegExp);

const normalizeEntityIdField = (value: Types.ObjectId | string): Types.ObjectId | string =>
  typeof value === 'string' && isValidEntityId(value) ? new Types.ObjectId(value) : value;

const normalizeOptionalEntityIdField = (
  value: Types.ObjectId | string | null | undefined
): Types.ObjectId | string | null | undefined => {
  if (value === undefined || value === null) return value;
  return normalizeEntityIdField(value);
};

const normalizeFilterValue = (value: unknown): unknown => {
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeFilterValue(item));
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeFilterValue(v)]));
  }
  return value;
};

const normalizeAppFilter = (filter: Record<string, unknown>): Record<string, unknown> => {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' || key === '$and' || key === '$nor') {
      normalized[key] = Array.isArray(value)
        ? value.map((item) => (isPlainObject(item) ? normalizeAppFilter(item) : item))
        : value;
    } else if (ID_FILTER_KEYS.has(key)) {
      normalized[key] = normalizeFilterValue(value);
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
};

const normalizeUpdatePayload = (update: Record<string, unknown>): Record<string, unknown> => {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(update)) {
    if (key.startsWith('$') && isPlainObject(value)) {
      normalized[key] = normalizeUpdatePayload(value);
    } else if (ID_FILTER_KEYS.has(key)) {
      normalized[key] = normalizeFilterValue(value);
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
};

const toStoredRawDoc = (doc: AppRawDocInput): AppRawStoredDoc => {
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
    throw new RangeError(`Invalid AppRawDocInput._id: "${doc._id}"`);
  })();
  const now = new Date();
  const stored: AppRawStoredDoc = {
    _id: resolvedId,
    parentId:
      doc.parentId === undefined || doc.parentId === null
        ? null
        : normalizeEntityIdField(doc.parentId),
    name: doc.name ?? 'Test App',
    type: doc.type ?? AppTypeEnum.simple,
    intro: doc.intro === undefined ? '' : doc.intro,
    updateTime: doc.updateTime === undefined ? now : doc.updateTime,
    deleteTime: doc.deleteTime ?? null
  };
  if (doc.ancestorIds !== undefined) {
    stored.ancestorIds = doc.ancestorIds.map(normalizeEntityIdField);
  }
  if (doc.teamId !== undefined) {
    stored.teamId = normalizeEntityIdField(doc.teamId);
  }
  if (doc.tmbId !== undefined) {
    stored.tmbId = normalizeEntityIdField(doc.tmbId);
  }
  if (doc.version !== undefined) {
    stored.version = doc.version;
  }
  if (doc.avatar !== undefined) {
    stored.avatar = doc.avatar;
  }
  if (doc.templateId !== undefined) {
    stored.templateId = doc.templateId;
  }
  if (doc.createTime !== undefined) {
    stored.createTime = doc.createTime;
  }
  if (doc.modules !== undefined) {
    stored.modules = doc.modules;
  }
  if (doc.edges !== undefined) {
    stored.edges = doc.edges;
  }
  if (doc.chatConfig !== undefined) {
    stored.chatConfig = doc.chatConfig;
  }
  if (doc.resourceRefs !== undefined) {
    stored.resourceRefs = doc.resourceRefs;
  }
  if (doc.pluginData !== undefined) {
    stored.pluginData = doc.pluginData;
  }
  if (doc.scheduledTriggerConfig !== undefined) {
    stored.scheduledTriggerConfig = doc.scheduledTriggerConfig;
  }
  if (doc.scheduledTriggerNextTime !== undefined) {
    stored.scheduledTriggerNextTime = doc.scheduledTriggerNextTime;
  }
  if ('publishedVersionId' in doc && doc.publishedVersionId !== undefined) {
    stored.publishedVersionId = normalizeOptionalEntityIdField(doc.publishedVersionId);
  }
  if (doc.modelIssues !== undefined) {
    stored.modelIssues = doc.modelIssues;
  }
  if (doc.inheritPermission !== undefined) {
    stored.inheritPermission = doc.inheritPermission;
  }
  if (doc.favourite !== undefined) {
    stored.favourite = doc.favourite;
  }
  if (doc.quick !== undefined) {
    stored.quick = doc.quick;
  }
  if (doc.isPinned !== undefined) {
    stored.isPinned = doc.isPinned;
  }
  if (doc.pinnedAt !== undefined) {
    stored.pinnedAt = doc.pinnedAt;
  }
  if (doc.defaultPermission !== undefined) {
    stored.defaultPermission = doc.defaultPermission;
  }
  if (doc.inited !== undefined) {
    stored.inited = doc.inited;
  }
  return stored;
};

/** 获取 `apps` 物理集合句柄（供测试夹具、脏数据构造与物理状态断言使用）。 */
export const getAppCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<AppRawStoredDoc>(APP_COLLECTION_NAME);
};

/** 清空 `apps` 物理集合中的所有测试文档。 */
export const clearAppCollection = () => getAppCollection().deleteMany({});

/** 向 `apps` 集合插入单条原始文档（自动填充默认值并归一化 24-hex ID）。 */
export const insertAppDoc = async (doc: AppRawDocInput): Promise<AppRawStoredDoc> => {
  const stored = toStoredRawDoc(doc);
  await getAppCollection().insertOne(stored);
  return stored;
};

/** 向 `apps` 集合批量插入原始文档。 */
export const insertAppDocs = async (
  docs: readonly AppRawDocInput[]
): Promise<AppRawStoredDoc[]> => {
  const storedList = docs.map((doc) => toStoredRawDoc(doc));
  if (storedList.length > 0) {
    await getAppCollection().insertMany(storedList);
  }
  return storedList;
};

/** 按 ID 从 `apps` 集合读取单条原始存储文档。 */
export const findAppById = (id: Types.ObjectId | string): Promise<AppRawStoredDoc | null> =>
  getAppCollection().findOne({ _id: normalizeEntityIdField(id) as Types.ObjectId });

/** 按条件从 `apps` 集合查询单条原始存储文档（自动归一化 ID 条件）。 */
export const findOneAppDoc = (
  filter: Record<string, unknown> = {}
): Promise<AppRawStoredDoc | null> => getAppCollection().findOne(normalizeAppFilter(filter));

/** 按条件从 `apps` 集合查询多条原始存储文档（支持排序与数量限制）。 */
export const findAppDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
): Promise<AppRawStoredDoc[]> => {
  const cursor = getAppCollection().find(normalizeAppFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

/** 按条件统计 `apps` 集合中的文档数。 */
export const countAppDocs = (filter: Record<string, unknown> = {}) =>
  getAppCollection().countDocuments(normalizeAppFilter(filter));

/** 按条件更新 `apps` 集合中的单条文档（自动为无操作符更新包裹 `$set`）。 */
export const updateOneAppDoc = ({
  filter,
  update
}: {
  filter: Record<string, unknown>;
  update: Record<string, unknown>;
}) => {
  const hasOperator = Object.keys(update).some((key) => key.startsWith('$'));
  const normalized = normalizeUpdatePayload(update);
  return getAppCollection().updateOne(
    normalizeAppFilter(filter),
    hasOperator ? normalized : { $set: normalized }
  );
};

/** 按条件批量更新 `apps` 集合中的多条文档（自动为无操作符更新包裹 `$set`）。 */
export const updateManyAppDocs = ({
  filter,
  update
}: {
  filter: Record<string, unknown>;
  update: Record<string, unknown>;
}) => {
  const hasOperator = Object.keys(update).some((key) => key.startsWith('$'));
  const normalized = normalizeUpdatePayload(update);
  return getAppCollection().updateMany(
    normalizeAppFilter(filter),
    hasOperator ? normalized : { $set: normalized }
  );
};

/** 按条件删除 `apps` 集合中的单条文档。 */
export const deleteOneAppDoc = (filter: Record<string, unknown> = {}) =>
  getAppCollection().deleteOne(normalizeAppFilter(filter));

/** 按条件删除 `apps` 集合中的多条文档。 */
export const deleteAppDocs = (filter: Record<string, unknown> = {}) =>
  getAppCollection().deleteMany(normalizeAppFilter(filter));
