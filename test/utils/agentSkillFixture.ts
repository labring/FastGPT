import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type {
  AgentSkillDTO,
  CreateAgentSkillWriteInput
} from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum,
  type AgentSkillCategoryEnum
} from '@fastgpt/global/core/ai/skill/constants';
import type { RuntimeSkillMetadataType } from '@fastgpt/global/core/ai/skill/type';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';

export const AGENT_SKILL_COLLECTION_NAME = 'agent_skills';

export type AgentSkillRawDocInput = {
  _id?: Types.ObjectId | string;
  parentId?: Types.ObjectId | string | null;
  type?: AgentSkillTypeEnum | string;
  inheritPermission?: boolean;
  source?: AgentSkillSourceEnum | string;
  name: string;
  description?: string;
  avatar?: string;
  teamId?: Types.ObjectId | string;
  tmbId?: Types.ObjectId | string;
  category?: (AgentSkillCategoryEnum | string)[];
  createTime?: Date;
  updateTime?: Date;
  deleteTime?: Date | null;
  currentVersionId?: Types.ObjectId | string | null;
  currentRuntimeSkills?: RuntimeSkillMetadataType[];
  creationStatus?: AgentSkillCreationStatusEnum | string;
  creationError?: string;
  /** 仅用于构造历史残留字段的兼容测试。 */
  creationPayload?: Record<string, unknown>;
};

export type AgentSkillRawStoredDoc = {
  _id: Types.ObjectId;
  parentId: Types.ObjectId | string | null;
  type: AgentSkillTypeEnum | string;
  inheritPermission: boolean;
  source: AgentSkillSourceEnum | string;
  name: string;
  description: string;
  avatar?: string;
  teamId?: Types.ObjectId | string;
  tmbId?: Types.ObjectId | string;
  category: (AgentSkillCategoryEnum | string)[];
  createTime: Date;
  updateTime: Date;
  deleteTime: Date | null;
  currentVersionId?: Types.ObjectId | string | null;
  currentRuntimeSkills: RuntimeSkillMetadataType[];
  creationStatus: AgentSkillCreationStatusEnum | string;
  creationError?: string;
  creationPayload?: Record<string, unknown>;
};

const ID_FILTER_KEYS = new Set(['_id', 'parentId', 'teamId', 'tmbId', 'currentVersionId']);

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

const normalizeAgentSkillFilter = (filter: Record<string, unknown>): Record<string, unknown> => {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' || key === '$and' || key === '$nor') {
      normalized[key] = Array.isArray(value)
        ? value.map((item) => (isPlainObject(item) ? normalizeAgentSkillFilter(item) : item))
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

const toStoredRawDoc = (doc: AgentSkillRawDocInput): AgentSkillRawStoredDoc => {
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
    throw new RangeError(`Invalid AgentSkillRawDocInput._id: "${doc._id}"`);
  })();
  const now = new Date();
  const stored: AgentSkillRawStoredDoc = {
    _id: resolvedId,
    parentId:
      doc.parentId === undefined || doc.parentId === null
        ? null
        : normalizeEntityIdField(doc.parentId),
    type: doc.type ?? AgentSkillTypeEnum.skill,
    inheritPermission: doc.inheritPermission ?? true,
    source: doc.source ?? AgentSkillSourceEnum.personal,
    name: doc.name,
    description: doc.description ?? '',
    category: doc.category ?? [],
    createTime: doc.createTime ?? now,
    updateTime: doc.updateTime ?? now,
    deleteTime: doc.deleteTime ?? null,
    currentRuntimeSkills: doc.currentRuntimeSkills ?? [],
    creationStatus: doc.creationStatus ?? AgentSkillCreationStatusEnum.ready
  };
  if (doc.avatar !== undefined) {
    stored.avatar = doc.avatar;
  }
  if (doc.teamId !== undefined) {
    stored.teamId = normalizeEntityIdField(doc.teamId);
  }
  if (doc.tmbId !== undefined) {
    stored.tmbId = normalizeEntityIdField(doc.tmbId);
  }
  if ('currentVersionId' in doc && doc.currentVersionId !== undefined) {
    stored.currentVersionId = normalizeOptionalEntityIdField(doc.currentVersionId);
  }
  if (doc.creationError !== undefined) {
    stored.creationError = doc.creationError;
  }
  if (doc.creationPayload !== undefined) {
    stored.creationPayload = doc.creationPayload;
  }
  return stored;
};

/** 获取 `agent_skills` 物理集合句柄（供测试夹具、脏数据构造与物理状态断言使用）。 */
export const getAgentSkillCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<AgentSkillRawStoredDoc>(AGENT_SKILL_COLLECTION_NAME);
};

/** 清空 `agent_skills` 物理集合中的所有测试文档。 */
export const clearAgentSkillCollection = () => getAgentSkillCollection().deleteMany({});

/** 通过 `AgentSkillRepoToken` 创建单条经域契约校验的 Skill/Folder 记录。 */
export const createAgentSkill = ({
  data,
  tx
}: {
  data: CreateAgentSkillWriteInput;
  tx?: DbSession;
}): Promise<AgentSkillDTO> => injectRepo(AgentSkillRepoToken).create({ data, tx });

/** 向 `agent_skills` 集合插入单条原始文档（自动填充默认值并归一化 24-hex ID）。 */
export const insertAgentSkillDoc = async (
  doc: AgentSkillRawDocInput
): Promise<AgentSkillRawStoredDoc> => {
  const stored = toStoredRawDoc(doc);
  await getAgentSkillCollection().insertOne(stored);
  return stored;
};

/** 向 `agent_skills` 集合批量插入原始文档。 */
export const insertAgentSkillDocs = async (
  docs: readonly AgentSkillRawDocInput[]
): Promise<AgentSkillRawStoredDoc[]> => {
  const storedList = docs.map((doc) => toStoredRawDoc(doc));
  if (storedList.length > 0) {
    await getAgentSkillCollection().insertMany(storedList);
  }
  return storedList;
};

/** 按 ID 从 `agent_skills` 集合读取单条原始存储文档。 */
export const findAgentSkillById = (
  id: Types.ObjectId | string
): Promise<AgentSkillRawStoredDoc | null> =>
  getAgentSkillCollection().findOne({ _id: normalizeEntityIdField(id) as Types.ObjectId });

/** 按条件从 `agent_skills` 集合查询单条原始存储文档（自动归一化 ID 条件）。 */
export const findOneAgentSkillDoc = (
  filter: Record<string, unknown> = {}
): Promise<AgentSkillRawStoredDoc | null> =>
  getAgentSkillCollection().findOne(normalizeAgentSkillFilter(filter));

/** 按条件从 `agent_skills` 集合查询多条原始存储文档（支持排序与数量限制）。 */
export const findAgentSkillDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
): Promise<AgentSkillRawStoredDoc[]> => {
  const cursor = getAgentSkillCollection().find(normalizeAgentSkillFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

/** 按条件统计 `agent_skills` 集合中的文档数。 */
export const countAgentSkillDocs = (filter: Record<string, unknown> = {}) =>
  getAgentSkillCollection().countDocuments(normalizeAgentSkillFilter(filter));

/** 按条件更新 `agent_skills` 集合中的单条文档（自动为无操作符更新包裹 `$set`）。 */
export const updateOneAgentSkillDoc = ({
  filter,
  update
}: {
  filter: Record<string, unknown>;
  update: Record<string, unknown>;
}) => {
  const hasOperator = Object.keys(update).some((key) => key.startsWith('$'));
  const normalized = normalizeUpdatePayload(update);
  return getAgentSkillCollection().updateOne(
    normalizeAgentSkillFilter(filter),
    hasOperator ? normalized : { $set: normalized }
  );
};

/** 按条件批量更新 `agent_skills` 集合中的文档（自动为无操作符更新包裹 `$set`）。 */
export const updateAgentSkillDocs = ({
  filter,
  update
}: {
  filter: Record<string, unknown>;
  update: Record<string, unknown>;
}) => {
  const hasOperator = Object.keys(update).some((key) => key.startsWith('$'));
  const normalized = normalizeUpdatePayload(update);
  return getAgentSkillCollection().updateMany(
    normalizeAgentSkillFilter(filter),
    hasOperator ? normalized : { $set: normalized }
  );
};

/** 按条件删除 `agent_skills` 集合中的单条文档。 */
export const deleteOneAgentSkillDoc = (filter: Record<string, unknown> = {}) =>
  getAgentSkillCollection().deleteOne(normalizeAgentSkillFilter(filter));

/** 按条件删除 `agent_skills` 集合中的文档。 */
export const deleteAgentSkillDocs = (filter: Record<string, unknown> = {}) =>
  getAgentSkillCollection().deleteMany(normalizeAgentSkillFilter(filter));
