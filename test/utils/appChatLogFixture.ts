import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { connectionLogMongo, Types } from '@fastgpt/service/common/mongo';

export const APP_CHAT_LOG_COLLECTION_NAME = 'app_chat_logs';

export type AppChatLogPublishSourceStored = {
  type: ChatSourceEnum | string;
  id?: Types.ObjectId | null;
};

export type AppChatLogStoredDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId | string;
  appId: Types.ObjectId | string;
  chatId: string;
  userId: string | null;
  publishSource?: AppChatLogPublishSourceStored | null;
  source: string;
  sourceName?: string | null;
  createTime: Date;
  updateTime: Date;
  chatItemCount?: number | null;
  errorCount?: number | null;
  totalPoints?: number | null;
  totalInputTokens?: number | null;
  totalOutputTokens?: number | null;
  goodFeedbackCount?: number | null;
  badFeedbackCount?: number | null;
  totalResponseTime?: number | null;
  isFirstChat?: boolean | null;
};

export type AppChatLogDocInput = {
  _id?: Types.ObjectId | string;
  teamId: Types.ObjectId | string;
  appId: Types.ObjectId | string;
  chatId: string;
  userId: string | null;
  publishSource?: {
    type: ChatSourceEnum | string;
    id?: Types.ObjectId | string | null;
  } | null;
  source: string;
  sourceName?: string | null;
  createTime: Date;
  updateTime: Date;
  chatItemCount?: number | null;
  errorCount?: number | null;
  totalPoints?: number | null;
  totalInputTokens?: number | null;
  totalOutputTokens?: number | null;
  goodFeedbackCount?: number | null;
  badFeedbackCount?: number | null;
  totalResponseTime?: number | null;
  isFirstChat?: boolean | null;
};

const toMongoOid = (value: Types.ObjectId | string): Types.ObjectId =>
  value instanceof Types.ObjectId ? value : new Types.ObjectId(normalizeEntityId(value));

const toMongoIdFilterValue = (value: unknown): unknown => {
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(normalizeEntityId(value));
  }
  if (typeof value === 'object' && value !== null && '$in' in value && Array.isArray(value.$in)) {
    return {
      $in: value.$in.map((entry) =>
        typeof entry === 'string' && isValidEntityId(entry)
          ? new Types.ObjectId(normalizeEntityId(entry))
          : entry
      )
    };
  }
  return value;
};

const normalizeAppChatLogFilter = (
  filter: Record<string, unknown> = {}
): Record<string, unknown> => {
  const normalized: Record<string, unknown> = { ...filter };
  for (const key of ['_id', 'teamId', 'appId'] as const) {
    if (Object.hasOwn(normalized, key)) {
      normalized[key] = toMongoIdFilterValue(normalized[key]);
    }
  }
  return normalized;
};

const toStoredAppChatLogDoc = (doc: AppChatLogDocInput): AppChatLogStoredDoc => ({
  _id: doc._id !== undefined ? toMongoOid(doc._id) : new Types.ObjectId(),
  teamId: toMongoOid(doc.teamId),
  appId: toMongoOid(doc.appId),
  chatId: doc.chatId,
  userId: doc.userId,
  ...(doc.publishSource !== undefined
    ? {
        publishSource:
          doc.publishSource === null
            ? null
            : {
                type: doc.publishSource.type,
                ...(doc.publishSource.id !== undefined
                  ? {
                      id: doc.publishSource.id === null ? null : toMongoOid(doc.publishSource.id)
                    }
                  : {})
              }
      }
    : {}),
  source: doc.source,
  ...(doc.sourceName !== undefined ? { sourceName: doc.sourceName } : {}),
  createTime: doc.createTime,
  updateTime: doc.updateTime,
  chatItemCount: doc.chatItemCount === undefined ? 0 : doc.chatItemCount,
  errorCount: doc.errorCount === undefined ? 0 : doc.errorCount,
  totalPoints: doc.totalPoints === undefined ? 0 : doc.totalPoints,
  totalInputTokens: doc.totalInputTokens === undefined ? 0 : doc.totalInputTokens,
  totalOutputTokens: doc.totalOutputTokens === undefined ? 0 : doc.totalOutputTokens,
  goodFeedbackCount: doc.goodFeedbackCount === undefined ? 0 : doc.goodFeedbackCount,
  badFeedbackCount: doc.badFeedbackCount === undefined ? 0 : doc.badFeedbackCount,
  totalResponseTime: doc.totalResponseTime === undefined ? 0 : doc.totalResponseTime,
  isFirstChat: doc.isFirstChat === undefined ? false : doc.isFirstChat
});

export type AppChatLogCollectionDoc = Omit<AppChatLogStoredDoc, '_id'> & {
  _id?: Types.ObjectId;
};

const getLogDb = () => {
  const db = connectionLogMongo.connection.db;
  if (db === undefined) {
    throw new Error('Log MongoDB connection is not ready');
  }
  return db;
};

/** 获取 `app_chat_logs` 原始 MongoDB 集合句柄（绑定日志数据源 `connectionLogMongo`），仅供测试夹具断言与脏数据构造。 */
export const getAppChatLogCollection = () =>
  getLogDb().collection<AppChatLogCollectionDoc>(APP_CHAT_LOG_COLLECTION_NAME);

/** 清空 `app_chat_logs` 集合或按过滤条件清理测试文档（自动转换 24-hex ID 为 `ObjectId`）。 */
export const clearAppChatLogCollection = (filter: Record<string, unknown> = {}) =>
  getLogDb()
    .collection<AppChatLogStoredDoc>(APP_CHAT_LOG_COLLECTION_NAME)
    .deleteMany(normalizeAppChatLogFilter(filter));

/** 批量写入测试用 `app_chat_logs` 文档（保持旧 Schema 默认值语义并自动将 ID 转为 `ObjectId`）。 */
export const insertAppChatLogDocs = async (
  docs: readonly AppChatLogDocInput[]
): Promise<AppChatLogStoredDoc[]> => {
  const stored = docs.map((doc) => toStoredAppChatLogDoc(doc));
  if (stored.length > 0) {
    await getLogDb()
      .collection<AppChatLogStoredDoc>(APP_CHAT_LOG_COLLECTION_NAME)
      .insertMany(stored);
  }
  return stored;
};

/** 按条件查询多条原始 `app_chat_logs` 文档。 */
export const findAppChatLogDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
) => {
  const cursor = getLogDb()
    .collection<AppChatLogStoredDoc>(APP_CHAT_LOG_COLLECTION_NAME)
    .find(normalizeAppChatLogFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

/** 按条件查询单条原始 `app_chat_logs` 文档。 */
export const findOneAppChatLogDoc = (filter: Record<string, unknown> = {}) =>
  getLogDb()
    .collection<AppChatLogStoredDoc>(APP_CHAT_LOG_COLLECTION_NAME)
    .findOne(normalizeAppChatLogFilter(filter));

/** 按条件更新单条原始 `app_chat_logs` 文档（供回填与边界时间窗测试构造使用）。 */
export const updateOneAppChatLogDoc = (
  filter: Record<string, unknown>,
  update: Record<string, unknown>
) =>
  getLogDb()
    .collection<AppChatLogStoredDoc>(APP_CHAT_LOG_COLLECTION_NAME)
    .updateOne(normalizeAppChatLogFilter(filter), update);
