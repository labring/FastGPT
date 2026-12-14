import {
  createEntityId,
  isValidEntityId,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import type { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  AIChatItemValueItemType,
  SystemChatItemValueItemType,
  UserChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import { connectionMongo, Types, type ClientSession } from '@fastgpt/service/common/mongo';

export const CHAT_ITEM_COLLECTION_NAME = 'chatitems';

export type ChatItemRawDocInput = {
  _id?: Types.ObjectId | string;
  teamId: Types.ObjectId | string;
  tmbId: Types.ObjectId | string;
  userId?: Types.ObjectId | string;
  sourceType?: ChatSourceTypeEnum | string | null;
  appId: Types.ObjectId | string;
  chatId: string;
  dataId?: string;
  time?: Date;
  hideInUI?: boolean;
  obj: ChatRoleEnum | string;
  value?: unknown[];
  memories?: Record<string, unknown>;
  errorMsg?: string;
  durationSeconds?: number;
  citeCollectionIds?: string[];
  userGoodFeedback?: string | null;
  userBadFeedback?: string | null;
  customFeedbacks?: unknown;
  adminFeedback?: Record<string, unknown> | null;
  isFeedbackRead?: boolean;
  deleteTime?: Date | null;
  responseData?: unknown[] | null;
};

export type ChatItemStoredDoc = (
  | { obj: ChatRoleEnum.Human; value: UserChatItemValueItemType[] }
  | { obj: ChatRoleEnum.System; value: SystemChatItemValueItemType[] }
  | { obj: ChatRoleEnum.AI; value: AIChatItemValueItemType[] }
) & {
  _id: Types.ObjectId;
  teamId: Types.ObjectId | string;
  tmbId: Types.ObjectId | string;
  userId?: Types.ObjectId | string;
  sourceType?: ChatSourceTypeEnum | string | null;
  appId: Types.ObjectId | string;
  chatId: string;
  dataId: string;
  time: Date;
  hideInUI: boolean;
  memories?: Record<string, unknown>;
  errorMsg?: string;
  durationSeconds?: number;
  citeCollectionIds?: string[];
  userGoodFeedback?: string | null;
  userBadFeedback?: string | null;
  customFeedbacks?: unknown;
  adminFeedback?: Record<string, unknown> | null;
  isFeedbackRead?: boolean;
  deleteTime: Date | null;
  responseData?: unknown[] | null;
};

const OID_FILTER_KEYS = new Set(['_id', 'teamId', 'tmbId', 'userId', 'appId']);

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

const normalizeChatItemFilter = (filter: Record<string, unknown> = {}): Record<string, unknown> => {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' || key === '$and' || key === '$nor') {
      normalized[key] = Array.isArray(value)
        ? value.map((item) =>
            typeof item === 'object' && item !== null && !Array.isArray(item)
              ? normalizeChatItemFilter(item as Record<string, unknown>)
              : item
          )
        : value;
    } else if (OID_FILTER_KEYS.has(key)) {
      normalized[key] = normalizeFilterValue(value);
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
};

const getChatItemCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<ChatItemStoredDoc>(CHAT_ITEM_COLLECTION_NAME);
};

const toStoredDoc = (doc: ChatItemRawDocInput): ChatItemStoredDoc =>
  ({
    _id: doc._id !== undefined ? toMongoOid(doc._id) : new Types.ObjectId(createEntityId()),
    teamId: toMongoOid(doc.teamId),
    tmbId: toMongoOid(doc.tmbId),
    ...(doc.userId !== undefined ? { userId: toMongoOid(doc.userId) } : {}),
    ...(doc.sourceType !== undefined ? { sourceType: doc.sourceType } : {}),
    appId: toMongoOid(doc.appId),
    chatId: doc.chatId,
    dataId: doc.dataId ?? getNanoid(24),
    time: doc.time ?? new Date(),
    hideInUI: doc.hideInUI ?? false,
    obj: doc.obj,
    value: doc.value ?? [],
    ...(doc.memories !== undefined ? { memories: doc.memories } : {}),
    ...(doc.errorMsg !== undefined ? { errorMsg: doc.errorMsg } : {}),
    ...(doc.durationSeconds !== undefined ? { durationSeconds: doc.durationSeconds } : {}),
    ...(doc.citeCollectionIds !== undefined ? { citeCollectionIds: doc.citeCollectionIds } : {}),
    ...(doc.userGoodFeedback !== undefined ? { userGoodFeedback: doc.userGoodFeedback } : {}),
    ...(doc.userBadFeedback !== undefined ? { userBadFeedback: doc.userBadFeedback } : {}),
    ...(doc.customFeedbacks !== undefined ? { customFeedbacks: doc.customFeedbacks } : {}),
    ...(doc.adminFeedback !== undefined ? { adminFeedback: doc.adminFeedback } : {}),
    ...(doc.isFeedbackRead !== undefined ? { isFeedbackRead: doc.isFeedbackRead } : {}),
    deleteTime: doc.deleteTime === undefined ? null : doc.deleteTime,
    ...(doc.responseData !== undefined ? { responseData: doc.responseData } : {})
  }) as ChatItemStoredDoc;

/** 清空或按条件删除 `chatitems` 测试集合文档（支持透传事务 session）。 */
export const clearChatItemCollection = (
  filter: Record<string, unknown> = {},
  options?: { session?: ClientSession }
) =>
  getChatItemCollection().deleteMany(
    normalizeChatItemFilter(filter),
    options?.session !== undefined ? { session: options.session } : undefined
  );

/** 写入单条原始 `chatitems` 测试文档（支持省略 `sourceType` 构造历史存量记录）。 */
export const insertChatItemDoc = async (doc: ChatItemRawDocInput): Promise<ChatItemStoredDoc> => {
  const stored = toStoredDoc(doc);
  await getChatItemCollection().insertOne(stored, { ignoreUndefined: true });
  return stored;
};

/** 批量写入原始 `chatitems` 测试文档（支持省略 `sourceType` 构造历史存量记录）。 */
export const insertChatItemDocs = async (
  docs: readonly ChatItemRawDocInput[]
): Promise<ChatItemStoredDoc[]> => {
  const stored = docs.map((doc) => toStoredDoc(doc));
  if (stored.length > 0) {
    await getChatItemCollection().insertMany(stored, { ignoreUndefined: true });
  }
  return stored;
};

/** 按条件查询多条原始 `chatitems` 文档。 */
export const findChatItemDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
) => {
  const cursor = getChatItemCollection().find(normalizeChatItemFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

/** 按条件查询单条原始 `chatitems` 文档。 */
export const findOneChatItemDoc = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1> }
) =>
  getChatItemCollection().findOne(
    normalizeChatItemFilter(filter),
    options?.sort !== undefined ? { sort: options.sort } : undefined
  );

/** 按主键查询单条原始 `chatitems` 文档。 */
export const findChatItemDocById = (id: Types.ObjectId | string) =>
  getChatItemCollection().findOne({ _id: toMongoOid(id) });

/** 按条件统计 `chatitems` 集合中的文档数。 */
export const countChatItemDocs = (filter: Record<string, unknown> = {}) =>
  getChatItemCollection().countDocuments(normalizeChatItemFilter(filter));

/** 按条件批量更新原始 `chatitems` 文档。 */
export const updateChatItemDocs = (
  filter: Record<string, unknown>,
  update: Record<string, unknown>
) => getChatItemCollection().updateMany(normalizeChatItemFilter(filter), update);

/** 按条件更新单条原始 `chatitems` 文档。 */
export const updateOneChatItemDoc = (
  filter: Record<string, unknown>,
  update: Record<string, unknown>
) => getChatItemCollection().updateOne(normalizeChatItemFilter(filter), update);
