import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import type { CreateAIModelWriteInput } from '@fastgpt/dal/db/repos/aiModel/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import { AIModelCollectionName } from '@fastgpt/service/core/ai/model/constants';

export const AI_MODEL_CATALOG_COLLECTION_NAME = 'ai_default_models' as const;

type AIModelBaseTestFields = {
  model?: string;
  type?: string;
  provider?: string;
  name?: string;
  scope?: string;
  sortOrder?: number;
  isActive?: boolean;
  isUpcomingDeprecation?: boolean;
  requestUrl?: string;
  requestAuth?: string;
  testMode?: boolean;
  pricing?: unknown;
  config?: Record<string, unknown>;
};

export type AIModelRawStoredDoc = AIModelBaseTestFields & {
  _id: Types.ObjectId;
  tmbId?: Types.ObjectId | string | null;
  teamId?: Types.ObjectId | string | null;
  [key: string]: unknown;
};

type AIModelCatalogBaseTestFields = {
  scope?: string;
  defaultModelIds?: Record<string, unknown>;
  catalogRevision?: number;
};

export type AIModelCatalogRawStoredDoc = AIModelCatalogBaseTestFields & {
  _id: Types.ObjectId;
  teamId?: Types.ObjectId | string | null;
};

export type AIModelLeanTestDoc = AIModelBaseTestFields & {
  _id: string;
  teamId?: string | null;
  tmbId?: string | null;
  [key: string]: unknown;
};

export type AIModelCatalogLeanTestDoc = AIModelCatalogBaseTestFields & {
  _id: string;
  teamId?: string | null;
  [key: string]: unknown;
};

const ID_FILTER_KEYS = new Set(['_id', 'teamId', 'tmbId']);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Types.ObjectId) &&
  !(value instanceof Date) &&
  !(value instanceof RegExp);

const toObjectIdIfValid = (value: unknown): unknown => {
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(value);
  }
  return value;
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

const normalizeIdFilter = (filter: Record<string, unknown>): Record<string, unknown> => {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' || key === '$and' || key === '$nor') {
      normalized[key] = Array.isArray(value)
        ? value.map((item) => (isPlainObject(item) ? normalizeIdFilter(item) : item))
        : value;
    } else if (ID_FILTER_KEYS.has(key)) {
      normalized[key] = normalizeFilterValue(value);
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
};

const stringifyObjectIdOrKeep = (
  value: Types.ObjectId | string | null | undefined
): string | null | undefined => (value instanceof Types.ObjectId ? value.toHexString() : value);

const toLeanAIModelDoc = (doc: AIModelRawStoredDoc): AIModelLeanTestDoc => ({
  ...doc,
  _id: doc._id.toHexString(),
  teamId: stringifyObjectIdOrKeep(doc.teamId),
  tmbId: stringifyObjectIdOrKeep(doc.tmbId)
});

const toLeanAIModelCatalogDoc = (doc: AIModelCatalogRawStoredDoc): AIModelCatalogLeanTestDoc => ({
  ...doc,
  _id: doc._id.toHexString(),
  teamId: stringifyObjectIdOrKeep(doc.teamId)
});

/** 获取 `ai_models` 原始集合句柄（供遗留脏数据构造、物理 BSON 断言与迁移测试使用）。 */
export const getAIModelCollection = () =>
  connectionMongo.connection.collection<AIModelRawStoredDoc>(AIModelCollectionName);

/** 获取 `ai_default_models` 原始集合句柄（供目录快照、修订号与脏数据测试使用）。 */
export const getAIModelCatalogCollection = () =>
  connectionMongo.connection.collection<AIModelCatalogRawStoredDoc>(
    AI_MODEL_CATALOG_COLLECTION_NAME
  );

/** 清空 `ai_models` 与 `ai_default_models` 两个测试集合。 */
export const clearAIModelCollections = async (): Promise<void> => {
  await Promise.all([
    getAIModelCollection().deleteMany({}),
    getAIModelCatalogCollection().deleteMany({})
  ]);
};

/** 经 `AIModelRepoToken` 写入单条合法模型记录。 */
export const createAIModel = (data: CreateAIModelWriteInput, tx?: DbSession) =>
  injectRepo(AIModelRepoToken).create({ data, tx });

/** 直接向 `ai_models` 插入原始测试文档（自动归一化 `_id`/`teamId`/`tmbId`，支持历史脏形态与非标类型）。 */
export const insertAIModelRawDoc = async (
  doc: Record<string, unknown>
): Promise<AIModelRawStoredDoc> => {
  const normalized: Record<string, unknown> = {
    scope: ModelScopeEnum.system,
    config: {},
    ...doc
  };
  if (normalized._id === undefined) {
    normalized._id = new Types.ObjectId();
  } else {
    normalized._id = toObjectIdIfValid(normalized._id);
  }
  if (normalized.teamId !== undefined && normalized.teamId !== null) {
    normalized.teamId = toObjectIdIfValid(normalized.teamId);
  }
  if (normalized.tmbId !== undefined && normalized.tmbId !== null) {
    normalized.tmbId = toObjectIdIfValid(normalized.tmbId);
  }
  await getAIModelCollection().insertOne(normalized as AIModelRawStoredDoc);
  return normalized as AIModelRawStoredDoc;
};

/** 直接向 `ai_default_models` 插入原始目录文档（自动归一化 `_id`/`teamId`）。 */
export const insertAIModelCatalogRawDoc = async (
  doc: Record<string, unknown>
): Promise<AIModelCatalogRawStoredDoc> => {
  const normalized: Record<string, unknown> = {
    defaultModelIds: {},
    ...doc
  };
  if (normalized._id === undefined) {
    normalized._id = new Types.ObjectId();
  } else {
    normalized._id = toObjectIdIfValid(normalized._id);
  }
  if (normalized.teamId !== undefined && normalized.teamId !== null) {
    normalized.teamId = toObjectIdIfValid(normalized.teamId);
  }
  await getAIModelCatalogCollection().insertOne(normalized as AIModelCatalogRawStoredDoc);
  return normalized as AIModelCatalogRawStoredDoc;
};

/** 按 ID 查询 `ai_models` 原始文档并将顶层 ObjectId 转为 hex 字符串（与原 `.lean()` 测试断言一致）。 */
export const findAIModelDocById = async (
  id: string | Types.ObjectId
): Promise<AIModelLeanTestDoc | null> => {
  const oid = toObjectIdIfValid(id);
  const doc = await getAIModelCollection().findOne({ _id: oid as Types.ObjectId });
  return doc ? toLeanAIModelDoc(doc) : null;
};

/** 按条件查询单条 `ai_models` 文档（自动归一化 ID 条件并转换顶层 ObjectId 为字符串）。 */
export const findOneAIModelDoc = async (
  filter: Record<string, unknown> = {}
): Promise<AIModelLeanTestDoc | null> => {
  const doc = await getAIModelCollection().findOne(normalizeIdFilter(filter));
  return doc ? toLeanAIModelDoc(doc) : null;
};

/** 按条件查询多条 `ai_models` 文档（支持排序，转换顶层 ObjectId 为字符串）。 */
export const findAIModelDocs = async (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1> }
): Promise<AIModelLeanTestDoc[]> => {
  const cursor = getAIModelCollection().find(normalizeIdFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  const docs = await cursor.toArray();
  return docs.map((doc) => toLeanAIModelDoc(doc));
};

/** 按条件统计 `ai_models` 集合文档数。 */
export const countAIModelDocs = (filter: Record<string, unknown> = {}): Promise<number> =>
  getAIModelCollection().countDocuments(normalizeIdFilter(filter));

/** 按条件查询多条 `ai_default_models` 文档（可选投影，转换顶层 ObjectId 为字符串）。 */
export const findAIModelCatalogDocs = async (
  filter: Record<string, unknown> = {},
  projection?: Record<string, 1 | 0>
): Promise<AIModelCatalogLeanTestDoc[]> => {
  const docs = await getAIModelCatalogCollection()
    .find(normalizeIdFilter(filter), projection ? { projection } : undefined)
    .toArray();
  return docs.map((doc) => toLeanAIModelCatalogDoc(doc));
};

/** 按条件查询单条 `ai_default_models` 文档（转换顶层 ObjectId 为字符串）。 */
export const findOneAIModelCatalogDoc = async (
  filter: Record<string, unknown> = {}
): Promise<AIModelCatalogLeanTestDoc | null> => {
  const doc = await getAIModelCatalogCollection().findOne(normalizeIdFilter(filter));
  return doc ? toLeanAIModelCatalogDoc(doc) : null;
};

/** 按条件统计 `ai_default_models` 集合文档数。 */
export const countAIModelCatalogDocs = (filter: Record<string, unknown> = {}): Promise<number> =>
  getAIModelCatalogCollection().countDocuments(normalizeIdFilter(filter));
