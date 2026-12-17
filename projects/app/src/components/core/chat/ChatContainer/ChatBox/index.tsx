import React, {
  useCallback,
  useRef,
  useState,
  useMemo,
  useImperativeHandle,
  useEffect,
  useLayoutEffect
} from 'react';
import { Box, Flex, type BoxProps } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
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
  ChatGeneratingConflictRecovery
} from './type';
import type { generatingMessageProps, StartChatFnProps } from '../type';
import ChatInput from './Input/ChatInput';
import PendingInterruptDock, { type PendingInterruptDockMode } from './Input/PendingInterruptDock';
import {
  ChatRoleEnum,
  ChatStatusEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { useUserStore } from '@/web/support/user/useUserStore';
import type { ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';
import {
  applyClientInteractiveAnswer,
  findInteractiveByInterruptId,
  getInteractiveByHistories
} from './utils/interactive';
import { mergeActiveInterruptCards, parseClientInteractiveCard } from './utils/interactiveCard';
import { formatChatRequestVariables } from './utils/requestVariables';
import { ChatInputWrapperStyle, ChatTypeEnum, HomeChatContentWrapperStyle } from './constants';
import ChatProvider, { ChatBoxContext, type ChatProviderProps } from './Provider';
import { WorkflowRuntimeContext } from '../context/workflowRuntimeContext';
import dynamic from 'next/dynamic';
import { type StreamResponseType } from '@/web/common/api/fetch';
import { useContextSelector } from 'use-context-selector';
import { useCreation, useDebounceEffect, useMemoizedFn } from 'ahooks';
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
import { createCapturedStopHandlers, requestStopAndAbortClient } from './utils/stop';
import { getLastAiDataId } from './utils/resume';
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
  const { t } = useTranslation();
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
  const [submittingInterruptIds, setSubmittingInterruptIds] = useState<Set<string>>(
    () => new Set()
  );
  const [locallyClosedInterruptIds, setLocallyClosedInterruptIds] = useState<Set<string>>(
    () => new Set()
  );
  const [activeInterruptId, setActiveInterruptId] = useState<string>('');
  const [isDockCollapsed, setIsDockCollapsed] = useState(false);
  const [dockMode, setDockMode] = useState<PendingInterruptDockMode>('bottom');
  const [isCancellingInterrupts, setIsCancellingInterrupts] = useState(false);
  const {
    ScrollContainerRef,
    scrollToBottom,
    autoScrollToBottom,
    generatingScroll,
    isScrollToBottomButtonVisible
  } = useChatScroll();

  const chatBoxData = useContextSelector(ChatItemContext, (v) => v.chatBoxData);
  const setChatBoxData = useContextSelector(ChatItemContext, (v) => v.setChatBoxData);
  const ChatBoxRef = useContextSelector(ChatItemContext, (v) => v.ChatBoxRef);
  const setIsVariableVisible = useContextSelector(ChatItemContext, (v) => v.setIsVariableVisible);

  const isLoadingRecords = useContextSelector(ChatRecordContext, (v) => v.isLoadingRecords);
  const isInitialLoadingRecords = useContextSelector(
    ChatRecordContext,
    (v) => v.isInitialLoadingRecords
  );
  const paginationLoading = useContextSelector(ChatRecordContext, (v) => v.paginationLoading);
  const chatRecords = useContextSelector(ChatRecordContext, (v) => v.chatRecords);
  const setChatRecords = useContextSelector(ChatRecordContext, (v) => v.setChatRecords);
  const isChatRecordsLoaded = useContextSelector(ChatRecordContext, (v) => v.isChatRecordsLoaded);
  const ScrollData = useContextSelector(ChatRecordContext, (v) => v.ScrollData);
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
  const isRoundPending = isChatRoundPending({
    isChatting,
    chatGenerateStatus:
      chatBoxData.sourceKey === sourceKey && chatBoxData.chatId === chatId
        ? chatBoxData.chatGenerateStatus
        : undefined,
    lastChat: chatRecords[chatRecords.length - 1]
  });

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
  const finishChatGenerateStatus = useMemoizedFn(
    ({
      status,
      finishedInActiveChat,
      targetChatTarget = chatAuthTarget,
      targetSourceKey = sourceKey,
      targetChatId = chatId,
      shouldUpdateChatBoxData
    }: {
      status: ChatGenerateStatusEnum;
      finishedInActiveChat: boolean;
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
              hasBeenRead: finishedInActiveChat,
              // 本轮流/恢复流收尾后，活跃交互卡片以最新 chatRecords 为准，清理初始 init 快照避免陈旧卡复活。
              activeInterrupts: undefined
            }
          : state
      );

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

  // Workflow running, there are user input or selection
  const { interactive: lastInteractive, canSendQuery } = useMemo(
    () => getInteractiveByHistories(chatRecords),
    [chatRecords]
  );
  const initActiveInterrupts =
    chatBoxData.sourceKey === sourceKey && chatBoxData.chatId === chatId
      ? chatBoxData.activeInterrupts
      : undefined;
  const activeInterruptCards = useMemo(
    () =>
      mergeActiveInterruptCards({
        histories: chatRecords,
        initInterrupts: initActiveInterrupts,
        locallyClosedIds: locallyClosedInterruptIds
      }),
    [chatRecords, initActiveInterrupts, locallyClosedInterruptIds]
  );
  const effectiveActiveInterruptId = useMemo(() => {
    if (activeInterruptCards.some((card) => card.interruptId === activeInterruptId)) {
      return activeInterruptId;
    }
    return activeInterruptCards[0]?.interruptId ?? '';
  }, [activeInterruptCards, activeInterruptId]);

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

  const {
    abortRequest,
    getActiveGenerateStopTarget,
    flushGeneratingMessages,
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
    onChatGeneratingConflict: resolvedFeatures.autoResume ? setChatGeneratingConflict : undefined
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
    // Reset local UI state when switching chats.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional reset on chat switch
    setQuestionGuide([]);
    setChatGeneratingConflict(undefined);
    setSubmittingInterruptIds(new Set());
    setLocallyClosedInterruptIds(new Set());
    setActiveInterruptId('');
    setIsDockCollapsed(false);
    setIsCancellingInterrupts(false);
    setValue('chatStarted', false);
    resumedChatTargetRef.current = undefined;
    // abortRequest('leave');

    return () => {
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

  const { recoverChatGeneratingConflict, attachInterruptStream, getActiveResumeStopTarget } =
    useChatResume({
      enableAutoResume: resolvedFeatures.autoResume,
      isReady,
      resumeTargetAiDataId,
      activeSourceKeyRef,
      activeChatIdRef,
      resumedChatTargetRef,
      resumeControllerRef: resumeController,
      generatingMessage,
      flushGeneratingMessages,
      scrollToBottom: autoScrollToBottom,
      finishChatGenerateStatus,
      onChatGeneratingConflictRecovered
    });
  const requestStopChat = useMemoizedFn(async () => {
    const generateTarget = getActiveGenerateStopTarget();
    const resumeTarget = getActiveResumeStopTarget();
    const { waitForStreamSettle, abortClientRequest } = createCapturedStopHandlers({
      controllers: [...generateTarget.controllers, resumeTarget.controller],
      streamPromises: [generateTarget.streamPromise, resumeTarget.streamPromise]
    });

    await requestStopAndAbortClient({
      requestStop: () =>
        postStopV2Chat({
          ...chatAuthTarget,
          chatId
        }),
      waitForStreamSettle,
      abortClientRequest
    });
  });

  useEffect(() => {
    if (!chatGeneratingConflict || isChatting) return;

    // eslint-disable-next-line react-hooks/set-state-in-effect -- consume the one-shot recovery signal after the failed round is rolled back
    setChatGeneratingConflict(undefined);
    recoverChatGeneratingConflict(chatGeneratingConflict);
  }, [chatGeneratingConflict, isChatting, recoverChatGeneratingConflict]);

  // 日志详情是历史回看场景，底部“内容由 AI 生成”合规提示与交互操作面板只在真实对话入口展示
  const isLogMode = chatType === ChatTypeEnum.log;
  const hasActiveInterrupts = activeInterruptCards.length > 0;
  const canRenderInterruptDock = Boolean(
    !isLogMode && active && onStartChat && chatStarted && hasActiveInterrupts
  );
  const isSideDockActive = Boolean(
    canRenderInterruptDock && isPc && dockMode === 'side' && !isDockCollapsed
  );
  const canRenderChatInput = Boolean(
    onStartChat && chatStarted && active && (canSendQuery || hasActiveInterrupts)
  );
  const canSendPrompt = canRenderChatInput && !hasActiveInterrupts && !isRoundPending;
  const canRenderScrollToBottomButton =
    (chatType === ChatTypeEnum.chat ||
      chatType === ChatTypeEnum.home ||
      chatType === ChatTypeEnum.test ||
      chatType === ChatTypeEnum.share) &&
    isScrollToBottomButtonVisible;

  const focusInterrupt = useMemoizedFn((interruptId: string) => {
    setActiveInterruptId(interruptId);
    setIsDockCollapsed(false);
  });

  const handleToggleDockCollapse = useMemoizedFn(() => {
    setIsDockCollapsed((prev) => !prev);
  });

  const handleToggleDockMode = useMemoizedFn(() => {
    setDockMode((prev) => (prev === 'side' ? 'bottom' : 'side'));
    setIsDockCollapsed(false);
  });

  const handleSubmitAgentAsk = useMemoizedFn(
    (
      card: Extract<ClientInteractiveCard, { type: 'agentAsk' }>,
      questions: AgentAskQuestion[],
      answers: string[]
    ) => {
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

  const handleSubmitInterruptCards = useMemoizedFn(
    async (answers: WorkflowInterruptAnswerItem[]) => {
      if (answers.length === 0) return;
      if (disabledSendTip) {
        toast({
          title: disabledSendTip,
          status: 'warning'
        });
        return;
      }

      const targetCardMap = new Map(
        activeInterruptCards.map((card) => [card.interruptId, card] as const)
      );
      const primaryCard = targetCardMap.get(answers[0].interruptId) ?? lastInteractive;
      const primaryPayload = answers[0].payload;
      const fallbackText =
        typeof primaryPayload === 'string'
          ? primaryPayload
          : primaryPayload !== undefined
            ? JSON.stringify(primaryPayload)
            : '';

      // 编辑器草稿调试（chatTest）静止冷态下，未保存画布 nodes/edges 仅存在于前端，
      // 因此经由 /api/core/chat/chatTest 携带最新草稿与 interruptAnswers 冷恢复。
      if (chatType === ChatTypeEnum.test && !isChatting) {
        sendPrompt({
          text: fallbackText,
          interactive: primaryCard,
          interruptId: answers[0].interruptId,
          interruptAnswers: answers
        });
        return;
      }

      if (!chatId) return;

      const targetSourceKey = sourceKey;
      const targetChatId = chatId;
      const answerIds = answers.map((item) => item.interruptId);

      setSubmittingInterruptIds((prev) => {
        const next = new Set(prev);
        answerIds.forEach((id) => next.add(id));
        return next;
      });

      try {
        const requestVariables = formatChatRequestVariables({
          variableList,
          variables: chatForm.getValues('variables')
        });
        const res = await postSubmitChatInterrupt({
          ...chatAuthTarget,
          chatId: targetChatId,
          answers,
          variables: requestVariables,
          detail: true
        });

        if (
          activeSourceKeyRef.current !== targetSourceKey ||
          activeChatIdRef.current !== targetChatId
        ) {
          return;
        }

        const acceptedSet = new Set(
          res.acceptedInterruptIds.length > 0 ? res.acceptedInterruptIds : answerIds
        );
        const answerPayloadMap = new Map(
          answers.map((item) => [item.interruptId, item.payload] as const)
        );

        setLocallyClosedInterruptIds((prev) => {
          const next = new Set(prev);
          acceptedSet.forEach((id) => next.add(id));
          return next;
        });
        setChatBoxData((state) =>
          state.sourceKey === targetSourceKey &&
          state.chatId === targetChatId &&
          state.activeInterrupts
            ? {
                ...state,
                activeInterrupts: state.activeInterrupts.filter(
                  (card) => !acceptedSet.has(card.interruptId)
                )
              }
            : state
        );
        // 乐观回写本地气泡回执状态（保持消息 status 不变，避免在 streamMode==='attach' 前置位 isChatting 阻塞 resume）。
        setChatRecords((records) => {
          const lastIndex = records.length - 1;
          if (lastIndex < 0) return records;
          const lastRecord = records[lastIndex];
          if (lastRecord.obj !== ChatRoleEnum.AI) return records;

          let updated = false;
          const nextValue = lastRecord.value.map((val) => {
            if (!val.interactive || !acceptedSet.has(val.interactive.interruptId)) {
              return val;
            }
            const parsed = parseClientInteractiveCard(val.interactive);
            if (!parsed) return val;
            updated = true;
            return {
              ...val,
              interactive: applyClientInteractiveAnswer(
                parsed,
                answerPayloadMap.get(parsed.interruptId)
              )
            };
          });

          if (!updated) return records;
          return [
            ...records.slice(0, lastIndex),
            {
              ...lastRecord,
              value: nextValue
            }
          ];
        });

        if (res.streamMode === 'attach') {
          attachInterruptStream();
        }
      } catch (error) {
        if (
          activeSourceKeyRef.current === targetSourceKey &&
          activeChatIdRef.current === targetChatId
        ) {
          toast({
            title: t(getErrText(error, t('common:core.chat.error.Chat error') as any)),
            status: 'error',
            duration: 5000,
            isClosable: true
          });
        }
      } finally {
        if (
          activeSourceKeyRef.current === targetSourceKey &&
          activeChatIdRef.current === targetChatId
        ) {
          setSubmittingInterruptIds((prev) => {
            const next = new Set(prev);
            answerIds.forEach((id) => next.delete(id));
            return next;
          });
        }
      }
    }
  );

  const handleCancelAllInterrupts = useMemoizedFn(async () => {
    if (!chatId || isCancellingInterrupts) return;
    const targetSourceKey = sourceKey;
    const targetChatId = chatId;
    const currentCardIds = activeInterruptCards.map((card) => card.interruptId);

    setIsCancellingInterrupts(true);
    try {
      const res = await postCancelChatInterrupt({
        ...chatAuthTarget,
        chatId: targetChatId
      });

      if (
        activeSourceKeyRef.current !== targetSourceKey ||
        activeChatIdRef.current !== targetChatId
      ) {
        return;
      }

      const closedIds = new Set<string>([...res.expiredInterruptIds, ...currentCardIds]);
      setLocallyClosedInterruptIds((prev) => {
        const next = new Set(prev);
        closedIds.forEach((id) => next.add(id));
        return next;
      });
      setChatBoxData((state) =>
        state.sourceKey === targetSourceKey && state.chatId === targetChatId
          ? {
              ...state,
              activeInterrupts: []
            }
          : state
      );
      setChatRecords((records) => {
        const lastIndex = records.length - 1;
        if (lastIndex < 0) return records;
        const lastRecord = records[lastIndex];
        if (lastRecord.obj !== ChatRoleEnum.AI) return records;

        let updated = false;
        const nextValue = lastRecord.value.map((val) => {
          if (!val.interactive || !closedIds.has(val.interactive.interruptId)) {
            return val;
          }
          const parsed = parseClientInteractiveCard(val.interactive);
          if (!parsed || parsed.status !== 'pending') return val;
          updated = true;
          return {
            ...val,
            interactive: {
              ...parsed,
              status: 'expired' as const
            }
          };
        });

        if (!updated) return records;
        return [
          ...records.slice(0, lastIndex),
          {
            ...lastRecord,
            value: nextValue
          }
        ];
      });
    } catch (error) {
      if (
        activeSourceKeyRef.current === targetSourceKey &&
        activeChatIdRef.current === targetChatId
      ) {
        toast({
          title: t(getErrText(error, t('common:core.chat.error.Chat error') as any)),
          status: 'error',
          duration: 5000,
          isClosable: true
        });
      }
    } finally {
      if (
        activeSourceKeyRef.current === targetSourceKey &&
        activeChatIdRef.current === targetChatId
      ) {
        setIsCancellingInterrupts(false);
      }
    }
  });

  const sendInstanceMessage = useMemoizedFn((input: ChatBoxInputType) => {
    if (!canSendPrompt) return;
    const interactive = input.interactive ?? lastInteractive;
    sendPrompt({
      ...input,
      interactive,
      interruptId: input.interruptId ?? interactive?.interruptId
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
      focusInterrupt: !isLogMode && active && Boolean(onStartChat) ? focusInterrupt : undefined
    }),
    [
      active,
      continueInstanceInteractive,
      fillInstanceInput,
      focusInterrupt,
      isLogMode,
      onStartChat,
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
    if (!trimmedText) return;

    sendPromptWithDisabledGuard({
      text: trimmedText,
      interactive: lastInteractive,
      interruptId: lastInteractive?.interruptId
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
      setLocallyClosedInterruptIds(new Set());
      setSubmittingInterruptIds(new Set());
      setActiveInterruptId('');
      setIsDockCollapsed(false);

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
            <Flex
              flex="1 0 0"
              h={0}
              minW={0}
              w="100%"
              direction={isSideDockActive ? 'row' : 'column'}
            >
              <Flex direction="column" flex="1 0 0" minH={0} minW={0}>
                <AppChatMain
                  isLoading={showInitialLoading && isInitialLoadingRecords}
                  paginationLoading={paginationLoading}
                  ScrollData={ScrollData}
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
                <Box
                  {...ChatInputWrapperStyle}
                  {...inputBodyProps}
                  display={canRenderInterruptDock && !isSideDockActive ? 'none' : undefined}
                >
                  {canRenderChatInput && (
                    <>
                      {resolvedFeatures.workorder && <WorkorderEntrance />}
                      <Box position="relative">
                        <ScrollToBottomButton
                          isVisible={canRenderScrollToBottomButton}
                          onClick={() => scrollToBottom('smooth')}
                        />

                        <Box display={hasActiveInterrupts ? 'none' : undefined}>
                          <ChatInput
                            onSendMessage={sendPromptWithDisabledGuard}
                            lastInteractive={lastInteractive}
                            onStopChat={requestStopChat}
                            enableInputGuide={resolvedFeatures.inputGuide}
                            enableVoiceInput={resolvedFeatures.voice}
                            disableSend={isRoundPending}
                            TextareaDom={TextareaDom}
                            textareaRef={textareaRef}
                            resetInputVal={resetInputVal}
                            chatForm={chatForm}
                            workflowBuilderStyle={resolvedFeatures.workflowBuilderInput}
                          />
                        </Box>
                      </Box>
                    </>
                  )}
                  {!isLogMode && complianceTipPlacement !== 'external' && (
                    <ComplianceTip type={'chat'} pt={0} pb={4} />
                  )}
                </Box>
              </Flex>

              {/* 底部与右侧分栏共用同一 React 挂载位，切换布局与收起/展开时保留全部表单草稿与上传状态。 */}
              {canRenderInterruptDock && (
                <Box
                  flexShrink={0}
                  w={isSideDockActive ? '380px' : '100%'}
                  maxW={isSideDockActive ? '42%' : undefined}
                  h={isSideDockActive ? '100%' : 'auto'}
                  {...(isSideDockActive ? {} : { ...ChatInputWrapperStyle, ...inputBodyProps })}
                >
                  {!isSideDockActive && resolvedFeatures.workorder && <WorkorderEntrance />}
                  <Box
                    position="relative"
                    w="100%"
                    h={isSideDockActive ? '100%' : 'auto'}
                    maxW={
                      isSideDockActive ? undefined : (inputBodyProps?.maxW ?? ['100%', '780px'])
                    }
                    mx={
                      isSideDockActive
                        ? undefined
                        : (inputBodyProps?.mx ?? inputBodyProps?.margin ?? 'auto')
                    }
                    pb={
                      isSideDockActive
                        ? undefined
                        : (inputBodyProps?.pb ?? ['calc(16px + env(safe-area-inset-bottom))', 4])
                    }
                  >
                    {!isSideDockActive && (
                      <ScrollToBottomButton
                        isVisible={canRenderScrollToBottomButton}
                        onClick={() => scrollToBottom('smooth')}
                      />
                    )}
                    <PendingInterruptDock
                      cards={activeInterruptCards}
                      activeInterruptId={effectiveActiveInterruptId}
                      onSelectInterruptId={setActiveInterruptId}
                      isCollapsed={isDockCollapsed}
                      onToggleCollapse={handleToggleDockCollapse}
                      dockMode={isSideDockActive ? 'side' : 'bottom'}
                      onToggleDockMode={handleToggleDockMode}
                      showDockModeToggle={isPc}
                      submittingIds={submittingInterruptIds}
                      isCancelling={isCancellingInterrupts}
                      hideAgentAskOptionDescription={resolvedFeatures.hideAgentAskOptionDescription}
                      onSubmitCards={handleSubmitInterruptCards}
                      onSubmitAgentAsk={handleSubmitAgentAsk}
                      onCancelAll={handleCancelAllInterrupts}
                    />
                  </Box>
                  {!isSideDockActive && !isLogMode && complianceTipPlacement !== 'external' && (
                    <ComplianceTip type={'chat'} pt={0} pb={4} />
                  )}
                </Box>
              )}
            </Flex>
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
