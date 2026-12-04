import {
  AgentAskInteractiveSchema,
  AgentLoopAskSchema,
  AgentPlanReadSchema
} from '@fastgpt/global/core/ai/agent/type';
import {
  extractDeepestInteractive,
  isAgentAskInteractive
} from '@fastgpt/global/core/workflow/runtime/utils';
import { normalizeUserInputFormItem } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import { AdminFbkSchema, type ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import z from 'zod';
import { MongoChatItem } from './chatItemSchema';
import { MongoChat } from './chatSchema';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { MongoChatItemResponse } from './chatItemResponseSchema';
import type { ClientSession } from '../../common/mongo';
import { UserError } from '@fastgpt/global/common/error/utils';
import { getLogger, LogCategories } from '../../common/logger';
import { composeChatItemResponseData } from './nodeResponseStorage';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { buildChatSourceAggregateMatch, buildChatSourceQuery } from './source';
import { UserChatSelectSchema } from '@fastgpt/global/core/chat/input/type';

const logger = getLogger(LogCategories.MODULE.CHAT.HISTORY);
// 仅持久化历史允许无效交互回复降级为未识别，新请求仍使用严格的 UserChatSelectSchema。
const persistedUserChatSelectSchema = UserChatSelectSchema.optional().catch(undefined);
// 仅在读边界收窄历史管理员标注结构（兼容旧 dataId/kbId/content 与缺失 collectionId）。
const persistedAdminFeedbackRawSchema = z.object({
  feedbackDataId: z.string().optional(),
  dataId: z.string().optional(),
  datasetId: z.string().optional(),
  kbId: z.string().optional(),
  collectionId: z.string().nullish(),
  q: z.string().optional(),
  content: z.string().optional(),
  a: z.string().nullish()
});

export type ChatItemNodeResponseMode = 'none' | 'preview' | 'full';
type ChatItemResponsePreviewProjection = Record<string, 1>;

const defaultNodeResponsePreviewProjection = {
  chatItemDataId: 1,
  'data.id': 1,
  'data.parentId': 1,
  'data.moduleType': 1,
  'data.moduleName': 1,
  'data.quoteList.id': 1,
  'data.quoteList.collectionId': 1,
  'data.quoteList.datasetId': 1,
  'data.quoteList.sourceId': 1,
  'data.quoteList.sourceName': 1,
  'data.quoteList.chunkIndex': 1,
  'data.quoteList.score': 1,
  'data.toolId': 1,
  'data.toolRes.citeLinks': 1,
  'data.errorText': 1,
  'data.errorCaptured': 1,
  'data.isToolCall': 1
} as const;

/**
 * 在完整会话和删除状态范围内读取消息。完整轮次模式按方向选择锚点角色并补齐页首、页尾；
 * 恢复模式读取压缩点之后的完整历史，普通分页始终按消息 _id 排序。
 */
export async function getChatItems({
  includeDeleted = false,
  sourceType,
  sourceId,
  chatId,
  field,
  limit,
  nodeResponseMode,
  nodeResponsePreviewProjection,

  offset,
  initialId,
  prevId,
  nextId,
  completeRound = false,
  includeInternalContext = offset === 0 && limit === 0
}: {
  includeDeleted?: boolean;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId?: string;
  field: string;
  limit: number;
  nodeResponseMode?: ChatItemNodeResponseMode;
  nodeResponsePreviewProjection?: ChatItemResponsePreviewProjection;

  offset?: number;
  initialId?: string;
  prevId?: string;
  nextId?: string;
  /** 公开链式分页补齐轮次，避免同轮 Human/AI 被不同页截断；其他内部读取保持原条数语义。 */
  completeRound?: boolean;
  includeInternalContext?: boolean;
}): Promise<{
  histories: ChatItemMiniType[];
  total: number;
  hasMorePrev: boolean;
  hasMoreNext: boolean;
}> {
  /**
   * 归一化历史持久化的管理员标注数据：兼容旧字段名（dataId/kbId/content）与缺失 collectionId，
   * 避免存量记录阻断整页会话读取。
   */
  const normalizePersistedAdminFeedback = (raw: unknown) => {
    const rawParsed = persistedAdminFeedbackRawSchema.safeParse(raw);
    if (!rawParsed.success) {
      logger.warn('Failed to parse persisted admin feedback', {
        issues: rawParsed.error.issues
      });
      return undefined;
    }
    const feedback = rawParsed.data;
    const normalized = {
      feedbackDataId: feedback.feedbackDataId ?? feedback.dataId,
      datasetId: feedback.datasetId ?? feedback.kbId,
      collectionId: feedback.collectionId ?? '',
      q: feedback.q ?? feedback.content,
      ...(typeof feedback.a === 'string' ? { a: feedback.a } : {})
    };
    const parsed = AdminFbkSchema.safeParse(normalized);
    if (parsed.success) return parsed.data;

    logger.warn('Failed to parse persisted admin feedback', {
      issues: parsed.error.issues
    });
    return undefined;
  };

  /**
   * 读取时校验交互回复、管理员标注和计划展示数据；无效数据按降级处理，不阻断整页历史读取。
   */
  const normalizePersistedAgentData = (histories: ChatItemMiniType[]) => {
    histories.forEach((item) => {
      if (item.obj === ChatRoleEnum.AI && item.adminFeedback !== undefined) {
        const normalizedFeedback = normalizePersistedAdminFeedback(item.adminFeedback);
        if (normalizedFeedback) {
          item.adminFeedback = normalizedFeedback;
        } else {
          delete item.adminFeedback;
        }
      }

      if (!item.value) return;

      if (item.obj === ChatRoleEnum.Human) {
        item.value.forEach((value) => {
          // 旧记录不能阻断整页历史读取；只移除无效交互信息，保留正文且不写回数据库。
          if (
            value.select !== undefined &&
            persistedUserChatSelectSchema.parse(value.select) === undefined
          ) {
            delete value.select;
          }
        });
        return;
      }

      if (item.obj !== ChatRoleEnum.AI) return;

      item.value.forEach((value) => {
        if (!includeInternalContext) delete value.inputContext;
        if (!includeInternalContext && value.tools) {
          value.tools = value.tools.map((tool) => {
            if (!tool.internalOnly) return tool;
            const { content: _content, ...publicTool } = tool;
            return { ...publicTool, params: '', response: '', hideDetails: true };
          });
        }
        if (!includeInternalContext && value.toolResponses) {
          value.toolResponses = value.toolResponses.map(
            ({ content: _content, ...response }) => response
          );
        }
        if (value.agentAsk && !AgentLoopAskSchema.safeParse(value.agentAsk).success)
          value.agentAsk = undefined;
        if (value.interactive) {
          const interactive = extractDeepestInteractive(value.interactive);
          if (
            isAgentAskInteractive(interactive) &&
            !AgentAskInteractiveSchema.safeParse(interactive).success
          ) {
            value.interactive = undefined;
          } else if (
            interactive?.type === 'userInput' &&
            Array.isArray(interactive.params?.inputForm)
          ) {
            // 读边界补齐历史 userInput 表单项缺失或非法的 valueType 与空数值限制（含嵌套 childrenResponse），不写回数据库。
            interactive.params.inputForm = interactive.params.inputForm.map((formItem: any) =>
              formItem && typeof formItem === 'object'
                ? normalizeUserInputFormItem(formItem)
                : formItem
            );
          }
        }
        if (!value.plan) return;

        const parsedPlan = AgentPlanReadSchema.safeParse(value.plan);
        if (parsedPlan.success) {
          value.plan = parsedPlan.data;
          return;
        }

        logger.warn('Failed to parse persisted agent plan', {
          planId: value.plan.planId,
          issues: parsedPlan.error.issues
        });
        value.plan = undefined;
      });
    });
  };

  if (!chatId) {
    return { histories: [], total: 0, hasMorePrev: false, hasMoreNext: false };
  }

  const chatSource = { sourceType, sourceId };
  const shouldReadNodeResponse = nodeResponseMode || 'none';
  field = `dataId ${completeRound ? 'obj' : ''} ${field}`;

  const baseCondition = includeDeleted
    ? { ...buildChatSourceQuery(chatSource), chatId }
    : { ...buildChatSourceQuery(chatSource), chatId, deleteTime: null };

  /**
   * 对外分页按方向选择角色；内部消息读取保持旧的 dataId 定位。
   * 历史独立 dataId 或单侧消息删除后可能没有配对角色，前后翻页回退到仍可见的该条记录。
   * 初始定位明确指向 AI，不回退到同轮 Human。
   */
  const findAnchor = async ({
    dataId,
    role,
    projection,
    allowUnpaired = false
  }: {
    dataId: string;
    role: ChatRoleEnum;
    projection: string | { _id: 1 };
    allowUnpaired?: boolean;
  }) => {
    const condition = { ...baseCondition, dataId };
    if (!completeRound) return MongoChatItem.findOne(condition, projection).lean();
    const item = await MongoChatItem.findOne({ ...condition, obj: role }, projection).lean();
    if (item || !allowUnpaired) return item;
    return MongoChatItem.findOne(condition, projection).lean();
  };

  const result = await (async () => {
    // Agent 的 limit=0 是恢复模式：读取最新压缩点后的连续历史，并保留最新计划（含 null）。
    // 没有压缩点时必须读取完整会话，不能用分页窗口替代已移除的 Ask 消息快照。
    if (offset === 0 && limit === 0) {
      const [checkpoint, plan, count] = await Promise.all([
        MongoChatItem.findOne(
          {
            ...baseCondition,
            obj: ChatRoleEnum.AI,
            value: {
              $elemMatch: { contextCheckpoint: { $type: 'string' }, displayOnly: { $ne: true } }
            }
          },
          { _id: 1 }
        )
          .sort({ _id: -1 })
          .lean(),
        MongoChatItem.findOne(
          {
            ...baseCondition,
            obj: ChatRoleEnum.AI,
            value: { $elemMatch: { plan: { $exists: true }, displayOnly: { $ne: true } } }
          },
          field
        )
          .sort({ _id: -1 })
          .lean(),
        MongoChatItem.countDocuments(baseCondition)
      ]);
      const tail = await MongoChatItem.find(
        { ...baseCondition, ...(checkpoint ? { _id: { $gte: checkpoint._id } } : {}) },
        field
      )
        .sort({ _id: 1 })
        .lean();
      if (checkpoint && plan && String(plan._id) < String(checkpoint._id)) tail.unshift(plan);
      return { histories: tail, total: count, hasMorePrev: false, hasMoreNext: false };
    }
    // Mode 1: offset pagination (original logic)
    if (offset !== undefined) {
      const [foundHistories, count] = await Promise.all([
        MongoChatItem.find(baseCondition, field).sort({ _id: -1 }).skip(offset).limit(limit).lean(),
        MongoChatItem.countDocuments(baseCondition)
      ]);
      return {
        histories: foundHistories.reverse(),
        total: count,
        hasMorePrev: count > limit,
        hasMoreNext: offset > 0
      };
    }
    // Mode 2: prevId - get records before the target
    else if (prevId) {
      const prevItem = await findAnchor({
        dataId: prevId,
        role: ChatRoleEnum.Human,
        projection: { _id: 1 },
        allowUnpaired: true
      });
      if (!prevItem) return Promise.reject(new UserError('Prev item not found'));

      const [items, count] = await Promise.all([
        MongoChatItem.find({ ...baseCondition, _id: { $lt: prevItem._id } }, field)
          .sort({ _id: -1 })
          .limit(limit + 1)
          .lean(),
        MongoChatItem.countDocuments({ ...baseCondition })
      ]);

      return {
        histories: items.slice(0, limit).reverse(),
        total: count,
        hasMorePrev: items.length > limit,
        hasMoreNext: true
      };
    }
    // Mode 3: nextId - get records after the target
    else if (nextId) {
      const nextItem = await findAnchor({
        dataId: nextId,
        role: ChatRoleEnum.AI,
        projection: { _id: 1 },
        allowUnpaired: true
      });
      if (!nextItem) return Promise.reject(new UserError('Next item not found'));

      const [items, total] = await Promise.all([
        MongoChatItem.find({ ...baseCondition, _id: { $gt: nextItem._id } }, field)
          .sort({ _id: 1 })
          .limit(limit + 1)
          .lean(),
        MongoChatItem.countDocuments({ ...baseCondition })
      ]);

      return {
        histories: items.slice(0, limit),
        total,
        hasMorePrev: true,
        hasMoreNext: items.length > limit
      };
    }
    // Mode 2: initialId - get records around the target
    else {
      if (!initialId) {
        const [foundHistories, count] = await Promise.all([
          MongoChatItem.find(baseCondition, field).sort({ _id: -1 }).skip(0).limit(limit).lean(),
          MongoChatItem.countDocuments(baseCondition)
        ]);
        return {
          histories: foundHistories.reverse(),
          total: count,
          hasMorePrev: count > limit,
          hasMoreNext: false
        };
      }

      const surroundingLimit = completeRound ? Math.max(0, limit - 1) : limit;
      const halfLimit = Math.floor(surroundingLimit / 2);
      const ceilLimit = Math.ceil(surroundingLimit / 2);

      const targetItem = await findAnchor({
        dataId: initialId,
        role: ChatRoleEnum.AI,
        projection: field
      });
      if (!targetItem) return Promise.reject(new UserError('Target item not found'));

      const [prevItems, nextItems, count] = await Promise.all([
        MongoChatItem.find({ ...baseCondition, _id: { $lt: targetItem._id } }, field)
          .sort({ _id: -1 })
          .limit(halfLimit + 1)
          .lean(),
        MongoChatItem.find({ ...baseCondition, _id: { $gt: targetItem._id } }, field)
          .sort({ _id: 1 })
          .limit(ceilLimit + 1)
          .lean(),
        MongoChatItem.countDocuments(baseCondition)
      ]);

      return {
        histories: [
          ...prevItems.slice(0, halfLimit).reverse(),
          targetItem,
          ...nextItems.slice(0, ceilLimit)
        ].filter(Boolean),
        total: count,
        hasMorePrev: prevItems.length > halfLimit,
        hasMoreNext: nextItems.length > ceilLimit
      };
    }
  })();

  const { histories, total, hasMorePrev, hasMoreNext } = await (async () => {
    if (!completeRound || result.histories.length === 0) return result;

    /** 优先补齐同 dataId 的配对消息；旧版本独立 dataId 使用相邻的 Human/AI 配对。 */
    const extendBoundary = async (direction: 'prev' | 'next') => {
      const before = direction === 'prev';
      const boundary = before ? result.histories[0] : result.histories[result.histories.length - 1];
      const expectedBoundaryRole = before ? ChatRoleEnum.AI : ChatRoleEnum.Human;
      if (boundary.obj !== expectedBoundaryRole) return [];

      const pairedRole = before ? ChatRoleEnum.Human : ChatRoleEnum.AI;
      const range = before ? { $lt: boundary._id } : { $gt: boundary._id };
      const paired = await MongoChatItem.findOne(
        { ...baseCondition, dataId: boundary.dataId, obj: pairedRole, _id: range },
        { _id: 1 }
      )
        .sort({ _id: before ? -1 : 1 })
        .lean();
      if (paired) {
        // 用连续区间补齐，保持消息的排序和连续性。
        return MongoChatItem.find(
          {
            ...baseCondition,
            _id: before
              ? { $gte: paired._id, $lt: boundary._id }
              : { $gt: boundary._id, $lte: paired._id }
          },
          field
        )
          .sort({ _id: 1 })
          .lean();
      }
      const adjacent = await MongoChatItem.findOne({ ...baseCondition, _id: range }, field)
        .sort({ _id: before ? -1 : 1 })
        .lean();
      return adjacent?.obj === pairedRole ? [adjacent] : [];
    };

    const [prefix, suffix] = await Promise.all([extendBoundary('prev'), extendBoundary('next')]);
    const [morePrev, moreNext] = await Promise.all([
      prefix.length > 0
        ? MongoChatItem.exists({ ...baseCondition, _id: { $lt: prefix[0]._id } }).then(Boolean)
        : result.hasMorePrev,
      suffix.length > 0
        ? MongoChatItem.exists({
            ...baseCondition,
            _id: { $gt: suffix[suffix.length - 1]._id }
          }).then(Boolean)
        : result.hasMoreNext
    ]);
    return {
      histories: [...prefix, ...result.histories, ...suffix],
      total: result.total,
      hasMorePrev: morePrev,
      hasMoreNext: moreNext
    };
  })();

  normalizePersistedAgentData(histories);

  if (shouldReadNodeResponse !== 'none' && histories.length > 0) {
    const chatItemDataIds = histories
      .filter((item) => item.obj === ChatRoleEnum.AI)
      .map((item) => item.dataId);

    if (chatItemDataIds.length > 0) {
      const isPreview = shouldReadNodeResponse === 'preview';
      const rows = await MongoChatItemResponse.find(
        {
          ...buildChatSourceQuery(chatSource),
          chatId,
          chatItemDataId: { $in: chatItemDataIds }
        },
        {
          chatItemDataId: 1,
          ...(isPreview
            ? nodeResponsePreviewProjection || defaultNodeResponsePreviewProjection
            : { data: 1 })
        }
      )
        .sort({ _id: 1 })
        .lean();

      const chatItemResponsesMap = (() => {
        const map = new Map<string, typeof rows>();
        rows.forEach((item) => {
          const val = map.get(item.chatItemDataId) || [];
          val.push(item);
          map.set(item.chatItemDataId, val);
        });
        return map;
      })();

      histories.forEach((item) => {
        if (item.obj !== ChatRoleEnum.AI) return;

        if (isPreview) {
          item.responseData = chatItemResponsesMap
            .get(String(item.dataId))
            ?.flatMap((row) => (row.data ? [row.data] : []));
        } else {
          item.responseData = composeChatItemResponseData({
            rows: chatItemResponsesMap.get(String(item.dataId)) || []
          });
        }
      });
    }
  }

  return { histories, total, hasMorePrev, hasMoreNext };
}

/**
 * Update feedback count statistics for a chat in Chat table
 * This method aggregates feedback data from chatItems and updates the Chat table
 *
 * @param sourceType - Chat source type
 * @param sourceId - Chat source ID
 * @param chatId - Chat ID
 * @param session - Optional MongoDB session for transaction support
 */
export async function updateChatFeedbackCount({
  sourceType,
  sourceId,
  chatId,
  session
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  session?: ClientSession;
}): Promise<void> {
  const chatSource = { sourceType, sourceId };
  const sourceQuery = buildChatSourceQuery(chatSource);
  const sourceAggregateMatch = buildChatSourceAggregateMatch(chatSource);
  try {
    // Aggregate feedback statistics from chatItems
    const stats = await MongoChatItem.aggregate(
      [
        {
          $match: {
            ...sourceAggregateMatch,
            chatId,
            obj: ChatRoleEnum.AI
          }
        },
        {
          $group: {
            _id: null,
            goodFeedbackCount: {
              $sum: {
                $cond: [{ $ifNull: ['$userGoodFeedback', false] }, 1, 0]
              }
            },
            badFeedbackCount: {
              $sum: {
                $cond: [{ $ifNull: ['$userBadFeedback', false] }, 1, 0]
              }
            },
            // Calculate unread good feedback count
            unreadGoodFeedbackCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: [{ $ifNull: ['$isFeedbackRead', false] }, true] },
                      { $ne: [{ $ifNull: ['$userGoodFeedback', null] }, null] }
                    ]
                  },
                  1,
                  0
                ]
              }
            },
            // Calculate unread bad feedback count
            unreadBadFeedbackCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: [{ $ifNull: ['$isFeedbackRead', false] }, true] },
                      { $ne: [{ $ifNull: ['$userBadFeedback', null] }, null] }
                    ]
                  },
                  1,
                  0
                ]
              }
            }
          }
        }
      ],
      { session }
    );

    const feedbackStats = stats[0] || {
      goodFeedbackCount: 0,
      badFeedbackCount: 0,
      unreadGoodFeedbackCount: 0,
      unreadBadFeedbackCount: 0
    };

    // Calculate boolean flags
    const hasGoodFeedback = feedbackStats.goodFeedbackCount > 0;
    const hasBadFeedback = feedbackStats.badFeedbackCount > 0;
    const hasUnreadGoodFeedback = feedbackStats.unreadGoodFeedbackCount > 0;
    const hasUnreadBadFeedback = feedbackStats.unreadBadFeedbackCount > 0;

    // Build update object - only set fields that are true, unset fields that are false
    const updateObj: Record<string, any> = {};
    const unsetObj: Record<string, any> = {};

    if (hasGoodFeedback) {
      updateObj.hasGoodFeedback = true;
    } else {
      unsetObj.hasGoodFeedback = '';
    }

    if (hasBadFeedback) {
      updateObj.hasBadFeedback = true;
    } else {
      unsetObj.hasBadFeedback = '';
    }

    if (hasUnreadGoodFeedback) {
      updateObj.hasUnreadGoodFeedback = true;
    } else {
      unsetObj.hasUnreadGoodFeedback = '';
    }

    if (hasUnreadBadFeedback) {
      updateObj.hasUnreadBadFeedback = true;
    } else {
      unsetObj.hasUnreadBadFeedback = '';
    }

    // Build the final update query
    const updateQuery: Record<string, any> = {};
    if (Object.keys(updateObj).length > 0) {
      updateQuery.$set = updateObj;
    }
    if (Object.keys(unsetObj).length > 0) {
      updateQuery.$unset = unsetObj;
    }

    // Update Chat table with aggregated statistics and boolean flags
    await MongoChat.updateOne(
      {
        ...sourceQuery,
        chatId
      },
      updateQuery,
      {
        session
      }
    );

    logger.debug('Chat feedback count updated', {
      sourceType: chatSource.sourceType,
      sourceId: chatSource.sourceId,
      chatId,
      stats: feedbackStats,
      hasGoodFeedback,
      hasBadFeedback,
      hasUnreadGoodFeedback,
      hasUnreadBadFeedback
    });
  } catch (error) {
    logger.error('Failed to update chat feedback count', {
      sourceType: chatSource.sourceType,
      sourceId: chatSource.sourceId,
      chatId,
      error
    });
    throw error;
  }
}
