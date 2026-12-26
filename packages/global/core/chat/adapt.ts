import type {
  AIChatItemValueItemType,
  ChatItemMiniType,
  ChatItemValueItemType,
  HistoricalChatItemType,
  RuntimeUserPromptType,
  SubAgentToolRefType,
  SystemChatItemValueItemType,
  ToolModuleResponseItemType,
  UserChatItemFileItemType,
  UserChatItemType,
  UserChatItemValueItemType
} from './type';
import { ChatFileTypeEnum, ChatRoleEnum } from '../../core/chat/constants';
import { normalizeChatFileType } from './file/utils';
import type {
  ChatCompletionContentPart,
  ChatCompletionContentPartText,
  ChatCompletionFunctionMessageParam,
  ChatCompletionMessageFunctionCall,
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionToolMessageParam
} from '../ai/llm/type';
import { ChatCompletionRequestMessageRoleEnum } from '../../core/ai/constants';
import { normalizeToolResponseContent } from '../ai/llm/utils';
import { getUserChatSelect, formatUserChatSelect, userChatSelect2RuntimeText } from './input/utils';
import {
  getWorkflowBuilderPreview,
  getWorkflowBuilderPreviewDecision,
  getWorkflowBuilderPreviewToolResponse
} from '../workflow/builder/utils';
import { WORKFLOW_BUILDER_PREVIEW_TOOL_NAME } from '../workflow/builder/constants';
import {
  ChatCompletionToolMessageContentPartSchema,
  ChatCompletionUserMessageParamReadSchema
} from '../ai/llm/type';
import { AgentAskInteractiveSchema } from '../ai/agent/type';
import type {
  InteractiveCardStatus,
  PersistedInteractiveCard
} from '../workflow/template/system/interactive/type';
import { getInteractiveContinuationMode } from '../workflow/template/system/interactive/constants';
import {
  formatAgentAskAnswers,
  parseAgentAskAnswers,
  parseAgentAskArguments
} from '../ai/agent/utils';

/**
 * 将子 Agent 工具的纯净输出文本包装为带 `agent_id` 元数据的模型协议消息。
 * 实时轮（在 `compressToolResponse` 之后）与跨轮历史重放共用同一实现，保证 `tool.response` 纯净且模型视角一致。
 */
export const wrapSubAgentToolMessage = (
  content: string,
  subAgentRef: Pick<SubAgentToolRefType, 'subSessionId' | 'status' | 'runSeq'>
): string => {
  const header = `<subagent_result agent_id="${subAgentRef.subSessionId}" status="${subAgentRef.status}" run_seq="${subAgentRef.runSeq}">`;
  return content ? `${header}\n${content}\n</subagent_result>` : `${header}\n</subagent_result>`;
};

export const GPT2Chat = {
  [ChatCompletionRequestMessageRoleEnum.System]: ChatRoleEnum.System,
  [ChatCompletionRequestMessageRoleEnum.Developer]: ChatRoleEnum.System,
  [ChatCompletionRequestMessageRoleEnum.User]: ChatRoleEnum.Human,
  [ChatCompletionRequestMessageRoleEnum.Assistant]: ChatRoleEnum.AI,
  [ChatCompletionRequestMessageRoleEnum.Function]: ChatRoleEnum.AI,
  [ChatCompletionRequestMessageRoleEnum.Tool]: ChatRoleEnum.AI
};

/**
 * 将 OpenAI/GPT message role 映射为 FastGPT 内部聊天角色。
 * function/tool message 本质上属于 AI 轮次的工具上下文，因此统一归到 AI。
 */
export function adaptRole_Message2Chat(role: `${ChatCompletionRequestMessageRoleEnum}`) {
  return GPT2Chat[role];
}

/**
 * 压缩用户 content part：单纯文本保持旧版 string 结构，多模态或多段内容保留数组。
 * 这样既兼容历史文本模型上下文，又不会丢失图片/文件等结构化输入。
 */
export const simpleUserContentPart = (content: ChatCompletionContentPart[]) => {
  if (content.length === 1 && content[0].type === 'text') {
    return content[0].text;
  }
  return content;
};

// 获取最后一个压缩检查点的位置。检查点会替代它之前的普通上下文。
const getLatestCheckpointPosition = (messages: readonly HistoricalChatItemType[]) => {
  for (let index = messages.length - 1; index >= 0; index--) {
    const item = messages[index];
    if (item.obj !== ChatRoleEnum.AI) continue;

    for (let valueIndex = item.value.length - 1; valueIndex >= 0; valueIndex--) {
      if (!item.value[valueIndex].displayOnly && item.value[valueIndex].contextCheckpoint) {
        return {
          historyIndex: index,
          valueIndex
        };
      }
    }
  }

  return;
};

/**
 * 根据最后一个 contextCheckpoint 重建待请求的历史。
 * checkpoint 前只保留 System 历史，避免压缩后的上下文又叠加旧对话导致重复计入。
 */
const getCheckpointAwareMessages = (messages: readonly HistoricalChatItemType[]) => {
  const checkpointPosition = getLatestCheckpointPosition(messages);
  if (!checkpointPosition) return messages;

  // Checkpoint resets chat history, but leading system histories still describe the runtime.
  const systemMessages = messages
    .slice(0, checkpointPosition.historyIndex)
    .filter((item) => item.obj === ChatRoleEnum.System);

  const checkpointAndRecentMessages = messages
    .slice(checkpointPosition.historyIndex)
    .map((item, index) => {
      if (index !== 0 || item.obj !== ChatRoleEnum.AI) return item;

      return {
        ...item,
        value: item.value.slice(checkpointPosition.valueIndex)
      };
    });

  return [...systemMessages, ...checkpointAndRecentMessages];
};

/**
 * 规整 assistant 拆分字段消息。
 *
 * FastGPT 历史为了 UI 展示会把 reasoning、text、tools 拆成多个 value；转成 GPT message
 * 时需要合并为 provider 能接受的 assistant message：
 * - 只合并相邻 assistant message，不跨 user/tool/system/function 等 role 处理。
 * - reasoning_content 和 content 直接字符串拼接；这些拆分通常来自历史兼容，不能额外插入换行。
 * - tool_calls 合并为同一个数组；function_call 理论上一轮只有一个，异常重复时以后者覆盖前者。
 * - dataId/hideInUI 不同表示来自不同轮次或不同可见性上下文，不能跨边界合并。
 */
export const mergeAssistantFieldMessages = (
  messages: ChatCompletionMessageParam[],
  responseIds?: WeakMap<ChatCompletionMessageParam, string>
) => {
  type AssistantMessage = Extract<ChatCompletionMessageParam, { role: 'assistant' }>;

  const hasSameAssistantContext = (
    message: ChatCompletionMessageParam | undefined,
    assistantMessage: ChatCompletionMessageParam
  ) =>
    (message?.hideInUI ?? false) === (assistantMessage.hideInUI ?? false) &&
    message?.dataId === assistantMessage.dataId &&
    (!message || responseIds?.get(message) === responseIds?.get(assistantMessage));

  const appendText = (current: unknown, next: unknown) => {
    if (typeof next !== 'string') return current;
    return typeof current === 'string' ? `${current}${next}` : next;
  };

  const mergeAssistantMessage = (current: AssistantMessage, next: AssistantMessage) => {
    current.reasoning_content = appendText(current.reasoning_content, next.reasoning_content) as
      | string
      | undefined;
    current.content = appendText(current.content, next.content) as AssistantMessage['content'];

    if (Array.isArray(next.tool_calls) && next.tool_calls.length) {
      current.tool_calls = [...(current.tool_calls || []), ...next.tool_calls];
    }

    if (next.function_call) {
      current.function_call = next.function_call;
    }
  };

  const mergedMessages: ChatCompletionMessageParam[] = [];

  for (let index = 0; index < messages.length; index++) {
    const currentMessage = messages[index];
    if (currentMessage.role !== ChatCompletionRequestMessageRoleEnum.Assistant) {
      mergedMessages.push(currentMessage);
      continue;
    }

    const assistantMessage: AssistantMessage = {
      ...currentMessage,
      ...(Array.isArray(currentMessage.tool_calls)
        ? { tool_calls: [...currentMessage.tool_calls] }
        : {})
    };
    const responseId = responseIds?.get(currentMessage);
    if (responseId) responseIds?.set(assistantMessage, responseId);
    let cursor = index + 1;

    while (
      messages[cursor]?.role === ChatCompletionRequestMessageRoleEnum.Assistant &&
      hasSameAssistantContext(messages[cursor], assistantMessage)
    ) {
      mergeAssistantMessage(
        assistantMessage,
        messages[cursor] as Extract<ChatCompletionMessageParam, { role: 'assistant' }>
      );
      cursor++;
    }

    mergedMessages.push(assistantMessage);
    index = cursor - 1;
  }

  return mergedMessages;
};

/**
 * 按当前节点的工具名称过滤继承历史，保留同一调用组内的调用与结果。
 * 相邻 assistant 可能是同一组的拆分片段，结果段结束后重新配对。
 */
export const filterToolMessages = (
  messages: ChatCompletionMessageParam[],
  toolFilter: (toolName: string) => boolean
): ChatCompletionMessageParam[] => {
  type AssistantMessage = Extract<ChatCompletionMessageParam, { role: 'assistant' }>;

  const hasAssistantContent = (content: AssistantMessage['content']) =>
    typeof content === 'string'
      ? content.trim().length > 0
      : (content?.some(
          (part) => (part.type === 'text' ? part.text : part.refusal).trim().length > 0
        ) ?? false);
  const hasAssistantPayload = (message: AssistantMessage) =>
    hasAssistantContent(message.content) ||
    Boolean(message.tool_calls?.length) ||
    Boolean(message.function_call) ||
    Boolean(message.interactive) ||
    Boolean(message.audio) ||
    Boolean(message.refusal);

  const keepByCallId = new Map<string, boolean>();
  let pendingFunctionName: string | undefined;
  const resetCallGroup = () => {
    keepByCallId.clear();
    pendingFunctionName = undefined;
  };

  // 同组复用 ID 时结果无法唯一归属，整组中的该 ID 调用与结果一起剔除。
  const startCallGroup = (index: number) => {
    resetCallGroup();
    for (let cursor = index; cursor < messages.length; cursor++) {
      const message = messages[cursor];
      if (message.role !== ChatCompletionRequestMessageRoleEnum.Assistant) break;
      for (const call of message.tool_calls ?? []) {
        keepByCallId.set(call.id, !keepByCallId.has(call.id) && toolFilter(call.function.name));
      }
    }
  };

  const filtered: ChatCompletionMessageParam[] = [];

  for (const [index, message] of messages.entries()) {
    if (message.role === ChatCompletionRequestMessageRoleEnum.Assistant) {
      if (messages[index - 1]?.role !== ChatCompletionRequestMessageRoleEnum.Assistant) {
        startCallGroup(index);
      }

      let nextMessage = message;
      if (message.tool_calls?.length) {
        const keptToolCalls = message.tool_calls.filter(({ id }) => keepByCallId.get(id));

        if (keptToolCalls.length !== message.tool_calls.length) {
          const { tool_calls: _droppedToolCalls, ...rest } = message;
          nextMessage = keptToolCalls.length ? { ...rest, tool_calls: keptToolCalls } : rest;
        }
      }

      if (message.function_call) {
        if (toolFilter(message.function_call.name)) {
          pendingFunctionName = message.function_call.name;
        } else {
          const { function_call: _droppedFunctionCall, ...rest } = nextMessage;
          nextMessage = rest;
        }
      }

      if (nextMessage === message || hasAssistantPayload(nextMessage)) {
        filtered.push(nextMessage);
      }
      continue;
    }

    if (message.role === ChatCompletionRequestMessageRoleEnum.Tool) {
      if (keepByCallId.get(message.tool_call_id)) {
        keepByCallId.delete(message.tool_call_id);
        filtered.push(message);
      }
      continue;
    }

    if (message.role === ChatCompletionRequestMessageRoleEnum.Function) {
      if (pendingFunctionName === message.name) {
        filtered.push(message);
        pendingFunctionName = undefined;
      }
      continue;
    }

    resetCallGroup();
    filtered.push(message);
  }

  return filtered;
};

const isPureTextAiValue = (item: AIChatItemValueItemType) =>
  !!item.text &&
  !item.modelResponseId &&
  !item.inputContext &&
  !item.userMessage &&
  !item.displayOnly &&
  !item.toolResponses &&
  !item.id &&
  !item.askId &&
  !item.reasoning &&
  !item.tools &&
  !item.toolCallIds &&
  !item.skills &&
  !item.interactive &&
  item.plan === undefined &&
  !item.agentPlanUpdate &&
  !item.agentAsk &&
  !item.contextCheckpoint &&
  !item.contextCheckpointTail &&
  !item.contextPrunedToolCalls &&
  !item.workflowBuilderVersion &&
  !item.chatAgentBuilderVersion &&
  !item.tool &&
  !item.hideReason &&
  !item.hideInUI;

/**
 * 规整 AI chat value。
 *
 * 运行期可能把普通回答拆成很多连续 text value，甚至连续追加空 text 占位。这里在适配层
 * 归一化这些纯文本片段：非空纯文本连续时合并，纯空 text 占位直接丢弃；如果最终没有
 * 任何可保存 value，再补一个空 text。带 reasoning、interactive、tool、plan 等语义字段
 * 的 value 保持独立边界。
 */
export const normalizeAIChatValue = (values: AIChatItemValueItemType[]) => {
  const result: AIChatItemValueItemType[] = [];

  values.forEach((item) => {
    if (!isPureTextAiValue(item)) {
      result.push(item);
      return;
    }

    const text = item.text?.content || '';
    if (!text) return;

    const lastItem = result[result.length - 1];
    if (lastItem && isPureTextAiValue(lastItem)) {
      lastItem.text!.content += text;
      return;
    }

    result.push(item);
  });

  if (result.length === 0) {
    result.push({
      text: { content: '' }
    });
  }

  return result;
};

const AI_CHAT_VALUE_META_KEYS = new Set([
  'id',
  'askId',
  'modelResponseId',
  'toolCallIds',
  'hideInUI',
  'hideReason',
  'displayOnly'
]);

/** 判断单条 AI value 是否包含面向前端或公开响应展示的可见内容。 */
export const hasVisibleAIChatValueContent = (value: AIChatItemValueItemType): boolean =>
  Boolean(
    value.text?.content ||
    (value.reasoning?.content && !value.hideReason) ||
    value.tools?.some((tool) => !tool.hideInUI) ||
    (value.tool && !value.tool.hideInUI) ||
    value.skills?.length ||
    value.plan ||
    value.interactive ||
    value.workflowBuilderVersion ||
    value.chatAgentBuilderVersion
  );

/**
 * 判断单条 AI value 在排除关联元数据与指定字段后，是否仍携带可持久化语义内容。
 * 显式 `plan: null` 代表终止标记，未被排除时视为有效语义值。
 */
export const hasAIChatSemanticValue = (
  value: AIChatItemValueItemType,
  excludeKeys: ReadonlyArray<keyof AIChatItemValueItemType> = []
): boolean => {
  const excluded = excludeKeys.length > 0 ? new Set<string>(excludeKeys) : undefined;

  return Object.entries(value).some(([key, itemValue]) => {
    if (AI_CHAT_VALUE_META_KEYS.has(key) || excluded?.has(key)) return false;
    if (key === 'plan') return itemValue !== undefined;
    if (itemValue === undefined || itemValue === null) return false;
    if (key === 'text' || key === 'reasoning') return Boolean(value[key]?.content);
    if (key === 'tools' || key === 'skills' || key === 'toolResponses') {
      return Boolean(value[key]?.length);
    }
    return true;
  });
};

/** 仅剩内部恢复字段或隐藏思考/工具时自动标记 `hideInUI: true`，保留裸 `{ plan: null }` 原样。 */
export const hideInternalOnlyAIChatValue = (
  value: AIChatItemValueItemType
): AIChatItemValueItemType =>
  !hasVisibleAIChatValueContent(value) && hasAIChatSemanticValue(value, ['plan'])
    ? { ...value, hideInUI: true }
    : value;

type PlanCompactGroup = {
  firstIndex: number;
  lastIndex: number;
  latestPlan: AIChatItemValueItemType['plan'];
};

/**
 * 按 planId 将同一阶段内的多个 plan 快照收敛到首次出现位置并保留最新状态（含已完成态）。
 * 显式 `plan: null` 作为独立终止边界保留并阻断跨边界合并（仅折叠相邻重复 `null`，不抹除前序计划卡）；
 * 当最后一次计划操作被锚定到更早槽位时，在末位保留 `hideInUI: true` 恢复标记以保持逆序读取语义一致；
 * `displayOnly` 子展示项不参与收敛。
 */
export const compactAssistantPlanSnapshots = (
  values: AIChatItemValueItemType[]
): AIChatItemValueItemType[] => {
  const activeGroups = new Map<string, PlanCompactGroup>();
  const groupByIndex = new Map<number, PlanCompactGroup>();
  let lastGroup: PlanCompactGroup | undefined;
  let maxFirstIndex = -1;

  values.forEach((value, index) => {
    if (value.displayOnly || value.plan === undefined) return;

    if (value.plan === null) {
      if (lastGroup?.latestPlan === null) {
        lastGroup.lastIndex = index;
        groupByIndex.set(index, lastGroup);
      } else {
        const nullGroup: PlanCompactGroup = {
          firstIndex: index,
          lastIndex: index,
          latestPlan: null
        };
        groupByIndex.set(index, nullGroup);
        lastGroup = nullGroup;
        maxFirstIndex = index;
      }
      activeGroups.clear();
      return;
    }

    const key = `plan:${value.plan.planId || '__legacy__'}`;
    if (value.plan.planId) {
      activeGroups.delete('plan:__legacy__');
    }

    let group = activeGroups.get(key);
    if (group) {
      group.latestPlan = value.plan;
      group.lastIndex = index;
    } else {
      group = { firstIndex: index, lastIndex: index, latestPlan: value.plan };
      activeGroups.set(key, group);
      maxFirstIndex = index;
    }
    groupByIndex.set(index, group);
    lastGroup = group;
  });

  if (groupByIndex.size === 0) return values;

  return values.flatMap((value, index) => {
    const group = groupByIndex.get(index);
    if (!group) return [value];

    const { plan: _removedPlan, ...rest } = value;
    if (index === group.firstIndex) {
      return [hideInternalOnlyAIChatValue({ ...rest, plan: group.latestPlan })];
    }

    const keptRest = hasAIChatSemanticValue(rest) ? [hideInternalOnlyAIChatValue(rest)] : [];
    const needsRecoverySentinel =
      group === lastGroup && index === group.lastIndex && group.firstIndex < maxFirstIndex;
    if (!needsRecoverySentinel) return keptRest;

    if (keptRest.length === 1 && !hasVisibleAIChatValueContent(keptRest[0])) {
      return [{ ...keptRest[0], plan: group.latestPlan, hideInUI: true }];
    }
    return [{ plan: group.latestPlan, hideInUI: true }, ...keptRest];
  });
};

type ResumedIncomingToolFields = {
  id?: string;
  response?: string | null;
  content?: ToolModuleResponseItemType['content'];
  subAgentRef?: ToolModuleResponseItemType['subAgentRef'];
  toolName?: string;
  toolAvatar?: string;
  functionName?: string;
  params?: string;
};

/**
 * 纯函数合并交互恢复产生的 assistant 增量（供 `saveChat.updateInteractiveChat` 与 `dispatchSubAgentTool` 共用）：
 * - 按 `tool.id` 将 `incoming.tools[]` 与 `incoming.toolResponses[]` 回填到 `existing` 的既有 `tools[]` 或旧版 `tool`；
 * - 严格仅在源字段 `!== undefined` 时写入目标对象，避免 Mongoose Mixed 将 `undefined` 键序列化为 BSON `null`；
 * - 剔除已完全回填的空包装行并收敛跨暂停/恢复阶段的 plan 快照，不原地修改入参数组或元素。
 */
export const mergeResumedAssistantValues = ({
  existing,
  incoming
}: {
  existing: readonly AIChatItemValueItemType[];
  incoming: readonly AIChatItemValueItemType[];
}): AIChatItemValueItemType[] => {
  const mergedExisting: AIChatItemValueItemType[] = [...existing];
  const trailing: AIChatItemValueItemType[] = [];

  const applyIncomingTool = (
    target: ToolModuleResponseItemType,
    incomingTool: ResumedIncomingToolFields
  ): ToolModuleResponseItemType => {
    const next: ToolModuleResponseItemType = { ...target };
    // Mongoose Mixed 对象显式赋 undefined 会被 BSON 序列化为 null，仅在非 undefined 时写入字段。
    if (incomingTool.response !== undefined) next.response = incomingTool.response;
    if (incomingTool.content !== undefined) next.content = incomingTool.content;
    if (incomingTool.subAgentRef !== undefined) next.subAgentRef = incomingTool.subAgentRef;
    if (!next.toolName && incomingTool.toolName) next.toolName = incomingTool.toolName;
    if (!next.toolAvatar && incomingTool.toolAvatar) next.toolAvatar = incomingTool.toolAvatar;
    if (!next.functionName && incomingTool.functionName) {
      next.functionName = incomingTool.functionName;
    }
    if (!next.params && incomingTool.params) next.params = incomingTool.params;
    return next;
  };

  const isUnresolvedTool = (tool: ToolModuleResponseItemType): boolean =>
    tool.response === undefined ||
    tool.response === null ||
    tool.response === '' ||
    tool.response === 'none';

  const mergeIntoExisting = (
    incomingTool: ResumedIncomingToolFields,
    incomingModelResponseId?: string,
    allowExactOverwrite = false
  ): boolean => {
    if (!incomingTool.id) return false;
    const matchesTool = (tool: ToolModuleResponseItemType, requireUnresolved: boolean): boolean =>
      tool.id === incomingTool.id &&
      (!requireUnresolved || isUnresolvedTool(tool)) &&
      (!incomingTool.functionName ||
        !tool.functionName ||
        tool.functionName === incomingTool.functionName);

    const tryBackfillAt = (index: number, requireUnresolved: boolean): boolean => {
      const item = mergedExisting[index];
      if (item.displayOnly) return false;
      const toolIndex = item.tools?.findIndex((tool) => matchesTool(tool, requireUnresolved)) ?? -1;
      if (toolIndex !== -1 && item.tools) {
        const nextTools = [...item.tools];
        nextTools[toolIndex] = applyIncomingTool(nextTools[toolIndex], incomingTool);
        mergedExisting[index] = { ...item, tools: nextTools };
        return true;
      }

      if (item.tool && matchesTool(item.tool, requireUnresolved)) {
        mergedExisting[index] = { ...item, tool: applyIncomingTool(item.tool, incomingTool) };
        return true;
      }
      return false;
    };

    if (incomingModelResponseId) {
      // 优先精确命中同 modelResponseId 的父响应组（同一响应内 tool_call_id 唯一，toolResponses 允许覆盖暂停前暂态输出）。
      for (let i = 0; i < mergedExisting.length; i++) {
        if (mergedExisting[i].modelResponseId !== incomingModelResponseId) continue;
        if (tryBackfillAt(i, !allowExactOverwrite)) return true;
      }
      // 仅对缺少 modelResponseId 的存量旧记录降级回填；绝不跨不同 modelResponseId 误写兄弟分支。
      for (let i = 0; i < mergedExisting.length; i++) {
        if (mergedExisting[i].modelResponseId) continue;
        if (tryBackfillAt(i, true)) return true;
      }
      return false;
    }

    for (let i = 0; i < mergedExisting.length; i++) {
      if (tryBackfillAt(i, true)) return true;
    }

    return false;
  };

  // 使用显式循环完成全部回填后再拼接 trailing，禁止把带副作用的回调赋给单次使用的 const 并展开，
  // 防止生产 SWC minifier 将其内联为 `[...mergedExisting, ...incoming.flatMap(...)]` 导致先展开旧快照再回填。
  for (const item of incoming) {
    if (item.displayOnly) {
      trailing.push(item);
      continue;
    }
    // 多卡部分续跑时，未答的 carryover 卡片在 existing 中已存在：按 interruptId 原位刷新，避免重复追加。
    // 若双方归属不同 modelResponseId（如并行双 Agent 均发出临时 toolCallId=call_0 的 agentAsk），严禁跨分支合并。
    const incomingInterruptId = item.interactive?.interruptId;
    if (incomingInterruptId) {
      const incomingModelResponseId =
        item.modelResponseId ?? item.interactive?.parentModelResponseId;
      const existingCardIndex = mergedExisting.findIndex((existingItem) => {
        if (existingItem.interactive?.interruptId !== incomingInterruptId) return false;
        const existingModelResponseId =
          existingItem.modelResponseId ?? existingItem.interactive.parentModelResponseId;
        if (
          incomingModelResponseId &&
          existingModelResponseId &&
          existingModelResponseId !== incomingModelResponseId
        ) {
          return false;
        }
        return true;
      });
      if (existingCardIndex !== -1) {
        const { interactive: incomingCard, ...restIncoming } = item;
        const existingCard = mergedExisting[existingCardIndex].interactive;
        // 已有卡片已进入终态（submitted/expired）时，不被兄弟分支重发的旧 pending 副本回退。
        const resolvedCard =
          existingCard && existingCard.status !== 'pending' && incomingCard?.status === 'pending'
            ? existingCard
            : incomingCard;
        mergedExisting[existingCardIndex] = {
          ...mergedExisting[existingCardIndex],
          interactive: resolvedCard
        };
        if (hasAIChatSemanticValue(restIncoming)) {
          trailing.push(restIncoming);
        }
        continue;
      }
    }

    const hasTools = Boolean(item.tools?.length);
    const hasToolResponses = Boolean(item.toolResponses?.length);
    if (!hasTools && !hasToolResponses) {
      trailing.push(item);
      continue;
    }

    const unmergedTools: ToolModuleResponseItemType[] = [];
    if (item.tools) {
      for (const tool of item.tools) {
        if (!mergeIntoExisting(tool, item.modelResponseId)) {
          unmergedTools.push(tool);
        }
      }
    }

    const unmergedToolResponses: NonNullable<AIChatItemValueItemType['toolResponses']> = [];
    if (item.toolResponses) {
      for (const toolRes of item.toolResponses) {
        if (!mergeIntoExisting(toolRes, item.modelResponseId, true)) {
          unmergedToolResponses.push(toolRes);
        }
      }
    }

    const didMergeTools = Boolean(item.tools && unmergedTools.length < item.tools.length);
    const didMergeToolResponses = Boolean(
      item.toolResponses && unmergedToolResponses.length < item.toolResponses.length
    );
    if (!didMergeTools && !didMergeToolResponses) {
      trailing.push(item);
      continue;
    }

    const { tools: _removedTools, toolResponses: _removedToolResponses, ...rest } = item;
    const mergedItem: AIChatItemValueItemType = {
      ...rest,
      ...(unmergedTools.length ? { tools: unmergedTools } : {}),
      ...(unmergedToolResponses.length ? { toolResponses: unmergedToolResponses } : {})
    };
    if (
      !unmergedTools.length &&
      !unmergedToolResponses.length &&
      !hasAIChatSemanticValue(mergedItem)
    ) {
      continue;
    }

    trailing.push(hideInternalOnlyAIChatValue(mergedItem));
  }

  return compactAssistantPlanSnapshots(mergedExisting.concat(trailing));
};

/**
 * 将 FastGPT 内部 ChatItem 历史转换为 GPT request messages。
 *
 * 关键约定：
 * - reserveTool=false 时只保留自然语言上下文，不把历史工具调用带入分类/普通对话。
 * - reserveReason=false 时去掉 reasoning_content，适用于问题分类等不需要思考过程的节点。
 * - reserveId=true 时保留 dataId，供需要按轮次追踪的调用方使用。
 * - 输出前会调用 mergeAssistantFieldMessages，保证 reasoning 不以独立 assistant message 出现。
 */
export const formatDataIdPrunedToolKey = ({
  dataId,
  callId,
  occurrence
}: {
  dataId: string;
  callId: string;
  occurrence: number;
}) => `d:${dataId}:${callId}#${occurrence}`;

export const formatSelfPrunedToolKey = ({
  callId,
  occurrence
}: {
  callId: string;
  occurrence: number;
}) => `s:${callId}#${occurrence}`;

export const formatTurnPrunedToolKey = ({
  turnIndex,
  callId,
  occurrence
}: {
  turnIndex: number;
  callId: string;
  occurrence: number;
}) => `t:${turnIndex}:${callId}#${occurrence}`;

export const chats2GPTMessages = ({
  messages,
  reserveId,
  reserveTool = false,
  reserveReason = true,
  reserveSelect = false
}: {
  messages: readonly HistoricalChatItemType[];
  reserveId: boolean;
  reserveTool?: boolean;
  reserveReason?: boolean;
  /** ChatBox 请求传输保留结构化输入；发送给模型时转换为文本或工具结果。 */
  reserveSelect?: boolean;
}): ChatCompletionMessageParam[] => {
  let results: ChatCompletionMessageParam[] = [];
  const responseIds = new WeakMap<ChatCompletionMessageParam, string>();
  const sourceMessages = getCheckpointAwareMessages(messages);
  // Agent 专用恢复事实不能改写普通节点的用户输入，也不能进入 ChatBox 传输历史。
  const restoreAgentContext = reserveTool && !reserveSelect;
  const inputContexts = new Map<number, NonNullable<AIChatItemValueItemType['inputContext']>>();
  if (restoreAgentContext)
    sourceMessages.forEach((item, index) => {
      if (item.obj !== ChatRoleEnum.AI || sourceMessages[index - 1]?.obj !== ChatRoleEnum.Human)
        return;
      const inputContext = item.value.find(
        (value) => !value.displayOnly && value.inputContext
      )?.inputContext;
      if (inputContext) {
        const parsed = ChatCompletionUserMessageParamReadSchema.safeParse({
          role: 'user',
          ...inputContext
        });
        if (parsed.success) inputContexts.set(index - 1, parsed.data);
      }
    });
  type ResumedToolResponseRecord = {
    id: string;
    response: string;
    functionName?: string;
    modelResponseId?: string;
    content?: ToolModuleResponseItemType['content'];
    subAgentRef?: ToolModuleResponseItemType['subAgentRef'];
  };
  const resumedToolResponsesById = new Map<string, ResumedToolResponseRecord[]>();
  const toolOccurrenceCountById = new Map<string, number>();
  const unresolvedToolCountById = new Map<string, number>();
  const isUnresolvedToolResponse = (response?: string | null) =>
    response === undefined || response === null || response === '' || response === 'none';
  // L2 剪枝记录按调用实例作用域分桶：
  // - `d:<dataId>:<callId>#<occ>` 绑定到历史 ChatItem 及同 item 内序次；
  // - `s:<callId>#<occ>` 仅作用于保存该剪枝记录的同一轮 ChatItem；
  // - `t:<turnIndex>:<callId>#<occ>` 用于无 dataId 场景，绑定到 checkpoint 后轮次及轮内序次。
  const prunedByDataIdKey = new Map<string, string>();
  const prunedBySelfItem = new Map<number, Map<string, string>>();
  const prunedByTurnKey = new Map<string, string>();
  const toolMessageOrigin = new WeakMap<
    ChatCompletionMessageParam,
    { itemIndex: number; itemDataId?: string }
  >();
  if (restoreAgentContext) {
    const pendingUnresolvedTools: Array<{
      id: string;
      functionName?: string;
      modelResponseId?: string;
    }> = [];
    sourceMessages.forEach((item, itemIndex) => {
      if (item.obj === ChatRoleEnum.AI)
        item.value.forEach((value) => {
          if (value.displayOnly) return;
          const valueTools = value.tools ?? (value.tool ? [value.tool] : []);
          valueTools.forEach((tool) => {
            if (!tool || tool.hideDetails || typeof tool.id !== 'string' || !tool.id.trim()) return;
            const trimmedId = tool.id.trim();
            toolOccurrenceCountById.set(
              trimmedId,
              (toolOccurrenceCountById.get(trimmedId) ?? 0) + 1
            );
            if (isUnresolvedToolResponse(tool.response)) {
              pendingUnresolvedTools.push({
                id: trimmedId,
                ...(typeof tool.functionName === 'string' && tool.functionName.trim()
                  ? { functionName: tool.functionName.trim() }
                  : {}),
                ...(value.modelResponseId ? { modelResponseId: value.modelResponseId } : {})
              });
            }
          });
          value.toolResponses?.forEach((result) => {
            const list = resumedToolResponsesById.get(result.id) ?? [];
            list.push({
              ...result,
              ...(value.modelResponseId ? { modelResponseId: value.modelResponseId } : {})
            });
            resumedToolResponsesById.set(result.id, list);
          });
          if (value.contextPrunedToolCalls) {
            Object.entries(value.contextPrunedToolCalls).forEach(([key, placeholder]) => {
              if (!key || typeof placeholder !== 'string') return;
              if (key.startsWith('d:')) {
                prunedByDataIdKey.set(key, placeholder);
              } else if (key.startsWith('s:')) {
                const selfMap = prunedBySelfItem.get(itemIndex) ?? new Map<string, string>();
                selfMap.set(key, placeholder);
                prunedBySelfItem.set(itemIndex, selfMap);
              } else if (key.startsWith('t:')) {
                prunedByTurnKey.set(key, placeholder);
              }
            });
          }
        });
    });
    // 仅对不存在精确 modelResponseId 配对的未决工具累加计数，避免滚动升级混跑期新版配对工具挤占存量旧轮次兜底名额。
    for (const pendingTool of pendingUnresolvedTools) {
      const candidates = resumedToolResponsesById.get(pendingTool.id);
      const hasExactScopedResume = Boolean(
        pendingTool.modelResponseId &&
        candidates?.some(
          (record) =>
            record.modelResponseId === pendingTool.modelResponseId &&
            (!record.functionName ||
              !pendingTool.functionName ||
              record.functionName === pendingTool.functionName)
        )
      );
      if (!hasExactScopedResume) {
        unresolvedToolCountById.set(
          pendingTool.id,
          (unresolvedToolCountById.get(pendingTool.id) ?? 0) + 1
        );
      }
    }
  }

  const EXPIRED_INTERACTIVE_RESPONSE = 'Prompt expired before user replied.';
  const isClosedInteractiveCard = (status: InteractiveCardStatus) => status === 'expired';
  // 跨 AI 消息迁移的并行交互卡（如双并行 Agent 依次作答 agentAsk 时，AI_1 的兄弟卡先标 expired 再于 AI_2 续答或双双过期）
  // 仅在最后出现该 interruptId 的消息处投影，避免旧消息伪造重复的 EXPIRED_INTERACTIVE_RESPONSE 与 tool_call。
  const laterInterruptIndexById = new Map<string, number>();
  sourceMessages.forEach((msg, msgIndex) => {
    if (msg.obj !== ChatRoleEnum.AI) return;
    msg.value.forEach((val) => {
      if (val.displayOnly || !val.interactive) {
        return;
      }
      laterInterruptIndexById.set(val.interactive.interruptId, msgIndex);
    });
  });
  const isSupersededExpiredCard = (
    card: Pick<PersistedInteractiveCard, 'interruptId' | 'status'>,
    itemIndex: number
  ) =>
    isClosedInteractiveCard(card.status) &&
    (laterInterruptIndexById.get(card.interruptId) ?? -1) > itemIndex;
  // 跨并行 Agent 共用同一 ask_user toolCallId（如均从 call_0 起始）时，仅在发生冲突时按 interruptId 确定性重映射，
  // 既防止严格 LLM API 报重复 tool_call_id 400，又保持普通工具与既有单 Agent ID 语义零变化。
  const usedAskToolCallIds = new Set<string>();
  const resolveAskToolCallId = (ask: { interruptId: string; params: { toolCallId: string } }) => {
    const rawId = ask.params.toolCallId;
    if (!usedAskToolCallIds.has(rawId)) {
      usedAskToolCallIds.add(rawId);
      return rawId;
    }
    let candidate = `${rawId}__${ask.interruptId}`;
    let suffix = 2;
    while (usedAskToolCallIds.has(candidate)) {
      candidate = `${rawId}__${ask.interruptId}_${suffix}`;
      suffix += 1;
    }
    usedAskToolCallIds.add(candidate);
    return candidate;
  };

  /**
   * 逆序查找当前 AI 消息中最后一张直调 query 续跑卡：
   * - 跳过末尾并行 submit 型兄弟卡；
   * - 多张直调 query 卡并存时优先返回最后一张未过期卡，防止回答首张卡后被末尾 expired 兄弟卡遮蔽导致重复注入裸 user 消息；
   * - 仅当全部直调 query 卡均为 expired 时回退返回最后一张 expired 卡，保证全过期后放行新话题 Human 消息。
   */
  const getLatestQueryInteractiveCard = (
    item?: HistoricalChatItemType
  ): PersistedInteractiveCard | undefined => {
    if (item?.obj !== ChatRoleEnum.AI) return;
    let latestClosed: PersistedInteractiveCard | undefined;
    for (let i = item.value.length - 1; i >= 0; i--) {
      const value = item.value[i];
      if (
        value.displayOnly ||
        !value.interactive ||
        value.interactive.parentToolCallId ||
        getInteractiveContinuationMode(value.interactive.type) !== 'query'
      ) {
        continue;
      }
      if (!isClosedInteractiveCard(value.interactive.status)) {
        return value.interactive;
      }
      latestClosed ??= value.interactive;
    }
    return latestClosed;
  };

  /** 新 Ask 只从扁平直调 PersistedInteractiveCard 读取；带 parentToolCallId 属于父工具续跑，不伪造为父模型的 ask_user 调用。 */
  const getAsk = (item?: HistoricalChatItemType) => {
    const interactive = getLatestQueryInteractiveCard(item);
    if (!interactive || interactive.type !== 'agentAsk') return;
    const parsed = AgentAskInteractiveSchema.safeParse(interactive);
    return parsed.success
      ? { ...parsed.data, interruptId: interactive.interruptId, status: interactive.status }
      : undefined;
  };
  const getAskResponse = (
    ask: NonNullable<ReturnType<typeof getAsk>>,
    human?: HistoricalChatItemType
  ) => {
    if (human?.obj !== ChatRoleEnum.Human) return 'Waiting for user answer.';
    const select = getUserChatSelect(human.value);
    if (select && select.type !== 'agentAsk') return;
    const text = human.value.map((value) => value.text?.content ?? '').join('');
    const answers =
      select?.type === 'agentAsk'
        ? select.questions.map((question) => question.value)
        : parseAgentAskAnswers(text);
    const payload = parseAgentAskArguments(ask.params.arguments);
    if (!payload) return;
    return formatAgentAskAnswers({
      questions: payload.questions,
      answers: answers.length ? answers : [text]
    });
  };

  const isNonEmptyString = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0;

  const normalizeToolArguments = (params: unknown) => {
    if (typeof params === 'string') {
      return params || '{}';
    }

    try {
      return JSON.stringify(params ?? {});
    } catch {
      return '{}';
    }
  };

  type NormalizedChatToolContext = {
    toolCall: ChatCompletionMessageToolCall;
    toolResponse: ChatCompletionToolMessageParam;
    /** 若 toolCall.id 发生跨 Agent 冲突重映射，保留原始 toolCallId 供 value.toolCallIds 稳定排序。 */
    rawToolCallId?: string;
  };
  const isNormalizedChatToolContext = (
    item: NormalizedChatToolContext | undefined
  ): item is NormalizedChatToolContext => Boolean(item);

  const findResumedToolResponse = (
    tool: Partial<ToolModuleResponseItemType>,
    valueModelResponseId?: string
  ): ResumedToolResponseRecord | undefined => {
    const id = tool.id?.trim();
    if (!id) return undefined;
    const candidates = resumedToolResponsesById.get(id);
    if (!candidates?.length) return undefined;
    const toolFn = tool.functionName?.trim();
    const matchesFn = (record: ResumedToolResponseRecord) =>
      !record.functionName || !toolFn || record.functionName === toolFn;

    // 1. 精确命中同 modelResponseId 的父响应分组（跨轮次多次暂停时取最新一条）。
    if (valueModelResponseId) {
      const exact = candidates.findLast(
        (record) => record.modelResponseId === valueModelResponseId && matchesFn(record)
      );
      if (exact) return exact;
    }

    // 2. 兼容无 modelResponseId 的存量 toolResponses：绝不抢占其他不同 modelResponseId 的记录；
    //    若历史中存在多条同 id 工具，绝不覆写已完成工具，仅在唯一未决候选时回填。
    const unscoped = candidates.filter((record) => !record.modelResponseId && matchesFn(record));
    const totalOccurrences = toolOccurrenceCountById.get(id) ?? 0;
    if (unscoped.length > 0) {
      if (totalOccurrences <= 1) return unscoped.at(-1);
      if (!isUnresolvedToolResponse(tool.response)) return undefined;
      return (unresolvedToolCountById.get(id) ?? 0) <= 1 ? unscoped.at(-1) : undefined;
    }

    // 3. 存量历史 tools[] 缺 modelResponseId 但恢复侧已携带 modelResponseId：仅在历史唯一出现该 id 时兼容回填。
    if (!valueModelResponseId && totalOccurrences <= 1) {
      return candidates.findLast(matchesFn);
    }

    return undefined;
  };

  const normalizeChatToolContext = (
    tool?: Partial<ToolModuleResponseItemType> | null,
    valueModelResponseId?: string
  ): NormalizedChatToolContext | undefined => {
    // 仅用于展示进度的工具记录没有模型上下文，不能据此构造空参数、空响应的虚假调用。
    if (
      !tool ||
      tool.hideDetails ||
      !isNonEmptyString(tool.id) ||
      !isNonEmptyString(tool.functionName)
    ) {
      return;
    }
    const resumed = findResumedToolResponse(tool, valueModelResponseId);
    const response = resumed?.response ?? tool.response;
    if (typeof response !== 'string') return;

    const id = tool.id.trim();
    const functionName = tool.functionName.trim();
    const effectiveSubAgentRef = resumed?.subAgentRef ?? tool.subAgentRef;
    const normalizedResponseText = normalizeToolResponseContent(response);
    const modelResponseText = effectiveSubAgentRef
      ? wrapSubAgentToolMessage(normalizedResponseText, effectiveSubAgentRef)
      : normalizedResponseText;

    return {
      toolCall: {
        id,
        type: 'function' as const,
        function: {
          name: functionName,
          arguments: normalizeToolArguments(tool.params)
        }
      },
      toolResponse: {
        tool_call_id: id,
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        content: resumed
          ? (resumed.content ?? modelResponseText)
          : (tool.content ?? modelResponseText)
      }
    };
  };
  /** 只消费实际展示的末次直调预览调用，避免被并行的 submit 卡遮蔽，并保留同消息后序 agentAsk 覆盖语义。 */
  const getPreviewToolContext = (item?: HistoricalChatItemType) => {
    if (item?.obj !== ChatRoleEnum.AI) return;
    const interactive = getLatestQueryInteractiveCard(item);
    if (!interactive || interactive.type !== 'workflowBuilderPreview') return;
    const preview = getWorkflowBuilderPreview([{ interactive }]);
    if (!preview) return;
    return { preview, toolCallId: preview.params.toolCallId, status: interactive.status };
  };

  sourceMessages.forEach((item, index) => {
    const dataId = reserveId ? item.dataId : undefined;
    if (item.obj === ChatRoleEnum.System) {
      const content = item.value?.[0]?.text?.content;
      if (content) {
        results.push({
          dataId,
          role: ChatCompletionRequestMessageRoleEnum.System,
          content
        });
      }
    } else if (item.obj === ChatRoleEnum.Human) {
      const inputContext = inputContexts.get(index);
      if (inputContext) {
        results.push({
          dataId,
          role: ChatCompletionRequestMessageRoleEnum.User,
          ...inputContext,
          hideInUI: item.hideInUI
        });
        return;
      }
      const previous = sourceMessages[index - 1];
      const previousAsk = !reserveSelect && reserveTool ? getAsk(previous) : undefined;
      const isAskReply = Boolean(
        previousAsk &&
        !isClosedInteractiveCard(previousAsk.status) &&
        getAskResponse(previousAsk, item) !== undefined
      );
      const previousPreview =
        !reserveSelect && reserveTool ? getPreviewToolContext(previous) : undefined;
      const isPreviewReply = Boolean(
        previousPreview &&
        !isClosedInteractiveCard(previousPreview.status) &&
        getWorkflowBuilderPreviewDecision({ preview: previousPreview.preview, userContent: item })
      );
      // 对齐 getLatestQueryInteractiveCard：逆序优先命中最后一张非 expired 的子工具 query 卡，
      // 防止末尾并行兄弟 expired 卡遮蔽已提交的子工具 query 卡导致 Human 回答被重复注入为裸 user 消息。
      let previousChildInteractiveIndex = -1;
      let previousChildInteractive: PersistedInteractiveCard | undefined;
      if (previous?.obj === ChatRoleEnum.AI) {
        let fallbackClosedIndex = -1;
        for (let i = previous.value.length - 1; i >= 0; i--) {
          const val = previous.value[i];
          if (
            val.displayOnly ||
            !val.interactive ||
            !val.interactive.parentToolCallId ||
            getInteractiveContinuationMode(val.interactive.type) === 'submit'
          ) {
            continue;
          }
          if (!isClosedInteractiveCard(val.interactive.status)) {
            previousChildInteractiveIndex = i;
            previousChildInteractive = val.interactive;
            break;
          }
          if (fallbackClosedIndex === -1) {
            fallbackClosedIndex = i;
          }
        }
        if (previousChildInteractiveIndex === -1 && fallbackClosedIndex !== -1) {
          previousChildInteractiveIndex = fallbackClosedIndex;
          previousChildInteractive = previous.value[fallbackClosedIndex]?.interactive;
        }
      }
      const parentToolId = previousChildInteractive?.parentToolCallId;
      // submit 模式恢复时原地更新上一条 AI 消息（不会落盘独立的 Human 回复项）；
      // 若上一条 AI 自身在交互卡之后已写入对应 parentToolId 的 toolResponses，也说明该暂停已在本条内恢复完成。
      // 注意：多次连续暂停的 query 场景中，中间 AI 消息会在新交互卡之前携带前一次的过渡 toolResponses，因此仅检查交互卡之后的切片。
      const previousResumedAfterInteractive = Boolean(
        parentToolId &&
        previous?.obj === ChatRoleEnum.AI &&
        previous.value
          .slice(previousChildInteractiveIndex + 1)
          .some(
            (value) =>
              !value.displayOnly &&
              value.toolResponses?.some((result) => result.id === parentToolId)
          )
      );
      const isChildToolReply = Boolean(
        !reserveSelect &&
        reserveTool &&
        previousChildInteractive &&
        parentToolId &&
        !isClosedInteractiveCard(previousChildInteractive.status) &&
        !previousResumedAfterInteractive &&
        resumedToolResponsesById.has(parentToolId)
      );
      const value = item.value
        // Ask 和 Preview 的回答只作为紧邻工具的 response 消费一次，文件仍保留为多模态输入。
        .filter((value) => !isChildToolReply && ((!isAskReply && !isPreviewReply) || !!value.file))
        .map((item) => {
          const select = getUserChatSelect([item]);
          if (select)
            return reserveSelect
              ? { type: 'select', select }
              : { type: 'text', text: formatUserChatSelect(select) };
          if (item.text) {
            return {
              type: 'text',
              text: item.text?.content || ''
            };
          }
          if (item.file) {
            const fileUrl = item.file.url ?? '';
            const type = normalizeChatFileType({
              type: item.file.type,
              filename: item.file.name,
              url: fileUrl
            });
            if (type === ChatFileTypeEnum.image) {
              return {
                type: 'image_url',
                key: item.file.key || undefined,
                image_url: {
                  url: fileUrl
                }
              };
            } else {
              return {
                type: 'file_url',
                name: item.file?.name || '',
                url: fileUrl,
                fileType: type,
                key: item.file.key || undefined
              };
            }
          }
        })
        .filter(Boolean) as ChatCompletionContentPart[];

      if (value.length) {
        results.push({
          dataId,
          hideInUI: item.hideInUI,
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: simpleUserContentPart(value)
        });
      }
    } else {
      const aiResults: ChatCompletionMessageParam[] = [];
      // 仅消费紧接着的 user，遇到缺失或其他角色按错乱数据返回空结果，不跨消息查找。
      const next = sourceMessages[index + 1];
      // ChatBox 传输保留原始展示值；仅在构造模型上下文时把 Human 决策投影到工具结果。
      const previewContext =
        !reserveSelect && reserveTool ? getPreviewToolContext(item) : undefined;
      const previewClosed = Boolean(
        previewContext && isClosedInteractiveCard(previewContext.status)
      );
      const previewDecision =
        !previewClosed && previewContext && next?.obj === ChatRoleEnum.Human
          ? getWorkflowBuilderPreviewDecision({
              preview: previewContext.preview,
              userContent: next
            })
          : undefined;
      const hasStoredPreviewTool =
        previewContext &&
        item.value.some((value) =>
          (value.tools ?? (value.tool ? [value.tool] : [])).some(
            (tool) => tool.id === previewContext.toolCallId
          )
        );

      const appendAssistantToolCall = ({
        id,
        functionName,
        params,
        hideInUI
      }: {
        id: string;
        functionName: string;
        params: string;
        hideInUI?: boolean;
      }) => {
        const normalizedToolContext = normalizeChatToolContext({
          id,
          functionName,
          params,
          response: ''
        });

        if (!normalizedToolContext) {
          // tool 元数据不完整时丢弃非法 tool_call；assistant 输出由独立 value 保存。
          return false;
        }

        aiResults.push({
          dataId,
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          ...(hideInUI ? { hideInUI } : {}),
          tool_calls: [normalizedToolContext.toolCall]
        });
        return normalizedToolContext;
      };

      const appendAssistantReasoning = (content: string, hideInUI?: boolean) => {
        if (!reserveReason || !content) return;

        aiResults.push({
          dataId,
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          ...(hideInUI ? { hideInUI } : {}),
          reasoning_content: content
        });
      };

      const appendAssistantText = (content: string, hideInUI?: boolean) => {
        if (!content && item.value.length > 1) return;

        aiResults.push({
          dataId,
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          ...(hideInUI ? { hideInUI } : {}),
          content
        });
      };

      const appendToolMessage = ({ id, response }: { id: string; response: string }) => {
        const msg: ChatCompletionMessageParam = {
          dataId,
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: id,
          content: normalizeToolResponseContent(response)
        };
        toolMessageOrigin.set(msg, { itemIndex: index, itemDataId: item.dataId });
        aiResults.push(msg);
      };

      const pendingRuntimeToolResponses: ChatCompletionToolMessageParam[] = [];
      const flushPendingRuntimeToolResponses = () => {
        if (!pendingRuntimeToolResponses.length) return;

        aiResults.push(...pendingRuntimeToolResponses);
        pendingRuntimeToolResponses.length = 0;
      };

      item.value.forEach((value) => {
        if (value.displayOnly) return;
        const valuePreview =
          !hasStoredPreviewTool && previewContext ? getWorkflowBuilderPreview([value]) : undefined;
        const previewToolContext =
          valuePreview && previewContext
            ? ({
                toolCall: {
                  id: previewContext.toolCallId,
                  type: 'function' as const,
                  function: {
                    name: WORKFLOW_BUILDER_PREVIEW_TOOL_NAME,
                    arguments: valuePreview.params.arguments
                  }
                },
                toolResponse: {
                  role: ChatCompletionRequestMessageRoleEnum.Tool,
                  tool_call_id: previewContext.toolCallId,
                  content: previewClosed
                    ? EXPIRED_INTERACTIVE_RESPONSE
                    : JSON.stringify(
                        previewDecision
                          ? getWorkflowBuilderPreviewToolResponse(previewDecision)
                          : {
                              ok: true,
                              state: 'awaiting_confirmation',
                              previewId: valuePreview.params.toolCallId,
                              taskComplete: false
                            }
                      )
                }
              } satisfies NormalizedChatToolContext)
            : undefined;
        if (value.modelResponseId && !value.contextCheckpoint) {
          flushPendingRuntimeToolResponses();
          const contexts = reserveTool
            ? (value.tools ?? [])
                .map((tool) => normalizeChatToolContext(tool, value.modelResponseId))
                .filter(isNormalizedChatToolContext)
            : [];
          const currentAsk = getAsk({ ...item, value: [value] });
          if (previewToolContext) contexts.push(previewToolContext);
          if (reserveTool && currentAsk && !isSupersededExpiredCard(currentAsk, index)) {
            const response = isClosedInteractiveCard(currentAsk.status)
              ? EXPIRED_INTERACTIVE_RESPONSE
              : getAskResponse(currentAsk, next);
            if (response !== undefined) {
              const askToolCallId = resolveAskToolCallId(currentAsk);
              contexts.push({
                rawToolCallId: currentAsk.params.toolCallId,
                toolCall: {
                  id: askToolCallId,
                  type: 'function',
                  function: {
                    name: 'ask_user',
                    arguments: currentAsk.params.arguments
                  }
                },
                toolResponse: {
                  role: ChatCompletionRequestMessageRoleEnum.Tool,
                  tool_call_id: askToolCallId,
                  content: response
                }
              });
            }
          }
          contexts.sort(
            (a, b) =>
              (value.toolCallIds?.indexOf(a.rawToolCallId ?? a.toolCall.id) ?? 0) -
              (value.toolCallIds?.indexOf(b.rawToolCallId ?? b.toolCall.id) ?? 0)
          );
          const assistant: ChatCompletionMessageParam = {
            dataId,
            role: ChatCompletionRequestMessageRoleEnum.Assistant,
            ...(value.text?.content ? { content: value.text.content } : {}),
            ...(reserveReason && value.reasoning?.content
              ? { reasoning_content: value.reasoning.content }
              : {}),
            ...(contexts.length ? { tool_calls: contexts.map((context) => context.toolCall) } : {})
          };
          if (assistant.content || assistant.reasoning_content || contexts.length) {
            responseIds.set(assistant, value.modelResponseId);
            aiResults.push(assistant);
          }
          contexts.forEach(({ toolCall, toolResponse }) => {
            if (toolCall.id === previewContext?.toolCallId) {
              if (previewClosed) {
                toolResponse.content = EXPIRED_INTERACTIVE_RESPONSE;
              } else if (previewDecision) {
                // 与续跑执行器使用相同的完整结果，避免合并等待占位改变 JSON 字段顺序。
                toolResponse.content = JSON.stringify(
                  getWorkflowBuilderPreviewToolResponse(previewDecision)
                );
              }
            }
            const msg: ChatCompletionMessageParam = { ...toolResponse, dataId };
            toolMessageOrigin.set(msg, { itemIndex: index, itemDataId: item.dataId });
            aiResults.push(msg);
          });
          return;
        }
        const tools = value.tools ? value.tools : value.tool ? [value.tool] : undefined;
        const hasTools = Array.isArray(tools) && tools.length > 0;
        const startsNewAssistantPayload =
          Boolean(value.userMessage) ||
          Boolean(value.contextCheckpoint) ||
          Boolean(value.agentPlanUpdate) ||
          Boolean(value.agentAsk) ||
          hasTools ||
          typeof value.reasoning?.content === 'string' ||
          typeof value.text?.content === 'string';

        if (startsNewAssistantPayload) {
          flushPendingRuntimeToolResponses();
        }

        if (value.userMessage) {
          if (restoreAgentContext)
            aiResults.push({
              dataId,
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: value.userMessage.content,
              hideInUI: true
            });
          return;
        }

        if (value.contextCheckpoint) {
          // checkpoint 会重置之前累积的 AI 字段；同一个 value 上的其他字段不再参与上下文。
          const mergedBeforeCheckpoint = mergeAssistantFieldMessages(aiResults, responseIds);
          mergedBeforeCheckpoint.forEach((msg) => {
            if (msg.role === ChatCompletionRequestMessageRoleEnum.Tool) {
              toolMessageOrigin.set(msg, { itemIndex: index, itemDataId: item.dataId });
            }
          });
          results = results.concat(mergedBeforeCheckpoint);
          aiResults.length = 0;
          results.push({
            dataId,
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: value.contextCheckpoint,
            hideInUI: true
          });
          if (
            Array.isArray(value.contextCheckpointTail) &&
            value.contextCheckpointTail.length > 0
          ) {
            value.contextCheckpointTail.forEach((tailMessage) => {
              if (tailMessage.role === ChatCompletionRequestMessageRoleEnum.Tool) {
                if (!reserveTool) return;
                const msg: ChatCompletionMessageParam = {
                  ...tailMessage,
                  ...(dataId ? { dataId } : {})
                };
                toolMessageOrigin.set(msg, { itemIndex: index, itemDataId: item.dataId });
                results.push(msg);
                return;
              }

              if (tailMessage.role === ChatCompletionRequestMessageRoleEnum.Assistant) {
                const nextAssistant: ChatCompletionMessageParam = {
                  ...tailMessage,
                  ...(dataId ? { dataId } : {})
                };
                if (!reserveReason) delete nextAssistant.reasoning_content;
                if (!reserveTool) delete nextAssistant.tool_calls;

                const hasContent =
                  (typeof nextAssistant.content === 'string' && nextAssistant.content.length > 0) ||
                  (Array.isArray(nextAssistant.content) && nextAssistant.content.length > 0);
                if (
                  hasContent ||
                  nextAssistant.reasoning_content ||
                  (nextAssistant.tool_calls && nextAssistant.tool_calls.length > 0)
                ) {
                  results.push(nextAssistant);
                }
                return;
              }

              if (tailMessage.role === ChatCompletionRequestMessageRoleEnum.User) {
                results.push({
                  ...tailMessage,
                  ...(dataId ? { dataId } : {})
                });
              }
            });
          }
          return;
        }

        // agent plan card
        if (reserveTool && value.agentPlanUpdate) {
          const appendedToolCall = appendAssistantToolCall({
            id: value.agentPlanUpdate.id,
            functionName: value.agentPlanUpdate.functionName,
            params: value.agentPlanUpdate.params,
            hideInUI: value.hideInUI
          });
          if (appendedToolCall && typeof value.agentPlanUpdate.response === 'string') {
            appendToolMessage({
              id: appendedToolCall.toolCall.id,
              response: value.agentPlanUpdate.response
            });
          }
        }

        // Agent ask tool
        if (reserveTool && value.interactive) {
          const ask = getAsk({ ...item, value: [value] });
          const response =
            ask && !isSupersededExpiredCard(ask, index)
              ? isClosedInteractiveCard(ask.status)
                ? EXPIRED_INTERACTIVE_RESPONSE
                : getAskResponse(ask, next)
              : undefined;
          if (ask && response !== undefined) {
            const askToolCallId = resolveAskToolCallId(ask);
            appendAssistantToolCall({
              id: askToolCallId,
              functionName: 'ask_user',
              params: ask.params.arguments
            });
            appendToolMessage({ id: askToolCallId, response });
          }
        }

        if (previewToolContext) {
          appendAssistantToolCall({
            id: previewToolContext.toolCall.id,
            functionName: WORKFLOW_BUILDER_PREVIEW_TOOL_NAME,
            params: previewToolContext.toolCall.function.arguments
          });
          appendToolMessage({
            id: previewToolContext.toolCall.id,
            response: previewToolContext.toolResponse.content
          });
        }

        if (typeof value.reasoning?.content === 'string') {
          appendAssistantReasoning(value.reasoning.content, value.hideInUI);
        }

        if (typeof value.text?.content === 'string') {
          appendAssistantText(value.text.content, value.hideInUI);
        }

        if (reserveTool && hasTools) {
          const normalizedToolContexts = tools
            .map((tool) => normalizeChatToolContext(tool, value.modelResponseId))
            .filter(isNormalizedChatToolContext);

          // 清除无效 tool 后，还有 tool 才推送
          if (normalizedToolContexts.length) {
            const tool_calls = normalizedToolContexts.map((item) => item.toolCall);
            const toolResponse = normalizedToolContexts.map(({ toolCall, toolResponse }) => {
              const withDataId = dataId ? { ...toolResponse, dataId } : toolResponse;
              if (toolCall.id !== previewContext?.toolCallId) return withDataId;
              if (previewClosed) {
                return {
                  ...withDataId,
                  content: EXPIRED_INTERACTIVE_RESPONSE
                };
              }
              if (!previewDecision) return withDataId;
              return {
                ...withDataId,
                content: JSON.stringify(getWorkflowBuilderPreviewToolResponse(previewDecision))
              };
            });

            const assistantMessage: ChatCompletionMessageParam = {
              dataId,
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              ...(value.hideInUI ? { hideInUI: value.hideInUI } : {}),
              tool_calls
            };

            aiResults.push(assistantMessage);
            pendingRuntimeToolResponses.push(...toolResponse);
          }
        }
      });

      // AI value 遍历结束后统一合并，处理 reasoning/text/tools 分散存储的兼容格式。
      flushPendingRuntimeToolResponses();
      const mergedAiResults = mergeAssistantFieldMessages(aiResults, responseIds);
      mergedAiResults.forEach((msg) => {
        if (msg.role === ChatCompletionRequestMessageRoleEnum.Tool) {
          toolMessageOrigin.set(msg, { itemIndex: index, itemDataId: item.dataId });
        }
      });
      results = results.concat(mergedAiResults);
    }
  });

  // 统一按调用实例（历史 ChatItem dataId / 本轮 self / 无 dataId 轮次序次）回填 L2 剪枝占位，
  // 普通工具记录与 contextCheckpointTail 共用同一套匹配规则，避免跨轮复用 call_0 互相覆写。
  if (
    restoreAgentContext &&
    (prunedByDataIdKey.size > 0 || prunedBySelfItem.size > 0 || prunedByTurnKey.size > 0)
  ) {
    let turnIndex = 0;
    const occByDataIdCall = new Map<string, number>();
    const occByItemCall = new Map<string, number>();
    const occByTurnCall = new Map<string, number>();

    results = results.map((msg) => {
      if (msg.role === ChatCompletionRequestMessageRoleEnum.User && !msg.hideInUI) {
        turnIndex++;
        return msg;
      }
      if (msg.role !== ChatCompletionRequestMessageRoleEnum.Tool || !msg.tool_call_id) {
        return msg;
      }

      const callId = msg.tool_call_id;
      const origin = toolMessageOrigin.get(msg);
      const itemDataId = origin?.itemDataId ?? msg.dataId;

      let placeholder: string | undefined;

      if (itemDataId) {
        const dataIdCallKey = `${itemDataId}\0${callId}`;
        const occ = occByDataIdCall.get(dataIdCallKey) ?? 0;
        occByDataIdCall.set(dataIdCallKey, occ + 1);
        placeholder = prunedByDataIdKey.get(
          formatDataIdPrunedToolKey({ dataId: itemDataId, callId, occurrence: occ })
        );
      }

      if (origin !== undefined) {
        const itemCallKey = `${origin.itemIndex}\0${callId}`;
        const itemOcc = occByItemCall.get(itemCallKey) ?? 0;
        occByItemCall.set(itemCallKey, itemOcc + 1);
        if (!placeholder) {
          placeholder = prunedBySelfItem
            .get(origin.itemIndex)
            ?.get(formatSelfPrunedToolKey({ callId, occurrence: itemOcc }));
        }
      }

      const turnCallKey = `${turnIndex}\0${callId}`;
      const turnOcc = occByTurnCall.get(turnCallKey) ?? 0;
      occByTurnCall.set(turnCallKey, turnOcc + 1);
      // 存在稳定 ChatItem dataId 时严禁回退到窗口相对 turnIndex 键，避免历史窗口前移后误覆写新轮次工具结果。
      if (!placeholder && !itemDataId) {
        placeholder = prunedByTurnKey.get(
          formatTurnPrunedToolKey({ turnIndex, callId, occurrence: turnOcc })
        );
      }

      if (!placeholder) return msg;
      return {
        ...msg,
        content: normalizeToolResponseContent(placeholder)
      };
    });
  }

  return results;
};

/**
 * 提取工具响应的纯文本部分。
 *
 * tool content 允许是字符串或 parts 数组。折回 ChatItem 时只保留 text parts:
 * 工具卡片展示与历史持久化都基于文本,image_url 等富媒体内容不进入这条链路,
 * 避免把数组整体 JSON 化后污染展示与后续轮次读取。
 */
const getToolResponseText = (content: ChatCompletionMessageParam['content']): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (part): part is ChatCompletionContentPartText =>
        typeof part === 'object' && part !== null && part.type === 'text'
    )
    .map((part) => part.text)
    .filter(Boolean)
    .join('\n');
};

/**
 * 将 GPT messages 转回 FastGPT ChatItem。
 *
 * GPTMessages2Chats 会先清洗连续 assistant message，再做 message -> chat value 的结构转换。
 * 这样不同 provider 或历史兼容格式拆出的 reasoning/text/tool_calls，都会先归一成一轮
 * assistant payload。
 */
export const GPTMessages2Chats = ({
  messages,
  reserveTool = true,
  reserveReason = true,
  getToolInfo
}: {
  messages: ChatCompletionMessageParam[];
  reserveTool?: boolean;
  reserveReason?: boolean;
  getToolInfo?: (name: string) => { name: string; avatar?: string } | undefined;
}): ChatItemMiniType[] => {
  const normalizedMessages = mergeAssistantFieldMessages(messages);
  const chatMessages = normalizedMessages
    .map((item) => {
      const obj = GPT2Chat[item.role];

      if (
        obj === ChatRoleEnum.System &&
        item.role === ChatCompletionRequestMessageRoleEnum.System
      ) {
        const value: SystemChatItemValueItemType[] = [];

        if (Array.isArray(item.content)) {
          item.content.forEach((item) => [
            value.push({
              text: {
                content: item.text
              }
            })
          ]);
        } else {
          value.push({
            text: {
              content: item.content
            }
          });
        }
        return {
          dataId: item.dataId,
          obj,
          hideInUI: item.hideInUI,
          value
        };
      } else if (
        obj === ChatRoleEnum.Human &&
        item.role === ChatCompletionRequestMessageRoleEnum.User
      ) {
        const value: UserChatItemValueItemType[] = [];

        if (typeof item.content === 'string') {
          value.push({
            text: {
              content: item.content
            }
          });
        } else if (Array.isArray(item.content)) {
          item.content.forEach((item) => {
            if (item.type === 'text') {
              value.push({
                text: {
                  content: item.text
                }
              });
            } else if (item.type === 'select') {
              value.push({ select: item.select });
            } else if (item.type === 'image_url') {
              value.push({
                file: {
                  type: ChatFileTypeEnum.image,
                  name: '',
                  url: item.image_url.url,
                  key: item.key
                }
              });
            } else if (item.type === 'file_url') {
              value.push({
                file: {
                  type: normalizeChatFileType({
                    type: item.fileType,
                    filename: item.name,
                    url: item.url
                  }),
                  name: item.name || '',
                  url: item.url,
                  key: item.key
                }
              });
            }
          });
        }
        return {
          dataId: item.dataId,
          obj,
          hideInUI: item.hideInUI,
          value
        };
      } else if (
        obj === ChatRoleEnum.AI &&
        item.role === ChatCompletionRequestMessageRoleEnum.Assistant
      ) {
        const value: AIChatItemValueItemType[] = [];
        const valueVisibility = item.hideInUI ? { hideInUI: item.hideInUI } : {};
        const reasoning: Pick<AIChatItemValueItemType, 'reasoning'> =
          typeof item.reasoning_content === 'string' && item.reasoning_content && reserveReason
            ? { reasoning: { content: item.reasoning_content } }
            : {};
        let hasAttachedReasoning = false;

        if (typeof item.content === 'string' && item.content) {
          value.push({
            ...valueVisibility,
            ...reasoning,
            text: {
              content: item.content
            }
          });
          hasAttachedReasoning = Boolean(reasoning.reasoning);
        }

        if (item.tool_calls && reserveTool) {
          // tool response 存在于独立 tool message 中，这里按 tool_call_id 回查并折回 ChatItem.tools。
          const toolCalls = item.tool_calls as ChatCompletionMessageToolCall[];

          const tools = toolCalls.flatMap<ToolModuleResponseItemType>((tool) => {
            const toolMessage = normalizedMessages.find(
              (msg) =>
                msg.role === ChatCompletionRequestMessageRoleEnum.Tool &&
                msg.tool_call_id === tool.id
            );
            const toolContent = toolMessage?.content;
            const toolResponse = getToolResponseText(toolContent);
            const parsedContent =
              ChatCompletionToolMessageContentPartSchema.array().safeParse(toolContent);

            const toolInfo = getToolInfo?.(tool.function.name);

            return [
              {
                id: tool.id,
                toolName: toolInfo?.name || '',
                toolAvatar: toolInfo?.avatar || '',
                functionName: tool.function.name,
                params: tool.function.arguments,
                response: toolResponse as string,
                ...(parsedContent.success ? { content: parsedContent.data } : {})
              }
            ];
          });
          if (tools.length) {
            value.push({
              ...valueVisibility,
              ...(!hasAttachedReasoning ? reasoning : {}),
              tools
            });
            hasAttachedReasoning = hasAttachedReasoning || Boolean(reasoning.reasoning);
          }
        }

        if (item.function_call && reserveTool) {
          const functionCall = item.function_call as ChatCompletionMessageFunctionCall;
          const functionResponse = normalizedMessages.find(
            (msg) =>
              msg.role === ChatCompletionRequestMessageRoleEnum.Function &&
              msg.name === item.function_call?.name
          ) as ChatCompletionFunctionMessageParam;

          if (functionResponse) {
            value.push({
              ...valueVisibility,
              ...(!hasAttachedReasoning ? reasoning : {}),
              tool: {
                id: functionCall.id || '',
                toolName: functionCall.toolName || '',
                toolAvatar: functionCall.toolAvatar || '',
                functionName: functionCall.name,
                params: functionCall.arguments,
                response: functionResponse.content || ''
              }
            });
            hasAttachedReasoning = hasAttachedReasoning || Boolean(reasoning.reasoning);
          }
        }

        if (reasoning.reasoning && !hasAttachedReasoning) {
          value.push({
            ...valueVisibility,
            ...reasoning
          });
        }

        return {
          dataId: item.dataId,
          obj,
          value
        };
      }

      return {
        dataId: item.dataId,
        obj,
        hideInUI: item.hideInUI,
        value: []
      };
    })
    .filter((item) => item.value.length > 0);

  // 相邻同 dataId/obj 的记录归并，保持一轮 AI 多个 value 在同一个 ChatItem 中展示。
  const result = chatMessages.reduce((result: ChatItemMiniType[], currentItem) => {
    const lastItem = result[result.length - 1];

    if (lastItem && lastItem.dataId === currentItem.dataId) {
      if (lastItem.obj === ChatRoleEnum.Human && currentItem.obj === ChatRoleEnum.Human) {
        lastItem.value = lastItem.value.concat(currentItem.value);
        return result;
      }
      if (lastItem.obj === ChatRoleEnum.AI && currentItem.obj === ChatRoleEnum.AI) {
        lastItem.value = lastItem.value.concat(currentItem.value);
        return result;
      }
      if (lastItem.obj === ChatRoleEnum.System && currentItem.obj === ChatRoleEnum.System) {
        lastItem.value = lastItem.value.concat(currentItem.value);
        return result;
      }
    }
    result.push(currentItem);

    return result;
  }, []);

  return result;
};

/**
 * 将聊天 value 提取成运行时用户输入。文件保留结构，文本按展示顺序拼接。
 */
export const chatValue2RuntimePrompt = (value: ChatItemValueItemType[]): RuntimeUserPromptType => {
  const prompt: RuntimeUserPromptType = {
    files: [],
    text: ''
  };
  value.forEach((item) => {
    if ('file' in item && item.file) {
      prompt.files.push(item.file);
    } else if ('select' in item) {
      const select = getUserChatSelect([item]);
      if (select) prompt.text += userChatSelect2RuntimeText(select);
    } else if (item.text) {
      prompt.text += item.text.content;
    }
  });
  return prompt;
};

/**
 * 将运行时 prompt 恢复为用户聊天 value，主要用于调试/重放入口。
 */
export const runtimePrompt2ChatsValue = (prompt: {
  files?: UserChatItemFileItemType[];
  text?: string;
}): UserChatItemType['value'] => {
  const value: UserChatItemType['value'] = [];
  if (prompt.files) {
    prompt.files.forEach((file) => {
      value.push({
        file
      });
    });
  }
  if (prompt.text) {
    value.push({
      text: {
        content: prompt.text
      }
    });
  }
  return value;
};

/**
 * 用一条 System ChatItem 包装系统提示词，便于统一走 ChatItem -> GPT message 转换链。
 */
export const getSystemPrompt_ChatItemType = (prompt?: string): ChatItemMiniType[] => {
  if (!prompt) return [];
  return [
    {
      obj: ChatRoleEnum.System,
      value: [{ text: { content: prompt } }]
    }
  ];
};
