import { injectRepo } from '@fastgpt/dal/db/container';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import type {
  AppVersionDTO,
  CreateAppVersionWriteInput
} from '@fastgpt/dal/db/repos/appVersion/repo.type';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { AppChatConfigType, AppResourcesType } from '@fastgpt/global/core/app/type';
import type { StoreEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { WorkflowReferenceSnapshot } from '@fastgpt/global/core/workflow/type/io';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { connectionMongo, Types, type ClientSession } from '@fastgpt/service/common/mongo';

export const APP_VERSION_COLLECTION_NAME = 'app_versions' as const;

export type AppVersionStoredDoc = {
  _id: Types.ObjectId;
  tmbId: string | Types.ObjectId;
  appId: Types.ObjectId;
  time?: Date;
  nodes: StoreNodeItemType[];
  edges: StoreEdgeItemType[];
  referenceSnapshots?: WorkflowReferenceSnapshot[];
  chatConfig?: AppChatConfigType;
  isPublish?: boolean;
  isAutoSave?: boolean;
  versionName?: string;
  resources?: AppResourcesType;
  resourceRefs?: unknown;
} & Record<string, unknown>;

export type CreateAppVersionTestInput = Omit<
  CreateAppVersionWriteInput,
  'appId' | 'tmbId' | 'isAutoSave'
> & {
  appId: string | Types.ObjectId;
  tmbId: string | Types.ObjectId;
  isAutoSave?: boolean;
};

const OID_FILTER_KEYS = new Set(['_id', 'appId']);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Types.ObjectId) &&
  !(value instanceof Date) &&
  !(value instanceof RegExp);

const normalizeOidValue = (value: unknown): unknown => {
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(normalizeEntityId(value));
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeOidValue(item));
  }
  if (isPlainRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeOidValue(v)]));
  }
  return value;
};

const normalizeAppVersionFilter = (
  filter: Record<string, unknown> = {}
): Record<string, unknown> => {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' || key === '$and' || key === '$nor') {
      normalized[key] = Array.isArray(value)
        ? value.map((item) => (isPlainRecord(item) ? normalizeAppVersionFilter(item) : item))
        : value;
    } else if (OID_FILTER_KEYS.has(key)) {
      normalized[key] = normalizeOidValue(value);
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
};

const getTypedAppVersionCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<AppVersionStoredDoc>(APP_VERSION_COLLECTION_NAME);
};

/** 获取 `app_versions` 原始 MongoDB 集合句柄，供集成测试物理存储断言与历史脏数据构造复用。 */
export const getAppVersionCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<Record<string, unknown>>(APP_VERSION_COLLECTION_NAME);
};

/** 通过 `AppVersionRepoToken` 创建标准应用版本测试数据（`isAutoSave: true` 自动走 `upsertAutoSave`）。 */
export const createAppVersionDoc = async (
  input: CreateAppVersionTestInput
): Promise<AppVersionDTO> => {
  const repo = injectRepo(AppVersionRepoToken);
  const appId = String(input.appId);
  const tmbId = String(input.tmbId);
  if (input.isAutoSave === true) {
    const draft = await repo.upsertAutoSave({
      data: {
        appId,
        tmbId,
        time: input.time,
        nodes: input.nodes ?? [],
        edges: input.edges ?? [],
        chatConfig: input.chatConfig,
        referenceSnapshots: input.referenceSnapshots,
        versionName: input.versionName,
        resources: input.resources ?? []
      }
    });
    const full = await repo.findByIdAndAppId({ id: draft._id, appId });
    if (!full) {
      throw new Error(`Failed to load auto-save draft ${draft._id}`);
    }
    return full;
  }
  return repo.create({
    data: {
      ...input,
      appId,
      tmbId,
      isAutoSave: input.isAutoSave
    }
  });
};

/** 按条件查询单条原始 `app_versions` 文档（自动归一化 `_id` / `appId` 条件）。 */
export const findOneAppVersionDoc = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1> }
): Promise<AppVersionStoredDoc | null> =>
  getTypedAppVersionCollection().findOne(
    normalizeAppVersionFilter(filter),
    options?.sort !== undefined ? { sort: options.sort } : undefined
  );

/** 按条件查询多条原始 `app_versions` 文档。 */
export const findAppVersionDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
): Promise<AppVersionStoredDoc[]> => {
  const cursor = getTypedAppVersionCollection().find(normalizeAppVersionFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

/** 按条件统计 `app_versions` 集合中的文档数。 */
export const countAppVersionDocs = (filter: Record<string, unknown> = {}): Promise<number> =>
  getAppVersionCollection().countDocuments(normalizeAppVersionFilter(filter));

/** 按条件更新单条原始 `app_versions` 文档。 */
export const updateOneAppVersionDoc = (
  filter: Record<string, unknown>,
  update: Record<string, unknown>
) => getAppVersionCollection().updateOne(normalizeAppVersionFilter(filter), update);

/** 按条件批量更新原始 `app_versions` 文档。 */
export const updateManyAppVersionDocs = (
  filter: Record<string, unknown>,
  update: Record<string, unknown>
) => getAppVersionCollection().updateMany(normalizeAppVersionFilter(filter), update);

/** 按条件删除原始 `app_versions` 文档（支持透传事务 `session`）。 */
export const deleteAppVersionDocs = (
  filter: Record<string, unknown> = {},
  options?: { session?: ClientSession }
) =>
  getAppVersionCollection().deleteMany(
    normalizeAppVersionFilter(filter),
    options?.session !== undefined ? { session: options.session } : undefined
  );
