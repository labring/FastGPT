import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useDocumentVisibility, useLatest, useMemoizedFn, useUpdateEffect } from 'ahooks';
import { useContextSelector } from 'use-context-selector';
import { useTranslation } from 'next-i18next';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { getErrText } from '@fastgpt/global/common/error/utils';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatStatusEnum
} from '@fastgpt/global/core/chat/constants';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { mergeNodeResponseDataByIdAndParent } from '@fastgpt/global/core/chat/utils/mergeNode';
import { streamResumeFetch, type ResumeStreamErrorType } from '@/web/common/api/fetch';
import {
  createExponentialReconnectController,
  subscribeNetworkChangeOnce
} from '@/web/common/utils/reconnectBackoff';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import { WorkflowRuntimeContext } from '../../context/workflowRuntimeContext';
import { ChatBoxContext } from '../Provider';
import { getChatValueTools } from '../components/AIChatBubble/utils';
import { isTerminalToolWithoutSubAgentRef } from '../utils/subAgentStreamStore';
import {
  getLastAiDataId,
  hasMeaningfulAiOutput,
  mergeResumeCompletedChatRecords,
  shouldCheckChatResumeStatus,
  shouldCreateResumeAiPlaceholder,
  shouldReleaseResumeTarget,
  shouldReplaceResumeAiValue,
  shouldResetResumeAiPlaceholder,
  waitForConflictRecoveryRecords
} from '../utils/resume';
import type {
  ChatGeneratingConflictRecovery,
  ChatSiteItemType,
  ChatStreamDisconnectRecovery
} from '../type';
import type { generatingMessageProps } from '../../type';
import type { CaptureActiveAiBubbleBaselineOptions } from './useChatGenerate';
import type { ResolvedChatAuthTargetInput } from '@/web/core/chat/type';
import { useChatAuthApiTarget } from '@/web/core/chat/utils';
import { getChatHistoryStatus } from '@/web/core/chat/history/api';

type FinishChatGenerateStatus = (params: {
  status: ChatGenerateStatusEnum;
  finishedInActiveChat: boolean;
  fromResume?: boolean;
  targetChatTarget?: ResolvedChatAuthTargetInput;
  targetSourceKey?: string;
  targetChatId?: string;
  shouldUpdateChatBoxData?: (state: {
    sourceKey?: string;
    appId?: string;
    chatId?: string;
  }) => boolean;
}) => void;

/** Chat SSE 断流自动重连退避策略（与沙盒 WS 同源：5s 起步按 2 倍递增，累计总预算 5 分钟）。 */
export const CHAT_SSE_RECONNECT_INITIAL_DELAY_MS = 5_000;
export const CHAT_SSE_RECONNECT_MAX_TOTAL_DURATION_MS = 5 * 60 * 1_000;

type UseChatResumeProps = {
  enableAutoResume: boolean;
  isReady: boolean;
  isChatting?: boolean;
  resumeTargetAiDataId?: string;
  activeSourceKeyRef: MutableRefObject<string | undefined>;
  activeChatIdRef: MutableRefObject<string | undefined>;
  resumedChatTargetRef: MutableRefObject<string | undefined>;
  resumeControllerRef: MutableRefObject<AbortController | undefined>;
  generatingMessage: (message: generatingMessageProps) => void;
  flushGeneratingMessages: () => void;
  captureActiveAiBubbleBaseline?: (options?: CaptureActiveAiBubbleBaselineOptions) => void;
  resetActiveAiBubble?: (targetAiDataId?: string) => void;
  resetStreamEpochTracker?: () => void;
  scrollToBottom: (behavior?: 'smooth' | 'auto', delay?: number) => void;
  finishChatGenerateStatus: FinishChatGenerateStatus;
  onResumeStart?: () => void;
  onBeforeReconnectBackoff?: () => boolean;
  onChatGeneratingConflictRecovered?: () => void;
  onResumeSettled?: (outcome: {
    finalStatus: ChatGenerateStatusEnum;
    sourceKey: string;
    chatId: string;
    completedRecords?: ChatSiteItemType[];
  }) => void;
};

const isResumeLifecycleAbort = (reason: unknown) => {
  const message = reason instanceof Error ? reason.message : reason;
  return message === 'leave' || message === 'replace';
};

/**
 * 恢复服务端仍在生成中的会话。
 *
 * 这个 hook 承接原 `ChatBox/index.tsx` 中的 auto resume effect。它只处理恢复生成：
 * - 判断当前会话是否需要恢复。
 * - 调用 `streamResumeFetch` 接收恢复流。
 * - 在本地补齐或复用 AI placeholder。
 * - 用调用方传入的 `generatingMessage` 复用现有 SSE 增量合并逻辑。
 * - 收尾同步当前 ChatBox 状态，并把生成状态变化交给调用方回调。
 *
 * 输入约定：
 * - `generatingMessage` 仍由 ChatBox 提供，确保普通发送和恢复生成继续共享同一套
 *   answer/reasoning/tool/plan/interactive 合并逻辑。
 * - `flushGeneratingMessages` 在恢复流收尾前提交最后一个 50ms buffer，避免 completedChat、
 *   finish 或 error 状态先于最后一批 SSE 增量写入。
 * - `activeSourceKeyRef/activeChatIdRef` 保存当前页面真实目标，用于防止恢复流异步返回后
 *   写入已经切走的会话。
 * - `resumedChatTargetRef` 记录本轮已经尝试恢复的 app/chat，避免同一个 generating
 *   会话在多次 render 后重复发起恢复请求。
 * - `resumeControllerRef` 写回当前恢复请求的 AbortController，让 `abortRequest('leave')`
 *   能在页面切换时中断恢复流。
 *
 * 关键边界：
 * - 只有 records 已加载、当前 ChatBox 数据和 runtime source/chat 对齐，并且状态仍为
 *   generating 时才恢复。
 * - 恢复流可能先到达 SSE 增量，再拿到完整 completedChat；因此需要按可见事件提前
 *   创建 AI placeholder，保证 `generatingMessage` 仍然只更新最后一条 AI 消息。
 * - 用户离开页面触发的 abort 不应把会话标记为 done/error，也不应弹出错误 toast。
 */
export const useChatResume = ({
  enableAutoResume,
  isReady,
  isChatting: isChattingProp,
  resumeTargetAiDataId,
  activeSourceKeyRef,
  activeChatIdRef,
  resumedChatTargetRef,
  resumeControllerRef,
  generatingMessage,
  flushGeneratingMessages,
  captureActiveAiBubbleBaseline,
  resetActiveAiBubble,
  resetStreamEpochTracker,
  scrollToBottom,
  finishChatGenerateStatus,
  onResumeStart,
  onBeforeReconnectBackoff,
  onChatGeneratingConflictRecovered,
  onResumeSettled
}: UseChatResumeProps) => {
  const { t } = useTranslation();
  const { toast } = useToast();
  const sourceKey = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceKey);
  const sourceTarget = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceTarget);
  const chatId = useContextSelector(WorkflowRuntimeContext, (v) => v.chatId);
  const outLinkAuthData = useContextSelector(WorkflowRuntimeContext, (v) => v.outLinkAuthData);
  const chatAuthTarget = useChatAuthApiTarget({ sourceTarget, outLinkAuthData });
  const setChatBoxData = useContextSelector(ChatItemContext, (v) => v.setChatBoxData);
  const chatBoxSourceKey = useContextSelector(ChatItemContext, (v) => v.chatBoxData.sourceKey);
  const chatBoxChatId = useContextSelector(ChatItemContext, (v) => v.chatBoxData.chatId);
  const subAgentStreamStore = useContextSelector(ChatBoxContext, (v) => v.subAgentStreamStore);
  const chatGenerateStatus = useContextSelector(
    ChatItemContext,
    (v) => v.chatBoxData.chatGenerateStatus
  );
  const isChatRecordsLoaded = useContextSelector(ChatRecordContext, (v) => v.isChatRecordsLoaded);
  const setChatRecords = useContextSelector(ChatRecordContext, (v) => v.setChatRecords);
  const refreshChatRecords = useContextSelector(ChatRecordContext, (v) => v.refreshChatRecords);
  const chatBoxIsChatting = useContextSelector(ChatBoxContext, (v) => v.isChatting);
  const isChatting = isChattingProp ?? chatBoxIsChatting;
  const isChattingRef = useLatest(isChatting);
  const onResumeStartRef = useLatest(onResumeStart);
  const onBeforeReconnectBackoffRef = useLatest(onBeforeReconnectBackoff);
  const onResumeSettledRef = useLatest(onResumeSettled);
  const documentVisibility = useDocumentVisibility();
  const resumeStatusCheckingRef = useRef(false);
  const explicitResumeRequestedRef = useRef(false);
  const activeResumePromiseRef = useRef<Promise<void>>();
  const resumeRecordsRefreshRef = useRef<{
    sourceKey: string;
    chatId: string;
    conflictRecovery?: ChatGeneratingConflictRecovery;
  }>();
  const pendingResumeOptionsRef = useRef<{
    sourceKey: string;
    chatId: string;
    targetAiDataId?: string;
    resetBubbleOnFirstOutput?: boolean;
    allowWhenChatting?: boolean;
    forceBaselineCapture?: boolean;
  }>();
  const reconnectControllerRef = useRef(
    createExponentialReconnectController({
      initialDelayMs: CHAT_SSE_RECONNECT_INITIAL_DELAY_MS,
      maxTotalDurationMs: CHAT_SSE_RECONNECT_MAX_TOTAL_DURATION_MS
    })
  );
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const unsubscribeNetworkRef = useRef<() => void>();
  const reconnectStopControllerRef = useRef<AbortController>();
  const [resumeRequestVersion, setResumeRequestVersion] = useState(0);

  const clearReconnectSchedule = useMemoizedFn(() => {
    if (reconnectTimerRef.current !== undefined) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = undefined;
    }
    if (unsubscribeNetworkRef.current) {
      unsubscribeNetworkRef.current();
      unsubscribeNetworkRef.current = undefined;
    }
    if (
      reconnectStopControllerRef.current &&
      resumeControllerRef.current === reconnectStopControllerRef.current
    ) {
      resumeControllerRef.current = undefined;
    }
    reconnectStopControllerRef.current = undefined;
  });

  /** 判断当前前端状态是否允许发起状态确认或恢复请求。 */
  const canRequestChatResume = useMemoizedFn(() =>
    shouldCheckChatResumeStatus({
      enableAutoResume,
      isReady,
      isChatRecordsLoaded,
      sourceKey,
      chatId,
      isChatting,
      isResumeRequestActive: !!resumeControllerRef.current,
      chatBoxSourceKey,
      chatBoxChatId
    })
  );

  /**
   * 触发同一套流恢复流程。
   * 首次加载直接复用 provider 已加载的 records；冲突和页面重新显示时，
   * 通过 refreshRecords 让恢复流在建立 SSE 前统一刷新最新记录窗口。
   */
  const requestChatResume = useMemoizedFn(
    ({
      refreshRecords,
      conflictRecovery,
      targetAiDataId,
      resetBubbleOnFirstOutput,
      allowWhenChatting
    }: {
      refreshRecords: boolean;
      conflictRecovery?: ChatGeneratingConflictRecovery;
      targetAiDataId?: string;
      resetBubbleOnFirstOutput?: boolean;
      allowWhenChatting?: boolean;
    }) => {
      if (!sourceKey || !chatId) return false;

      resumeRecordsRefreshRef.current = refreshRecords
        ? {
            sourceKey,
            chatId,
            conflictRecovery
          }
        : undefined;
      pendingResumeOptionsRef.current =
        targetAiDataId || resetBubbleOnFirstOutput || allowWhenChatting
          ? {
              sourceKey,
              chatId,
              targetAiDataId,
              resetBubbleOnFirstOutput,
              allowWhenChatting
            }
          : undefined;
      setChatBoxData((state) =>
        state.sourceKey === sourceKey && state.chatId === chatId
          ? {
              ...state,
              chatGenerateStatus: ChatGenerateStatusEnum.generating
            }
          : state
      );
      resumedChatTargetRef.current = undefined;
      setResumeRequestVersion((version) => version + 1);
      return true;
    }
  );

  /** 在 5 分钟预算耗尽或用户在退避等待期主动停止时，收口本地气泡并解锁会话。 */
  const settleReconnectTerminal = useMemoizedFn(
    ({
      targetSourceKey,
      targetChatId,
      targetChatTarget,
      responseChatItemId,
      errorMessage
    }: {
      targetSourceKey: string;
      targetChatId: string;
      targetChatTarget: ResolvedChatAuthTargetInput;
      responseChatItemId?: string;
      errorMessage?: string;
    }) => {
      const finishedInActiveChat =
        activeSourceKeyRef.current === targetSourceKey && activeChatIdRef.current === targetChatId;
      if (finishedInActiveChat) {
        setChatRecords((state) => {
          const lastItem = state.at(-1);
          if (!lastItem || lastItem.obj !== ChatRoleEnum.AI) return state;
          if (responseChatItemId && lastItem.dataId !== responseChatItemId) return state;
          return [
            ...state.slice(0, -1),
            {
              ...lastItem,
              status: ChatStatusEnum.finish,
              time: new Date(),
              ...(errorMessage ? { errorMsg: errorMessage } : {})
            }
          ];
        });
        if (errorMessage) {
          toast({
            title: errorMessage,
            status: 'error',
            duration: 5000,
            isClosable: true
          });
        }
      }
      finishChatGenerateStatus({
        status: ChatGenerateStatusEnum.done,
        finishedInActiveChat,
        fromResume: true,
        targetChatTarget,
        targetSourceKey,
        targetChatId
      });
      if (finishedInActiveChat) {
        void onResumeSettledRef.current?.({
          finalStatus: ChatGenerateStatusEnum.done,
          sourceKey: targetSourceKey,
          chatId: targetChatId
        });
      }
    }
  );

  /** 按 5s → 10s → 20s → 40s → 80s → 145s（累计 5 分钟）排入下一次 `/resume` 重连，同时监听网络恢复立即唤醒。 */
  const scheduleResumeReconnect = useMemoizedFn(
    ({
      targetSourceKey,
      targetChatId,
      targetChatTarget,
      responseChatItemId,
      resetBubbleOnFirstOutput,
      lastError
    }: {
      targetSourceKey: string;
      targetChatId: string;
      targetChatTarget: ResolvedChatAuthTargetInput;
      responseChatItemId?: string;
      resetBubbleOnFirstOutput: boolean;
      lastError?: unknown;
    }): boolean => {
      if (
        !enableAutoResume ||
        activeSourceKeyRef.current !== targetSourceKey ||
        activeChatIdRef.current !== targetChatId
      ) {
        return false;
      }

      clearReconnectSchedule();
      const delayMs = reconnectControllerRef.current.nextDelay();
      if (delayMs === null) {
        reconnectControllerRef.current.reset();
        settleReconnectTerminal({
          targetSourceKey,
          targetChatId,
          targetChatTarget,
          responseChatItemId,
          errorMessage: t(getErrText(lastError, t('common:core.chat.error.Chat error')))
        });
        return false;
      }

      const stopController = new AbortController();
      reconnectStopControllerRef.current = stopController;
      // 同步挂到 resumeControllerRef：切会话/离页 abortRequest('leave') 与点击停止都能直接取消退避等待，并阻止可见性检查重复并发。
      resumeControllerRef.current = stopController;
      stopController.signal.addEventListener(
        'abort',
        () => {
          clearReconnectSchedule();
          reconnectControllerRef.current.reset();
          if (!isResumeLifecycleAbort(stopController.signal.reason)) {
            settleReconnectTerminal({
              targetSourceKey,
              targetChatId,
              targetChatTarget,
              responseChatItemId
            });
          }
        },
        { once: true }
      );

      const triggerAttempt = () => {
        clearReconnectSchedule();
        if (
          stopController.signal.aborted ||
          activeSourceKeyRef.current !== targetSourceKey ||
          activeChatIdRef.current !== targetChatId
        ) {
          return;
        }
        // 浏览器标签页休眠可能导致定时器滞后唤醒，发起请求前复核 5 分钟总预算。
        if (reconnectControllerRef.current.isExpired()) {
          reconnectControllerRef.current.reset();
          settleReconnectTerminal({
            targetSourceKey,
            targetChatId,
            targetChatTarget,
            responseChatItemId,
            errorMessage: t(getErrText(lastError, t('common:core.chat.error.Chat error')))
          });
          return;
        }
        requestChatResume({
          refreshRecords: false,
          targetAiDataId: responseChatItemId,
          resetBubbleOnFirstOutput,
          allowWhenChatting: true
        });
      };

      reconnectTimerRef.current = setTimeout(triggerAttempt, delayMs);
      unsubscribeNetworkRef.current = subscribeNetworkChangeOnce({
        onNetworkChange: triggerAttempt
      });
      return true;
    }
  );

  /** 主发送流已建连后意外断连（如 API Pod 重启/502/网络闪断）：重置退避窗口并排入 5s→5min 自动 `/resume` 重连。 */
  const recoverDisconnectedStream = useMemoizedFn(
    ({ responseChatItemId }: ChatStreamDisconnectRecovery) => {
      if (!enableAutoResume || !sourceKey || !chatId) return false;
      clearReconnectSchedule();
      reconnectControllerRef.current.reset();
      return scheduleResumeReconnect({
        targetSourceKey: sourceKey,
        targetChatId: chatId,
        targetChatTarget: chatAuthTarget,
        responseChatItemId,
        resetBubbleOnFirstOutput: true
      });
    }
  );

  /** 冲突恢复跳过状态快照，刷新记录后直接交给 resume endpoint 判断最终状态。 */
  const recoverChatGeneratingConflict = useMemoizedFn(
    (conflictRecovery: ChatGeneratingConflictRecovery) => {
      if (resumeStatusCheckingRef.current || !canRequestChatResume()) {
        return false;
      }

      return requestChatResume({ refreshRecords: true, conflictRecovery });
    }
  );

  /** 冷恢复交互提交返回 `streamMode: 'attach'` 时显式挂接 `GET /api/core/chat/resume` 实时流。 */
  const attachInterruptStream = useMemoizedFn((options?: { allowWhenChatting?: boolean }) => {
    if (!sourceKey || !chatId) {
      return false;
    }
    const isWaitingReconnectBackoff = Boolean(
      resumeControllerRef.current &&
      resumeControllerRef.current === reconnectStopControllerRef.current
    );
    const allowWhenChatting = Boolean(options?.allowWhenChatting || isWaitingReconnectBackoff);
    if (
      (resumeControllerRef.current && !isWaitingReconnectBackoff) ||
      (isChattingRef.current && !allowWhenChatting)
    ) {
      return false;
    }
    if (isWaitingReconnectBackoff) {
      clearReconnectSchedule();
      reconnectControllerRef.current.reset();
    }
    pendingResumeOptionsRef.current = {
      sourceKey,
      chatId,
      ...(allowWhenChatting
        ? {
            allowWhenChatting: true,
            resetBubbleOnFirstOutput: false
          }
        : {}),
      forceBaselineCapture: true
    };
    explicitResumeRequestedRef.current = true;
    resumeRecordsRefreshRef.current = undefined;
    // 新会话首轮未触发过 init 时 chatBoxData.chatId 可能为空；同步回写以放行恢复流挂载条件。
    setChatBoxData((state) =>
      state.sourceKey === sourceKey
        ? {
            ...state,
            chatId,
            chatGenerateStatus: ChatGenerateStatusEnum.generating
          }
        : state
    );
    resumedChatTargetRef.current = undefined;
    setResumeRequestVersion((version) => version + 1);
    return true;
  });

  /** 确认当前会话仍在服务端生成后，重新放开本地恢复去重并触发恢复流。 */
  const checkAndResumeChat = useMemoizedFn(async () => {
    if (resumeStatusCheckingRef.current || !canRequestChatResume()) {
      return false;
    }

    resumeStatusCheckingRef.current = true;

    try {
      const { list } = await getChatHistoryStatus({
        ...chatAuthTarget,
        chatIds: [chatId]
      });
      const currentStatus = list.find((item) => item.chatId === chatId)?.chatGenerateStatus;
      if (
        currentStatus === undefined ||
        (currentStatus !== ChatGenerateStatusEnum.generating &&
          chatGenerateStatus !== ChatGenerateStatusEnum.generating)
      ) {
        return false;
      }
      if (
        activeSourceKeyRef.current !== sourceKey ||
        activeChatIdRef.current !== chatId ||
        isChattingRef.current ||
        resumeControllerRef.current
      ) {
        return false;
      }

      return requestChatResume({ refreshRecords: true });
    } catch {
      // 状态确认恢复属于 best-effort，不用检查错误干扰当前聊天。
      return false;
    } finally {
      resumeStatusCheckingRef.current = false;
    }
  });

  useUpdateEffect(() => {
    if (documentVisibility !== 'visible') return;
    void checkAndResumeChat();
  }, [documentVisibility]);

  useUpdateEffect(() => {
    resumeRecordsRefreshRef.current = undefined;
    pendingResumeOptionsRef.current = undefined;
    clearReconnectSchedule();
    reconnectControllerRef.current.reset();
    explicitResumeRequestedRef.current = false;
  }, [sourceKey, chatId]);

  useEffect(() => {
    return () => {
      clearReconnectSchedule();
    };
  }, [clearReconnectSchedule]);

  useEffect(() => {
    if (
      shouldReleaseResumeTarget({
        chatGenerateStatus,
        resumedChatTarget: resumedChatTargetRef.current,
        sourceKey,
        chatId
      })
    ) {
      resumedChatTargetRef.current = undefined;
    }
  }, [chatGenerateStatus, chatId, resumedChatTargetRef, sourceKey]);

  useEffect(() => {
    const pendingOptions = pendingResumeOptionsRef.current;
    const matchedPendingOptions =
      pendingOptions?.sourceKey === sourceKey && pendingOptions.chatId === chatId
        ? pendingOptions
        : undefined;
    // 断流重连期间气泡刻意保持 loading（isChatting=true）以维持生成态，仅在当前无在途恢复请求时放行重连。
    const allowResumeWhileChatting = Boolean(
      matchedPendingOptions?.allowWhenChatting && !resumeControllerRef.current
    );
    const allowResume = enableAutoResume || explicitResumeRequestedRef.current;
    if (
      !allowResume ||
      !isReady ||
      !isChatRecordsLoaded ||
      !sourceKey ||
      !chatId ||
      (isChatting && !allowResumeWhileChatting) ||
      chatBoxSourceKey !== sourceKey ||
      chatBoxChatId !== chatId ||
      chatGenerateStatus !== ChatGenerateStatusEnum.generating ||
      resumedChatTargetRef.current === `${sourceKey}:${chatId}`
    ) {
      return;
    }

    explicitResumeRequestedRef.current = false;
    resumedChatTargetRef.current = `${sourceKey}:${chatId}`;

    const resumeForSourceKey = sourceKey;
    const resumeForChatTarget = chatAuthTarget;
    const resumeForChatId = chatId;
    const recordsRefreshRequest = resumeRecordsRefreshRef.current;
    const shouldRefreshRecords =
      recordsRefreshRequest?.sourceKey === sourceKey && recordsRefreshRequest.chatId === chatId;
    if (shouldRefreshRecords) {
      resumeRecordsRefreshRef.current = undefined;
    }
    if (matchedPendingOptions) {
      pendingResumeOptionsRef.current = undefined;
    }
    let responseChatId =
      matchedPendingOptions?.targetAiDataId ?? resumeTargetAiDataId ?? getNanoid(24);
    let needsBubbleResetBeforeOutput = Boolean(matchedPendingOptions?.resetBubbleOnFirstOutput);
    const forceBaselineCapture = Boolean(matchedPendingOptions?.forceBaselineCapture);
    clearReconnectSchedule();
    resetStreamEpochTracker?.();
    const controller = new AbortController();
    resumeControllerRef.current = controller;
    scrollToBottom('auto');
    scrollToBottom('auto', 100);
    let resumeFinalStatus = ChatGenerateStatusEnum.done;
    let settledCompletedRecords: ChatSiteItemType[] | undefined;
    let hasPreparedResumeAiRecord = false;
    let hasReceivedResumeOutput = false;
    let hasStartedResumeStream = false;
    let scheduledReconnect = false;
    let reconnectExhaustedHandled = false;

    const isActiveResumeTarget = ({ sourceKey, chatId }: { sourceKey: string; chatId: string }) =>
      activeSourceKeyRef.current === sourceKey && activeChatIdRef.current === chatId;

    const getResumeUnavailablePlaceholderText = () => t('chat:resume_placeholder_generating');

    const upsertResumeAiPlaceholder = (
      responseChatId: string,
      text = '',
      status: `${ChatStatusEnum}` = ChatStatusEnum.loading,
      options?: { resetExistingValue?: boolean }
    ) => {
      setChatRecords((state) => {
        const lastItem = state[state.length - 1];
        if (lastItem?.dataId === responseChatId && lastItem.obj === ChatRoleEnum.AI) {
          const shouldReplaceValue = shouldReplaceResumeAiValue({
            hasExistingAiOutput: hasMeaningfulAiOutput(lastItem as ChatSiteItemType),
            text,
            resetExistingValue: options?.resetExistingValue
          });

          if (!shouldReplaceValue && lastItem.status === status) {
            return state;
          }

          return state.map((item, index) =>
            index !== state.length - 1
              ? item
              : {
                  ...item,
                  ...(shouldReplaceValue
                    ? {
                        value: [
                          {
                            text: {
                              content: text
                            }
                          }
                        ],
                        responseData: options?.resetExistingValue ? [] : item.responseData
                      }
                    : {}),
                  status,
                  ...(status === ChatStatusEnum.finish ? { time: new Date() } : {})
                }
          );
        }

        return [
          ...state,
          {
            dataId: responseChatId,
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: {
                  content: text
                }
              }
            ],
            status,
            ...(status === ChatStatusEnum.finish ? { time: new Date() } : {})
          }
        ];
      });
    };

    /** 完成恢复流对应的 AI record，并清理未产生有效输出的临时占位。 */
    const finishResumeAiRecord = ({
      responseText = '',
      removablePlaceholderText,
      mergeResponseData = true
    }: {
      responseText?: string;
      removablePlaceholderText?: string;
      mergeResponseData?: boolean;
    }) => {
      setChatRecords((state) => {
        const currentLastItem = state.at(-1);
        if (currentLastItem?.dataId !== responseChatId || currentLastItem.obj !== ChatRoleEnum.AI) {
          return state;
        }

        const updatedLastItem = {
          ...currentLastItem,
          status: ChatStatusEnum.finish,
          time: new Date(),
          ...(mergeResponseData
            ? {
                responseData: mergeNodeResponseDataByIdAndParent(currentLastItem.responseData || [])
              }
            : {})
        };
        const hasOnlyRemovablePlaceholder =
          !hasReceivedResumeOutput &&
          removablePlaceholderText !== undefined &&
          updatedLastItem.value.length === 1 &&
          updatedLastItem.value[0]?.text?.content === removablePlaceholderText &&
          !updatedLastItem.responseData?.length;

        if (
          (!hasMeaningfulAiOutput(updatedLastItem as ChatSiteItemType) ||
            hasOnlyRemovablePlaceholder) &&
          !responseText
        ) {
          return state.slice(0, -1);
        }

        return [...state.slice(0, -1), updatedLastItem];
      });
    };

    /**
     * 恢复流被中止时统一处理收尾：生命周期切换静默退出；
     * 用户主动停止则落盘已收到的缓冲输出并清理不可恢复占位。
     */
    const settleUserStopAbort = (responseText = '') => {
      if (
        !isResumeLifecycleAbort(controller.signal.reason) &&
        isActiveResumeTarget({ sourceKey: resumeForSourceKey, chatId: resumeForChatId })
      ) {
        resumeFinalStatus = ChatGenerateStatusEnum.done;
        flushGeneratingMessages();
        finishResumeAiRecord({
          responseText,
          removablePlaceholderText: getResumeUnavailablePlaceholderText()
        });
        scrollToBottom('auto');
      }
    };

    const resumeStreamPromise = (async () => {
      try {
        if (shouldRefreshRecords && recordsRefreshRequest) {
          const refreshedRecords = recordsRefreshRequest.conflictRecovery
            ? await waitForConflictRecoveryRecords({
                ...recordsRefreshRequest.conflictRecovery,
                loadRecords: refreshChatRecords,
                signal: controller.signal
              })
            : await refreshChatRecords();
          if (!refreshedRecords) {
            throw new Error('Failed to load the active chat round');
          }
          if (!isActiveResumeTarget({ sourceKey: resumeForSourceKey, chatId: resumeForChatId })) {
            return;
          }

          responseChatId = getLastAiDataId(refreshedRecords) ?? responseChatId;
          const refreshedTargetAi = refreshedRecords.find(
            (record) => record.obj === ChatRoleEnum.AI && record.dataId === responseChatId
          );
          if (refreshedTargetAi) {
            captureActiveAiBubbleBaseline?.({
              targetAiDataId: responseChatId,
              record: refreshedTargetAi,
              force: true
            });
          } else if (!needsBubbleResetBeforeOutput) {
            captureActiveAiBubbleBaseline?.({
              targetAiDataId: responseChatId,
              force: forceBaselineCapture
            });
          }
          setChatRecords((records) =>
            records.map((record) =>
              record.obj === ChatRoleEnum.AI && record.dataId === responseChatId
                ? { ...record, status: ChatStatusEnum.loading }
                : record
            )
          );
          scrollToBottom('auto');
        } else if (!needsBubbleResetBeforeOutput) {
          captureActiveAiBubbleBaseline?.({
            targetAiDataId: responseChatId,
            force: forceBaselineCapture
          });
        }

        hasStartedResumeStream = true;
        onResumeStartRef.current?.();
        const { responseText, completedChat, resumeUnavailable } = await streamResumeFetch({
          ...resumeForChatTarget,
          chatId: resumeForChatId,
          controller,
          onResumeReady: () => {
            reconnectControllerRef.current.reset();
            if (
              shouldRefreshRecords &&
              recordsRefreshRequest?.conflictRecovery &&
              isActiveResumeTarget({
                sourceKey: resumeForSourceKey,
                chatId: resumeForChatId
              })
            ) {
              onChatGeneratingConflictRecovered?.();
            }
          },
          onResumeUnavailable: () => {
            if (
              !isActiveResumeTarget({
                sourceKey: resumeForSourceKey,
                chatId: resumeForChatId
              })
            )
              return;
            resumeFinalStatus = ChatGenerateStatusEnum.generating;
            upsertResumeAiPlaceholder(
              responseChatId,
              getResumeUnavailablePlaceholderText(),
              ChatStatusEnum.loading
            );
          },
          onmessage: (message) => {
            if (
              !isActiveResumeTarget({
                sourceKey: resumeForSourceKey,
                chatId: resumeForChatId
              })
            )
              return;
            if (message.event === SseResponseEventEnum.streamReset) {
              needsBubbleResetBeforeOutput = false;
              generatingMessage(message);
              return;
            }
            if (message.event === SseResponseEventEnum.subAgentEvent) {
              if (needsBubbleResetBeforeOutput) {
                needsBubbleResetBeforeOutput = false;
                resetActiveAiBubble?.(responseChatId);
                hasPreparedResumeAiRecord = true;
              }
              generatingMessage(message);
              return;
            }
            if (needsBubbleResetBeforeOutput && shouldCreateResumeAiPlaceholder(message.event)) {
              // 断流切 `/resume` 会从当前代次帧 0 全量 catchup：收到首条可见增量前先清泡，避免重复拼接断流前半截内容。
              needsBubbleResetBeforeOutput = false;
              resetActiveAiBubble?.(responseChatId);
              hasPreparedResumeAiRecord = true;
            } else if (shouldCreateResumeAiPlaceholder(message.event)) {
              upsertResumeAiPlaceholder(responseChatId, '', ChatStatusEnum.loading, {
                resetExistingValue: shouldResetResumeAiPlaceholder({
                  hasPreparedResumeAiRecord,
                  hasReceivedResumeOutput
                })
              });
              hasPreparedResumeAiRecord = true;
            }
            generatingMessage(message);
            hasReceivedResumeOutput = true;
          }
        });

        if (controller.signal.aborted) {
          settleUserStopAbort(responseText);
          return;
        }

        if (!isActiveResumeTarget({ sourceKey: resumeForSourceKey, chatId: resumeForChatId }))
          return;

        flushGeneratingMessages();

        if (completedChat) {
          reconnectControllerRef.current.reset();
          resumeFinalStatus = completedChat.chatGenerateStatus;
          const completedRecords: ChatSiteItemType[] = completedChat.records.list.map(
            ({ id: _deprecatedId, ...item }) => ({
              ...item,
              status: ChatStatusEnum.finish
            })
          );
          settledCompletedRecords = completedRecords;
          // 断流期间若服务端已完成且审核拦截了子 Agent，需同步撤回断流前缓存在本地的实时轨迹。
          for (const record of completedRecords) {
            if (record.obj !== ChatRoleEnum.AI || !Array.isArray(record.value)) continue;
            for (const value of record.value) {
              for (const tool of getChatValueTools(value)) {
                if (isTerminalToolWithoutSubAgentRef(tool)) {
                  subAgentStreamStore.clearPath([tool.id]);
                }
              }
            }
          }
          setChatRecords((state) =>
            mergeResumeCompletedChatRecords({
              currentRecords: state,
              completedRecords,
              responseChatId
            })
          );
          scrollToBottom('auto');
          scrollToBottom('auto', 100);
          return;
        }

        if (resumeUnavailable) {
          resumeFinalStatus = ChatGenerateStatusEnum.done;
          finishResumeAiRecord({
            responseText,
            removablePlaceholderText: getResumeUnavailablePlaceholderText()
          });
          scrollToBottom('auto');
          return;
        }

        finishResumeAiRecord({ responseText });
        scrollToBottom('auto');
      } catch (error) {
        if (controller.signal.aborted) {
          settleUserStopAbort();
          return;
        }
        if (!isActiveResumeTarget({ sourceKey: resumeForSourceKey, chatId: resumeForChatId }))
          return;

        if (!hasStartedResumeStream) {
          // 记录刷新失败不代表服务端生成结束，保留 generating 等待下一次可见性恢复。
          resumeFinalStatus = ChatGenerateStatusEnum.generating;
          return;
        }

        const resumeError = error as ResumeStreamErrorType | undefined;
        const isStreamError = resumeError?.isStreamError === true;
        const isTransportError = resumeError?.isTransportError === true;

        if (!isStreamError && isTransportError) {
          if (resumeControllerRef.current === controller) {
            resumeControllerRef.current = undefined;
          }
          if (onBeforeReconnectBackoffRef.current?.()) {
            scheduledReconnect = true;
            resumeFinalStatus = ChatGenerateStatusEnum.generating;
            return;
          }
          if (enableAutoResume) {
            // 传输层中断（502/503/504/网络闪断/意外 EOF）：保持 loading 与 generating 态，进入 5s→5min 指数退避自动重连。
            const scheduled = scheduleResumeReconnect({
              targetSourceKey: resumeForSourceKey,
              targetChatId: resumeForChatId,
              targetChatTarget: resumeForChatTarget,
              responseChatItemId: responseChatId,
              resetBubbleOnFirstOutput: true,
              lastError: error
            });
            if (scheduled) {
              scheduledReconnect = true;
              resumeFinalStatus = ChatGenerateStatusEnum.generating;
            } else {
              reconnectExhaustedHandled = true;
            }
            return;
          }
          resumeControllerRef.current = controller;
        }

        flushGeneratingMessages();

        // 只有恢复流明确返回业务错误时才能结束本轮生成。
        // 非传输异常（如鉴权或 target 校验错误）不能把服务端仍为 generating 的会话误解锁。
        resumeFinalStatus = isStreamError
          ? ChatGenerateStatusEnum.done
          : ChatGenerateStatusEnum.generating;

        finishResumeAiRecord({ mergeResponseData: false });
        scrollToBottom('auto');

        if (isStreamError) {
          toast({
            title: t(getErrText(error, t('common:core.chat.error.Chat error') as any)),
            status: 'error',
            duration: 5000,
            isClosable: true
          });
        }
      } finally {
        if (resumeControllerRef.current === controller) {
          resumeControllerRef.current = undefined;
        }
        const finishedInActiveChat = isActiveResumeTarget({
          sourceKey: resumeForSourceKey,
          chatId: resumeForChatId
        });
        const interruptedByLifecycle =
          controller.signal.aborted && isResumeLifecycleAbort(controller.signal.reason);

        if (interruptedByLifecycle || scheduledReconnect || reconnectExhaustedHandled) {
          return;
        }

        finishChatGenerateStatus({
          status: resumeFinalStatus,
          finishedInActiveChat,
          fromResume: true,
          targetChatTarget: resumeForChatTarget,
          targetSourceKey: resumeForSourceKey,
          targetChatId: resumeForChatId
        });
        if (finishedInActiveChat) {
          onResumeSettledRef.current?.({
            finalStatus: resumeFinalStatus,
            sourceKey: resumeForSourceKey,
            chatId: resumeForChatId,
            completedRecords: settledCompletedRecords
          });
        }
      }
    })();
    activeResumePromiseRef.current = resumeStreamPromise;
    void resumeStreamPromise.finally(() => {
      if (activeResumePromiseRef.current === resumeStreamPromise) {
        activeResumePromiseRef.current = undefined;
      }
    });
  }, [
    enableAutoResume,
    isReady,
    isChatRecordsLoaded,
    sourceKey,
    chatAuthTarget,
    chatId,
    isChatting,
    chatBoxSourceKey,
    chatBoxChatId,
    chatGenerateStatus,
    flushGeneratingMessages,
    captureActiveAiBubbleBaseline,
    resetActiveAiBubble,
    resetStreamEpochTracker,
    clearReconnectSchedule,
    scheduleResumeReconnect,
    generatingMessage,
    resumeTargetAiDataId,
    scrollToBottom,
    setChatRecords,
    refreshChatRecords,
    finishChatGenerateStatus,
    onResumeStartRef,
    onBeforeReconnectBackoffRef,
    onResumeSettledRef,
    onChatGeneratingConflictRecovered,
    t,
    toast,
    activeSourceKeyRef,
    activeChatIdRef,
    resumedChatTargetRef,
    resumeControllerRef,
    resumeRequestVersion,
    subAgentStreamStore
  ]);

  /** 获取点击停止瞬间正在执行的恢复请求控制器（含退避等待期控制器）与收敛 Promise，避免切会话后误读新会话 ref。 */
  const getActiveResumeStopTarget = useMemoizedFn(() => ({
    controller: resumeControllerRef.current ?? reconnectStopControllerRef.current,
    streamPromise: activeResumePromiseRef.current
  }));

  return {
    recoverChatGeneratingConflict,
    recoverDisconnectedStream,
    attachInterruptStream,
    getActiveResumeStopTarget
  };
};
