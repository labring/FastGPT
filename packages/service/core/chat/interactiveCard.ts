import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { AIChatItemValueItemType, ChatItemMiniType } from '@fastgpt/global/core/chat/type';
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

const LEGACY_CHILD_WRAPPER_TYPES = new Set([
  'childrenInteractive',
  'toolChildrenInteractive',
  'loopInteractive',
  'loopRunInteractive'
]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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

/**
 * 对一页聊天历史批量执行只读交互卡片投影（不原地修改输入对象），
 * 适用于 getChatItems 以及绕过 getChatItems 直查 MongoChatItem.find 的历史读取路径。
 */
export const normalizeChatItemsInteractive = <
  T extends ChatItemMiniType | RawChatItemForInteractiveNormalization
>({
  histories,
  hasMoreNext = false
}: {
  histories: readonly T[];
  hasMoreNext?: boolean;
}): ChatItemMiniType[] => {
  return histories.map((item, itemIndex): ChatItemMiniType => {
    if (item.obj !== ChatRoleEnum.AI || !Array.isArray(item.value)) {
      return item as ChatItemMiniType;
    }

    const isLastMessageInPage = itemIndex === histories.length - 1;
    const hasFollowingHuman =
      !isLastMessageInPage && histories[itemIndex + 1]?.obj === ChatRoleEnum.Human;

    let lastVisibleInteractiveValueIndex = -1;
    if (isLastMessageInPage) {
      for (let i = item.value.length - 1; i >= 0; i -= 1) {
        const candidate = item.value[i];
        if (!candidate.displayOnly && candidate.interactive !== undefined) {
          lastVisibleInteractiveValueIndex = i;
          break;
        }
      }
    }

    const nextValues: AIChatItemValueItemType[] = item.value.map((value, valueIndex) => {
      if (value.interactive === undefined) {
        const { interactive: _omit, ...rest } = value;
        return rest;
      }

      const card = toClientInteractiveCard(value.interactive, {
        chatItemDataId: item.dataId,
        valueIndex,
        isTailItem: isLastMessageInPage && valueIndex === lastVisibleInteractiveValueIndex,
        hasMoreNext,
        hasFollowingHuman
      });

      if (!card) {
        const { interactive: _dropped, ...rest } = value;
        return rest;
      }

      return {
        ...value,
        interactive: card
      };
    });

    return {
      ...item,
      value: nextValues
    };
  });
};

export type ActiveCheckpointSummary = {
  pendingInterrupts: readonly Pick<PendingInterruptEntry, 'interruptId'>[];
};

/**
 * 读侧 `status === 'pending'` 权威对账（消除 query 模式不回写 AI_1 与 7d TTL 过期锁死 UI 问题）：
 * - 页内无 pending 卡片时直接零查询返回；
 * - hasMoreNext === true（非尾页翻页）：无需查库，query 投影为 'submitted'，submit 投影为 'expired'；
 * - hasMoreNext === false（尾页）：至多执行 1 次 O(1) active checkpoint 点查，仅与队首 interruptId 匹配者维持 'pending'，
 *   其余 query 且后接 Human 投影为 'submitted'，其余统一投影为 'expired'。
 */
export const reconcilePendingInteractiveCards = async <T extends ChatItemMiniType>({
  histories,
  hasMoreNext,
  activeCheckpoint,
  loadActiveCheckpoint
}: {
  histories: readonly T[];
  hasMoreNext: boolean;
  activeCheckpoint?: ActiveCheckpointSummary | null;
  loadActiveCheckpoint?: () => Promise<ActiveCheckpointSummary | null>;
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
    const resolvedActive =
      activeCheckpoint !== undefined
        ? activeCheckpoint
        : loadActiveCheckpoint
          ? await loadActiveCheckpoint()
          : null;
    activeHeadInterruptId = resolvedActive?.pendingInterrupts[0]?.interruptId;
  }

  return histories.map((item, itemIndex) => {
    if (item.obj !== ChatRoleEnum.AI) {
      return item;
    }

    const itemHasPending = item.value.some((value) => value.interactive?.status === 'pending');
    if (!itemHasPending) {
      return item;
    }

    const hasFollowingHuman =
      itemIndex < histories.length - 1 && histories[itemIndex + 1]?.obj === ChatRoleEnum.Human;

    const nextValues = item.value.map((value) => {
      const card = value.interactive;
      if (!card || card.status !== 'pending') {
        return value;
      }

      if (hasMoreNext) {
        const nextStatus: InteractiveCardStatus =
          card.continuationMode === 'query' ? 'submitted' : 'expired';
        return {
          ...value,
          interactive: {
            ...card,
            status: nextStatus
          }
        };
      }

      if (activeHeadInterruptId && card.interruptId === activeHeadInterruptId) {
        return value;
      }

      const nextStatus: InteractiveCardStatus =
        card.continuationMode === 'query' && hasFollowingHuman ? 'submitted' : 'expired';
      return {
        ...value,
        interactive: {
          ...card,
          status: nextStatus
        }
      };
    });

    return {
      ...item,
      value: nextValues
    };
  });
};
