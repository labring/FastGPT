import React, {
  useCallback,
  useRef,
  useState,
  useMemo,
  useImperativeHandle,
  useEffect,
  useLayoutEffect
} from 'react';
import { Box, type BoxProps } from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { getErrText } from '@fastgpt/global/common/error/utils';
import type { AgentAskQuestion } from '@fastgpt/global/core/ai/agent/type';
import type { WorkflowInterruptAnswerItem } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { MarkChatReadBodyType } from '@fastgpt/global/openapi/core/chat/history/api';
import {
  postCancelChatInterrupt,
  postStopV2Chat,
  postSubmitChatInterrupt
} from '@/web/core/chat/api';
import type {
  ChatBoxInputType,
  ChatGenerateStatusChangeHandler,
  ChatGeneratingConflictRecovery,
  ChatStreamDisconnectRecovery,
  ChatSiteItemType
} from './type';
import type { generatingMessageProps, StartChatFnProps } from '../type';
import ChatInput from './Input/ChatInput';
import PendingInterruptDock from './Input/PendingInterruptDock';
import type { ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';
import { ChatStatusEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { useUserStore } from '@/web/support/user/useUserStore';
import {
  expirePendingInterruptsInHistories,
  findInteractiveByInterruptId
} from './utils/interactive';
import {
  getActivePendingInteractiveState,
  isWorkflowInteractiveCard,
  reconcileActiveInterruptSelection,
  type ActiveInterruptSelection
} from './utils/interactiveCard';
import { formatChatRequestVariables } from './utils/requestVariables';
import { ChatInputWrapperStyle, ChatTypeEnum, HomeChatContentWrapperStyle } from './constants';
import ChatProvider, { ChatBoxContext, type ChatProviderProps } from './Provider';
import { WorkflowRuntimeContext } from '../context/workflowRuntimeContext';
import dynamic from 'next/dynamic';
import { type StreamResponseType } from '@/web/common/api/fetch';
import { useContextSelector } from 'use-context-selector';
import { useCreation, useDebounceEffect, useLatest, useMemoizedFn } from 'ahooks';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import { getChatScrollTargetKey, shouldForceScrollAfterRecordsLoaded } from './utils/scrollUtils';
import { isChatRoundPending } from './utils/chatStatus';
import { getProcessedChatRecords } from './utils/recordGroups';
import { useChatInputForm } from './hooks/useChatInputForm';
import { useChatScroll } from './hooks/useChatScroll';
import { useVariableInputVisibility } from './hooks/useVariableInputVisibility';
import { useQuestionGuide } from './hooks/useQuestionGuide';
import { useChatResume } from './hooks/useChatResume';
import { useChatGenerate } from './hooks/useChatGenerate';
import { useChatRecordActions } from './hooks/useChatRecordActions';
import ChatBoxModals from './components/ChatBoxModals';
import type { ChatRecordsListProps } from './components/ChatRecordsList';
import AppChatMain from './components/AppChatMain';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import ScrollToBottomButton from './components/ScrollToBottomButton';
import { useToast } from '@fastgpt/web/hooks/useToast';
import {
  QuickReplyContextProvider,
  useRegisterQuickReplyClickHandler
} from '../context/quickReplyContext';
import type { ResolvedChatAuthTargetInput } from '@/web/core/chat/type';
import { useChatAuthApiTarget } from '@/web/core/chat/utils';
import {
  createCapturedStopHandlers,
  createInterruptSessionState,
  drainPendingAttachOnResumeSettled,
  drainPendingInterruptAttach,
  executeInterruptSubmit,
  invalidateInterruptSession,
  requestStopAndAbortClient,
  runExclusiveInterruptCancel
} from './utils/stop';
import { getLastAiDataId, settlePendingInterruptSync } from './utils/resume';
import ComplianceTip from '@/components/common/ComplianceTip/index';
import { ChatInstanceActionsContext } from '../context/chatInstanceActionsContext';
import { ChatFeedbackProvider, type TrackLogFeedback } from '../context/chatFeedbackContext';
import type { FeedbackTypeEnum } from './constants';
import {
  registerChatInstanceActions,
  retainExternalChatPromptListener,
  type ChatInstanceActions
} from '../context/chatInstanceRegistry';

const ChatHomeVariablesForm = dynamic(() => import('./components/home/ChatHomeVariablesForm'));
const DesktopHomeLayout = dynamic(() => import('./components/home/DesktopHomeLayout'));
const MobileHomeLayout = dynamic(() => import('./components/home/MobileHomeLayout'));
const WorkorderEntrance = dynamic(() => import('@/pageComponents/chat/WorkorderEntrance'));

type Props = ChatProviderProps &
  BoxProps & {
    /** 分享页品牌位于底部时，合规提示由外层移至顶部。 */
    complianceTipPlacement?: 'default' | 'external';
    isReady: boolean;
    features?: ChatBoxFeatures;
    active?: boolean; // can use
    /** 初始化遮罩由聊天布局控制，关闭后允许历史请求期间先展示欢迎内容或变量表单。 */
    showInitialLoading?: boolean;
    disabledSendTip?: string;

    onStartChat?: (e: StartChatFnProps) => Promise<
      StreamResponseType & {
        isNewChat?: boolean;
      }
    >;
    /** 普通生成和刷新续流共用的业务事件回调，在聊天消息合并前调用。 */
    onGeneratingMessage?: (message: generatingMessageProps) => void;
    trackLogFeedback?: TrackLogFeedback;
    /** 已读标记由外部页面注入，ChatBox 不直接耦合普通 App history 接口。 */
    onMarkChatRead?: (data: MarkChatReadBodyType) => Promise<unknown>;
    /** 生成状态变化只通过 props 通知外部，ChatBox 不直接同步侧栏历史或最近使用。 */
    onChatGenerateStatusChange?: ChatGenerateStatusChangeHandler;
    EmptyState?: React.ReactNode;
    /** 日志详情中展示用户反馈内容时使用的用户显示名。 */
    feedbackUserName?: string;
  };

export type ChatBoxFeatures = {
  /** 显式开启消息反馈；省略时不展示，版本卡片独立复用 Context 的用户评价方法。 */
  fbTypes?: `${FeedbackTypeEnum}`[];
  /** 语音识别输入开关。 */
  voice?: boolean;
  /** AI 回复朗读和自动 TTS 开关。 */
  tts?: boolean;
  /** 输入引导和回答后的推荐问题开关。 */
  inputGuide?: boolean;
  /** AI 回复底部的 sandbox 打开入口开关。 */
  sandbox?: boolean;
  workorder?: boolean;
  autoResume?: boolean;
  markRead?: boolean;
  quickReplies?: boolean;
  disableFooterHoverTranslate?: boolean;
  footerRunDetailPosition?: 'default' | 'afterCopy';
  /** 工作流 AI 面板使用 Figma 的 132px 渐变描边输入框。 */
  workflowBuilderInput?: boolean;
  /** 隐藏 Agent Ask 选项标题后的协议值，仅展示选项摘要。 */
  hideAgentAskOptionDescription?: boolean;
};

const resolveChatBoxFeatures = (features?: ChatBoxFeatures): Required<ChatBoxFeatures> => ({
  fbTypes: features?.fbTypes ?? [],
  voice: features?.voice ?? true,
  tts: features?.tts ?? true,
  inputGuide: features?.inputGuide ?? true,
  sandbox: features?.sandbox ?? true,
  workorder: features?.workorder ?? false,
  autoResume: features?.autoResume ?? false,
  markRead: features?.markRead ?? true,
  quickReplies: features?.quickReplies ?? false,
  disableFooterHoverTranslate: features?.disableFooterHoverTranslate ?? false,
  footerRunDetailPosition: features?.footerRunDetailPosition ?? 'default',
  workflowBuilderInput: features?.workflowBuilderInput ?? false,
  hideAgentAskOptionDescription: features?.hideAgentAskOptionDescription ?? false
});

const ChatBox = ({
  complianceTipPlacement = 'default',
  isReady = true,
  features,
  active = true,
  showInitialLoading = true,
  disabledSendTip,
  onStartChat,
  onGeneratingMessage,
  chatType,
  trackLogFeedback,
  onMarkChatRead,
  onChatGenerateStatusChange,
  boxBodyProps,
  inputBodyProps,
  sourceTarget: _sourceTarget,
  chatId: _chatId,
  outLinkAuthData: _outLinkAuthData,
  fileUploadLimits: _fileUploadLimits,
  InputLeftComponent: _InputLeftComponent,
  dialogTips: _dialogTips,
  wideLogo: _wideLogo,
  squareLogo: _squareLogo,
  slogan: _slogan,
  quickAppList: _quickAppList,
  onSwitchQuickApp: _onSwitchQuickApp,
  EmptyState,
  feedbackUserName,
  ...props
}: Props) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const { isPc } = useSystem();
  const TextareaDom = useRef<HTMLTextAreaElement>(null);
  const chatController = useRef(new AbortController());
  const questionGuideController = useRef(new AbortController());
  const pluginController = useRef(new AbortController());
  const resumeController = useRef<AbortController>();
  const resumedChatTargetRef = useRef<string>();
  const lastRecordsLoadedScrollTargetRef = useRef<string>();
  const resolvedFeatures = useMemo(() => resolveChatBoxFeatures(features), [features]);

  const [questionGuides, setQuestionGuide] = useState<string[]>([]);
  const [expandedDeletedGroups, setExpandedDeletedGroups] = useState<Set<string>>(new Set());
  const scrollProps = useContextSelector(ChatRecordContext, (v) => v.scrollProps);
  const [submittingInterruptIds, setSubmittingInterruptIds] = useState<Set<string>>(
    () => new Set()
  );
  const [activeInterruptSelection, setActiveInterruptSelection] =
    useState<ActiveInterruptSelection>({ interruptId: '', cardIds: [] });
  const [isCancellingInterrupts, setIsCancellingInterrupts] = useState(false);
  const interruptSessionRef = useRef(createInterruptSessionState<ChatBoxInputType>());
  const syncSubmittingInterruptIds = useMemoizedFn(() => {
    setSubmittingInterruptIds(new Set(interruptSessionRef.current.submittingIds));
  });
  const pendingAttachIdsRef = useRef<Map<string, Set<string>>>(new Map());
  const pendingHotIdsRef = useRef<Map<string, Set<string>>>(new Map());
  const {
    ScrollContainerRef,
    scrollToBottom,
    autoScrollToBottom,
    generatingScroll,
    isScrollToBottomButtonVisible
  } = useChatScroll({ hasMoreNext: scrollProps.linked?.next.hasMore });

  const chatBoxData = useContextSelector(ChatItemContext, (v) => v.chatBoxData);
  const setChatBoxData = useContextSelector(ChatItemContext, (v) => v.setChatBoxData);
  const ChatBoxRef = useContextSelector(ChatItemContext, (v) => v.ChatBoxRef);
  const setIsVariableVisible = useContextSelector(ChatItemContext, (v) => v.setIsVariableVisible);
  const variablesForm = useContextSelector(ChatItemContext, (v) => v.variablesForm);
  const isShowCite = useContextSelector(ChatItemContext, (v) => v.isShowCite);

  const isLoadingRecords = useContextSelector(ChatRecordContext, (v) => v.isLoadingRecords);
  const isInitialLoadingRecords = useContextSelector(
    ChatRecordContext,
    (v) => v.isInitialLoadingRecords
  );
  const chatRecords = useContextSelector(ChatRecordContext, (v) => v.chatRecords);
  const chatRecordsRef = useLatest(chatRecords);
  const setChatRecords = useContextSelector(ChatRecordContext, (v) => v.setChatRecords);
  const refreshChatRecords = useContextSelector(ChatRecordContext, (v) => v.refreshChatRecords);
  const isChatRecordsLoaded = useContextSelector(ChatRecordContext, (v) => v.isChatRecordsLoaded);
  const itemRefs = useContextSelector(ChatRecordContext, (v) => v.itemRefs);

  const sourceKey = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceKey);
  const sourceTarget = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceTarget);
  const chatId = useContextSelector(WorkflowRuntimeContext, (v) => v.chatId);
  const outLinkAuthData = useContextSelector(WorkflowRuntimeContext, (v) => v.outLinkAuthData);
  const subAgentStreamStore = useContextSelector(ChatBoxContext, (v) => v.subAgentStreamStore);
  const chatAuthTarget = useChatAuthApiTarget({ sourceTarget, outLinkAuthData });
  const tmbId = useUserStore((state) => state.userInfo?.team?.tmbId);
  const draftIdentity = useMemo(
    () =>
      sourceTarget.sourceType === ChatSourceTypeEnum.app &&
      sourceTarget.sourceId &&
      tmbId &&
      chatId &&
      chatType !== ChatTypeEnum.log
        ? { tmbId, appId: sourceTarget.sourceId, chatId }
        : undefined,
    [sourceTarget, tmbId, chatId, chatType]
  );
  const activeSourceKeyRef = useRef<string | undefined>(sourceKey);
  const activeChatIdRef = useRef<string | undefined>(chatId);
  useLayoutEffect(() => {
    activeSourceKeyRef.current = sourceKey;
    activeChatIdRef.current = chatId;
  }, [sourceKey, chatId]);
  const chatScrollTargetKey = useMemo(
    () => getChatScrollTargetKey({ sourceKey, chatId }),
    [sourceKey, chatId]
  );
  const welcomeText = useContextSelector(ChatBoxContext, (v) => v.welcomeText);
  const welcomeQuestions = useContextSelector(ChatBoxContext, (v) => v.welcomeQuestions);
  const variableList = useContextSelector(ChatBoxContext, (v) => v.variableList);
  const questionGuide = useContextSelector(ChatBoxContext, (v) => v.questionGuide);
  const isChatting = useContextSelector(ChatBoxContext, (v) => v.isChatting);
  const isChattingRef = useLatest(isChatting);
  const isRoundPending = isChatRoundPending({
    isChatting,
    chatGenerateStatus:
      chatBoxData.sourceKey === sourceKey && chatBoxData.chatId === chatId
        ? chatBoxData.chatGenerateStatus
        : undefined,
    lastChat: chatRecords[chatRecords.length - 1]
  });
  const isRoundPendingRef = useLatest(isRoundPending);

  const notifyChatGenerateStatusChange = useMemoizedFn(
    (
      status: ChatGenerateStatusEnum,
      options?: {
        hasBeenRead?: boolean;
        targetSourceKey?: string;
        targetChatId?: string;
        title?: string;
      }
    ) => {
      const targetSourceKey = options?.targetSourceKey ?? sourceKey;
      if (targetSourceKey !== sourceKey) return;

      const targetChatId = options?.targetChatId ?? chatId;
      if (!targetChatId) return;

      onChatGenerateStatusChange?.({
        sourceTarget,
        chatId: targetChatId,
        status,
        hasBeenRead: options?.hasBeenRead,
        title: options?.title
      });
    }
  );

  const markChatRead = useMemoizedFn(async (data: MarkChatReadBodyType) => {
    if (!resolvedFeatures.markRead || !onMarkChatRead) return;

    return onMarkChatRead(data);
  });
  const settlePendingInterruptIds = useMemoizedFn(
    async ({
      targetSourceKey,
      targetChatId,
      finalStatus,
      fromResume,
      hasAuthoritativeRecords = false
    }: {
      targetSourceKey: string;
      targetChatId: string;
      finalStatus: ChatGenerateStatusEnum;
      fromResume: boolean;
      hasAuthoritativeRecords?: boolean;
    }) => {
      const targetKey = `${targetSourceKey}:${targetChatId}`;
      const { unlockIds, shouldRefreshRecords } = settlePendingInterruptSync({
        targetKey,
        finalStatus,
        fromResume,
        hasAuthoritativeRecords,
        pendingAttachIds: pendingAttachIdsRef.current,
        pendingHotIds: pendingHotIdsRef.current
      });
      if (unlockIds.length === 0) return;

      const isStillActive = () =>
        activeSourceKeyRef.current === targetSourceKey && activeChatIdRef.current === targetChatId;
      const clearSubmitting = () => {
        if (!isStillActive()) return;
        unlockIds.forEach((id) => interruptSessionRef.current.submittingIds.delete(id));
        syncSubmittingInterruptIds();
      };

      if (!isStillActive()) return;
      // 服务端仍处于 generating（中途断流/传输异常）：保留待同步集合等待后续重连，仅解锁按钮。
      if (!shouldRefreshRecords) {
        clearSubmitting();
        return;
      }

      await refreshChatRecords().catch(() => undefined);
      clearSubmitting();
    }
  );

  const finishChatGenerateStatus = useMemoizedFn(
    ({
      status,
      finishedInActiveChat,
      fromResume = false,
      targetChatTarget = chatAuthTarget,
      targetSourceKey = sourceKey,
      targetChatId = chatId,
      shouldUpdateChatBoxData
    }: {
      status: ChatGenerateStatusEnum;
      finishedInActiveChat: boolean;
      fromResume?: boolean;
      targetChatTarget?: ResolvedChatAuthTargetInput;
      targetSourceKey?: string;
      targetChatId?: string;
      shouldUpdateChatBoxData?: (state: typeof chatBoxData) => boolean;
    }) => {
      if (!targetSourceKey || !targetChatId) return;

      setChatBoxData((state) =>
        (shouldUpdateChatBoxData?.(state) ??
        (state.sourceKey === targetSourceKey && state.chatId === targetChatId))
          ? {
              ...state,
              chatGenerateStatus: status,
              hasBeenRead: finishedInActiveChat
            }
          : state
      );

      if (!fromResume && finishedInActiveChat) {
        void settlePendingInterruptIds({
          targetSourceKey,
          targetChatId,
          finalStatus: status,
          fromResume: false
        });
      }

      const syncStatus = (hasBeenRead: boolean) => {
        notifyChatGenerateStatusChange(status, {
          targetSourceKey,
          targetChatId,
          hasBeenRead
        });
      };

      if (!finishedInActiveChat) {
        syncStatus(false);
        return;
      }

      void markChatRead({
        ...targetChatTarget,
        chatId: targetChatId
      })
        .catch(() => {})
        .finally(() => {
          syncStatus(true);
        });
    }
  );

  const resumeTargetAiDataId = useMemo(() => getLastAiDataId(chatRecords), [chatRecords]);

  // 单次解析末尾 AI 消息的全部活跃待办：
  // - mountedDockCards 在欠费接管期间保持挂载，避免未提交表单草稿随 Dock 卸载丢失；
  // - lastInteractive / dockInterruptCards 严格遵循服务端 priority=0 规则，欠费期间优先暴露欠费卡。
  const { lastInteractive, hasPendingPaymentPause, mountedDockCards, dockInterruptCards } =
    useMemo(() => {
      const state = getActivePendingInteractiveState(chatRecords);
      return {
        lastInteractive: state.operablePending[state.operablePending.length - 1]?.card,
        hasPendingPaymentPause: state.hasPendingPaymentPause,
        mountedDockCards: state.mountedDockCards,
        dockInterruptCards: state.operableDockCards
      };
    }, [chatRecords]);
  const reconciledActiveInterruptSelection = reconcileActiveInterruptSelection({
    selection: activeInterruptSelection,
    nextCards: mountedDockCards
  });
  if (reconciledActiveInterruptSelection !== activeInterruptSelection) {
    setActiveInterruptSelection(reconciledActiveInterruptSelection);
  }
  const effectiveActiveInterruptId = reconciledActiveInterruptSelection.interruptId;

  const {
    chatForm,
    setValue,
    chatStarted,
    chatStartedWatch,
    textareaRef,
    resetInputVal,
    captureSubmittedInput,
    isSubmittedInputCurrent,
    clearSubmittedInput,
    restoreSubmittedInput
  } = useChatInputForm({
    sourceKey,
    chatId,
    draftIdentity,
    chatBoxSourceKey: chatBoxData?.sourceKey,
    chatRecordsLength: chatRecords.length,
    chatType,
    variableList,
    TextareaDom
  });
  const createQuestionGuide = useQuestionGuide({
    chatTarget: resolvedFeatures.inputGuide ? chatAuthTarget : undefined,
    chatId,
    questionGuide,
    chatControllerRef: chatController,
    questionGuideControllerRef: questionGuideController,
    setQuestionGuide,
    generatingScroll
  });
  const [chatGeneratingConflict, setChatGeneratingConflict] =
    useState<ChatGeneratingConflictRecovery>();
  const recoverDisconnectedStreamRef = useRef<
    ((recovery: ChatStreamDisconnectRecovery) => boolean) | undefined
  >(undefined);
  const attachInterruptStreamRef = useRef<
    ((options?: { allowWhenChatting?: boolean }) => boolean) | undefined
  >(undefined);
  const consumePendingAttachOnDisconnect = useMemoizedFn(() =>
    drainPendingInterruptAttach({
      session: interruptSessionRef.current,
      attach: () => Boolean(attachInterruptStreamRef.current?.({ allowWhenChatting: true }))
    })
  );
  const handleStreamDisconnected = useMemoizedFn((recovery: ChatStreamDisconnectRecovery) => {
    if (consumePendingAttachOnDisconnect()) {
      return true;
    }
    return Boolean(recoverDisconnectedStreamRef.current?.(recovery));
  });

  const {
    abortRequest,
    getActiveGenerateStopTarget,
    flushGeneratingMessages,
    captureActiveAiBubbleBaseline,
    resetActiveAiBubble,
    resetStreamEpochTracker,
    generatingMessage,
    sendPrompt
  } = useChatGenerate({
    onStartChat,
    onGeneratingMessage,
    isRoundPending,
    chatControllerRef: chatController,
    questionGuideControllerRef: questionGuideController,
    pluginControllerRef: pluginController,
    resumeControllerRef: resumeController,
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
    scrollToBottom: autoScrollToBottom,
    generatingScroll,
    notifyChatGenerateStatusChange,
    finishChatGenerateStatus,
    onChatGeneratingConflict: resolvedFeatures.autoResume ? setChatGeneratingConflict : undefined,
    onStreamDisconnected: resolvedFeatures.autoResume ? handleStreamDisconnected : undefined
  });
  const sendPromptWithDisabledGuard = useMemoizedFn((input: ChatBoxInputType) => {
    if (disabledSendTip) {
      toast({
        title: disabledSendTip,
        status: 'warning'
      });
      return;
    }
    sendPrompt(input);
  });

  const { isRecordActionLoading, retryInput, editInput } = useChatRecordActions({
    sendPrompt
  });
  const statusBoxData = useCreation(() => {
    if (!isChatting) return;
    const chatContent = chatRecords[chatRecords.length - 1];
    if (!chatContent) return;

    return {
      status: chatContent.status || ChatStatusEnum.loading,
      name: chatContent.moduleName ? t(chatContent.moduleName) : t('chat:ai_chat_loading')
    };
  }, [chatRecords, isChatting, t]);

  // page change and abort request
  useEffect(() => {
    const interruptSession = interruptSessionRef.current;
    // Reset local UI state when switching chats.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional reset on chat switch
    setQuestionGuide([]);
    setChatGeneratingConflict(undefined);
    setActiveInterruptSelection({ interruptId: '', cardIds: [] });
    invalidateInterruptSession(interruptSession, { resetCancelling: true });
    setSubmittingInterruptIds(new Set());
    setIsCancellingInterrupts(false);
    pendingAttachIdsRef.current.clear();
    pendingHotIdsRef.current.clear();
    setValue('chatStarted', false);
    resumedChatTargetRef.current = undefined;
    // abortRequest('leave');

    return () => {
      invalidateInterruptSession(interruptSession, { resetCancelling: true });
      abortRequest('leave');
    };
  }, [chatId, sourceKey, abortRequest, setValue]);

  useEffect(() => {
    if (
      !shouldForceScrollAfterRecordsLoaded({
        isChatRecordsLoaded,
        targetKey: chatScrollTargetKey,
        lastScrolledTargetKey: lastRecordsLoadedScrollTargetRef.current
      })
    ) {
      return;
    }

    lastRecordsLoadedScrollTargetRef.current = chatScrollTargetKey;
    autoScrollToBottom('auto');
  }, [chatScrollTargetKey, isChatRecordsLoaded, autoScrollToBottom]);

  const onChatGeneratingConflictRecovered = useMemoizedFn(() => {
    toast({
      title: t('chat:chat_generating_resumed'),
      status: 'info',
      duration: 5000
    });
  });

  const onResumeSettled = useMemoizedFn(
    async ({
      finalStatus,
      sourceKey: settledSourceKey,
      chatId: settledChatId,
      completedRecords
    }: {
      finalStatus: ChatGenerateStatusEnum;
      sourceKey: string;
      chatId: string;
      completedRecords?: ChatSiteItemType[];
    }) => {
      const isActiveTarget =
        activeSourceKeyRef.current === settledSourceKey &&
        activeChatIdRef.current === settledChatId;
      if (
        drainPendingAttachOnResumeSettled({
          session: interruptSessionRef.current,
          isActiveTarget,
          hasActiveResumeController: Boolean(resumeController.current),
          attach: (options) => Boolean(attachInterruptStreamRef.current?.(options))
        })
      ) {
        return;
      }

      await settlePendingInterruptIds({
        targetSourceKey: settledSourceKey,
        targetChatId: settledChatId,
        finalStatus,
        fromResume: true,
        hasAuthoritativeRecords: Boolean(completedRecords)
      });
    }
  );

  const {
    recoverChatGeneratingConflict,
    recoverDisconnectedStream,
    attachInterruptStream,
    getActiveResumeStopTarget
  } = useChatResume({
    enableAutoResume: resolvedFeatures.autoResume,
    isReady,
    resumeTargetAiDataId,
    activeSourceKeyRef,
    activeChatIdRef,
    resumedChatTargetRef,
    resumeControllerRef: resumeController,
    generatingMessage,
    flushGeneratingMessages,
    captureActiveAiBubbleBaseline,
    resetActiveAiBubble,
    resetStreamEpochTracker,
    scrollToBottom: autoScrollToBottom,
    finishChatGenerateStatus,
    onResumeStart: () => {
      interruptSessionRef.current.pendingAttach = false;
    },
    onBeforeReconnectBackoff: consumePendingAttachOnDisconnect,
    onChatGeneratingConflictRecovered,
    onResumeSettled
  });
  useLayoutEffect(() => {
    recoverDisconnectedStreamRef.current = recoverDisconnectedStream;
    attachInterruptStreamRef.current = attachInterruptStream;
  }, [recoverDisconnectedStream, attachInterruptStream]);
  const requestStopChat = useMemoizedFn(async () => {
    const targetSourceKey = sourceKey;
    const targetChatId = chatId;
    const isSessionActive = () =>
      activeSourceKeyRef.current === targetSourceKey && activeChatIdRef.current === targetChatId;
    const generateTarget = getActiveGenerateStopTarget();
    const resumeTarget = getActiveResumeStopTarget();
    const { waitForStreamSettle, abortClientRequest } = createCapturedStopHandlers({
      controllers: [...generateTarget.controllers, resumeTarget.controller],
      streamPromises: [generateTarget.streamPromise, resumeTarget.streamPromise]
    });

    await runExclusiveInterruptCancel({
      session: interruptSessionRef.current,
      isSessionActive,
      onCancellingChange: setIsCancellingInterrupts,
      onSyncSubmitting: syncSubmittingInterruptIds,
      run: async (isStaleStop) => {
        await requestStopAndAbortClient({
          requestStop: () =>
            postStopV2Chat({
              ...chatAuthTarget,
              chatId: targetChatId
            }),
          waitForStreamSettle,
          abortClientRequest
        });
        if (isStaleStop()) return;

        // 主动停止热流后服务端已落库 expired 并删除断点，但未提交过热卡时 pendingHotIdsRef 为空；
        // 统一清理交互状态，避免早推 pending 胶囊残留在气泡中成为死卡。
        const targetKey = `${targetSourceKey}:${targetChatId}`;
        pendingAttachIdsRef.current.delete(targetKey);
        pendingHotIdsRef.current.delete(targetKey);
        setActiveInterruptSelection({ interruptId: '', cardIds: [] });

        if (!targetChatId) {
          setChatRecords(expirePendingInterruptsInHistories(chatRecordsRef.current ?? chatRecords));
          return;
        }

        const refreshed = await refreshChatRecords().catch(() => undefined);
        if (isStaleStop() || (refreshed && refreshed.length > 0)) return;
        setChatRecords(expirePendingInterruptsInHistories(chatRecordsRef.current ?? chatRecords));
      }
    });
  });

  useEffect(() => {
    if (!chatGeneratingConflict || isChatting) return;

    // eslint-disable-next-line react-hooks/set-state-in-effect -- consume the one-shot recovery signal after the failed round is rolled back
    setChatGeneratingConflict(undefined);
    recoverChatGeneratingConflict(chatGeneratingConflict);
  }, [chatGeneratingConflict, isChatting, recoverChatGeneratingConflict]);

  useEffect(() => {
    drainPendingInterruptAttach({
      session: interruptSessionRef.current,
      canAttach: !isChatting && !resumeController.current,
      attach: () => attachInterruptStream()
    });
  }, [attachInterruptStream, chatBoxData.chatGenerateStatus, isChatting]);

  useEffect(() => {
    if (!interruptSessionRef.current.pendingDraftSubmit || isRoundPending) return;

    const payload = interruptSessionRef.current.pendingDraftSubmit;
    interruptSessionRef.current.pendingDraftSubmit = undefined;
    sendPrompt(payload);
  }, [isRoundPending, sendPrompt]);

  // 日志详情是历史回看场景，底部“内容由 AI 生成”合规提示与交互操作面板只在真实对话入口展示
  const isLogMode = chatType === ChatTypeEnum.log;
  const hasMountedDockInterrupts = mountedDockCards.length > 0;
  const hasPendingWorkflowInterrupt = useMemo(
    () => dockInterruptCards.some(isWorkflowInteractiveCard),
    [dockInterruptCards]
  );
  const canMountInterruptDock = Boolean(
    !isLogMode && active && onStartChat && chatStarted && hasMountedDockInterrupts
  );
  const canFocusInterruptDock = canMountInterruptDock && !hasPendingPaymentPause;
  const isDockHidden = canMountInterruptDock && hasPendingPaymentPause;
  const isDockVisible = canMountInterruptDock && !isDockHidden;
  const canRenderChatInput = Boolean(onStartChat && chatStarted && active);
  // 单张 agentAsk 挂起时不阻断普通消息/气泡提问分发；表单/选择/方案确认面板挡住输入框时拦截。
  const isBlockingDockVisible =
    isDockVisible &&
    (hasPendingWorkflowInterrupt ||
      dockInterruptCards.some((card) => card.type === 'workflowBuilderPreview'));
  const canSendPrompt =
    canRenderChatInput && !isBlockingDockVisible && !isRoundPending && !isCancellingInterrupts;
  const canRenderScrollToBottomButton =
    (chatType === ChatTypeEnum.chat ||
      chatType === ChatTypeEnum.home ||
      chatType === ChatTypeEnum.test ||
      chatType === ChatTypeEnum.share) &&
    isScrollToBottomButtonVisible;

  const handleSelectInterruptId = useMemoizedFn((interruptId: string) => {
    setActiveInterruptSelection({
      interruptId,
      cardIds: mountedDockCards.map((card) => card.interruptId)
    });
  });

  const focusInstanceInterrupt = useMemoizedFn((interruptId: string) => {
    if (
      hasPendingPaymentPause ||
      !dockInterruptCards.some((card) => card.interruptId === interruptId)
    )
      return;
    setActiveInterruptSelection({
      interruptId,
      cardIds: mountedDockCards.map((card) => card.interruptId)
    });
  });

  const handleSubmitAgentAsk = useMemoizedFn(
    (
      card: Extract<ClientInteractiveCard, { type: 'agentAsk' }>,
      questions: AgentAskQuestion[],
      answers: string[]
    ) => {
      if (hasPendingPaymentPause) return;
      sendPromptWithDisabledGuard({
        select: {
          type: 'agentAsk',
          questions: questions.map(({ question }, index) => ({
            question,
            value: answers[index] ?? ''
          }))
        },
        interactive: card,
        interruptId: card.interruptId
      });
    }
  );

  const handleSubmitInterruptCard = useMemoizedFn(async (answer: WorkflowInterruptAnswerItem) => {
    if (
      hasPendingPaymentPause ||
      interruptSessionRef.current.isCancelling ||
      interruptSessionRef.current.submittingIds.has(answer.interruptId)
    ) {
      return;
    }
    if (disabledSendTip) {
      toast({
        title: disabledSendTip,
        status: 'warning'
      });
      return;
    }

    setActiveInterruptSelection({
      interruptId: answer.interruptId,
      cardIds: mountedDockCards.map((card) => card.interruptId)
    });
    const answers = [answer];
    const primaryCard =
      dockInterruptCards.find((card) => card.interruptId === answer.interruptId) ?? lastInteractive;
    const primaryPayload = answer.payload;
    const fallbackText =
      typeof primaryPayload === 'string'
        ? primaryPayload
        : primaryPayload !== undefined
          ? JSON.stringify(primaryPayload)
          : '';

    const draftPromptInput: ChatBoxInputType = {
      text: fallbackText,
      interactive: primaryCard,
      interruptId: answer.interruptId,
      interruptAnswers: answers
    };

    // 首页对话（chatHome）、非 App 源与编辑器草稿静止冷态（chatTest）均不走已发布 App 断点提交接口，
    // 直接沿用原对话入口 sendPrompt，但共享同一套同步提交锁避免同帧重入。
    const useDirectSendPrompt =
      chatType === ChatTypeEnum.home ||
      sourceTarget.sourceType !== ChatSourceTypeEnum.app ||
      (chatType === ChatTypeEnum.test && !isRoundPendingRef.current);

    if (!useDirectSendPrompt && !chatId) return;

    const submitTarget =
      outLinkAuthData?.shareId && outLinkAuthData?.outLinkUid
        ? { outLinkAuthData }
        : { appId: sourceTarget.sourceId };
    const targetSourceKey = sourceKey;
    const targetChatId = chatId;
    const answerId = answer.interruptId;
    const isSessionActive = () =>
      activeSourceKeyRef.current === targetSourceKey && activeChatIdRef.current === targetChatId;

    await executeInterruptSubmit({
      session: interruptSessionRef.current,
      isSessionActive,
      answerId,
      useDirectSendPrompt,
      submit: () =>
        postSubmitChatInterrupt({
          ...submitTarget,
          chatId: targetChatId,
          answers,
          variables: formatChatRequestVariables({
            variableList,
            variables: variablesForm?.getValues('variables')
          }),
          detail: true,
          retainDatasetCite: isShowCite
        }),
      isStreamActive: () => Boolean(isChattingRef.current || resumeController.current),
      isRoundPending: () => Boolean(isRoundPendingRef.current),
      isChatTest: chatType === ChatTypeEnum.test,
      draftPromptInput,
      onAccepted: (res) => {
        const targetKey = `${targetSourceKey}:${targetChatId}`;
        const targetRef =
          res.streamMode === 'attach' ? pendingAttachIdsRef.current : pendingHotIdsRef.current;
        const existingSet = targetRef.get(targetKey) ?? new Set<string>();
        res.acceptedInterruptIds.forEach((id) => existingSet.add(id));
        targetRef.set(targetKey, existingSet);
      },
      onRefreshRecords: () => refreshChatRecords(),
      onAttachStream: () => attachInterruptStream(),
      onSendPrompt: (input) => sendPrompt(input),
      onError: (error) => {
        toast({
          title: t(getErrText(error, t('common:core.chat.error.Chat error'))),
          status: 'error',
          duration: 5000,
          isClosable: true
        });
      },
      onSyncSubmitting: syncSubmittingInterruptIds
    });
  });

  const cancelActiveInterrupts = useMemoizedFn(async () => {
    const session = interruptSessionRef.current;
    if (session.isCancelling) return;
    if (!chatId) {
      invalidateInterruptSession(session);
      syncSubmittingInterruptIds();
      setActiveInterruptSelection({ interruptId: '', cardIds: [] });
      setChatRecords(expirePendingInterruptsInHistories(chatRecordsRef.current ?? chatRecords));
      return;
    }

    const targetSourceKey = sourceKey;
    const targetChatId = chatId;
    const isSessionActive = () =>
      activeSourceKeyRef.current === targetSourceKey && activeChatIdRef.current === targetChatId;
    const generateTarget = getActiveGenerateStopTarget();
    const resumeTarget = getActiveResumeStopTarget();
    const { waitForStreamSettle, abortClientRequest } = createCapturedStopHandlers({
      controllers: [...generateTarget.controllers, resumeTarget.controller],
      streamPromises: [generateTarget.streamPromise, resumeTarget.streamPromise]
    });

    await runExclusiveInterruptCancel({
      session,
      isSessionActive,
      onCancellingChange: setIsCancellingInterrupts,
      onSyncSubmitting: syncSubmittingInterruptIds,
      run: async (isStaleCancel) => {
        try {
          // 复用标准停止收尾器：静止冷态 0ms 直通，热态等待在途 SSE 排空并兜底 abort，杜绝晚到帧倒灌或幽灵重开 Dock。
          await requestStopAndAbortClient({
            requestStop: () =>
              postCancelChatInterrupt({
                ...chatAuthTarget,
                chatId: targetChatId
              }),
            waitForStreamSettle,
            abortClientRequest
          });
          if (isStaleCancel()) return;

          const targetKey = `${targetSourceKey}:${targetChatId}`;
          pendingAttachIdsRef.current.delete(targetKey);
          pendingHotIdsRef.current.delete(targetKey);
          setActiveInterruptSelection({ interruptId: '', cardIds: [] });

          const refreshedRecords = await refreshChatRecords().catch(() => undefined);
          if (isStaleCancel() || (refreshedRecords && refreshedRecords.length > 0)) return;
          setChatRecords(expirePendingInterruptsInHistories(chatRecordsRef.current ?? chatRecords));
        } catch (error) {
          if (!isStaleCancel()) {
            toast({
              title: t(getErrText(error, t('common:core.chat.error.Chat error'))),
              status: 'error',
              duration: 5000,
              isClosable: true
            });
          }
        }
      }
    });
  });

  const handleCancelAllInterrupts = useMemoizedFn(async () => {
    if (hasPendingPaymentPause) return;
    await cancelActiveInterrupts();
  });

  const sendInstanceMessage = useMemoizedFn((input: ChatBoxInputType) => {
    if (!canSendPrompt) return;
    const interactive = hasPendingWorkflowInterrupt
      ? undefined
      : (input.interactive ?? lastInteractive);
    sendPromptWithDisabledGuard({
      ...input,
      interactive,
      interruptId: hasPendingWorkflowInterrupt
        ? undefined
        : (input.interruptId ?? interactive?.interruptId)
    });
  });
  const continueInstanceInteractive = useMemoizedFn((input: ChatBoxInputType) => {
    // 交互卡出现时普通输入可能被锁定，因此不能复用 canSendPrompt；优先按 interruptId 定位
    // 所属卡片并回退当前实例的 lastInteractive，避免回答被错误 ChatBox 的运行时上下文消费。
    const interactive =
      input.interactive ??
      (input.interruptId
        ? (findInteractiveByInterruptId(chatRecords, input.interruptId) ?? lastInteractive)
        : lastInteractive);
    sendPrompt({
      ...input,
      interactive,
      interruptId: input.interruptId ?? interactive?.interruptId
    });
  });
  const fillInstanceInput = useMemoizedFn((input: ChatBoxInputType) => {
    if (!input.text) return;
    resetInputVal(input);
  });
  const instanceActions = useMemo<ChatInstanceActions>(
    () => ({
      sendMessage: sendInstanceMessage,
      continueInteractive: continueInstanceInteractive,
      fillInput: fillInstanceInput,
      focusInterrupt: canFocusInterruptDock ? focusInstanceInterrupt : undefined
    }),
    [
      canFocusInterruptDock,
      continueInstanceInteractive,
      fillInstanceInput,
      focusInstanceInterrupt,
      sendInstanceMessage
    ]
  );

  useEffect(() => {
    /*
     * 注册表只服务 ChatBox 子树之外的兼容入口和 postMessage。内部组件通过下方 Context
     * 直接调用 instanceActions，不参与全局监听竞争；cleanup 也只注销当前实例。
     */
    const unregisterActions = registerChatInstanceActions({
      identity: { sourceKey, chatId },
      actions: instanceActions
    });
    const releaseExternalPromptListener = retainExternalChatPromptListener();

    return () => {
      unregisterActions();
      releaseExternalPromptListener();
    };
  }, [chatId, instanceActions, sourceKey]);

  /** 快捷回复点击：直接发送选项文本，并保留输入框原有内容。 */
  const handleQuickReplyClick = useMemoizedFn((text: string) => {
    const trimmedText = text.trim();
    if (!trimmedText || isBlockingDockVisible) return;

    sendPromptWithDisabledGuard({
      text: trimmedText,
      interactive: hasPendingWorkflowInterrupt ? undefined : lastInteractive,
      interruptId: hasPendingWorkflowInterrupt ? undefined : lastInteractive?.interruptId
    });
  });

  useRegisterQuickReplyClickHandler(
    resolvedFeatures.quickReplies ? handleQuickReplyClick : undefined
  );

  // Auto send prompt
  useDebounceEffect(
    () => {
      if (
        isReady &&
        chatBoxData?.app?.chatConfig?.autoExecute?.open &&
        chatStarted &&
        chatRecords.length === 0 &&
        isChatRecordsLoaded
      ) {
        sendPrompt({
          text: chatBoxData?.app?.chatConfig?.autoExecute?.defaultPrompt || 'AUTO_EXECUTE',
          hideInUI: true,
          interactive: lastInteractive
        });
      }
    },
    [
      isReady,
      chatStarted,
      chatRecords.length,
      isChatRecordsLoaded,
      sendPrompt,
      chatBoxData?.app?.chatConfig?.autoExecute
    ],
    {
      wait: 1000
    }
  );

  // output data
  useImperativeHandle(ChatBoxRef, () => ({
    restartChat() {
      abortRequest('leave');
      subAgentStreamStore.reset();
      setActiveInterruptSelection({ interruptId: '', cardIds: [] });
      invalidateInterruptSession(interruptSessionRef.current, { resetCancelling: true });
      syncSubmittingInterruptIds();
      setIsCancellingInterrupts(false);
      pendingAttachIdsRef.current.clear();
      pendingHotIdsRef.current.clear();

      setChatRecords([]);
      setValue('chatStarted', false);
    },
    scrollToBottom(behavior = 'auto') {
      scrollToBottom(behavior, 500);
    },
    focusInput() {
      TextareaDom.current?.focus();
    }
  }));

  useVariableInputVisibility({ ScrollContainerRef, setIsVariableVisible });

  // Home chat, and no chat records
  const isHomeRender = useMemo(() => {
    return chatType === ChatTypeEnum.home && chatRecords.length === 0 && !chatStartedWatch;
  }, [chatType, chatRecords.length, chatStartedWatch]);

  const toggleDeletedGroup = useCallback((dataIds: string[]) => {
    setExpandedDeletedGroups((prev) => {
      const newSet = new Set(prev);
      // Check if all dataIds are in the set
      const allExpanded = dataIds.every((id) => newSet.has(id));

      if (allExpanded) {
        // Collapse: remove all dataIds
        dataIds.forEach((id) => newSet.delete(id));
      } else {
        // Expand: add all dataIds
        dataIds.forEach((id) => newSet.add(id));
      }

      return newSet;
    });
  }, []);

  // 预处理聊天记录：Log 模式下扩展 chatRecords，添加折叠信息
  const processedRecords = useMemoEnhance(
    () => getProcessedChatRecords({ chatType, chatRecords, expandedDeletedGroups }),
    [chatType, chatRecords, expandedDeletedGroups]
  );
  const recordsListProps: ChatRecordsListProps = useMemo(
    () => ({
      records: processedRecords,
      expandedDeletedGroups,
      itemRefs,
      enableTTS: resolvedFeatures.tts,
      enableSandbox: resolvedFeatures.sandbox,
      statusBoxData,
      questionGuides,
      onToggleDeletedGroup: toggleDeletedGroup,
      onRetry: retryInput,
      onEdit: editInput,
      disableFooterHoverTranslate: resolvedFeatures.disableFooterHoverTranslate,
      footerRunDetailPosition: resolvedFeatures.footerRunDetailPosition,
      workflowBuilderStyle: resolvedFeatures.workflowBuilderInput
    }),
    [
      processedRecords,
      expandedDeletedGroups,
      itemRefs,
      resolvedFeatures.tts,
      resolvedFeatures.sandbox,
      statusBoxData,
      questionGuides,
      toggleDeletedGroup,
      retryInput,
      editInput,
      resolvedFeatures.disableFooterHoverTranslate,
      resolvedFeatures.footerRunDetailPosition,
      resolvedFeatures.workflowBuilderInput
    ]
  );
  const HomeChatInput = (
    <>
      {variableList.filter((item) => item.type !== VariableInputEnum.internal).length > 0 ? (
        <Box w={'100%'}>
          <ChatHomeVariablesForm chatForm={chatForm} />
        </Box>
      ) : (
        <ChatInput
          onSendMessage={sendPromptWithDisabledGuard}
          onStopChat={requestStopChat}
          enableInputGuide={resolvedFeatures.inputGuide}
          enableVoiceInput={resolvedFeatures.voice}
          disableSend={isRoundPending || (!isReady && !disabledSendTip)}
          TextareaDom={TextareaDom}
          textareaRef={textareaRef}
          resetInputVal={resetInputVal}
          chatForm={chatForm}
        />
      )}
    </>
  );

  return (
    <ChatFeedbackProvider
      fbTypes={resolvedFeatures.fbTypes}
      feedbackUserName={feedbackUserName}
      active={active}
      sourceKey={sourceKey}
      chatId={chatId}
      chatAuthTarget={chatAuthTarget}
      setChatRecords={setChatRecords}
      trackLogFeedback={trackLogFeedback}
    >
      <ChatInstanceActionsContext.Provider value={instanceActions}>
        <MyBox
          isLoading={isRecordActionLoading}
          display={'flex'}
          flexDirection={'column'}
          h={'100%'}
          position={'relative'}
          {...props}
        >
          {/* chat box container */}
          {isHomeRender ? (
            <MyBox
              isLoading={showInitialLoading && isInitialLoadingRecords}
              display="flex"
              flexDirection="column"
              flex={'1 0 0'}
              h={0}
              {...HomeChatContentWrapperStyle}
            >
              {isPc ? (
                <DesktopHomeLayout inputSlot={HomeChatInput} />
              ) : (
                <MobileHomeLayout inputSlot={HomeChatInput} />
              )}
              {!isLogMode && complianceTipPlacement !== 'external' && (
                <ComplianceTip type={'chat'} pt={0} pb={4} />
              )}
            </MyBox>
          ) : (
            <>
              <AppChatMain
                isLoading={showInitialLoading && isInitialLoadingRecords}
                scrollProps={scrollProps}
                ScrollContainerRef={ScrollContainerRef}
                welcomeText={welcomeText}
                welcomeQuestions={resolvedFeatures.quickReplies ? welcomeQuestions : []}
                chatStarted={chatStarted}
                chatForm={chatForm}
                chatType={chatType}
                recordsListProps={recordsListProps}
                maxW={props.maxW}
                boxBodyProps={boxBodyProps}
                EmptyState={
                  chatRecords.length === 0 && isChatRecordsLoaded && !isLoadingRecords
                    ? EmptyState
                    : undefined
                }
              />
              <Box {...ChatInputWrapperStyle} {...inputBodyProps}>
                {canRenderChatInput && (
                  <>
                    {resolvedFeatures.workorder && <WorkorderEntrance />}
                    <Box position="relative">
                      <ScrollToBottomButton
                        isVisible={canRenderScrollToBottomButton}
                        onClick={() => scrollToBottom('smooth')}
                      />

                      <Box display={isDockVisible ? 'none' : undefined}>
                        <ChatInput
                          onSendMessage={sendPromptWithDisabledGuard}
                          lastInteractive={
                            isBlockingDockVisible || hasPendingWorkflowInterrupt
                              ? undefined
                              : lastInteractive
                          }
                          onStopChat={requestStopChat}
                          enableInputGuide={resolvedFeatures.inputGuide}
                          enableVoiceInput={resolvedFeatures.voice}
                          disableSend={isRoundPending || isCancellingInterrupts}
                          TextareaDom={TextareaDom}
                          textareaRef={textareaRef}
                          resetInputVal={resetInputVal}
                          chatForm={chatForm}
                          workflowBuilderStyle={resolvedFeatures.workflowBuilderInput}
                        />
                      </Box>

                      {/* 使用 display 控制显隐而非卸载，确保欠费暂停接管期间保活未提交表单草稿。 */}
                      {canMountInterruptDock && (
                        <Box
                          display={isDockHidden ? 'none' : undefined}
                          aria-hidden={isDockHidden || undefined}
                          w={'100%'}
                          maxW={inputBodyProps?.maxW ?? ['100%', '780px']}
                          mx={inputBodyProps?.mx ?? inputBodyProps?.margin ?? 'auto'}
                          pb={inputBodyProps?.pb ?? ['calc(16px + env(safe-area-inset-bottom))', 4]}
                        >
                          <PendingInterruptDock
                            cards={mountedDockCards}
                            activeInterruptId={effectiveActiveInterruptId}
                            onSelectInterruptId={handleSelectInterruptId}
                            submittingIds={submittingInterruptIds}
                            isCancelling={isCancellingInterrupts}
                            isSuspended={hasPendingPaymentPause}
                            hideAgentAskOptionDescription={
                              resolvedFeatures.hideAgentAskOptionDescription
                            }
                            onSubmitCard={handleSubmitInterruptCard}
                            onSubmitAgentAsk={handleSubmitAgentAsk}
                            onCancelAll={handleCancelAllInterrupts}
                          />
                        </Box>
                      )}
                    </Box>
                  </>
                )}
                {!isLogMode && complianceTipPlacement !== 'external' && (
                  <ComplianceTip type={'chat'} pt={0} pb={4} />
                )}
              </Box>
            </>
          )}

          <ChatBoxModals />
        </MyBox>
      </ChatInstanceActionsContext.Provider>
    </ChatFeedbackProvider>
  );
};
const ChatBoxContainer = (props: Props) => {
  const resolvedFeatures = resolveChatBoxFeatures(props.features);

  return (
    <ChatProvider {...props} enableTTS={resolvedFeatures.tts}>
      <QuickReplyContextProvider enableQuickReplies={resolvedFeatures.quickReplies}>
        <ChatBox {...props} />
      </QuickReplyContextProvider>
    </ChatProvider>
  );
};

export default React.memo(ChatBoxContainer);
