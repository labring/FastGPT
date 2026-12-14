import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { connectionMongo, Types, type ClientSession } from '@fastgpt/service/common/mongo';

export const CHAT_ITEM_RESPONSE_COLLECTION_NAME = 'chat_item_responses';

export type ChatItemResponseRawDocInput = {
  _id?: Types.ObjectId | string;
  teamId: Types.ObjectId | string;
  sourceType?: ChatSourceTypeEnum | string | null;
  appId: Types.ObjectId | string;
  chatId: string;
  chatItemDataId: string;
  data?: Partial<ChatHistoryItemResType> | Record<string, unknown> | null;
  time?: Date;
};

export type ChatItemResponseStoredDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId | string;
  sourceType?: ChatSourceTypeEnum | string | null;
  appId: Types.ObjectId | string;
  chatId: string;
  chatItemDataId: string;
  data?: ChatHistoryItemResType;
  time?: Date;
};

const toMongoOid = (value: Types.ObjectId | string): Types.ObjectId =>
  value instanceof Types.ObjectId ? value : new Types.ObjectId(normalizeEntityId(value));

const normalizeFilterValue = (value: unknown): unknown => {
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(normalizeEntityId(value));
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
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeFilterValue(v)]));
  }
  return value;
};

const normalizeChatItemResponseFilter = (
  filter: Record<string, unknown> = {}
): Record<string, unknown> => {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' || key === '$and' || key === '$nor') {
      normalized[key] = Array.isArray(value)
        ? value.map((item) =>
            typeof item === 'object' && item !== null && !Array.isArray(item)
              ? normalizeChatItemResponseFilter(item as Record<string, unknown>)
              : item
          )
        : value;
    } else if (key === '_id' || key === 'teamId' || key === 'appId') {
      normalized[key] = normalizeFilterValue(value);
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
};

const getChatItemResponseCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<ChatItemResponseStoredDoc>(CHAT_ITEM_RESPONSE_COLLECTION_NAME);
};

const toStoredDoc = (doc: ChatItemResponseRawDocInput): ChatItemResponseStoredDoc => ({
  _id: doc._id !== undefined ? toMongoOid(doc._id) : new Types.ObjectId(),
  teamId: toMongoOid(doc.teamId),
  ...(doc.sourceType !== undefined ? { sourceType: doc.sourceType } : {}),
  appId: toMongoOid(doc.appId),
  chatId: doc.chatId,
  chatItemDataId: doc.chatItemDataId,
  data: (doc.data === undefined ? {} : doc.data) as ChatHistoryItemResType,
  time: doc.time ?? new Date()
});

/** 清空或按条件删除 `chat_item_responses` 测试集合文档（支持透传事务 session）。 */
export const clearChatItemResponseCollection = (
  filter: Record<string, unknown> = {},
  options?: { session?: ClientSession }
) =>
  getChatItemResponseCollection().deleteMany(
    normalizeChatItemResponseFilter(filter),
    options?.session !== undefined ? { session: options.session } : undefined
  );

/** 批量写入原始 `chat_item_responses` 测试文档（支持省略 `sourceType` 构造历史存量记录）。 */
export const insertChatItemResponseDocs = async (
  docs: readonly ChatItemResponseRawDocInput[]
): Promise<ChatItemResponseStoredDoc[]> => {
  const stored = docs.map((doc) => toStoredDoc(doc));
  if (stored.length > 0) {
    await getChatItemResponseCollection().insertMany(stored, { ignoreUndefined: true });
  }
  return stored;
};

/** 按条件查询多条原始 `chat_item_responses` 文档。 */
export const findChatItemResponseDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
) => {
  const cursor = getChatItemResponseCollection().find(normalizeChatItemResponseFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

/** 按条件查询单条原始 `chat_item_responses` 文档。 */
export const findOneChatItemResponseDoc = (filter: Record<string, unknown> = {}) =>
  getChatItemResponseCollection().findOne(normalizeChatItemResponseFilter(filter));

/** 按条件统计 `chat_item_responses` 集合中的文档数。 */
export const countChatItemResponseDocs = (filter: Record<string, unknown> = {}) =>
  getChatItemResponseCollection().countDocuments(normalizeChatItemResponseFilter(filter));

/** 按条件更新原始 `chat_item_responses` 文档（供历史无 `sourceType` 场景 `$unset` 构造使用）。 */
export const updateChatItemResponseDocs = (
  filter: Record<string, unknown>,
  update: Record<string, unknown>
) => getChatItemResponseCollection().updateMany(normalizeChatItemResponseFilter(filter), update);
