import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import {
  CHAT_ITEM_SELECTABLE_FIELDS,
  type ChatItemProjectedDTO,
  type ChatItemSelectableField
} from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { AgentLoopAskSchema, AgentPlanReadSchema } from '@fastgpt/global/core/ai/agent/type';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  AdminFbkSchema,
  type AIChatItemValueItemType,
  type ChatHistoryItemResType,
  type HistoricalChatItemType,
  type HistoricalChatItemWithResponsesType
} from '@fastgpt/global/core/chat/type';
import z from 'zod';
import type { DbSession } from '@fastgpt/dal/db/types';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import {
  dedupePreviewNodeResponsesByRunEpoch,
  selectEffectiveNodeResponseRows
} from '@fastgpt/global/core/chat/utils/mergeNode';
import { UserError } from '@fastgpt/global/common/error/utils';
import { getLogger, LogCategories } from '../../common/logger';
import {
  composeChatItemResponseData,
  normalizeChatItemResponsePreviewData
} from './nodeResponseStorage';
import { hydrateNodeResponseRows } from './offload';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { UserChatSelectSchema } from '@fastgpt/global/core/chat/input/type';
import { normalizeChatItemsInteractive, parseHistoricalCompleteChatItem } from './interactiveCard';

const SELECTABLE_FIELD_MAP = new Map<string, ChatItemSelectableField>(
  CHAT_ITEM_SELECTABLE_FIELDS.map((field) => [field, field])
);

const parseChatItemSelectableFields = (
  rawField: string,
  includeObj: boolean
): ChatItemSelectableField[] => {
  const fields = new Set<ChatItemSelectableField>(['dataId']);
  if (includeObj) {
    fields.add('obj');
  }
  for (const token of rawField.split(/\s+/)) {
    const matched = SELECTABLE_FIELD_MAP.get(token);
    if (matched !== undefined) {
      fields.add(matched);
    }
  }
  return Array.from(fields);
};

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

export type GetChatItemsParams<TField extends string = string> = {
  includeDeleted?: boolean;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId?: string;
  field: TField;
  limit: number;
  nodeResponseMode?: ChatItemNodeResponseMode;

  offset?: number;
  initialId?: string;
  prevId?: string;
  nextId?: string;
  /** 公开链式分页补齐轮次，避免同轮 Human/AI 被不同页截断；其他内部读取保持原条数语义。 */
  completeRound?: boolean;
  includeInternalContext?: boolean;
};

export type GetChatItemsResult<THistory> = {
  histories: THistory[];
  total: number;
  hasMorePrev: boolean;
  hasMoreNext: boolean;
};

type CompleteChatItemFieldPattern =
  | `${string}obj${string}value${string}`
  | `${string}value${string}obj${string}`;

/**
 * 裁剪对外可见的 AI 响应值数组：剥离仅用于服务端恢复的 `inputContext`、`contextCheckpointTail`、
 * `contextPrunedToolCalls`、`tool.content` 图片载荷与 `internalOnly` 工具敏感参数/响应，
 * 供普通历史读取与子 Agent 懒加载 API 共用。
 */
export function sanitizeVisibleAIResponseValues(
  values: readonly AIChatItemValueItemType[]
): AIChatItemValueItemType[];
export function sanitizeVisibleAIResponseValues(values: readonly unknown[]): unknown[];
export function sanitizeVisibleAIResponseValues(values: readonly unknown[]): unknown[] {
  return values.map((value) => {
    if (!isPlainRecord(value)) return value;
    const {
      inputContext: _inputContext,
      contextCheckpointTail: _contextCheckpointTail,
      contextPrunedToolCalls: _contextPrunedToolCalls,
      ...rest
    } = value;
    const next: Record<string, unknown> = { ...rest };
    if (Array.isArray(next.tools)) {
      next.tools = next.tools.map((tool) => {
        if (!isPlainRecord(tool)) return tool;
        const { content: _content, ...publicTool } = tool;
        return tool.internalOnly
          ? { ...publicTool, params: '', response: '', hideDetails: true }
          : publicTool;
      });
    }
    if (Array.isArray(next.toolResponses)) {
      next.toolResponses = next.toolResponses.map((response) => {
        if (!isPlainRecord(response)) return response;
        const { content: _content, functionName: _functionName, ...publicResponse } = response;
        return publicResponse;
      });
    }
    return next;
  });
}

/**
 * 在完整会话和删除状态范围内读取消息。完整轮次模式按方向选择锚点角色并补齐页首、页尾；
 * 恢复模式读取压缩点之后的完整历史，普通分页始终按消息 _id 排序。
 */
export async function getChatItems(
  params: GetChatItemsParams<CompleteChatItemFieldPattern> & {
    nodeResponseMode: 'preview' | 'full';
  }
): Promise<GetChatItemsResult<HistoricalChatItemWithResponsesType>>;
export async function getChatItems(
  params: GetChatItemsParams<CompleteChatItemFieldPattern>
): Promise<GetChatItemsResult<HistoricalChatItemType>>;
export async function getChatItems(
  params: GetChatItemsParams
): Promise<GetChatItemsResult<ChatItemProjectedDTO>>;
export async function getChatItems({
  includeDeleted = false,
  sourceType,
  sourceId,
  chatId,
  field,
  limit,
  nodeResponseMode,

  offset,
  initialId,
  prevId,
  nextId,
  completeRound = false,
  includeInternalContext = offset === 0 && limit === 0
}: GetChatItemsParams): Promise<
  | GetChatItemsResult<HistoricalChatItemWithResponsesType>
  | GetChatItemsResult<HistoricalChatItemType>
  | GetChatItemsResult<ChatItemProjectedDTO>
> {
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
  const normalizePersistedAgentData = (histories: ChatItemProjectedDTO[]) => {
    histories.forEach((item) => {
      if (item.obj === ChatRoleEnum.AI && item.adminFeedback !== undefined) {
        const normalizedFeedback = normalizePersistedAdminFeedback(item.adminFeedback);
        if (normalizedFeedback) {
          item.adminFeedback = normalizedFeedback;
        } else {
          delete item.adminFeedback;
        }
      }

      if (!Array.isArray(item.value)) return;

      if (item.obj === ChatRoleEnum.Human) {
        item.value.forEach((value) => {
          if (!isPlainRecord(value)) return;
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

      if (!includeInternalContext) {
        item.value = sanitizeVisibleAIResponseValues(item.value);
      }

      item.value.forEach((value) => {
        if (!isPlainRecord(value)) return;
        if (value.agentAsk && !AgentLoopAskSchema.safeParse(value.agentAsk).success)
          value.agentAsk = undefined;
        if (!value.plan) return;

        const parsedPlan = AgentPlanReadSchema.safeParse(value.plan);
        if (parsedPlan.success) {
          value.plan = parsedPlan.data;
          return;
        }

        logger.warn('Failed to parse persisted agent plan', {
          planId: isPlainRecord(value.plan) ? value.plan.planId : undefined,
          issues: parsedPlan.error.issues
        });
        value.plan = undefined;
      });
    });
  };

  if (!chatId) {
    return { histories: [], total: 0, hasMorePrev: false, hasMoreNext: false };
  }

  const chatScope = { sourceType, sourceId, chatId };
  const chatItemRepo = injectRepo(ChatItemRepoToken);
  const shouldReadNodeResponse = nodeResponseMode || 'none';
  const selectableFields = parseChatItemSelectableFields(field, completeRound);

  /**
   * 对外分页按方向选择角色；内部消息读取保持旧的 dataId 定位。
   * 历史独立 dataId 或单侧消息删除后可能没有配对角色，前后翻页回退到仍可见的该条记录。
   * 初始定位明确指向 AI，不回退到同轮 Human。
   */
  const findAnchor = async ({
    dataId,
    role,
    allowUnpaired = false
  }: {
    dataId: string;
    role: ChatRoleEnum;
    allowUnpaired?: boolean;
  }): Promise<ChatItemProjectedDTO | null> => {
    if (!completeRound) {
      return chatItemRepo.findByDataId({
        ...chatScope,
        includeDeleted,
        dataId
      });
    }
    const item = await chatItemRepo.findByDataId({
      ...chatScope,
      includeDeleted,
      dataId,
      obj: role
    });
    if (item || !allowUnpaired) return item;
    return chatItemRepo.findByDataId({
      ...chatScope,
      includeDeleted,
      dataId
    });
  };

  const result = await (async () => {
    // Agent 的 limit=0 是恢复模式：读取最新压缩点后的连续历史，并保留最新计划（含 null）。
    // 没有压缩点时必须读取完整会话，不能用分页窗口替代已移除的 Ask 消息快照。
    if (offset === 0 && limit === 0) {
      const [checkpoint, plan, count] = await Promise.all([
        chatItemRepo.findLatestContextCheckpoint({
          ...chatScope,
          includeDeleted
        }),
        chatItemRepo.findLatestPlan({
          ...chatScope,
          includeDeleted,
          fields: selectableFields
        }),
        chatItemRepo.countByChat({
          ...chatScope,
          includeDeleted
        })
      ]);
      const tail = await chatItemRepo.listByChat({
        ...chatScope,
        includeDeleted,
        fields: selectableFields,
        sortDirection: 'asc',
        ...(checkpoint ? { idRange: { gte: checkpoint._id } } : {})
      });
      if (checkpoint && plan && plan._id < checkpoint._id) tail.unshift(plan);
      return { histories: tail, total: count, hasMorePrev: false, hasMoreNext: false };
    }
    // Mode 1: offset pagination (original logic)
    if (offset !== undefined) {
      const [foundHistories, count] = await Promise.all([
        chatItemRepo.listByChat({
          ...chatScope,
          includeDeleted,
          fields: selectableFields,
          sortDirection: 'desc',
          offset,
          limit
        }),
        chatItemRepo.countByChat({
          ...chatScope,
          includeDeleted
        })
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
        allowUnpaired: true
      });
      if (!prevItem) return Promise.reject(new UserError('Prev item not found'));

      const [items, count] = await Promise.all([
        chatItemRepo.listByChat({
          ...chatScope,
          includeDeleted,
          fields: selectableFields,
          sortDirection: 'desc',
          idRange: { lt: prevItem._id },
          limit: limit + 1
        }),
        chatItemRepo.countByChat({
          ...chatScope,
          includeDeleted
        })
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
        allowUnpaired: true
      });
      if (!nextItem) return Promise.reject(new UserError('Next item not found'));

      const [items, total] = await Promise.all([
        chatItemRepo.listByChat({
          ...chatScope,
          includeDeleted,
          fields: selectableFields,
          sortDirection: 'asc',
          idRange: { gt: nextItem._id },
          limit: limit + 1
        }),
        chatItemRepo.countByChat({
          ...chatScope,
          includeDeleted
        })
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
          chatItemRepo.listByChat({
            ...chatScope,
            includeDeleted,
            fields: selectableFields,
            sortDirection: 'desc',
            offset: 0,
            limit
          }),
          chatItemRepo.countByChat({
            ...chatScope,
            includeDeleted
          })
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
      const prevFetchLimit = halfLimit + 1;
      const nextFetchLimit = ceilLimit + 1;

      // 仅按最小身份投影（_id）定位锚点，避免锚点自身 value/obj 损坏时阻断周边合法消息查询；
      // 锚点载荷与前后页统一经 listByChat 读取，沿用逐条隔离策略。
      const targetAnchor = await findAnchor({
        dataId: initialId,
        role: ChatRoleEnum.AI
      });
      if (!targetAnchor) return Promise.reject(new UserError('Target item not found'));

      const [prevItems, targetItems, nextItems, count] = await Promise.all([
        chatItemRepo.listByChat({
          ...chatScope,
          includeDeleted,
          fields: selectableFields,
          sortDirection: 'desc',
          idRange: { lt: targetAnchor._id },
          limit: prevFetchLimit
        }),
        chatItemRepo.listByChat({
          ...chatScope,
          includeDeleted,
          fields: selectableFields,
          sortDirection: 'asc',
          idRange: { gte: targetAnchor._id, lte: targetAnchor._id },
          limit: 1
        }),
        chatItemRepo.listByChat({
          ...chatScope,
          includeDeleted,
          fields: selectableFields,
          sortDirection: 'asc',
          idRange: { gt: targetAnchor._id },
          limit: nextFetchLimit
        }),
        chatItemRepo.countByChat({
          ...chatScope,
          includeDeleted
        })
      ]);

      if (targetItems.length > 0) {
        return {
          histories: [
            ...prevItems.slice(0, halfLimit).reverse(),
            ...targetItems,
            ...nextItems.slice(0, ceilLimit)
          ],
          total: count,
          hasMorePrev: prevItems.length > halfLimit,
          hasMoreNext: nextItems.length > ceilLimit
        };
      }

      // 锚点本身损坏被隔离时，不再扣减锚点名额，将整页额度按双侧可用消息均衡并向剩余有消息的一侧溢出，
      // 确保 pageSize=1/2 且坏锚点位于首尾时仍返回合法消息与可用翻页游标。
      const pageBudget = Math.max(0, limit);
      const expandedFetchLimit = pageBudget + 1;
      const [prevCandidates, nextCandidates] = await Promise.all([
        prevItems.length === prevFetchLimit && prevFetchLimit < expandedFetchLimit
          ? chatItemRepo.listByChat({
              ...chatScope,
              includeDeleted,
              fields: selectableFields,
              sortDirection: 'desc',
              idRange: { lt: targetAnchor._id },
              limit: expandedFetchLimit
            })
          : prevItems,
        nextItems.length === nextFetchLimit && nextFetchLimit < expandedFetchLimit
          ? chatItemRepo.listByChat({
              ...chatScope,
              includeDeleted,
              fields: selectableFields,
              sortDirection: 'asc',
              idRange: { gt: targetAnchor._id },
              limit: expandedFetchLimit
            })
          : nextItems
      ]);

      const basePrev = Math.floor(pageBudget / 2);
      const baseNext = pageBudget - basePrev;
      const takePrevBase = Math.min(prevCandidates.length, basePrev);
      const takeNextBase = Math.min(nextCandidates.length, baseNext);
      const spare = pageBudget - takePrevBase - takeNextBase;
      const extraPrev = Math.min(prevCandidates.length - takePrevBase, spare);
      const extraNext = Math.min(nextCandidates.length - takeNextBase, spare - extraPrev);
      const takePrev = takePrevBase + extraPrev;
      const takeNext = takeNextBase + extraNext;

      return {
        histories: [
          ...prevCandidates.slice(0, takePrev).reverse(),
          ...nextCandidates.slice(0, takeNext)
        ],
        total: count,
        hasMorePrev: prevCandidates.length > takePrev,
        hasMoreNext: nextCandidates.length > takeNext
      };
    }
  })();

  const { histories, total, hasMorePrev, hasMoreNext } = await (async () => {
    if (!completeRound || result.histories.length === 0) return result;

    /** 优先补齐同 dataId 的配对消息；旧版本独立 dataId 使用相邻的 Human/AI 配对。 */
    const extendBoundary = async (direction: 'prev' | 'next'): Promise<ChatItemProjectedDTO[]> => {
      const before = direction === 'prev';
      const boundary = before ? result.histories[0] : result.histories[result.histories.length - 1];
      const expectedBoundaryRole = before ? ChatRoleEnum.AI : ChatRoleEnum.Human;
      if (boundary.obj !== expectedBoundaryRole) return [];

      const pairedRole = before ? ChatRoleEnum.Human : ChatRoleEnum.AI;
      const pairedId = boundary.dataId
        ? await chatItemRepo.findPairedIdByDataIdAndRole({
            ...chatScope,
            includeDeleted,
            dataId: boundary.dataId,
            obj: pairedRole,
            direction: before ? 'before' : 'after',
            anchorId: boundary._id
          })
        : null;
      if (pairedId) {
        // 用连续区间补齐，保持消息的排序和连续性。
        return chatItemRepo.listByChat({
          ...chatScope,
          includeDeleted,
          fields: selectableFields,
          sortDirection: 'asc',
          idRange: before
            ? { gte: pairedId, lt: boundary._id }
            : { gt: boundary._id, lte: pairedId }
        });
      }
      const [adjacent] = await chatItemRepo.listByChat({
        ...chatScope,
        includeDeleted,
        fields: selectableFields,
        sortDirection: before ? 'desc' : 'asc',
        idRange: before ? { lt: boundary._id } : { gt: boundary._id },
        limit: 1
      });
      return adjacent?.obj === pairedRole ? [adjacent] : [];
    };

    const [prefix, suffix] = await Promise.all([extendBoundary('prev'), extendBoundary('next')]);
    const [morePrev, moreNext] = await Promise.all([
      prefix.length > 0
        ? chatItemRepo.existsInIdDirection({
            ...chatScope,
            includeDeleted,
            direction: 'before',
            anchorId: prefix[0]._id
          })
        : result.hasMorePrev,
      suffix.length > 0
        ? chatItemRepo.existsInIdDirection({
            ...chatScope,
            includeDeleted,
            direction: 'after',
            anchorId: suffix[suffix.length - 1]._id
          })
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
  // 在拼接预览/完整 nodeResponse 前完成读边界归一化与消息结构校验，将新旧格式 interactive 投影为扁平 PersistedInteractiveCard。
  const normalizedHistories = normalizeChatItemsInteractive({
    histories,
    hasMoreNext
  });
  const loadNodeResponsesMap = async (
    targetHistories: readonly { obj?: ChatRoleEnum; dataId?: string }[]
  ): Promise<Map<string, ChatHistoryItemResType[]> | undefined> => {
    if (shouldReadNodeResponse === 'none' || targetHistories.length === 0) {
      return undefined;
    }

    const chatItemDataIds = targetHistories.flatMap((item) =>
      item.obj === ChatRoleEnum.AI && item.dataId ? [item.dataId] : []
    );
    if (chatItemDataIds.length === 0) {
      return undefined;
    }

    const chatItemResponseRepo = injectRepo(ChatItemResponseRepoToken);
    if (shouldReadNodeResponse === 'preview') {
      const previewRows = await chatItemResponseRepo.listByChatItemDataIds({
        sourceType,
        sourceId,
        chatId,
        chatItemDataIds,
        mode: 'preview'
      });
      const groupedPreview = new Map<string, NonNullable<(typeof previewRows)[number]['data']>[]>();
      previewRows.forEach((row) => {
        if (!row.data) return;
        const list = groupedPreview.get(row.chatItemDataId) ?? [];
        list.push(row.data);
        groupedPreview.set(row.chatItemDataId, list);
      });
      const responsesMap = new Map<string, ChatHistoryItemResType[]>();
      groupedPreview.forEach((rows, dataId) => {
        responsesMap.set(
          dataId,
          dedupePreviewNodeResponsesByRunEpoch(rows).map(normalizeChatItemResponsePreviewData)
        );
      });
      return responsesMap;
    }

    const rawFullRows = await chatItemResponseRepo.listByChatItemDataIds({
      sourceType,
      sourceId,
      chatId,
      chatItemDataIds,
      mode: 'full'
    });
    const groupByDataId = <T extends { chatItemDataId: string }>(rows: readonly T[]) => {
      const map = new Map<string, T[]>();
      rows.forEach((row) => {
        const list = map.get(row.chatItemDataId) ?? [];
        list.push(row);
        map.set(row.chatItemDataId, list);
      });
      return map;
    };
    const fullRows = await hydrateNodeResponseRows({
      rows: [...groupByDataId(rawFullRows).values()].flatMap(selectEffectiveNodeResponseRows),
      sourceType,
      sourceId
    });
    const grouped = groupByDataId(fullRows);

    const responsesMap = new Map<string, ChatHistoryItemResType[]>();
    grouped.forEach((itemRows, dataId) => {
      responsesMap.set(dataId, composeChatItemResponseData({ rows: itemRows }));
    });
    return responsesMap;
  };

  const hasCompleteMessageFields =
    selectableFields.includes('obj') && selectableFields.includes('value');
  if (!hasCompleteMessageFields) {
    const responsesMap = await loadNodeResponsesMap(normalizedHistories);
    if (responsesMap) {
      normalizedHistories.forEach((item) => {
        if (item.obj !== ChatRoleEnum.AI) return;
        const attached = responsesMap.get(String(item.dataId));
        item.responseData = shouldReadNodeResponse === 'full' ? (attached ?? []) : attached;
      });
    }
    return {
      histories: normalizedHistories,
      total,
      hasMorePrev,
      hasMoreNext
    };
  }

  const parsedHistories = normalizedHistories.map(parseHistoricalCompleteChatItem);
  if (shouldReadNodeResponse === 'none') {
    return {
      histories: parsedHistories,
      total,
      hasMorePrev,
      hasMoreNext
    };
  }

  const responsesMap = await loadNodeResponsesMap(parsedHistories);
  if (!responsesMap) {
    return {
      histories: parsedHistories.map((item): HistoricalChatItemWithResponsesType => {
        if (item.obj !== ChatRoleEnum.AI) return item;
        const { responseData: _rawResponseData, ...rest } = item;
        return rest;
      }),
      total,
      hasMorePrev,
      hasMoreNext
    };
  }

  return {
    histories: parsedHistories.map((item): HistoricalChatItemWithResponsesType => {
      if (item.obj !== ChatRoleEnum.AI) return item;
      const { responseData: _rawResponseData, ...rest } = item;
      const attached = responsesMap.get(String(item.dataId));
      if (shouldReadNodeResponse === 'full') {
        return { ...rest, responseData: attached ?? [] };
      }
      return attached !== undefined ? { ...rest, responseData: attached } : rest;
    }),
    total,
    hasMorePrev,
    hasMoreNext
  };
}

/**
 * Update feedback count statistics for a chat in Chat table
 * This method aggregates feedback data from chatItems and updates the Chat table
 *
 * @param sourceType - Chat source type
 * @param sourceId - Chat source ID
 * @param chatId - Chat ID
 * @param tx - Optional DbSession for transaction support
 */
export async function updateChatFeedbackCount({
  sourceType,
  sourceId,
  chatId,
  tx
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  tx?: DbSession;
}): Promise<void> {
  const chatSource = { sourceType, sourceId };
  try {
    const feedbackStats = await injectRepo(ChatItemRepoToken).aggregateFeedbackStats({
      sourceType,
      sourceId,
      chatId,
      tx
    });

    // Calculate boolean flags
    const hasGoodFeedback = feedbackStats.goodFeedbackCount > 0;
    const hasBadFeedback = feedbackStats.badFeedbackCount > 0;
    const hasUnreadGoodFeedback = feedbackStats.unreadGoodFeedbackCount > 0;
    const hasUnreadBadFeedback = feedbackStats.unreadBadFeedbackCount > 0;

    await injectRepo(ChatRepoToken).syncFeedbackFlags({
      sourceType,
      sourceId,
      chatId,
      flags: {
        hasGoodFeedback,
        hasBadFeedback,
        hasUnreadGoodFeedback,
        hasUnreadBadFeedback
      },
      tx
    });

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
