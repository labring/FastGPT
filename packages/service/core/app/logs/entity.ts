import { injectRepo } from '@fastgpt/dal/db/container';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ChatItemAppLogExportStatsDTO } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { MongoChat } from '../../chat/chatSchema';
import type { Types } from '../../../common/mongo';
import { readFromSecondary } from '../../../common/mongo/utils';
import type { AppLogsListItemType } from '@fastgpt/global/openapi/core/app/log/api';
import { normalizeOriginIp } from '@fastgpt/global/core/app/logs/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { FilterQuery } from 'mongoose';
import type { ChatSchemaType } from '@fastgpt/global/core/chat/type';

const APP_CHAT_LOG_BASE_PROJECTION = {
  _id: 1,
  chatId: 1,
  title: 1,
  customTitle: 1,
  source: 1,
  sourceName: 1,
  publishSource: 1,
  updateTime: 1,
  createTime: 1,
  errorCount: 1,
  outLinkUid: 1,
  tmbId: 1,
  'metadata.originIp': 1
} as const;

/** 计算单条日志的平均响应耗时（秒）。 */
export const computeAverageResponseTime = (totalResponseTime = 0, aiMessageCount = 0): number =>
  aiMessageCount > 0 ? totalResponseTime / aiMessageCount : 0;

export type AppChatLogExportDoc = Pick<
  ChatSchemaType,
  | '_id'
  | 'chatId'
  | 'title'
  | 'customTitle'
  | 'source'
  | 'sourceName'
  | 'publishSource'
  | 'updateTime'
  | 'createTime'
  | 'errorCount'
  | 'outLinkUid'
  | 'tmbId'
> & {
  appVersionId?: string | Types.ObjectId;
  variables?: Record<string, any>;
  metadata?: { originIp?: unknown };
};

export type ExportChatItemBatchStats = ChatItemAppLogExportStatsDTO;

/** 批量统计一页会话在 chatitems 中的消息、耗时、反馈与历史内联积分（弱一致性只读从库）。 */
const findChatItemPageStatsMap = async ({
  appId,
  chatIds
}: {
  appId: string;
  chatIds: string[];
}) => {
  if (chatIds.length === 0) return new Map();

  return injectRepo(ChatItemRepoToken).aggregateAppLogPageStats({
    sourceType: ChatSourceTypeEnum.app,
    sourceId: appId,
    chatIds,
    useReadReplica: true
  });
};

/** 批量统计一组会话在 chat_item_responses 中的节点总积分（弱一致性只读从库）。 */
export const findChatResponsePointsMap = async ({
  appId,
  chatIds
}: {
  appId: string;
  chatIds: string[];
}): Promise<Map<string, number>> => {
  if (chatIds.length === 0) return new Map();

  return injectRepo(ChatItemResponseRepoToken).sumPointsByChatIds({
    sourceType: ChatSourceTypeEnum.app,
    sourceId: appId,
    chatIds,
    useReadReplica: true
  });
};

const queryAppVersionNamesByIds = async (
  versionIds: string[]
): Promise<Map<string, string | null>> => {
  if (versionIds.length === 0) return new Map();

  const versions = await injectRepo(AppVersionRepoToken).findNamesByIds({
    ids: versionIds,
    useReadReplica: true
  });

  return new Map(versions.map((version) => [version._id, version.versionName ?? null]));
};

/** 批量回表查询应用版本名映射。 */
export const findAppVersionNameMap = (
  rawVersionIds: Iterable<string | Types.ObjectId | null | undefined>
): Promise<Map<string, string | null>> => {
  const versionIds = Array.from(
    new Set(
      Array.from(rawVersionIds)
        .filter((id): id is string | Types.ObjectId => Boolean(id))
        .map((id) => String(id))
    )
  );
  return queryAppVersionNamesByIds(versionIds);
};

/**
 * 面向多批次流式导出的版本名加载器：
 * - 仅将从库实际命中的结果写入长期缓存；
 * - 从库未命中 ID 不做永久负缓存，而是按批次指数退避（1 -> 2 -> 4 -> ... -> maxMissBackoffBatches）
 *   或在超过 missRetryTtlMs 后重新探测，兼顾跨多批复制延迟追平与已删历史版本查询降频。
 */
export const createAppVersionNameLoader = ({
  maxMissBackoffBatches = 64,
  missRetryTtlMs = 5000,
  now = () => Date.now()
}: {
  maxMissBackoffBatches?: number;
  missRetryTtlMs?: number;
  now?: () => number;
} = {}) => {
  const resolvedMap = new Map<string, string>();
  const missState = new Map<
    string,
    { missCount: number; nextRetryBatch: number; nextRetryAt: number }
  >();
  let batchIndex = 0;

  const preload = async (rawVersionIds: Iterable<string | Types.ObjectId | null | undefined>) => {
    batchIndex += 1;
    const currentTime = now();
    const queryIdSet = new Set<string>();
    for (const rawId of rawVersionIds) {
      if (!rawId) continue;
      const id = String(rawId);
      if (resolvedMap.has(id) || queryIdSet.has(id)) continue;
      const state = missState.get(id);
      if (!state || batchIndex >= state.nextRetryBatch || currentTime >= state.nextRetryAt) {
        queryIdSet.add(id);
      }
    }
    const queryIds = Array.from(queryIdSet);
    if (queryIds.length === 0) return;

    const fetchedMap = await queryAppVersionNamesByIds(queryIds);
    const finishedAt = now();
    const cappedMaxBackoff = Math.max(1, maxMissBackoffBatches);

    for (const requestedId of queryIds) {
      if (fetchedMap.has(requestedId)) {
        resolvedMap.set(requestedId, fetchedMap.get(requestedId) || '');
        missState.delete(requestedId);
        continue;
      }
      const missCount = (missState.get(requestedId)?.missCount ?? 0) + 1;
      const backoffBatches = Math.min(cappedMaxBackoff, 2 ** Math.min(missCount - 1, 30));
      missState.set(requestedId, {
        missCount,
        nextRetryBatch: batchIndex + backoffBatches,
        nextRetryAt: finishedAt + missRetryTtlMs
      });
    }
  };

  const get = (rawVersionId: string | Types.ObjectId | null | undefined): string => {
    if (!rawVersionId) return '';
    return resolvedMap.get(String(rawVersionId)) ?? '';
  };

  return { preload, get };
};

/** 按导出列按需批量聚合 chatitems 详情、反馈、响应时长与历史内联积分。 */
export const findExportChatItemStatsMap = async ({
  appId,
  chatIds,
  needResponseTime,
  needPoints,
  needFeedback,
  needCustomFeedback,
  needAnnotated
}: {
  appId: string;
  chatIds: string[];
  needResponseTime: boolean;
  needPoints: boolean;
  needFeedback: boolean;
  needCustomFeedback: boolean;
  needAnnotated: boolean;
}): Promise<Map<string, ExportChatItemBatchStats>> => {
  if (chatIds.length === 0) return new Map();

  return injectRepo(ChatItemRepoToken).aggregateAppLogExportStats({
    sourceType: ChatSourceTypeEnum.app,
    sourceId: appId,
    chatIds,
    needResponseTime,
    needPoints,
    needFeedback,
    needCustomFeedback,
    needAnnotated,
    useReadReplica: true
  });
};

/** 创建流式日志导出主游标，按列需求最小化投影避免读取无关大字段。 */
export const createAppChatLogExportCursor = ({
  filter,
  needVersionName,
  needVariables,
  limit = 50000,
  batchSize = 1000
}: {
  filter: FilterQuery<ChatSchemaType>;
  needVersionName: boolean;
  needVariables: boolean;
  limit?: number;
  batchSize?: number;
}) =>
  MongoChat.find(
    filter,
    {
      ...APP_CHAT_LOG_BASE_PROJECTION,
      ...(needVariables ? { variables: 1 } : {}),
      ...(needVersionName ? { appVersionId: 1 } : {})
    },
    readFromSecondary
  )
    .sort({ updateTime: -1 })
    .limit(limit)
    .lean<AppChatLogExportDoc>()
    .cursor({ batchSize });

/** 聚合一页应用日志原始行，统计消息、反馈、积分和版本展示数据。 */
export const findAppChatLogPage = async ({
  appId,
  filter,
  sort,
  skip,
  limit
}: {
  appId: string;
  filter: FilterQuery<ChatSchemaType>;
  sort: Record<string, 1 | -1>;
  skip: number;
  limit: number;
}) => {
  const chats = await MongoChat.find(
    filter,
    {
      ...APP_CHAT_LOG_BASE_PROJECTION,
      appVersionId: 1
    },
    readFromSecondary
  )
    .sort(sort)
    .skip(skip)
    .limit(limit)
    .lean();

  if (chats.length === 0) return [];

  const chatIds = Array.from(new Set(chats.map((chat) => chat.chatId).filter(Boolean)));

  const [itemStatsMap, responsePointsMap, versionNameMap] = await Promise.all([
    findChatItemPageStatsMap({ appId, chatIds }),
    findChatResponsePointsMap({ appId, chatIds }),
    findAppVersionNameMap(chats.map((chat) => chat.appVersionId))
  ]);

  return chats.map((chat): AppLogsListItemType => {
    const itemStats = itemStatsMap.get(chat.chatId);
    const averageResponseTime = computeAverageResponseTime(
      itemStats?.totalResponseTime,
      itemStats?.aiMessageCount
    );
    const totalPoints =
      (itemStats?.totalPointsFromChatItem ?? 0) + (responsePointsMap.get(chat.chatId) ?? 0);
    const versionName = chat.appVersionId
      ? (versionNameMap.get(String(chat.appVersionId)) ?? null)
      : null;

    return {
      _id: String(chat._id),
      chatId: chat.chatId,
      title: chat.title,
      customTitle: chat.customTitle,
      source: chat.source,
      sourceName: chat.sourceName,
      publishSource: chat.publishSource,
      updateTime: chat.updateTime,
      createTime: chat.createTime,
      messageCount: itemStats?.messageCount ?? 0,
      userGoodFeedbackCount: itemStats?.goodFeedback ?? 0,
      userBadFeedbackCount: itemStats?.badFeedback ?? 0,
      customFeedbacksCount: itemStats?.customFeedback ?? 0,
      markCount: itemStats?.adminMark ?? 0,
      averageResponseTime,
      errorCount: chat.errorCount ?? 0,
      totalPoints,
      outLinkUid: chat.outLinkUid,
      tmbId: chat.tmbId === null || chat.tmbId === undefined ? null : String(chat.tmbId),
      versionName,
      region: normalizeOriginIp(chat.metadata?.originIp)
    };
  });
};

/** 统计当前筛选条件下的日志总数。 */
export const countAppChatLogs = (filter: FilterQuery<ChatSchemaType>) =>
  MongoChat.countDocuments(filter, { ...readFromSecondary });
