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
import { useTranslation } from 'next-i18next';
import type { MarkChatReadBodyType } from '@fastgpt/global/openapi/core/chat/history/api';
import { postStopV2Chat } from '@/web/core/chat/api';
import type {
  ChatBoxInputType,
  ChatGenerateStatusChangeHandler,
  ChatGeneratingConflictRecovery,
  ChatStreamDisconnectRecovery
} from './type';
import type { generatingMessageProps, StartChatFnProps } from '../type';
import ChatInput from './Input/ChatInput';
import AgentAskComposer from './Input/AgentAskComposer';
import { parseAgentAskArguments } from '@fastgpt/global/core/ai/agent/utils';
import { ChatStatusEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { useUserStore } from '@/web/support/user/useUserStore';
import type { ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';
import {
  findInteractiveByInterruptId,
  getInteractiveByHistories,
  isPendingAgentAsk,
  isPendingWorkflowBuilderPreview
} from './utils/interactive';
import { isAgentAskInteractive } from '@fastgpt/global/core/workflow/runtime/utils';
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
import { WorkflowBuilderPreviewComposer } from '../../components/AIResponseBox/WorkflowBuilder/WorkflowBuilderPreviewComposer';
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
              hasBeenRead: finishedInActiveChat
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
  const handleStreamDisconnected = useMemoizedFn((recovery: ChatStreamDisconnectRecovery) =>
    Boolean(recoverDisconnectedStreamRef.current?.(recovery))
  );

  const {
    abortRequest,
    getActiveGenerateStopTarget,
    flushGeneratingMessages,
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
    // Reset local UI state when switching chats.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional reset on chat switch
    setQuestionGuide([]);
    setChatGeneratingConflict(undefined);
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

  const { recoverChatGeneratingConflict, recoverDisconnectedStream, getActiveResumeStopTarget } =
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
      resetActiveAiBubble,
      resetStreamEpochTracker,
      scrollToBottom: autoScrollToBottom,
      finishChatGenerateStatus,
      onChatGeneratingConflictRecovered
    });
  useLayoutEffect(() => {
    recoverDisconnectedStreamRef.current = recoverDisconnectedStream;
  }, [recoverDisconnectedStream]);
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

  const isAgentAskPending = isPendingAgentAsk(lastInteractive);
  const activeAsk =
    isAgentAskPending && isAgentAskInteractive(lastInteractive)
      ? parseAgentAskArguments(lastInteractive.params.arguments)
      : undefined;
  const isWorkflowBuilderPreviewPending = isPendingWorkflowBuilderPreview(lastInteractive);
  const isBlockingInteractivePending = isAgentAskPending || isWorkflowBuilderPreviewPending;
  const canRenderChatInput =
    onStartChat && chatStarted && active && (canSendQuery || isBlockingInteractivePending);
  const canSendPrompt = canRenderChatInput && !isRoundPending;
  // 日志详情是历史回看场景，底部“内容由 AI 生成”合规提示只在真实对话入口展示
  const isLogMode = chatType === ChatTypeEnum.log;
  const canRenderScrollToBottomButton =
    (chatType === ChatTypeEnum.chat ||
      chatType === ChatTypeEnum.home ||
      chatType === ChatTypeEnum.test ||
      chatType === ChatTypeEnum.share) &&
    isScrollToBottomButtonVisible;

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
      fillInput: fillInstanceInput
    }),
    [continueInstanceInteractive, fillInstanceInput, sendInstanceMessage]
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
              <Box {...ChatInputWrapperStyle} {...inputBodyProps}>
                {canRenderChatInput && (
                  <>
                    {resolvedFeatures.workorder && <WorkorderEntrance />}
                    <Box position="relative">
                      <ScrollToBottomButton
                        isVisible={canRenderScrollToBottomButton}
                        onClick={() => scrollToBottom('smooth')}
                      />

                      <Box display={isBlockingInteractivePending ? 'none' : undefined}>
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
                      {isAgentAskPending && activeAsk && (
                        <Box
                          w={'100%'}
                          maxW={inputBodyProps?.maxW ?? ['100%', '780px']}
                          mx={inputBodyProps?.mx ?? inputBodyProps?.margin ?? 'auto'}
                          pb={inputBodyProps?.pb ?? ['calc(16px + env(safe-area-inset-bottom))', 4]}
                        >
                          <AgentAskComposer
                            questions={activeAsk.questions}
                            showOptionValue={!resolvedFeatures.hideAgentAskOptionDescription}
                            onSubmit={(answers) =>
                              sendPromptWithDisabledGuard({
                                select: {
                                  type: 'agentAsk',
                                  questions: activeAsk.questions.map(({ question }, index) => ({
                                    question,
                                    value: answers[index] ?? ''
                                  }))
                                },
                                interactive: lastInteractive,
                                interruptId: lastInteractive?.interruptId
                              })
                            }
                          />
                        </Box>
                      )}
                      {isWorkflowBuilderPreviewPending &&
                        lastInteractive?.type === 'workflowBuilderPreview' && (
                          <Box
                            w={'100%'}
                            maxW={inputBodyProps?.maxW ?? ['100%', '780px']}
                            mx={inputBodyProps?.mx ?? inputBodyProps?.margin ?? 'auto'}
                            pb={
                              inputBodyProps?.pb ?? ['calc(16px + env(safe-area-inset-bottom))', 4]
                            }
                          >
                            <WorkflowBuilderPreviewComposer interactive={lastInteractive} />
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
