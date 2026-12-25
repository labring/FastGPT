import { ChatGenerateStatusEnum, ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { AuxiliaryGenerationEventEnum } from '@fastgpt/global/core/ai/auxiliaryGeneration/constants';
import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import {
  appendNodeResponseByParent,
  mergeNodeResponseDataByIdAndParent
} from '@fastgpt/global/core/chat/utils/mergeNode';
import {
  isAgentAskInteractive,
  isAskInteractive
} from '@fastgpt/global/core/workflow/runtime/utils';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { ChatSiteItemType } from '../type';
import { parseClientInteractiveCard } from './interactiveCard';

/** 获取当前记录中最后一条 AI 消息的 dataId。 */
export const getLastAiDataId = (records: ChatSiteItemType[]) =>
  records.findLast((record) => record.obj === ChatRoleEnum.AI && !!record.dataId)?.dataId;

/**
 * 等待服务端预创建的当前轮记录可见。
 *
 * 生成槽会先于 Human/AI placeholder 被占用，冲突请求可能在预创建事务提交前到达。
 * 服务端给出当前消息 ID 时只等待该 ID，已加载过的同一轮也能直接恢复；
 * 响应缺少目标 ID 时，按新轮次等待不同 ID、交互续跑允许复用的方式兜底恢复。
 */
export const waitForConflictRecoveryRecords = async ({
  loadRecords,
  responseChatItemId,
  previousAiDataId,
  canReusePreviousAi,
  signal,
  maxAttempts = 10,
  retryIntervalMs = 100
}: {
  loadRecords: () => Promise<ChatSiteItemType[]>;
  responseChatItemId?: string;
  previousAiDataId?: string;
  canReusePreviousAi: boolean;
  signal?: AbortSignal;
  maxAttempts?: number;
  retryIntervalMs?: number;
}) => {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) return;

    try {
      const records = await loadRecords();
      if (signal?.aborted) return;

      const latestAiDataId = getLastAiDataId(records);
      const matchesTarget = responseChatItemId
        ? latestAiDataId === responseChatItemId
        : canReusePreviousAi || latestAiDataId !== previousAiDataId;
      if (latestAiDataId && matchesTarget) {
        return records;
      }
    } catch (error) {
      if (signal?.aborted) return;
      if (attempt === maxAttempts - 1) throw error;
    }

    if (attempt < maxAttempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, retryIntervalMs));
    }
  }
};

/**
 * 判断是否需要向服务端确认当前会话的生成状态。
 *
 * 状态检查只用于本地没有流请求的当前会话；普通生成流或恢复流仍在运行时跳过，
 * 避免同一会话并发建立两条 SSE 连接。
 */
export const shouldCheckChatResumeStatus = ({
  enableAutoResume,
  isReady,
  isChatRecordsLoaded,
  sourceKey,
  chatId,
  isChatting,
  isResumeRequestActive,
  chatBoxSourceKey,
  chatBoxChatId
}: {
  enableAutoResume: boolean;
  isReady: boolean;
  isChatRecordsLoaded: boolean;
  sourceKey?: string;
  chatId?: string;
  isChatting: boolean;
  isResumeRequestActive: boolean;
  chatBoxSourceKey?: string;
  chatBoxChatId?: string;
}) =>
  enableAutoResume &&
  isReady &&
  isChatRecordsLoaded &&
  !!sourceKey &&
  !!chatId &&
  !isChatting &&
  !isResumeRequestActive &&
  chatBoxSourceKey === sourceKey &&
  chatBoxChatId === chatId;

/**
 * 根据流结束态收敛待同步的交互中断 ID 集合，将「按钮解锁」与「终态 DB 回读」解耦：
 * - `finalStatus === generating`（中途断流/传输异常）：仅返回待解锁 ID，保留待同步集合供重连终态消费；
 * - 终态（`done`/`error`）：消费并清空对应会话的待同步集合；若无服务端权威 `completedRecords` 则要求回读记录。
 */
export const settlePendingInterruptSync = ({
  targetKey,
  finalStatus,
  fromResume,
  hasAuthoritativeRecords = false,
  pendingAttachIds,
  pendingHotIds
}: {
  targetKey: string;
  finalStatus: ChatGenerateStatusEnum;
  fromResume: boolean;
  hasAuthoritativeRecords?: boolean;
  pendingAttachIds: Map<string, Set<string>>;
  pendingHotIds: Map<string, Set<string>>;
}): {
  unlockIds: string[];
  shouldRefreshRecords: boolean;
} => {
  const attachIds = fromResume ? pendingAttachIds.get(targetKey) : undefined;
  const hotIds = pendingHotIds.get(targetKey);
  const unlockIds = Array.from(new Set([...(attachIds ?? []), ...(hotIds ?? [])]));
  if (unlockIds.length === 0) {
    return { unlockIds: [], shouldRefreshRecords: false };
  }

  if (finalStatus === ChatGenerateStatusEnum.generating) {
    return { unlockIds, shouldRefreshRecords: false };
  }

  if (fromResume) {
    pendingAttachIds.delete(targetKey);
  }
  pendingHotIds.delete(targetKey);

  return {
    unlockIds,
    shouldRefreshRecords: !hasAuthoritativeRecords
  };
};

/**
 * 一轮恢复完成后释放会话锁，使同一 chatId 的下一轮后台生成仍可自动 Resume。
 * generating 状态下不能释放，否则普通重渲染会建立重复长连接。
 */
export const shouldReleaseResumeTarget = ({
  chatGenerateStatus,
  resumedChatTarget,
  sourceKey,
  chatId
}: {
  chatGenerateStatus?: ChatGenerateStatusEnum;
  resumedChatTarget?: string;
  sourceKey?: string;
  chatId?: string;
}) =>
  chatGenerateStatus !== ChatGenerateStatusEnum.generating &&
  Boolean(sourceKey && chatId && resumedChatTarget === `${sourceKey}:${chatId}`);

/**
 * 判断恢复流中是否需要先补一个 AI placeholder。
 *
 * 恢复生成时，前端可能先拿到 SSE 增量事件，而历史记录中还没有本轮 AI 消息。
 * 对于会产生可见回答内容、运行状态或响应详情的事件，需要先创建一个稳定的
 * AI placeholder，后续 `generatingMessage` 才能继续沿用“更新最后一条 AI 消息”
 * 的约束。
 *
 * 不在这里处理 error/updateVariables 等控制类事件：
 * - error 只影响最终状态和 toast，不应该制造空 AI 气泡。
 * - updateVariables 会回写变量，不代表有可展示的 AI 输出。
 *
 * 该函数必须和 `generatingMessage` 支持的可见 SSE 事件保持同步。
 */
export const shouldCreateResumeAiPlaceholder = (event: string) => {
  return new Set<string>([
    SseResponseEventEnum.flowNodeResponse,
    SseResponseEventEnum.flowNodeStatus,
    AuxiliaryGenerationEventEnum.status,
    AuxiliaryGenerationEventEnum.chatAgentConfig,
    SseResponseEventEnum.answer,
    SseResponseEventEnum.fastAnswer,
    SseResponseEventEnum.toolCall,
    SseResponseEventEnum.toolParams,
    SseResponseEventEnum.toolResponse,
    SseResponseEventEnum.interactive,
    SseResponseEventEnum.plan,
    SseResponseEventEnum.workflowBuilderVersion,
    SseResponseEventEnum.workflowDuration
  ]).has(event);
};

/**
 * 判断 AI 消息是否已经包含可保留的输出。
 *
 * 恢复生成会提前插入 AI placeholder。恢复完成或失败后，如果这个 placeholder
 * 没有任何可见内容或运行详情，就应当被移除，避免聊天列表残留空 AI 气泡。
 *
 * 可保留输出包括：
 * - responseData：节点响应详情，即使没有文本也需要保留用于详情查看。
 * - text/reasoning：直接展示给用户的回答或推理内容。
 * - tool/tools：工具调用参数或响应，只有出现 params/response 才算有展示价值。
 * - skills/plan/interactive：Agent 技能、计划和交互节点都会在 UI 中展示。
 *
 * 非 AI 消息永远返回 false，因为该函数只用于判断恢复生成产生的 AI placeholder。
 */
export const hasMeaningfulAiOutput = (chat?: ChatSiteItemType) => {
  if (!chat || chat.obj !== ChatRoleEnum.AI) return false;
  if (chat.responseData?.length) return true;

  return chat.value.some((item) => {
    // 文本和推理内容允许分块增量追加，只要已有内容就需要保留。
    if (item.text?.content) return true;
    if (item.reasoning?.content) return true;
    // 兼容旧的单 tool 字段和新的 tools 数组字段。
    if (item.tool?.params || item.tool?.response) return true;
    if (item.tools?.some((tool) => tool.params || tool.response)) return true;
    // 技能、计划和交互本身就是可见 UI 块，不要求额外文本。
    if (item.skills?.length) return true;
    if (
      item.plan ||
      item.interactive ||
      item.workflowBuilderVersion ||
      item.chatAgentBuilderVersion
    )
      return true;
    return false;
  });
};

/**
 * 判断是否应清空恢复流开始前的 AI 占位内容。
 * 仅在「尚未准备 resume AI record」且「尚未收到任何 resume 输出」时重置，
 * 避免恢复过程中误清已 replay 的流式文本或交互状态。
 */
export const shouldResetResumeAiPlaceholder = ({
  hasPreparedResumeAiRecord,
  hasReceivedResumeOutput
}: {
  hasPreparedResumeAiRecord: boolean;
  hasReceivedResumeOutput: boolean;
}) => !hasPreparedResumeAiRecord && !hasReceivedResumeOutput;

/**
 * 判断是否用 resume 占位内容覆盖当前 AI record 的 value。
 * 已有真实 AI 输出时不覆盖；空 record 时可写入「停止中」等提示或占位标记。
 */
export const shouldReplaceResumeAiValue = ({
  hasExistingAiOutput,
  text,
  resetExistingValue
}: {
  hasExistingAiOutput: boolean;
  text: string;
  resetExistingValue?: boolean;
}) => !hasExistingAiOutput && (!!text || !!resetExistingValue);

/**
 * 恢复流结束时，用 completed records 覆盖当前聊天记录，同时保留恢复过程中的中间状态。
 *
 * 覆盖 completed records 会丢失两类恢复期间才存在的数据：
 * 1. 当前 streaming AI record 上 replay 出来的 `responseData`（含 `formInputResult`）；
 * 2. 已提交 `userInput` 交互节点里经 `refreshSubmittedFormInteractiveValues` 回填的 `inputForm.value`。
 *
 * 合并策略：
 * - `responseData`：仅对 `dataId === responseChatId` 的 AI 消息，把 current 中多出的节点响应追加进去（去重）；
 * - 交互值：优先按 `dataId` 匹配 current AI record；匹配不到时，从所有 current AI record 中
 *   按 `areSameInteractive` 身份规则寻找已提交交互并覆盖 completed 里的空值。
 *
 * 若 current 侧既无 replay `responseData` 也无交互态，直接返回 completed records，避免无意义遍历。
 */
export const mergeResumeCompletedChatRecords = ({
  currentRecords,
  completedRecords,
  responseChatId
}: {
  currentRecords: ChatSiteItemType[];
  completedRecords: ChatSiteItemType[];
  responseChatId: string;
}) => {
  const currentAiRecordMap = new Map(
    currentRecords
      .filter(
        (item): item is Extract<ChatSiteItemType, { obj: ChatRoleEnum.AI }> =>
          item.obj === ChatRoleEnum.AI && !!item.dataId
      )
      .map((item) => [item.dataId as string, item])
  );
  const currentAiRecord = currentAiRecordMap.get(responseChatId);
  const resumedResponseData = currentAiRecord?.responseData;
  const hasCurrentInteractive = Array.from(currentAiRecordMap.values()).some((record) =>
    record.value.some((value) => value.interactive)
  );
  if (!resumedResponseData?.length && !hasCurrentInteractive) {
    return completedRecords;
  }

  return completedRecords.map((item) => {
    if (item.obj !== ChatRoleEnum.AI) return item;
    const matchedCurrentAiRecord = item.dataId ? currentAiRecordMap.get(item.dataId) : undefined;
    const shouldMergeResponseData = item.dataId === responseChatId;
    const currentValuesForInteractiveMerge = matchedCurrentAiRecord
      ? matchedCurrentAiRecord.value
      : Array.from(currentAiRecordMap.values()).flatMap((record) => record.value);

    if (!currentValuesForInteractiveMerge.length && !shouldMergeResponseData) return item;

    const mergedResponseData =
      shouldMergeResponseData && resumedResponseData?.length
        ? mergeNodeResponseDataByIdAndParent(
            resumedResponseData.reduce<ChatHistoryItemResType[]>(
              (responses, resumedItem) => appendNodeResponseByParent(responses, resumedItem),
              item.responseData || []
            )
          )
        : item.responseData;

    return {
      ...item,
      value: mergeSubmittedFormValues({
        completedValues: item.value,
        currentValues: currentValuesForInteractiveMerge
      }),
      responseData: mergedResponseData
    };
  });
};

/**
 * 恢复流 replay 交互节点时，判断是否应 append 到 AI record.value。
 *
 * 核心约束：同一 Ask/Preview 只保留一份问题；已 submitted 的同一表单也不重复追加。
 * 若 existing 中已有同一身份且已 submitted 的表单交互，
 * 则跳过 incoming 的未提交副本，避免空表单覆盖已回填的文件/字段值。
 * 不同身份交互，或同身份但 existing 尚未 submitted（例如中间插入了确认文本），仍允许 append。
 */
export const shouldAppendResumeInteractive = ({
  existingValues,
  incomingInteractive
}: {
  existingValues: AIChatItemValueItemType[];
  incomingInteractive: ClientInteractiveCard;
}) => {
  const incomingCard = parseClientInteractiveCard(incomingInteractive);
  if (!incomingCard) return false;

  const matchedExistingCard = existingValues
    .map((value) => parseClientInteractiveCard(value.interactive))
    .findLast((card): card is ClientInteractiveCard =>
      Boolean(card && areSameInteractive(card, incomingCard))
    );

  if (!matchedExistingCard) return true;

  if (isAskInteractive(matchedExistingCard)) return false;
  return !isSubmittedFormInteractive(matchedExistingCard);
};

const isProvisionalOrLegacyAskCard = (
  card: Extract<ClientInteractiveCard, { type: 'agentAsk' | 'workflowBuilderPreview' }>
) => !card.interruptId || card.interruptId === card.params.toolCallId;

/** 判断两个扁平交互卡片是否属于同一交互中断（优先比较 interruptId，仅当至少一方为旧版/临时占位卡时按 toolCallId 兜底去重）。 */
const areSameInteractive = (a: ClientInteractiveCard, b: ClientInteractiveCard) => {
  if (a.type !== b.type) return false;
  if (a.interruptId === b.interruptId) return true;

  // 双方均持有不同正式 interruptId 时属于独立并行中断（如双 Agent 均发出 call_0），严禁按 toolCallId 误判同卡。
  if (isAgentAskInteractive(a) && isAgentAskInteractive(b)) {
    return (
      Boolean(a.params.toolCallId) &&
      a.params.toolCallId === b.params.toolCallId &&
      (isProvisionalOrLegacyAskCard(a) || isProvisionalOrLegacyAskCard(b))
    );
  }
  if (a.type === 'workflowBuilderPreview' && b.type === 'workflowBuilderPreview') {
    return (
      Boolean(a.params.toolCallId) &&
      a.params.toolCallId === b.params.toolCallId &&
      (isProvisionalOrLegacyAskCard(a) || isProvisionalOrLegacyAskCard(b))
    );
  }

  return false;
};

/** 已提交交互不能被恢复流重放的未提交快照覆盖。 */
const isSubmittedFormInteractive = (
  interactive: ClientInteractiveCard
): interactive is Extract<ClientInteractiveCard, { type: 'userInput' }> =>
  interactive.type === 'userInput' && interactive.status === 'submitted';

/**
 * 将 current 侧已提交的表单交互写回 completed 侧同身份交互节点。
 * completed record 持久化后 `inputForm.value` 可能为空（尤其 fileSelect URL 数组），
 * 而恢复流 replay 期间已在 current record 中 hydrate 过，此处防止覆盖时丢失。
 */
const mergeSubmittedFormValues = ({
  completedValues,
  currentValues
}: {
  completedValues: AIChatItemValueItemType[];
  currentValues: AIChatItemValueItemType[];
}) => {
  const currentSubmittedInteractives = currentValues
    .map((value) => parseClientInteractiveCard(value.interactive))
    .filter((card): card is Extract<ClientInteractiveCard, { type: 'userInput' }> =>
      Boolean(card && isSubmittedFormInteractive(card))
    );

  if (!currentSubmittedInteractives.length) return completedValues;

  let hasUpdated = false;
  const nextValues = completedValues.map((value) => {
    const completedCard = parseClientInteractiveCard(value.interactive);
    if (!completedCard || completedCard.type !== 'userInput') {
      return value;
    }

    const currentInteractive = currentSubmittedInteractives.find((interactive) =>
      areSameInteractive(interactive, completedCard)
    );
    if (!currentInteractive) return value;

    hasUpdated = true;
    return {
      ...value,
      interactive: currentInteractive
    };
  });

  return hasUpdated ? nextValues : completedValues;
};
