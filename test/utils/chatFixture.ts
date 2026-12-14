import {
  createEntityId,
  isValidEntityId,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { ChatSourceEnum, type ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { connectionMongo, Types, type ClientSession } from '@fastgpt/service/common/mongo';

export const CHAT_COLLECTION_NAME = 'chats';

export type ChatRawDocInput = {
  _id?: Types.ObjectId | string;
  chatId?: string;
  teamId: Types.ObjectId | string;
  tmbId?: Types.ObjectId | string;
  sourceType?: ChatSourceTypeEnum | string | null;
  appId: Types.ObjectId | string;
  appVersionId?: Types.ObjectId | string;
  createTime?: Date;
  updateTime?: Date;
  title?: string;
  customTitle?: string;
  top?: boolean;
  publishSource?: {
    type: ChatSourceEnum | string;
    id?: Types.ObjectId | string | null;
  } | null;
  source?: ChatSourceEnum | string;
  sourceName?: string;
  outLinkUid?: string | null;
  shareId?: string;
  variableList?: unknown[];
  welcomeText?: string;
  variables?: Record<string, unknown>;
  pluginInputs?: unknown[];
  metadata?: Record<string, unknown>;
  deleteTime?: Date | null;
  hasBeenRead?: boolean;
  hasGoodFeedback?: boolean;
  hasBadFeedback?: boolean;
  hasUnreadGoodFeedback?: boolean;
  hasUnreadBadFeedback?: boolean;
  errorCount?: number;
  summary?: {
    llmInputTokens?: number;
    llmOutputTokens?: number;
  };
};

export type ChatStoredDoc = {
  _id: Types.ObjectId;
  chatId: string;
  teamId: Types.ObjectId | string;
  tmbId?: Types.ObjectId | string;
  sourceType?: ChatSourceTypeEnum | string | null;
  appId: Types.ObjectId | string;
  appVersionId?: Types.ObjectId | string;
  createTime: Date;
  updateTime: Date;
  title?: string;
  customTitle?: string;
  top?: boolean;
  publishSource?: {
    type: ChatSourceEnum | string;
    id?: Types.ObjectId | string | null;
  } | null;
  source?: ChatSourceEnum | string;
  sourceName?: string;
  outLinkUid?: string | null;
  shareId?: string;
  variableList?: unknown[];
  welcomeText?: string;
  variables?: Record<string, unknown>;
  pluginInputs?: unknown[];
  metadata?: Record<string, unknown>;
  deleteTime: Date | null;
  hasBeenRead?: boolean;
  hasGoodFeedback?: boolean;
  hasBadFeedback?: boolean;
  hasUnreadGoodFeedback?: boolean;
  hasUnreadBadFeedback?: boolean;
  errorCount?: number;
  summary?: {
    llmInputTokens?: number;
    llmOutputTokens?: number;
  };
};

const OID_FILTER_KEYS = new Set([
  '_id',
  'teamId',
  'tmbId',
  'appId',
  'appVersionId',
  'publishSource.id'
]);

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

const normalizeChatFilter = (filter: Record<string, unknown> = {}): Record<string, unknown> => {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' || key === '$and' || key === '$nor') {
      normalized[key] = Array.isArray(value)
        ? value.map((item) =>
            typeof item === 'object' && item !== null && !Array.isArray(item)
              ? normalizeChatFilter(item as Record<string, unknown>)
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

const getChatCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<ChatStoredDoc>(CHAT_COLLECTION_NAME);
};

const toStoredDoc = (doc: ChatRawDocInput): ChatStoredDoc =>
  ({
    _id: doc._id !== undefined ? toMongoOid(doc._id) : new Types.ObjectId(createEntityId()),
    chatId: doc.chatId ?? getNanoid(24),
    teamId: toMongoOid(doc.teamId),
    ...(doc.tmbId !== undefined ? { tmbId: toMongoOid(doc.tmbId) } : {}),
    ...(doc.sourceType !== undefined ? { sourceType: doc.sourceType } : {}),
    appId: toMongoOid(doc.appId),
    ...(doc.appVersionId !== undefined ? { appVersionId: toMongoOid(doc.appVersionId) } : {}),
    createTime: doc.createTime ?? new Date(),
    updateTime: doc.updateTime ?? new Date(),
    title: doc.title ?? '',
    ...(doc.customTitle !== undefined ? { customTitle: doc.customTitle } : {}),
    top: doc.top ?? false,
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
    source: doc.source ?? ChatSourceEnum.online,
    ...(doc.sourceName !== undefined ? { sourceName: doc.sourceName } : {}),
    ...(doc.outLinkUid !== undefined ? { outLinkUid: doc.outLinkUid } : {}),
    ...(doc.shareId !== undefined ? { shareId: doc.shareId } : {}),
    ...(doc.variableList !== undefined ? { variableList: doc.variableList } : {}),
    ...(doc.welcomeText !== undefined ? { welcomeText: doc.welcomeText } : {}),
    ...(doc.variables !== undefined ? { variables: doc.variables } : {}),
    ...(doc.pluginInputs !== undefined ? { pluginInputs: doc.pluginInputs } : {}),
    ...(doc.metadata !== undefined ? { metadata: doc.metadata } : {}),
    deleteTime: doc.deleteTime === undefined ? null : doc.deleteTime,
    ...(doc.hasBeenRead !== undefined ? { hasBeenRead: doc.hasBeenRead } : {}),
    ...(doc.hasGoodFeedback !== undefined ? { hasGoodFeedback: doc.hasGoodFeedback } : {}),
    ...(doc.hasBadFeedback !== undefined ? { hasBadFeedback: doc.hasBadFeedback } : {}),
    ...(doc.hasUnreadGoodFeedback !== undefined
      ? { hasUnreadGoodFeedback: doc.hasUnreadGoodFeedback }
      : {}),
    ...(doc.hasUnreadBadFeedback !== undefined
      ? { hasUnreadBadFeedback: doc.hasUnreadBadFeedback }
      : {}),
    ...(doc.errorCount !== undefined ? { errorCount: doc.errorCount } : {}),
    ...(doc.summary !== undefined ? { summary: doc.summary } : {})
  }) as ChatStoredDoc;

/** 清空或按条件删除 `chats` 测试集合文档（支持透传事务 session）。 */
export const clearChatCollection = (
  filter: Record<string, unknown> = {},
  options?: { session?: ClientSession }
) =>
  getChatCollection().deleteMany(
    normalizeChatFilter(filter),
    options?.session !== undefined ? { session: options.session } : undefined
  );

/** 写入单条标准 `chats` 测试文档（补齐主键/时间/软删默认字段，并支持省略 `sourceType` 等历史形态）。 */
export const insertChatDoc = async (doc: ChatRawDocInput): Promise<ChatStoredDoc> => {
  const stored = toStoredDoc(doc);
  await getChatCollection().insertOne(stored, { ignoreUndefined: true });
  return stored;
};

/** 批量写入标准 `chats` 测试文档。 */
export const insertChatDocs = async (
  docs: readonly ChatRawDocInput[]
): Promise<ChatStoredDoc[]> => {
  const stored = docs.map((doc) => toStoredDoc(doc));
  if (stored.length > 0) {
    await getChatCollection().insertMany(stored, { ignoreUndefined: true });
  }
  return stored;
};

/** 直接写入未经默认值补齐的原始 `chats` 文档（用于异常/脏数据退化用例）。 */
export const insertRawChatDocs = async (docs: readonly Record<string, unknown>[]) => {
  if (docs.length === 0) return;
  await getChatCollection().insertMany(docs as ChatStoredDoc[], { ignoreUndefined: true });
};

/** 按条件查询多条原始 `chats` 文档。 */
export const findChatDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number; projection?: Record<string, 0 | 1> }
) => {
  const cursor = getChatCollection().find(
    normalizeChatFilter(filter),
    options?.projection !== undefined ? { projection: options.projection } : undefined
  );
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

/** 按条件查询单条原始 `chats` 文档。 */
export const findOneChatDoc = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; projection?: Record<string, 0 | 1> }
) =>
  getChatCollection().findOne(normalizeChatFilter(filter), {
    ...(options?.sort !== undefined ? { sort: options.sort } : {}),
    ...(options?.projection !== undefined ? { projection: options.projection } : {})
  });

/** 按主键查询单条原始 `chats` 文档。 */
export const findChatDocById = (id: Types.ObjectId | string) =>
  getChatCollection().findOne({ _id: toMongoOid(id) });

/** 按条件统计 `chats` 集合中的文档数。 */
export const countChatDocs = (filter: Record<string, unknown> = {}) =>
  getChatCollection().countDocuments(normalizeChatFilter(filter));

/** 按条件批量更新原始 `chats` 文档。 */
export const updateChatDocs = (filter: Record<string, unknown>, update: Record<string, unknown>) =>
  getChatCollection().updateMany(normalizeChatFilter(filter), update);

/** 按条件更新单条原始 `chats` 文档。 */
export const updateOneChatDoc = (
  filter: Record<string, unknown>,
  update: Record<string, unknown>
) => getChatCollection().updateOne(normalizeChatFilter(filter), update);
