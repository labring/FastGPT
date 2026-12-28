import { type MutableRefObject, useEffect, useMemo, useRef } from 'react';
import { cloneDeep } from 'lodash-es';
import { useContextSelector } from 'use-context-selector';
import { useTranslation } from 'next-i18next';
import { useMemoizedFn } from 'ahooks';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType,
  SandboxStatusPhase,
  UserChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatStatusEnum
} from '@fastgpt/global/core/chat/constants';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import {
  appendNodeResponseByParent,
  mergeNodeResponseDataByIdAndParent
} from '@fastgpt/global/core/chat/utils/mergeNode';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { AuxiliaryGenerationEventEnum } from '@fastgpt/global/core/ai/auxiliaryGeneration/constants';
import { isChatEntryModerationError } from '@fastgpt/global/core/chat/error';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import { WorkflowRuntimeContext } from '../../context/workflowRuntimeContext';
import { ChatBoxContext } from '../Provider';
import { formatChatValue2InputType, stripChatValueFileUrls } from '../utils/chatValue';
import {
  refreshSubmittedFormInteractiveValues,
  resolveInteractiveResponseChatItemId,
  rewriteHistoriesByInteractiveResponse
} from '../utils/interactive';
import {
  findAllActivePendingInteractives,
  isPendingInteractiveCard,
  parseClientInteractiveCard
} from '../utils/interactiveCard';
import { getLastAiDataId } from '../utils/resume';
import { applyChatStreamEvent } from '../utils/streamValues';
import { isTerminalToolWithoutSubAgentRef } from '../utils/subAgentStreamStore';
import { formatChatRequestVariables } from '../utils/requestVariables';
import {
  createStreamRenderScheduler,
  shouldScheduleStreamRender
} from '../utils/streamRenderScheduler';
import type {
  ChatSiteItemType,
  ChatBoxInputType,
  SendPromptFnType,
  ChatGeneratingConflictRecovery,
  ChatStreamDisconnectRecovery
} from '../type';
import type { StartChatFnProps, SubAgentStreamMessage, generatingMessageProps } from '../../type';
import type { ResolvedChatAuthTargetInput } from '@/web/core/chat/type';
import { useChatAuthApiTarget } from '@/web/core/chat/utils';
import { getChatItemErrorText } from '@/global/core/chat/utils';
import {
  isChatGeneratingError,
  getChatGeneratingConflictData,
  safeAbortController,
  shouldRestoreSubmittedChatInput
} from '../utils/generate';

import type { ChatInputSubmission } from '@/web/core/chat/inputDraft/useChatInputDraft';

type HumanChatSiteItemType = Extract<ChatSiteItemType, { obj: ChatRoleEnum.Human }>;

type NotifyChatGenerateStatusChange = (
  status: ChatGenerateStatusEnum,
  options?: {
    hasBeenRead?: boolean;
    targetSourceKey?: string;
    targetChatId?: string;
    title?: string;
  }
) => void;

type FinishChatGenerateStatus = (params: {
  status: ChatGenerateStatusEnum;
  finishedInActiveChat: boolean;
  targetChatTarget?: ResolvedChatAuthTargetInput;
  targetSourceKey?: string;
  targetChatId?: string;
  shouldUpdateChatBoxData?: (state: {
    sourceKey?: string;
    appId?: string;
    chatId?: string;
  }) => boolean;
}) => void;

const STREAM_RENDER_MIN_INTERVAL_MS = 50;
const STREAM_RENDER_MAX_INTERVAL_MS = 96;
const STREAM_RENDER_TARGET_TAIL_LENGTH = 256;

type QueuedGeneratingMessage = generatingMessageProps & {
  autoTTSResponse?: boolean;
};

type UseChatGenerateProps = {
  onStartChat?: (e: StartChatFnProps) => Promise<{ responseText: string; isNewChat?: boolean }>;
  onGeneratingMessage?: (message: generatingMessageProps) => void;
  isRoundPending: boolean;
  chatControllerRef: MutableRefObject<AbortController>;
  questionGuideControllerRef: MutableRefObject<AbortController>;
  pluginControllerRef: MutableRefObject<AbortController>;
  resumeControllerRef: MutableRefObject<AbortController | undefined>;
  resumedChatTargetRef: MutableRefObject<string | undefined>;
  activeSourceKeyRef: MutableRefObject<string | undefined>;
  activeChatIdRef: MutableRefObject<string | undefined>;
  TextareaDom: MutableRefObject<HTMLTextAreaElement | null>;
  captureSubmittedInput: (input: ChatBoxInputType) => ChatInputSubmission;
  isSubmittedInputCurrent: (submission: ChatInputSubmission) => boolean;
  clearSubmittedInput: (submission: ChatInputSubmission) => void;
  restoreSubmittedInput: (submission: ChatInputSubmission) => void;
  setQuestionGuide: (guides: string[]) => void;
  createQuestionGuide: () => Promise<void>;
  scrollToBottom: (behavior?: 'smooth' | 'auto', delay?: number) => void;
  generatingScroll: (force?: boolean) => void;
  notifyChatGenerateStatusChange: NotifyChatGenerateStatusChange;
  finishChatGenerateStatus: FinishChatGenerateStatus;
  onChatGeneratingConflict?: (recovery: ChatGeneratingConflictRecovery) => void;
  onStreamDisconnected?: (recovery: ChatStreamDisconnectRecovery) => boolean;
};

const isAbortByLeave = (reason: unknown) => {
  return reason === 'leave' || (reason instanceof Error && reason.message === 'leave');
};

type AiBubbleBaselineSnapshot = {
  dataId: string;
  value: AIChatItemValueItemType[];
  responseData: ChatHistoryItemResType[];
  durationSeconds?: number;
};

export type CaptureActiveAiBubbleBaselineOptions = {
  targetAiDataId?: string;
  record?: ChatSiteItemType;
  force?: boolean;
};

const isEmptyTextPlaceholderOnly = (values: readonly AIChatItemValueItemType[]): boolean =>
  values.length === 1 &&
  values[0].text !== undefined &&
  values[0].text !== null &&
  !values[0].text.content &&
  !values[0].reasoning &&
  !values[0].interactive &&
  !values[0].tools?.length &&
  !values[0].tool &&
  !values[0].skills?.length &&
  !values[0].plan;

/**
 * 构造 `streamReset` / 断流重连首帧重置后的 AI 气泡 `value`：
 * - 回滚至本轮基线快照（全新轮为空占位、`submit` 续跑保留暂停前文本/已回复卡/兄弟待办卡）；
 * - 同步保活当前气泡内已有的活跃 `interactive` 项（按 `interruptId` 去重、绝不把已提交/已过期降级回 `pending`），
 *   避免重连追帧清空 `mountedDockCards` 卸载 `<PendingInterruptDock />` 销毁未提交表单草稿与选中状态。
 */
const buildResetAiBubbleValue = ({
  baselineValue,
  currentValue
}: {
  baselineValue: readonly AIChatItemValueItemType[];
  currentValue: readonly AIChatItemValueItemType[];
}): AIChatItemValueItemType[] => {
  const nextValues = cloneDeep([...baselineValue]);
  const baselineIndexByInterruptId = new Map<string, number>();
  nextValues.forEach((entry, index) => {
    const id = !entry.displayOnly ? entry.interactive?.interruptId : undefined;
    if (id) baselineIndexByInterruptId.set(id, index);
  });

  const extraActiveInteractiveEntries: AIChatItemValueItemType[] = [];
  const extraIndexByInterruptId = new Map<string, number>();
  for (const entry of currentValue) {
    if (entry.displayOnly || !entry.interactive) continue;
    const currentCard = parseClientInteractiveCard(entry.interactive);
    if (!currentCard) continue;

    const baselineIndex = baselineIndexByInterruptId.get(currentCard.interruptId);
    if (baselineIndex !== undefined) {
      const existingCard = parseClientInteractiveCard(nextValues[baselineIndex].interactive);
      if (
        existingCard &&
        isPendingInteractiveCard(existingCard) &&
        !isPendingInteractiveCard(currentCard)
      ) {
        nextValues[baselineIndex] = {
          ...nextValues[baselineIndex],
          interactive: cloneDeep(entry.interactive)
        };
      }
      continue;
    }

    const extraIndex = extraIndexByInterruptId.get(currentCard.interruptId);
    if (extraIndex !== undefined) {
      const existingExtraCard = parseClientInteractiveCard(
        extraActiveInteractiveEntries[extraIndex].interactive
      );
      if (
        existingExtraCard &&
        isPendingInteractiveCard(existingExtraCard) &&
        !isPendingInteractiveCard(currentCard)
      ) {
        extraActiveInteractiveEntries[extraIndex] = {
          interactive: cloneDeep(entry.interactive)
        };
      }
      continue;
    }

    if (isPendingInteractiveCard(currentCard) || currentCard.status === 'submitted') {
      extraIndexByInterruptId.set(currentCard.interruptId, extraActiveInteractiveEntries.length);
      extraActiveInteractiveEntries.push({ interactive: cloneDeep(entry.interactive) });
    }
  }

  if (extraActiveInteractiveEntries.length === 0) {
    return nextValues.length > 0 ? nextValues : [{ text: { content: '' } }];
  }
  if (isEmptyTextPlaceholderOnly(nextValues)) {
    return [...extraActiveInteractiveEntries, { text: { content: '' } }];
  }
  return [...nextValues, ...extraActiveInteractiveEntries];
};

/**
 * 管理 ChatBox 的普通发送和 SSE 增量生成流程。
 *
 * 这个 hook 承接原 `ChatBox/index.tsx` 中最核心的运行时逻辑：
 * - `generatingMessage`：按 SSE event 增量更新最后一条 AI 消息。
 * - `sendPrompt`：校验输入、创建 human/AI placeholder、调用 `onStartChat`、处理完成和失败。
 * - `abortRequest`：统一中断 chat、question guide、plugin 和 resume 请求，用于服务端确认停止后的本地中断及页面生命周期清理。
 *
 * 输入约定：
 * - refs 仍由 ChatBox 持有，保证页面切换、恢复生成等生命周期清理共用同一组 controller。
 * - 输入快照、草稿清理、失败恢复、问题引导和滚动由基础 hook 提供，本 hook 只编排生成流程。
 * - `notifyChatGenerateStatusChange` 只负责把生成状态变化抛给外部，不感知侧栏历史等外部模型。
 *
 * 边界行为：
 * - `generatingMessage` 仍只更新最后一条 AI 消息；如果最后一条不是 AI，则直接跳过。
 * - 普通生成和恢复流都先通知业务事件回调，避免恢复时遗漏表单配置等聊天内容以外的事件。
 * - Ask/Preview 回复会新建 user/AI 轮次并回写旧交互状态；表单等 submit 交互继续使用原 AI。
 * - 发送失败且后端没有返回 `responseText` 时恢复用户输入，并回滚本轮 human/AI placeholder。
 * - `abortRequest('leave')` 后无论流正常返回或抛错，都保留服务端生成状态，不更新当前会话。
 * - 刷新销毁页面时也按 leave 中断本地订阅，避免浏览器断流错误回填已发送的草稿。
 */
export const useChatGenerate = ({
  onStartChat,
  onGeneratingMessage,
  isRoundPending,
  chatControllerRef,
  questionGuideControllerRef,
  pluginControllerRef,
  resumeControllerRef,
  resumedChatTargetRef,
  activeSourceKeyRef,
  activeChatIdRef,
  TextareaDom,
  captureSubmittedInput,
  isSubmittedInputCurrent,
  clearSubmittedInput,
  restoreSubmittedInput,
  setQuestionGuide,
  createQuestionGuide,
  scrollToBottom,
  generatingScroll,
  notifyChatGenerateStatusChange,
  finishChatGenerateStatus,
  onChatGeneratingConflict,
  onStreamDisconnected
}: UseChatGenerateProps) => {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { isPc } = useSystem();
  const { setNotSufficientModalType } = useSystemStore();

  const setChatBoxData = useContextSelector(ChatItemContext, (v) => v.setChatBoxData);
  const variablesForm = useContextSelector(ChatItemContext, (v) => v.variablesForm);
  const resetVariables = useContextSelector(ChatItemContext, (v) => v.resetVariables);
  const chatRecords = useContextSelector(ChatRecordContext, (v) => v.chatRecords);
  const setChatRecords = useContextSelector(ChatRecordContext, (v) => v.setChatRecords);
  const sourceKey = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceKey);
  const chatId = useContextSelector(WorkflowRuntimeContext, (v) => v.chatId);
  const variableList = useContextSelector(ChatBoxContext, (v) => v.variableList);
  const startSegmentedAudio = useContextSelector(ChatBoxContext, (v) => v.startSegmentedAudio);
  const finishSegmentedAudio = useContextSelector(ChatBoxContext, (v) => v.finishSegmentedAudio);
  const setAudioPlayingChatId = useContextSelector(ChatBoxContext, (v) => v.setAudioPlayingChatId);
  const splitText2Audio = useContextSelector(ChatBoxContext, (v) => v.splitText2Audio);
  const sourceTarget = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceTarget);
  const outLinkAuthData = useContextSelector(WorkflowRuntimeContext, (v) => v.outLinkAuthData);
  const subAgentStreamStore = useContextSelector(ChatBoxContext, (v) => v.subAgentStreamStore);
  const chatAuthTarget = useChatAuthApiTarget({ sourceTarget, outLinkAuthData });

  const generatingMessageQueueRef = useRef<QueuedGeneratingMessage[]>([]);
  const subAgentMessageQueueRef = useRef<SubAgentStreamMessage[]>([]);
  // 按单调递增 epoch 对 `streamReset` 控制事件去重，切会话或新一轮发送时清零。
  const lastAppliedResetEpochRef = useRef(0);
  // 按 responseChatId 记录本轮开始前的 AI 气泡基线快照（供 `resetActiveAiBubble` 无损回滚）。
  const aiBubbleBaselineRef = useRef<AiBubbleBaselineSnapshot | undefined>(undefined);
  // React 状态提交前也要同步锁住发送，避免同一渲染周期创建两条本地生成流。
  const chatRequestActiveRef = useRef(false);
  const activeStreamPromiseRef = useRef<Promise<void>>();

  const applyGeneratingMessage = useMemoizedFn(
    (state: ChatSiteItemType[], message: QueuedGeneratingMessage) => {
      const {
        event,
        status,
        name,
        sandboxStatus,
        variables,
        nodeResponse,
        durationSeconds,
        autoTTSResponse
      } = message;
      const histories = nodeResponse?.formInputResult
        ? refreshSubmittedFormInteractiveValues({
            histories: state,
            nodeResponse
          })
        : state;

      return histories.map((item, index) => {
        if (index !== histories.length - 1) return item;
        if (item.obj !== ChatRoleEnum.AI) return item;

        if (autoTTSResponse) {
          splitText2Audio(formatChatValue2InputType(item.value).text || '');
        }

        if (event === SseResponseEventEnum.flowNodeResponse && nodeResponse) {
          return {
            ...item,
            responseData: appendNodeResponseByParent(item.responseData, nodeResponse)
          };
        }
        if (event === AuxiliaryGenerationEventEnum.status && status) {
          if (status === 'finish') {
            return {
              ...item,
              status: ChatStatusEnum.loading,
              moduleName: name || item.moduleName
            };
          }

          return {
            ...item,
            status,
            moduleName: name || item.moduleName
          };
        }
        if (event === SseResponseEventEnum.flowNodeStatus && status) {
          return {
            ...item,
            status,
            moduleName: name
          };
        }
        if (event === SseResponseEventEnum.sandboxStatus && sandboxStatus) {
          const getSandboxPhaseLabel = (): string => {
            const { phase, isWarmStart, skillName, message: statusMsg } = sandboxStatus;
            const phaseLabelMap: Record<Exclude<SandboxStatusPhase, 'ready' | 'failed'>, string> = {
              checkExisting: t('chat:sandbox_status_checkExisting'),
              connecting: t('chat:sandbox_status_connecting'),
              fetchSkills: t('chat:sandbox_status_fetchSkills'),
              creatingContainer: t('chat:sandbox_status_creatingContainer'),
              deployingSkills: t('chat:sandbox_status_deployingSkills', {
                skillName: skillName ?? ''
              }),
              downloadingPackage: t('chat:sandbox_status_downloadingPackage'),
              uploadingPackage: t('chat:sandbox_status_uploadingPackage'),
              extractingPackage: t('chat:sandbox_status_extractingPackage'),
              lazyInit: t('chat:sandbox_status_lazyInit'),
              upgrading: t('chat:sandbox_status_upgrading')
            };

            if (phase === 'ready') {
              return isWarmStart
                ? t('chat:sandbox_status_ready_warm')
                : t('chat:sandbox_status_ready_cold');
            }
            if (phase === 'failed') {
              return statusMsg
                ? t('chat:sandbox_status_failed_with_message', { message: statusMsg })
                : t('chat:sandbox_status_failed');
            }

            return phaseLabelMap[phase];
          };
          return {
            ...item,
            status: 'loading' as const,
            moduleName: getSandboxPhaseLabel()
          };
        }
        if (event === SseResponseEventEnum.updateVariables && variables) {
          resetVariables({ variables });
          return item;
        }
        if (event === SseResponseEventEnum.workflowDuration && durationSeconds) {
          return {
            ...item,
            durationSeconds: item.durationSeconds
              ? +(item.durationSeconds + durationSeconds).toFixed(2)
              : durationSeconds
          };
        }

        const nextValue = applyChatStreamEvent(item.value, message);
        if (nextValue !== item.value) {
          return {
            ...item,
            value: nextValue
          };
        }

        return item;
      });
    }
  );

  const commitGeneratingMessageQueue = useMemoizedFn(() => {
    const queue = generatingMessageQueueRef.current;
    const subQueue = subAgentMessageQueueRef.current;
    if (queue.length === 0 && subQueue.length === 0) return false;

    if (subQueue.length > 0) {
      subAgentMessageQueueRef.current = [];
      subAgentStreamStore.applyEvents(subQueue);
    }

    if (queue.length > 0) {
      generatingMessageQueueRef.current = [];
      setChatRecords((state) =>
        queue.reduce((histories, message) => applyGeneratingMessage(histories, message), state)
      );

      generatingScroll(queue.some((message) => message.event === SseResponseEventEnum.interactive));
    }

    return true;
  });
  const getStreamRenderInterval = useMemoizedFn(() => {
    const queuedTextLength = generatingMessageQueueRef.current.reduce(
      (length, message) =>
        length + (message.text?.length || 0) + (message.reasoningText?.length || 0),
      0
    );
    const lastChatRecord = chatRecords[chatRecords.length - 1];
    const currentText =
      lastChatRecord?.obj === ChatRoleEnum.AI
        ? formatChatValue2InputType(lastChatRecord.value).text || ''
        : '';
    const lastBlockStart = currentText.lastIndexOf('\n\n');
    const activeTailLength = currentText.length - (lastBlockStart >= 0 ? lastBlockStart + 2 : 0);
    const renderLoad = Math.min(
      Math.max(activeTailLength, queuedTextLength),
      STREAM_RENDER_TARGET_TAIL_LENGTH
    );

    // 长 block 的 parse/layout 成本更高，逐步降低提交频率；短文本仍保持约 20Hz。
    return Math.round(
      STREAM_RENDER_MIN_INTERVAL_MS +
        (renderLoad / STREAM_RENDER_TARGET_TAIL_LENGTH) *
          (STREAM_RENDER_MAX_INTERVAL_MS - STREAM_RENDER_MIN_INTERVAL_MS)
    );
  });
  const streamRenderScheduler = useMemo(
    () =>
      createStreamRenderScheduler({
        onFlush: commitGeneratingMessageQueue,
        intervalMs: getStreamRenderInterval
      }),
    [commitGeneratingMessageQueue, getStreamRenderInterval]
  );
  const flushGeneratingMessageQueue = useMemoizedFn(() => {
    streamRenderScheduler.flush();
  });
  const cancelGeneratingMessageQueue = useMemoizedFn(() => {
    streamRenderScheduler.cancel();
    generatingMessageQueueRef.current = [];
    subAgentMessageQueueRef.current = [];
  });
  const resetStreamEpochTracker = useMemoizedFn(() => {
    lastAppliedResetEpochRef.current = 0;
  });

  const captureActiveAiBubbleBaseline = useMemoizedFn(
    (options?: CaptureActiveAiBubbleBaselineOptions) => {
      const captureFromRecords = (records: readonly ChatSiteItemType[]) => {
        const candidate =
          options?.record ??
          (options?.targetAiDataId
            ? [...records]
                .reverse()
                .find(
                  (item) => item.obj === ChatRoleEnum.AI && item.dataId === options.targetAiDataId
                )
            : records.at(-1));
        if (!candidate || candidate.obj !== ChatRoleEnum.AI || !candidate.dataId) return;
        if (options?.targetAiDataId && candidate.dataId !== options.targetAiDataId) return;
        if (!options?.force && aiBubbleBaselineRef.current?.dataId === candidate.dataId) return;
        aiBubbleBaselineRef.current = {
          dataId: candidate.dataId,
          value: cloneDeep(candidate.value),
          responseData: cloneDeep(candidate.responseData ?? []),
          durationSeconds: candidate.durationSeconds
        };
      };

      if (options?.record) {
        captureFromRecords([]);
        return;
      }

      // 通过状态队列读取 React 最新已排队记录，规避 use-context-selector 跨层同步滞后 1 帧读到未提交旧值；原样返回 state 不触发多余重渲染。
      setChatRecords((state) => {
        captureFromRecords(state);
        return state;
      });
    }
  );

  /** 静默重置当前正在生成的 AI 气泡（供 `streamReset` 续跑与断流重连 `/resume` 首次追平共用，防止重放内容重复拼接）。 */
  const resetActiveAiBubble = useMemoizedFn((targetAiDataId?: string) => {
    cancelGeneratingMessageQueue();
    subAgentStreamStore.reset();
    setChatRecords((state) => {
      const lastIndex = state.length - 1;
      const lastItem = state[lastIndex];
      if (!lastItem || lastItem.obj !== ChatRoleEnum.AI) return state;
      if (targetAiDataId && lastItem.dataId !== targetAiDataId) return state;
      const baseline =
        lastItem.dataId && aiBubbleBaselineRef.current?.dataId === lastItem.dataId
          ? aiBubbleBaselineRef.current
          : undefined;
      const nextValue = buildResetAiBubbleValue({
        baselineValue: baseline?.value ?? [{ text: { content: '' } }],
        currentValue: lastItem.value
      });
      return state.map((item, index) =>
        index !== lastIndex
          ? item
          : {
              ...lastItem,
              value: nextValue,
              responseData: baseline ? cloneDeep(baseline.responseData) : [],
              durationSeconds: baseline?.durationSeconds,
              moduleName: undefined,
              errorMsg: undefined,
              status: ChatStatusEnum.loading
            }
      );
    });
  });

  useEffect(() => {
    lastAppliedResetEpochRef.current = 0;
    aiBubbleBaselineRef.current = undefined;
  }, [sourceKey, chatId]);

  /** 子 Agent 事件全程走独立队列与 subAgentStreamStore，零触碰根 chatRecords 与滚动。 */
  const handleSubAgentMessage = useMemoizedFn((event: SubAgentStreamMessage) => {
    if (!shouldScheduleStreamRender(event.message.event)) {
      const batch = subAgentMessageQueueRef.current;
      subAgentMessageQueueRef.current = [];
      batch.push(event);
      subAgentStreamStore.applyEvents(batch);
      return;
    }
    subAgentMessageQueueRef.current.push(event);
    streamRenderScheduler.schedule();
  });

  const generatingMessage = useMemoizedFn(
    (message: generatingMessageProps & { autoTTSResponse?: boolean }) => {
      if (message.event === SseResponseEventEnum.streamReset) {
        const nextEpoch = typeof message.epoch === 'number' ? message.epoch : 0;
        if (nextEpoch > 0 && nextEpoch <= lastAppliedResetEpochRef.current) {
          return;
        }
        if (nextEpoch > 0) {
          lastAppliedResetEpochRef.current = nextEpoch;
        }
        onGeneratingMessage?.(message);
        resetActiveAiBubble();
        return;
      }
      if (message.event === SseResponseEventEnum.subAgentEvent) {
        if (message.subAgent) handleSubAgentMessage(message.subAgent);
        return;
      }

      onGeneratingMessage?.(message);

      if (message.event === SseResponseEventEnum.chatTitle && message.title) {
        setChatBoxData((state) =>
          state.sourceKey === sourceKey && state.chatId === chatId
            ? {
                ...state,
                title: message.title
              }
            : state
        );
        notifyChatGenerateStatusChange(ChatGenerateStatusEnum.generating, {
          title: message.title,
          targetSourceKey: sourceKey,
          targetChatId: chatId
        });
        return;
      }

      if (!shouldScheduleStreamRender(message.event)) {
        // 无 subAgentRef 的终态 toolResponse 先丢弃同路径未提交缓冲，再清理已入库实时轨迹，防止审核拦截内容残留至刷新前。
        const retractedToolId =
          message.event === SseResponseEventEnum.toolResponse &&
          isTerminalToolWithoutSubAgentRef(message.tool)
            ? message.tool.id
            : undefined;
        if (retractedToolId && subAgentMessageQueueRef.current.length > 0) {
          subAgentMessageQueueRef.current = subAgentMessageQueueRef.current.filter(
            (item) => item.toolCallPath[0] !== retractedToolId
          );
        }

        // 先提交之前的文本，保证工具和状态事件与 SSE 到达顺序一致。
        streamRenderScheduler.flush();
        if (retractedToolId) {
          subAgentStreamStore.clearPath([retractedToolId]);
        }
        setChatRecords((state) => applyGeneratingMessage(state, message));
        generatingScroll(message.event === SseResponseEventEnum.interactive);
        return;
      }

      generatingMessageQueueRef.current.push(message);
      streamRenderScheduler.schedule();
    }
  );

  useEffect(() => {
    return () => {
      cancelGeneratingMessageQueue();
    };
  }, [cancelGeneratingMessageQueue]);

  const abortRequest = useMemoizedFn((reason: string = 'stop') => {
    if (reason === 'leave') {
      cancelGeneratingMessageQueue();
    }
    const abortReason = new Error(reason);
    safeAbortController(chatControllerRef.current, abortReason);
    safeAbortController(questionGuideControllerRef.current, abortReason);
    safeAbortController(pluginControllerRef.current, abortReason);
    safeAbortController(resumeControllerRef.current, abortReason);
  });

  /** 获取点击停止瞬间正在执行的生成请求控制器与收敛 Promise，避免切会话后误读新会话 ref。 */
  const getActiveGenerateStopTarget = useMemoizedFn(() => ({
    controllers: [chatControllerRef.current, questionGuideControllerRef.current],
    streamPromise: activeStreamPromiseRef.current
  }));

  useEffect(() => {
    // 刷新不保证触发 React 卸载；先标记为离开，避免断流被当作发送失败而复活已清理的草稿。
    // beforeunload 可能被用户取消，往返缓存中的页面也可能恢复，只在页面销毁时断开本地订阅。
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) abortRequest('leave');
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [abortRequest]);

  const sendPrompt = useMemoizedFn<SendPromptFnType>(
    ({
      text = '',
      files = [],
      history = chatRecords,
      interactive,
      interruptId,
      interruptAnswers,
      select,
      autoTTSResponse = false,
      hideInUI = false,
      clearInput = false,
      submittedInput
    }) => {
      // 变量校验可能异步完成，发送快照必须在点击时固定，避免期间编辑的内容被清掉。
      const submission =
        submittedInput ?? (clearInput ? captureSubmittedInput({ text, files }) : undefined);
      return variablesForm.handleSubmit(
        async ({ variables = {} }) => {
          if (!onStartChat) return;
          if (
            activeSourceKeyRef.current !== sourceKey ||
            activeChatIdRef.current !== chatId ||
            (submission && !isSubmittedInputCurrent(submission))
          )
            return;
          if (isRoundPending || chatRequestActiveRef.current) {
            if (!hideInUI) {
              toast({
                title: t('chat:is_chatting'),
                status: 'warning'
              });
            }
            return;
          }

          safeAbortController(questionGuideControllerRef.current, new Error('stop'));

          text = text.trim();

          if (
            !text &&
            files.length === 0 &&
            !select &&
            !(interruptAnswers && interruptAnswers.length > 0)
          ) {
            toast({
              title: t('chat:content_empty'),
              status: 'warning'
            });
            return;
          }

          const requestVariables = formatChatRequestVariables({ variableList, variables });

          const humanChatId = getNanoid(24);
          const currentChatTarget = chatAuthTarget;
          const responseChatId = resolveInteractiveResponseChatItemId({
            histories: history,
            interactive,
            responseChatItemId: getNanoid(24)
          });
          const previousAiDataId = getLastAiDataId(history);
          lastAppliedResetEpochRef.current = 0;
          chatRequestActiveRef.current = true;
          try {
            if (autoTTSResponse) {
              await startSegmentedAudio();
              setAudioPlayingChatId(responseChatId);
            }
          } catch (error) {
            chatRequestActiveRef.current = false;
            throw error;
          }

          // 音频初始化等待期间可能已离开当前会话，此时不创建消息或清理新会话输入。
          if (
            activeSourceKeyRef.current !== sourceKey ||
            activeChatIdRef.current !== chatId ||
            (submission && !isSubmittedInputCurrent(submission))
          ) {
            chatRequestActiveRef.current = false;
            if (autoTTSResponse) finishSegmentedAudio();
            return;
          }

          const currentHumanChat: HumanChatSiteItemType = {
            dataId: humanChatId,
            obj: ChatRoleEnum.Human,
            time: new Date(),
            hideInUI,
            value: [
              ...files.map((file) => ({
                file: {
                  type: file.type,
                  name: file.name,
                  url: file.url,
                  key: file.key || undefined
                }
              })),
              ...(select
                ? [{ select }]
                : text
                  ? [
                      {
                        text: {
                          content: text
                        }
                      }
                    ]
                  : [])
            ] as UserChatItemValueItemType[],
            status: ChatStatusEnum.finish
          };

          const newChatList: ChatSiteItemType[] = [
            ...history,
            currentHumanChat,
            {
              dataId: responseChatId,
              obj: ChatRoleEnum.AI,
              value: [
                {
                  text: {
                    content: ''
                  }
                }
              ],
              status: ChatStatusEnum.loading
            }
          ];

          resumedChatTargetRef.current = `${sourceKey}:${chatId}`;

          setChatBoxData((state) =>
            state.sourceKey === sourceKey && state.chatId === chatId
              ? {
                  ...state,
                  chatGenerateStatus: ChatGenerateStatusEnum.generating,
                  hasBeenRead: false
                }
              : state
          );
          notifyChatGenerateStatusChange(ChatGenerateStatusEnum.generating, {
            hasBeenRead: false,
            targetSourceKey: sourceKey,
            targetChatId: chatId
          });

          const nextChatRecords = interactive
            ? rewriteHistoriesByInteractiveResponse({
                histories: newChatList,
                interactive,
                interactiveVal: text,
                interruptAnswers
              })
            : newChatList;
          const nextTargetAi = nextChatRecords.at(-1);
          aiBubbleBaselineRef.current =
            nextTargetAi &&
            nextTargetAi.obj === ChatRoleEnum.AI &&
            nextTargetAi.dataId === responseChatId
              ? {
                  dataId: responseChatId,
                  value: cloneDeep(nextTargetAi.value),
                  responseData: cloneDeep(nextTargetAi.responseData ?? []),
                  durationSeconds: nextTargetAi.durationSeconds
                }
              : undefined;

          setChatRecords(nextChatRecords);

          if (submission) clearSubmittedInput(submission);
          setQuestionGuide([]);
          scrollToBottom('smooth', 100);

          const abortSignal = new AbortController();
          const isLeaveAborted = () =>
            abortSignal.signal.aborted && isAbortByLeave(abortSignal.signal.reason);
          let resolveActiveStream: (() => void) | undefined;
          const activeStreamPromise = new Promise<void>((resolve) => {
            resolveActiveStream = resolve;
          });
          activeStreamPromiseRef.current = activeStreamPromise;

          try {
            chatControllerRef.current = abortSignal;

            const messages = chats2GPTMessages({
              messages: newChatList.slice(0, -1).map((item) => {
                if (item.obj === ChatRoleEnum.Human) {
                  return {
                    ...item,
                    value: stripChatValueFileUrls(item.value)
                  };
                }
                return item;
              }),
              reserveId: true,
              reserveTool: true,
              reserveSelect: true
            });
            const requestInterruptId = interruptId ?? interactive?.interruptId;
            const { responseText } = await onStartChat({
              messages,
              responseChatItemId: responseChatId,
              interactive,
              ...(requestInterruptId ? { interruptId: requestInterruptId } : {}),
              ...(interruptAnswers && interruptAnswers.length > 0 ? { interruptAnswers } : {}),
              controller: abortSignal,
              generatingMessage: (e) => generatingMessage({ ...e, autoTTSResponse }),
              variables: requestVariables
            });

            // 离开只断开本地订阅，流可能正常返回；生成结果仍由服务端状态同步接管。
            if (isLeaveAborted()) return;

            flushGeneratingMessageQueue();

            let newChatHistories: ChatSiteItemType[] = [];
            aiBubbleBaselineRef.current = undefined;
            setChatRecords((state) => {
              newChatHistories = state.map((item, index) => {
                if (index !== state.length - 1) return item;

                const responseData = mergeNodeResponseDataByIdAndParent(item.responseData || []);
                if (!abortSignal?.signal?.aborted) {
                  const errorText = getChatItemErrorText(responseData)?.errorText;
                  const errorMsg = errorText ? t(errorText) : undefined;

                  return {
                    ...item,
                    status: ChatStatusEnum.finish,
                    time: new Date(),
                    responseData,
                    errorMsg
                  };
                }

                return {
                  ...item,
                  status: ChatStatusEnum.finish,
                  time: new Date(),
                  responseData
                };
              });

              if (
                findAllActivePendingInteractives(state).some(
                  ({ card }) => card.type === 'paymentPause'
                )
              ) {
                setNotSufficientModalType(TeamErrEnum.aiPointsNotEnough);
              }

              return newChatHistories;
            });

            setTimeout(() => {
              if (findAllActivePendingInteractives(newChatHistories).length === 0) {
                createQuestionGuide();
              }

              generatingScroll();
              if (isPc) {
                TextareaDom.current?.focus();
              }
            }, 100);

            if (autoTTSResponse) {
              splitText2Audio(responseText, true);
            }
            const finishedInActiveChat =
              activeSourceKeyRef.current === sourceKey && activeChatIdRef.current === chatId;
            finishChatGenerateStatus({
              status: ChatGenerateStatusEnum.done,
              finishedInActiveChat,
              targetChatTarget: currentChatTarget,
              targetSourceKey: sourceKey,
              targetChatId: chatId,
              shouldUpdateChatBoxData: (state) =>
                state.sourceKey === sourceKey && state.chatId === chatId
            });
          } catch (err: any) {
            // 浏览器刷新会先拒绝 fetch，再派发 pagehide。让出当前任务，等离页监听标记 leave，
            // 避免在页面销毁前的微任务里把已发送内容重新写入草稿；取消离页仍正常处理真实错误。
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            // 流可能将中断包装为 AbortError，需同时检查 controller 上保留的离开原因。
            if (isLeaveAborted() || isAbortByLeave(err)) return;

            if (
              onStreamDisconnected &&
              chatId &&
              err?.isTransportError === true &&
              err?.streamOpened === true
            ) {
              // 主流已建连（HTTP 200 SSE）后意外断连：仅在自动重连成功接管时丢弃本地未刷队列并保持 loading/generating 态；
              // 若接管返回 false，回落刷完队列并走常规报错收敛，避免界面永久停留在生成中。
              if (onStreamDisconnected({ responseChatItemId: responseChatId })) {
                cancelGeneratingMessageQueue();
                return;
              }
            }

            flushGeneratingMessageQueue();

            if (isChatGeneratingError(err) && onChatGeneratingConflict) {
              // 服务端已有生成任务，本轮并未真正创建；回滚占位消息与乐观基线后再恢复原有流。
              aiBubbleBaselineRef.current = undefined;
              setChatRecords(history);
              if (shouldRestoreSubmittedChatInput({ clearInput })) {
                if (submission) restoreSubmittedInput(submission);
              }
              // 暂时解除本轮发送态；恢复 hook 会用服务端记录校准当前轮并接管后续状态。
              setChatBoxData((state) =>
                state.sourceKey === sourceKey && state.chatId === chatId
                  ? {
                      ...state,
                      chatGenerateStatus: ChatGenerateStatusEnum.done
                    }
                  : state
              );
              const conflictData = getChatGeneratingConflictData(err);
              onChatGeneratingConflict({
                responseChatItemId: conflictData?.responseChatItemId,
                previousAiDataId,
                canReusePreviousAi:
                  conflictData?.reusePreviousAi ?? responseChatId === previousAiDataId
              });
              return;
            }

            const errorMsg = t(getErrText(err, t('common:core.chat.error.Chat error') as any));

            if (isChatEntryModerationError(err)) {
              // 仅在服务端明确标识入口审核拦截且尚未创建轮次时，弹出提示、回滚占位消息与乐观基线并恢复草稿输入。
              toast({
                title: errorMsg,
                status: 'warning'
              });
              aiBubbleBaselineRef.current = undefined;
              setChatRecords(history);
              if (shouldRestoreSubmittedChatInput({ clearInput })) {
                if (submission) restoreSubmittedInput(submission);
              }
              const finishedInActiveChat =
                activeSourceKeyRef.current === sourceKey && activeChatIdRef.current === chatId;
              finishChatGenerateStatus({
                status: ChatGenerateStatusEnum.done,
                finishedInActiveChat,
                targetChatTarget: currentChatTarget,
                targetSourceKey: sourceKey,
                targetChatId: chatId,
                shouldUpdateChatBoxData: (state) =>
                  state.sourceKey === sourceKey && state.chatId === chatId
              });
              return;
            }

            aiBubbleBaselineRef.current = undefined;
            setChatRecords((state) =>
              state.map((item, index) => {
                if (index !== state.length - 1) return item;
                return {
                  ...item,
                  time: new Date(),
                  status: ChatStatusEnum.finish,
                  errorMsg
                };
              })
            );

            if (
              shouldRestoreSubmittedChatInput({
                clearInput,
                responseText: err?.responseText
              })
            ) {
              if (submission) restoreSubmittedInput(submission);
            }

            const finishedInActiveChat =
              activeSourceKeyRef.current === sourceKey && activeChatIdRef.current === chatId;
            finishChatGenerateStatus({
              status: ChatGenerateStatusEnum.done,
              finishedInActiveChat,
              targetChatTarget: currentChatTarget,
              targetSourceKey: sourceKey,
              targetChatId: chatId,
              shouldUpdateChatBoxData: (state) =>
                state.sourceKey === sourceKey && state.chatId === chatId
            });
          } finally {
            chatRequestActiveRef.current = false;
            resolveActiveStream?.();
            if (activeStreamPromiseRef.current === activeStreamPromise) {
              activeStreamPromiseRef.current = undefined;
            }
            if (autoTTSResponse) {
              finishSegmentedAudio();
            }
          }
        },
        () => {}
      )();
    }
  );

  return {
    abortRequest,
    getActiveGenerateStopTarget,
    flushGeneratingMessages: flushGeneratingMessageQueue,
    captureActiveAiBubbleBaseline,
    resetActiveAiBubble,
    resetStreamEpochTracker,
    generatingMessage,
    sendPrompt
  };
};
