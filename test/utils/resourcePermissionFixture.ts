import { injectRepo } from '@fastgpt/dal/db/container';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import type { ResourcePermissionDTO } from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import type { CollaboratorIdType } from '@fastgpt/global/support/permission/collaborator';
import type { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';

export const RESOURCE_PERMISSION_COLLECTION_NAME = 'resource_permissions';

export type ResourcePermissionRawDocInput = {
  _id?: Types.ObjectId | string;
  teamId: Types.ObjectId | string;
  resourceType: PerResourceTypeEnum | string;
  permission?: number;
  resourceId?: Types.ObjectId | string | null;
  resourceName?: string | null;
  tmbId?: Types.ObjectId | string | null;
  groupId?: Types.ObjectId | string | null;
  orgId?: Types.ObjectId | string | null;
};

export type ResourcePermissionRawStoredDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId | string;
  resourceType: PerResourceTypeEnum | string;
  permission: number;
  resourceId?: Types.ObjectId | string | null;
  resourceName?: string | null;
  tmbId?: Types.ObjectId | string | null;
  groupId?: Types.ObjectId | string | null;
  orgId?: Types.ObjectId | string | null;
};

const ID_FILTER_KEYS = new Set(['_id', 'teamId', 'resourceId', 'tmbId', 'groupId', 'orgId']);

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

const normalizeResourcePermissionFilter = (
  filter: Record<string, unknown>
): Record<string, unknown> => {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' || key === '$and' || key === '$nor') {
      normalized[key] = Array.isArray(value)
        ? value.map((item) =>
            isPlainObject(item) ? normalizeResourcePermissionFilter(item) : item
          )
        : value;
    } else if (ID_FILTER_KEYS.has(key)) {
      normalized[key] = normalizeFilterValue(value);
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
};

const toStoredRawDoc = (doc: ResourcePermissionRawDocInput): ResourcePermissionRawStoredDoc => {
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
    throw new RangeError(`Invalid ResourcePermissionRawDocInput._id: "${doc._id}"`);
  })();

  const stored: ResourcePermissionRawStoredDoc = {
    _id: resolvedId,
    teamId: normalizeEntityIdField(doc.teamId),
    resourceType: doc.resourceType,
    permission: doc.permission ?? 0
  };
  if ('resourceId' in doc && doc.resourceId !== undefined) {
    stored.resourceId = normalizeOptionalEntityIdField(doc.resourceId);
  }
  if ('resourceName' in doc && doc.resourceName !== undefined) {
    stored.resourceName = doc.resourceName;
  }
  if ('tmbId' in doc && doc.tmbId !== undefined) {
    stored.tmbId = normalizeOptionalEntityIdField(doc.tmbId);
  }
  if ('groupId' in doc && doc.groupId !== undefined) {
    stored.groupId = normalizeOptionalEntityIdField(doc.groupId);
  }
  if ('orgId' in doc && doc.orgId !== undefined) {
    stored.orgId = normalizeOptionalEntityIdField(doc.orgId);
  }
  return stored;
};

/** 获取 `resource_permissions` 物理集合句柄（供遗留脏数据构造、物理存储断言与迁移测试使用）。 */
export const getResourcePermissionCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<ResourcePermissionRawStoredDoc>(RESOURCE_PERMISSION_COLLECTION_NAME);
};

/** 清空 `resource_permissions` 物理集合中的所有测试文档。 */
export const clearResourcePermissionCollection = () =>
  getResourcePermissionCollection().deleteMany({});

/** 通过 `ResourcePermissionRepoToken` 写入单条经域契约校验的权限记录。 */
export const upsertResourcePermission = async ({
  teamId,
  resourceType,
  resourceId,
  collaborator,
  permission,
  tx
}: {
  teamId: string;
  resourceType: PerResourceTypeEnum;
  resourceId?: string;
  collaborator: CollaboratorIdType;
  permission: number;
  tx?: DbSession;
}): Promise<void> => {
  await injectRepo(ResourcePermissionRepoToken).upsertCollaborator({
    teamId: String(teamId),
    resourceType,
    ...(resourceId !== undefined ? { resourceId: String(resourceId) } : {}),
    collaborator,
    permission,
    tx
  });
};

/** 通过 `ResourcePermissionRepoToken` 按资源读取域 DTO（测试断言便捷入口）。 */
export const findResourcePermissions = async ({
  teamId,
  resourceType,
  resourceId,
  tx
}: {
  teamId: string;
  resourceType: PerResourceTypeEnum;
  resourceId?: string;
  tx?: DbSession;
}): Promise<ResourcePermissionDTO[]> =>
  injectRepo(ResourcePermissionRepoToken).findByResource({
    teamId: String(teamId),
    resourceType,
    ...(resourceId !== undefined ? { resourceId: String(resourceId) } : {}),
    tx
  });

/** 向 `resource_permissions` 集合插入单条原始文档（自动归一化合法 24-hex ID，保留历史脏形态用于兼容测试）。 */
export const insertResourcePermissionDoc = async (
  doc: ResourcePermissionRawDocInput
): Promise<ResourcePermissionRawStoredDoc> => {
  const stored = toStoredRawDoc(doc);
  await getResourcePermissionCollection().insertOne(stored);
  return stored;
};

/** 向 `resource_permissions` 集合批量插入原始文档。 */
export const insertResourcePermissionDocs = async (
  docs: readonly ResourcePermissionRawDocInput[]
): Promise<ResourcePermissionRawStoredDoc[]> => {
  const storedList = docs.map((doc) => toStoredRawDoc(doc));
  if (storedList.length > 0) {
    await getResourcePermissionCollection().insertMany(storedList);
  }
  return storedList;
};

/** 按条件从 `resource_permissions` 集合查询单条原始存储文档（自动归一化 ID 条件）。 */
export const findOneResourcePermissionDoc = (
  filter: Record<string, unknown> = {}
): Promise<ResourcePermissionRawStoredDoc | null> =>
  getResourcePermissionCollection().findOne(normalizeResourcePermissionFilter(filter));

/** 按条件从 `resource_permissions` 集合查询多条原始存储文档（支持排序与数量限制）。 */
export const findResourcePermissionDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
): Promise<ResourcePermissionRawStoredDoc[]> => {
  const cursor = getResourcePermissionCollection().find(normalizeResourcePermissionFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

/** 按条件统计 `resource_permissions` 集合中的文档数。 */
export const countResourcePermissionDocs = (filter: Record<string, unknown> = {}) =>
  getResourcePermissionCollection().countDocuments(normalizeResourcePermissionFilter(filter));

/** 按条件删除 `resource_permissions` 集合中的单条文档。 */
export const deleteOneResourcePermissionDoc = (filter: Record<string, unknown> = {}) =>
  getResourcePermissionCollection().deleteOne(normalizeResourcePermissionFilter(filter));

/** 按条件删除 `resource_permissions` 集合中的文档。 */
export const deleteResourcePermissionDocs = (filter: Record<string, unknown> = {}) =>
  getResourcePermissionCollection().deleteMany(normalizeResourcePermissionFilter(filter));

/** 按条件更新 `resource_permissions` 集合中的单条文档（支持 upsert；自动为无操作符更新包裹 `$set`）。 */
export const updateOneResourcePermissionDoc = ({
  filter,
  update,
  upsert
}: {
  filter: Record<string, unknown>;
  update: Record<string, unknown>;
  upsert?: boolean;
}) => {
  const hasOperator = Object.keys(update).some((key) => key.startsWith('$'));
  return getResourcePermissionCollection().updateOne(
    normalizeResourcePermissionFilter(filter),
    hasOperator ? update : { $set: update },
    upsert !== undefined ? { upsert } : undefined
  );
};
