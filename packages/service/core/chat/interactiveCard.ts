import z from 'zod';
import type { ChatItemProjectedDTO } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import {
  AIChatItemSchema,
  AIChatItemValueSchema,
  ResponseTagItemSchema,
  SystemChatItemSchema,
  SystemChatItemValueItemSchema,
  ToolModuleResponseItemSchema,
  UserChatItemFileItemSchema,
  UserChatItemSchema,
  UserChatItemValueItemSchema,
  type AIChatItemValueItemType,
  type ChatItemMiniType
} from '@fastgpt/global/core/chat/type';
import { getLogger, LogCategories } from '../../common/logger';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  getInteractiveContinuationMode,
  normalizeUserInputFormItem
} from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import {
  ClientInteractiveCardSchema,
  InteractivePromptPayloadSchema,
  type ClientInteractiveCard,
  type InteractiveCardStatus
} from '@fastgpt/global/core/workflow/template/system/interactive/type';

const MAX_LEGACY_INTERACTIVE_DEPTH = 100;
const logger = getLogger(LogCategories.MODULE.CHAT.HISTORY);

const LEGACY_CHILD_WRAPPER_TYPES = new Set([
  'childrenInteractive',
  'toolChildrenInteractive',
  'loopInteractive',
  'loopRunInteractive'
]);

const normalizeUserInputLeaf = (raw: Record<string, unknown>): Record<string, unknown> => {
  if (raw.type !== 'userInput' || !isPlainRecord(raw.params)) {
    return raw;
  }
  if (!Array.isArray(raw.params.inputForm)) {
    return raw;
  }
  const normalizedInputForm = raw.params.inputForm.map((formItem) =>
    isPlainRecord(formItem) ? normalizeUserInputFormItem(formItem) : formItem
  );
  return {
    ...raw,
    params: {
      ...raw.params,
      inputForm: normalizedInputForm
    }
  };
};

const extractLegacyParentToolCallId = (wrapper: Record<string, unknown>): string | undefined => {
  const params = wrapper.params;
  if (!isPlainRecord(params)) return undefined;
  const directId = params.toolCallId;
  if (typeof directId === 'string' && directId.trim().length > 0) {
    return directId;
  }
  if (isPlainRecord(params.toolParams)) {
    const legacyId = params.toolParams.toolCallId;
    if (typeof legacyId === 'string' && legacyId.trim().length > 0) {
      return legacyId;
    }
  }
  return undefined;
};

/** 将服务端 PendingInterruptEntry 投影为扁平 ClientInteractiveCard（供 SSE / ChatItem / 调试共用）。 */
export const buildClientInteractiveCardFromInterrupt = ({
  entry,
  pendingInterruptCount,
  status = 'pending'
}: {
  entry: PendingInterruptEntry;
  pendingInterruptCount?: number;
  status?: InteractiveCardStatus;
}): ClientInteractiveCard => ({
  ...entry.prompt,
  interruptId: entry.interruptId,
  continuationMode: entry.continuationMode,
  status,
  ...(entry.sourceNodeId ? { sourceNodeId: entry.sourceNodeId } : {}),
  ...(entry.parentToolCallId ? { parentToolCallId: entry.parentToolCallId } : {}),
  ...(pendingInterruptCount !== undefined && pendingInterruptCount > 1
    ? { pendingInterruptCount }
    : {})
});

export type ToClientInteractiveCardContext = {
  chatItemDataId?: string;
  valueIndex?: number;
  /** 该交互卡片是否为当前会话/页中最后一条可见交互项（兼容早于 submitted 字段引入的存量非尾项 userInput）。 */
  isTailItem?: boolean;
  /** 当前分页之后是否还有更新的消息（非尾页翻页时历史卡片视为已结束）。 */
  hasMoreNext?: boolean;
  /** 该 AI 消息之后是否紧跟 Human 消息（用于推导存量 agentAsk / workflowBuilderPreview 完成态）。 */
  hasFollowingHuman?: boolean;
};

/**
 * 历史读边界统一只读投影：将新格式或存量旧格式（含 4 种嵌套包装）ChatItem.value[].interactive
 * 无副作用转换为扁平安全的 ClientInteractiveCard（彻底剔除所有运行态字段），损坏载荷返回 undefined。
 */
export const toClientInteractiveCard = (
  rawInteractive: unknown,
  context: ToClientInteractiveCardContext = {}
): ClientInteractiveCard | undefined => {
  if (!isPlainRecord(rawInteractive)) {
    return undefined;
  }

  // 1. 已是新格式扁平 ClientInteractiveCard：先补齐历史 userInput 表单项归一化再严格过 Schema（自动剥离未知字段）。
  if (
    typeof rawInteractive.interruptId === 'string' &&
    typeof rawInteractive.continuationMode === 'string' &&
    typeof rawInteractive.status === 'string' &&
    typeof rawInteractive.type === 'string' &&
    !LEGACY_CHILD_WRAPPER_TYPES.has(rawInteractive.type)
  ) {
    const normalized = normalizeUserInputLeaf(rawInteractive);
    const parsed = ClientInteractiveCardSchema.safeParse(normalized);
    return parsed.success ? parsed.data : undefined;
  }

  // 2. 存量旧格式：沿 params.childrenResponse 逐层展开（深度上限 100 + WeakSet 防环），
  //    并扫描每一层中间包装提取 parentToolCallId；遇到缺失 toolCallId 的畸形 toolChildrenInteractive 直接丢弃。
  const visited = new WeakSet<object>();
  let current: Record<string, unknown> = rawInteractive;
  let parentToolCallId: string | undefined;

  for (let depth = 0; depth < MAX_LEGACY_INTERACTIVE_DEPTH; depth += 1) {
    visited.add(current);

    if (current.type === 'toolChildrenInteractive') {
      const extractedToolCallId = extractLegacyParentToolCallId(current);
      if (!extractedToolCallId) {
        // 畸形工具子包装绝不降级成顶层直调 agentAsk / workflowBuilderPreview。
        return undefined;
      }
      parentToolCallId ??= extractedToolCallId;
    }

    const params = current.params;
    if (isPlainRecord(params) && 'childrenResponse' in params) {
      const next = params.childrenResponse;
      if (!isPlainRecord(next) || visited.has(next)) {
        return undefined;
      }
      current = next;
      continue;
    }

    break;
  }

  if (typeof current.type !== 'string' || LEGACY_CHILD_WRAPPER_TYPES.has(current.type)) {
    return undefined;
  }

  // 3. 归一化存量 userInput 表单项（补齐缺失 valueType、清理空数值限制，保留 0），再校验叶子展示载荷。
  const normalizedLeaf = normalizeUserInputLeaf(current);
  const parsedLeaf = InteractivePromptPayloadSchema.safeParse(normalizedLeaf);
  if (!parsedLeaf.success) {
    return undefined;
  }

  const prompt = parsedLeaf.data;
  const continuationMode = getInteractiveContinuationMode(prompt.type);

  const sourceNodeId =
    Array.isArray(current.entryNodeIds) &&
    typeof current.entryNodeIds[0] === 'string' &&
    current.entryNodeIds[0].length > 0
      ? current.entryNodeIds[0]
      : undefined;

  const interruptId = (() => {
    if (typeof current.interactiveId === 'string' && current.interactiveId.trim().length > 0) {
      return current.interactiveId;
    }
    if (prompt.type === 'agentAsk' || prompt.type === 'workflowBuilderPreview') {
      return prompt.params.toolCallId;
    }
    return `legacy:${context.chatItemDataId ?? 'unknown'}:${context.valueIndex ?? 0}`;
  })();

  // 4. 推导存量历史状态：已完成交互映射为 'submitted'，存量未提交交互统一映射为 'expired' 解锁输入。
  const status: InteractiveCardStatus = (() => {
    switch (prompt.type) {
      case 'userSelect':
        return prompt.params.userSelectedVal ? 'submitted' : 'expired';
      case 'userInput':
        return prompt.params.submitted || context.isTailItem === false || context.hasMoreNext
          ? 'submitted'
          : 'expired';
      case 'paymentPause':
        return prompt.params.continue ? 'submitted' : 'expired';
      case 'agentAsk':
      case 'workflowBuilderPreview':
        return context.hasFollowingHuman || context.hasMoreNext ? 'submitted' : 'expired';
    }
  })();

  return {
    ...prompt,
    interruptId,
    continuationMode,
    status,
    ...(sourceNodeId ? { sourceNodeId } : {}),
    ...(parentToolCallId ? { parentToolCallId } : {})
  };
};

export type RawAIChatItemValueForNormalization = Omit<AIChatItemValueItemType, 'interactive'> & {
  interactive?: unknown;
};

export type RawChatItemForInteractiveNormalization =
  | Exclude<ChatItemMiniType, { obj: ChatRoleEnum.AI }>
  | (Omit<Extract<ChatItemMiniType, { obj: ChatRoleEnum.AI }>, 'value'> & {
      value: RawAIChatItemValueForNormalization[];
    });

/** 投影用户反馈字段的完整消息契约（保留合法持久化的 `null` 反馈三态）。 */
export type PersistedChatItemMini =
  | Exclude<ChatItemMiniType, { obj: ChatRoleEnum.AI }>
  | (Omit<
      Extract<ChatItemMiniType, { obj: ChatRoleEnum.AI }>,
      'userGoodFeedback' | 'userBadFeedback'
    > & {
      userGoodFeedback?: string | null;
      userBadFeedback?: string | null;
    });

type CompleteProjectedExtraFields = Omit<
  ChatItemProjectedDTO,
  | '_id'
  | 'obj'
  | 'value'
  | 'responseData'
  | 'userGoodFeedback'
  | 'userBadFeedback'
  | 'adminFeedback'
> & {
  _id?: string;
};

export type CompleteProjectedChatItem = ChatItemMiniType & CompleteProjectedExtraFields;
export type PersistedCompleteChatItem = PersistedChatItemMini & CompleteProjectedExtraFields;

type NormalizableChatItem =
  | ChatItemMiniType
  | PersistedChatItemMini
  | RawChatItemForInteractiveNormalization
  | ChatItemProjectedDTO;

type NormalizedChatItem =
  | ChatItemMiniType
  | PersistedChatItemMini
  | ChatItemProjectedDTO
  | (Omit<ChatItemMiniType, 'value'> & { value: Record<string, unknown>[] });

// 与 packages/global/core/chat/adapt.ts normalizeChatToolContext 及 ChatFileStoreValue 保持 1:1 历史兼容：
// 数据库存量 Human 附件可能仅含 { key, name, type }（待 addPreviewUrlToChatItems 回填 url），
// 存量 AI tool/tools 可能缺省工具展示字段且 responseData 可为 null。
const PersistedUserChatItemFileSchema = UserChatItemFileItemSchema.extend({
  url: z.string().nullish()
});

const HistoricalUserChatItemValueItemSchema = UserChatItemValueItemSchema.extend({
  text: UserChatItemValueItemSchema.shape.text.nullish(),
  file: PersistedUserChatItemFileSchema.nullish()
}).loose();

const HistoricalSystemChatItemValueItemSchema = SystemChatItemValueItemSchema.loose();

const LegacyCompatibleToolModuleResponseItemSchema = ToolModuleResponseItemSchema.partial();

const HistoricalAIChatItemValueItemSchema = AIChatItemValueSchema.extend({
  tool: LegacyCompatibleToolModuleResponseItemSchema.nullish(),
  tools: z.array(LegacyCompatibleToolModuleResponseItemSchema).nullish()
}).loose();

const HistoricalUserChatItemSchema = UserChatItemSchema.extend({
  _id: z.string().optional(),
  dataId: z.string().optional(),
  value: z.array(HistoricalUserChatItemValueItemSchema),
  ...ResponseTagItemSchema.shape
}).loose();

const HistoricalSystemChatItemSchema = SystemChatItemSchema.extend({
  _id: z.string().optional(),
  dataId: z.string().optional(),
  value: z.array(HistoricalSystemChatItemValueItemSchema),
  ...ResponseTagItemSchema.shape
}).loose();

const createHistoricalChatItemSchema = ({
  allowNullFeedback = false
}: {
  allowNullFeedback?: boolean;
} = {}) => {
  const baseAiSchema = AIChatItemSchema.extend({
    _id: z.string().optional(),
    dataId: z.string().optional(),
    value: z.array(HistoricalAIChatItemValueItemSchema),
    // getChatItems 需兼容分表前遗留无 nodeId 的旧 responseData、显式 null 与 preview 轻量响应行。
    responseData: z.array(z.unknown()).nullish(),
    ...ResponseTagItemSchema.shape
  });

  const aiSchema = (
    allowNullFeedback
      ? baseAiSchema.extend({
          userGoodFeedback: z.string().nullish(),
          userBadFeedback: z.string().nullish()
        })
      : baseAiSchema
  ).loose();

  return z.discriminatedUnion('obj', [
    HistoricalUserChatItemSchema,
    HistoricalSystemChatItemSchema,
    aiSchema
  ]);
};

const HistoricalCompleteChatItemSchema = createHistoricalChatItemSchema();

const HistoricalPersistedChatItemSchema = createHistoricalChatItemSchema({
  allowNullFeedback: true
});

const normalizeLegacyValueEntry = (
  value: unknown,
  options?: { stripInteractive?: boolean }
): Record<string, unknown> => {
  if (value === null || value === undefined) {
    return {};
  }
  // 与旧 `{ interactive: _omit, ...rest } = value` 展开语义 1:1 等价，避免原始字符串或 null 透传导致下游 `'file' in value` 崩溃。
  const record: Record<string, unknown> = Object.assign({}, value);
  if (options?.stripInteractive) {
    delete record.interactive;
  }
  return record;
};

const isCompleteChatItemShell = (
  item: NormalizableChatItem | NormalizedChatItem,
  requireId: boolean
): item is NormalizedChatItem & {
  obj: ChatRoleEnum;
  value: Record<string, unknown>[];
} => {
  if (requireId && (!('_id' in item) || typeof item._id !== 'string')) {
    return false;
  }
  if (
    item.obj !== ChatRoleEnum.Human &&
    item.obj !== ChatRoleEnum.System &&
    item.obj !== ChatRoleEnum.AI
  ) {
    return false;
  }
  if (!Array.isArray(item.value) || !item.value.every(isPlainRecord)) {
    return false;
  }
  if (item.obj === ChatRoleEnum.AI) {
    return item.value.every(
      (entry) =>
        isPlainRecord(entry) &&
        (entry.interactive === undefined ||
          ClientInteractiveCardSchema.safeParse(entry.interactive).success)
    );
  }
  return true;
};

const getHistoricalEntrySchemaByRole = (obj: ChatRoleEnum) => {
  if (obj === ChatRoleEnum.Human) return HistoricalUserChatItemValueItemSchema;
  if (obj === ChatRoleEnum.System) return HistoricalSystemChatItemValueItemSchema;
  return HistoricalAIChatItemValueItemSchema;
};

const sanitizeHistoricalValueEntries = (
  entries: readonly Record<string, unknown>[],
  entrySchema: z.ZodType<Record<string, unknown>>,
  context: { chatItemId?: unknown; obj: ChatRoleEnum }
): Record<string, unknown>[] =>
  entries.map((entry, entryIndex) => {
    const parsed = entrySchema.safeParse(entry);
    if (parsed.success) {
      return entry;
    }

    // 与 normalizePersistedAgentData 保持同一降级不变量：剥离损坏子字段，保留合法内容，不阻断整页历史读取。
    const sanitized: Record<string, unknown> = { ...entry };
    const strippedKeys: string[] = [];
    for (const issue of parsed.error.issues) {
      const topKey = issue.path[0];
      if (typeof topKey === 'string' && Object.prototype.hasOwnProperty.call(sanitized, topKey)) {
        delete sanitized[topKey];
        strippedKeys.push(topKey);
      }
    }
    logger.warn('Stripped malformed persisted chat item value fields', {
      chatItemId: context.chatItemId,
      obj: context.obj,
      entryIndex,
      strippedKeys,
      issues: parsed.error.issues
    });

    if (entrySchema.safeParse(sanitized).success) {
      return sanitized;
    }
    return {};
  });

const normalizeHistoricalProjectedItemForConsumer = (
  item: NormalizableChatItem | NormalizedChatItem,
  options: { requireId: boolean; allowNullFeedback: boolean }
): CompleteProjectedChatItem | PersistedCompleteChatItem => {
  if (!isCompleteChatItemShell(item, options.requireId)) {
    const itemId = '_id' in item && item._id !== undefined ? String(item._id) : item.dataId;
    throw new Error(
      `Projected chat item ${String(itemId ?? 'unknown')} is missing required normalized fields (obj, value)`
    );
  }

  const itemSchema = options.allowNullFeedback
    ? HistoricalPersistedChatItemSchema
    : HistoricalCompleteChatItemSchema;
  const parsed = itemSchema.safeParse(item);
  if (parsed.success) {
    return item as CompleteProjectedChatItem | PersistedCompleteChatItem;
  }

  const chatItemId = '_id' in item && item._id !== undefined ? item._id : item.dataId;
  const entrySchema = getHistoricalEntrySchemaByRole(item.obj);
  const nextItem: Record<string, unknown> = {
    ...item,
    value: sanitizeHistoricalValueEntries(item.value, entrySchema, {
      chatItemId,
      obj: item.obj
    })
  };

  const reParsed = itemSchema.safeParse(nextItem);
  if (reParsed.success) {
    return nextItem as CompleteProjectedChatItem | PersistedCompleteChatItem;
  }

  const strippedTopKeys: string[] = [];
  for (const issue of reParsed.error.issues) {
    const topKey = issue.path[0];
    if (
      typeof topKey === 'string' &&
      topKey !== 'obj' &&
      topKey !== 'value' &&
      topKey !== '_id' &&
      Object.prototype.hasOwnProperty.call(nextItem, topKey)
    ) {
      delete nextItem[topKey];
      strippedTopKeys.push(topKey);
    }
  }
  logger.warn('Stripped malformed persisted chat item metadata fields', {
    chatItemId,
    obj: item.obj,
    strippedTopKeys,
    issues: reParsed.error.issues
  });

  itemSchema.parse(nextItem);
  return nextItem as CompleteProjectedChatItem | PersistedCompleteChatItem;
};

/**
 * 专供 `getChatItems` 历史读出口使用：校验并原样保持合法历史文档键序（兼容 `Human.file` 缺省 `url`、`responseData: null`、
 * 旧版 `tool`/`tools` 与合法 `null` 反馈），遇到坏子字段时按降级原则剥离而不阻断整页历史读取。
 */
export function parseHistoricalCompleteChatItem(
  item: ChatItemProjectedDTO,
  options: { allowNullFeedback: true }
): PersistedCompleteChatItem;
export function parseHistoricalCompleteChatItem(
  item: ChatItemProjectedDTO,
  options?: { allowNullFeedback?: false }
): CompleteProjectedChatItem;
export function parseHistoricalCompleteChatItem(
  item: ChatItemProjectedDTO,
  options?: { allowNullFeedback?: boolean }
): CompleteProjectedChatItem | PersistedCompleteChatItem {
  return normalizeHistoricalProjectedItemForConsumer(item, {
    requireId: true,
    allowNullFeedback: Boolean(options?.allowNullFeedback)
  });
}

const normalizeAiInteractiveEntry = <TValue extends Record<string, unknown>>(
  value: TValue,
  valueIndex: number,
  context: {
    chatItemDataId?: string;
    isTailItem: boolean;
    hasMoreNext: boolean;
    hasFollowingHuman: boolean;
  }
): Omit<TValue, 'interactive'> & { interactive?: ClientInteractiveCard } => {
  if (value.interactive === undefined) {
    const { interactive: _omit, ...rest } = value;
    return rest;
  }

  const card = toClientInteractiveCard(value.interactive, {
    chatItemDataId: context.chatItemDataId,
    valueIndex,
    isTailItem: context.isTailItem,
    hasMoreNext: context.hasMoreNext,
    hasFollowingHuman: context.hasFollowingHuman
  });

  if (!card) {
    const { interactive: _dropped, ...rest } = value;
    return rest;
  }

  return {
    ...value,
    interactive: card
  };
};

const normalizeChatItemsList = ({
  histories,
  hasMoreNext = false
}: {
  histories: readonly NormalizableChatItem[];
  hasMoreNext?: boolean;
}): NormalizedChatItem[] =>
  histories.map((item, itemIndex): NormalizedChatItem => {
    if (!Array.isArray(item.value)) {
      return item;
    }

    if (item.obj !== ChatRoleEnum.AI) {
      if (item.value.every(isPlainRecord)) {
        return item;
      }
      return {
        ...item,
        value: item.value.map((v) => (isPlainRecord(v) ? v : normalizeLegacyValueEntry(v)))
      };
    }

    const isLastMessageInPage = itemIndex === histories.length - 1;
    const hasFollowingHuman =
      !isLastMessageInPage && histories[itemIndex + 1]?.obj === ChatRoleEnum.Human;

    const lastVisibleInteractiveValueIndex = (() => {
      if (!isLastMessageInPage) return -1;
      for (let i = item.value.length - 1; i >= 0; i -= 1) {
        const candidate = item.value[i];
        if (
          isPlainRecord(candidate) &&
          !candidate.displayOnly &&
          candidate.interactive !== undefined
        ) {
          return i;
        }
      }
      return -1;
    })();

    const nextValues = item.value.map((value, valueIndex) =>
      isPlainRecord(value)
        ? normalizeAiInteractiveEntry(value, valueIndex, {
            chatItemDataId: item.dataId,
            isTailItem: isLastMessageInPage && valueIndex === lastVisibleInteractiveValueIndex,
            hasMoreNext,
            hasFollowingHuman
          })
        : normalizeLegacyValueEntry(value, { stripInteractive: true })
    );

    return {
      ...item,
      value: nextValues
    };
  });

/**
 * 对一页聊天历史批量执行只读交互卡片投影（不原地修改输入对象，原样保留全部投影键），
 * 适用于 getChatItems 以及绕过 getChatItems 直查 ChatItem 仓储的历史读取路径。
 */
export function normalizeChatItemsInteractive(params: {
  histories: readonly (ChatItemMiniType | RawChatItemForInteractiveNormalization)[];
  hasMoreNext?: boolean;
}): ChatItemMiniType[];
export function normalizeChatItemsInteractive(params: {
  histories: readonly PersistedChatItemMini[];
  hasMoreNext?: boolean;
}): PersistedChatItemMini[];
export function normalizeChatItemsInteractive(params: {
  histories: readonly ChatItemProjectedDTO[];
  hasMoreNext?: boolean;
}): ChatItemProjectedDTO[];
export function normalizeChatItemsInteractive(params: {
  histories: readonly NormalizableChatItem[];
  hasMoreNext?: boolean;
}): NormalizedChatItem[] {
  return normalizeChatItemsList(params);
}

/**
 * 对已包含完整消息字段的投影历史统一执行只读归一化，并在历史读边界兼容/非阻断降级收窄为 `ChatItemMiniType` 兼容数组，
 * 供直查 ChatItem 仓储的完整消息消费链路复用。
 */
export function normalizeCompleteProjectedChatItems(params: {
  histories: readonly ChatItemProjectedDTO[];
  hasMoreNext?: boolean;
}): CompleteProjectedChatItem[];
export function normalizeCompleteProjectedChatItems(params: {
  histories: readonly NormalizableChatItem[];
  hasMoreNext?: boolean;
}): ChatItemMiniType[];
export function normalizeCompleteProjectedChatItems({
  histories,
  hasMoreNext = false
}: {
  histories: readonly NormalizableChatItem[];
  hasMoreNext?: boolean;
}): (CompleteProjectedChatItem | ChatItemMiniType)[] {
  return normalizeChatItemsList({ histories, hasMoreNext }).map(
    (item) =>
      normalizeHistoricalProjectedItemForConsumer(item, {
        requireId: '_id' in item && item._id !== undefined,
        allowNullFeedback: false
      }) as CompleteProjectedChatItem
  );
}

export type ActiveCheckpointSummary = {
  pendingInterrupts: readonly Pick<PendingInterruptEntry, 'interruptId'>[];
};

/**
 * 读侧 `status === 'pending'` 权威对账（消除 7d TTL 过期锁死 UI 与模型历史误消费问题）：
 * - 页内无 pending 卡片时直接零查询返回；
 * - 真实回答与显式取消已持久化为 'submitted' / 'cancelled'，旧格式存量卡已在 toClientInteractiveCard 完成推导；
 * - 因此剩余 status === 'pending' 的卡片仅在与尾页活跃断点队首 interruptId 匹配时维持 'pending'，其余一律投影为 'expired'。
 */
export const reconcilePendingInteractiveCards = async <T extends PersistedChatItemMini>({
  histories,
  hasMoreNext,
  activeCheckpoint,
  loadActiveInterruptId
}: {
  histories: readonly T[];
  hasMoreNext: boolean;
  activeCheckpoint?: ActiveCheckpointSummary | null;
  loadActiveInterruptId?: () => Promise<string | null>;
}): Promise<T[]> => {
  const hasPendingCard = histories.some(
    (item) =>
      item.obj === ChatRoleEnum.AI &&
      item.value.some((value) => value.interactive?.status === 'pending')
  );

  if (!hasPendingCard) {
    return [...histories];
  }

  let activeHeadInterruptId: string | undefined;
  if (!hasMoreNext) {
    activeHeadInterruptId =
      activeCheckpoint !== undefined
        ? activeCheckpoint?.pendingInterrupts[0]?.interruptId
        : loadActiveInterruptId
          ? ((await loadActiveInterruptId()) ?? undefined)
          : undefined;
  }

  return histories.map((item) => {
    if (item.obj !== ChatRoleEnum.AI) {
      return item;
    }

    const itemHasPending = item.value.some((value) => value.interactive?.status === 'pending');
    if (!itemHasPending) {
      return item;
    }

    const nextValues = item.value.map((value) => {
      const card = value.interactive;
      if (!card || card.status !== 'pending') {
        return value;
      }

      if (!hasMoreNext && activeHeadInterruptId && card.interruptId === activeHeadInterruptId) {
        return value;
      }

      const { pendingInterruptCount: _omit, ...restCard } = card;
      return {
        ...value,
        interactive: {
          ...restCard,
          status: 'expired' as const
        }
      };
    });

    return {
      ...item,
      value: nextValues
    };
  });
};
