import { JSDOM } from 'jsdom';
import React, { act, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useForm } from 'react-hook-form';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import { ChatBoxContext } from '@/components/core/chat/ChatContainer/ChatBox/Provider';
import { WorkflowRuntimeContext } from '@/components/core/chat/ChatContainer/context/workflowRuntimeContext';
import { createSubAgentStreamStore } from '@/components/core/chat/ChatContainer/ChatBox/utils/subAgentStreamStore';
import { useChatInputForm } from '@/components/core/chat/ChatContainer/ChatBox/hooks/useChatInputForm';
import { useChatGenerate } from '@/components/core/chat/ChatContainer/ChatBox/hooks/useChatGenerate';
import { useChatResume } from '@/components/core/chat/ChatContainer/ChatBox/hooks/useChatResume';
import { useChatRecordActions } from '@/components/core/chat/ChatContainer/ChatBox/hooks/useChatRecordActions';
import {
  createCapturedStopHandlers,
  createInterruptSessionState,
  drainPendingAttachOnResumeSettled,
  drainPendingInterruptAttach,
  requestStopAndAbortClient
} from '@/components/core/chat/ChatContainer/ChatBox/utils/stop';
import { findAllActivePendingInteractives } from '@/components/core/chat/ChatContainer/ChatBox/utils/interactiveCard';
import ChatInput from '@/components/core/chat/ChatContainer/ChatBox/Input/ChatInput';
import { ChatTypeEnum } from '@/components/core/chat/ChatContainer/ChatBox/constants';
import { PluginRunBoxTabEnum } from '@/components/core/chat/ChatContainer/PluginRunBox/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum,
  ChatStatusEnum
} from '@fastgpt/global/core/chat/constants';
import type {
  ChatBoxInputFormType,
  ChatGeneratingConflictRecovery,
  ChatSiteItemType,
  ChatStreamDisconnectRecovery
} from '@/components/core/chat/ChatContainer/ChatBox/type';
import { clearChatInputDrafts, readChatInputDraft } from '@/web/core/chat/inputDraft/storage';
import { addStatisticalDataToHistoryItem } from '@/global/core/chat/utils';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { UserChatSelectType } from '@fastgpt/global/core/chat/input/type';
import { AuxiliaryGenerationEventEnum } from '@fastgpt/global/core/ai/auxiliaryGeneration/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import {
  MODERATION_BLOCKED_ERROR_MESSAGE,
  MODERATION_BLOCKED_REPLACE_TEXT,
  MODERATION_ERROR_BLOCKED_MESSAGE
} from '@fastgpt/global/core/plugin/moderation/constants';
import { ChatAgentConfigFormDataSchema } from '@fastgpt/global/core/ai/auxiliaryGeneration/type';
import type { generatingMessageProps } from '@/components/core/chat/ChatContainer/type';
import { createStreamFetchError, type streamResumeFetch } from '@/web/common/api/fetch';

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  resume: vi.fn(),
  onGeneratingMessage: vi.fn(),
  applyConfig: vi.fn(),
  toast: vi.fn(),
  startAudio: vi.fn(),
  finishAudio: vi.fn(),
  notifyStatus: vi.fn(),
  finishStatus: vi.fn(),
  onResumeStart: vi.fn(),
  onResumeSettled: vi.fn(),
  createGuide: vi.fn(),
  splitAudio: vi.fn(),
  scroll: vi.fn(),
  deleteRecords: vi.fn(),
  getRecords: vi.fn(),
  refreshRecords: vi.fn(),
  truncateRecords: vi.fn(),
  system: { isPc: false }
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => mocks.system }));
vi.mock('@/web/common/api/fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/web/common/api/fetch')>()),
  streamResumeFetch: mocks.resume
}));
vi.mock('@/web/core/chat/record/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/web/core/chat/record/api')>()),
  delChatRecordById: mocks.deleteRecords,
  getChatRecords: mocks.getRecords
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { limit: {} }, setNotSufficientModalType: () => {} })
}));
vi.mock('@/components/core/chat/ChatContainer/ChatBox/Input/VoiceInput', async () => {
  const { createElement, forwardRef, useImperativeHandle } = await import('react');
  return {
    // 只替换麦克风和转录服务，保留 ChatInput 的真实语音发送入口。
    default: forwardRef<unknown, { handleSend: (text: string) => void }>(({ handleSend }, ref) => {
      useImperativeHandle(ref, () => ({ onSpeak: () => {} }));
      return createElement('button', { onClick: () => handleSend('spoken input') }, 'voice-send');
    })
  };
});

const identity = { tmbId: 'member', appId: 'app', chatId: 'A' };
const sourceKey = 'app:app';
const file = {
  id: 'file',
  uploadId: 'upload',
  key: 'chat/file.pdf',
  name: 'file.pdf',
  type: 'file' as const,
  url: 'https://old',
  icon: 'icon',
  status: 1 as const
};

describe('useChatGenerate.sendPrompt', () => {
  let dom: JSDOM;
  let root: Root;
  let input: ReturnType<typeof useChatInputForm>;
  let generate: ReturnType<typeof useChatGenerate>;
  let resumeHook: ReturnType<typeof useChatResume>;
  let recordActions: ReturnType<typeof useChatRecordActions>;
  let records: ChatSiteItemType[];
  let setRecords: React.Dispatch<React.SetStateAction<ChatSiteItemType[]>>;
  let setBoxData: React.Dispatch<
    React.SetStateAction<
      React.ComponentProps<typeof ChatItemContext.Provider>['value']['chatBoxData']
    >
  >;

  const Harness = ({
    chatId,
    pending,
    tmbId,
    withComposer,
    resume,
    onStreamDisconnected,
    onBeforeReconnectBackoff,
    onResumeSettled
  }: {
    chatId: string;
    pending: boolean;
    tmbId: string;
    withComposer: boolean;
    resume: boolean;
    onStreamDisconnected?: (recovery: ChatStreamDisconnectRecovery) => boolean;
    onBeforeReconnectBackoff?: () => boolean;
    onResumeSettled?: (outcome: {
      finalStatus: ChatGenerateStatusEnum;
      sourceKey: string;
      chatId: string;
      completedRecords?: ChatSiteItemType[];
      hasActiveResumeController: boolean;
    }) => void;
  }) => {
    const textarea = useRef<HTMLTextAreaElement>(null);
    const activeSource = useRef<string | undefined>(sourceKey);
    const activeChat = useRef<string | undefined>(chatId);
    const resumeController = useRef<AbortController>();
    const resumedChatTarget = useRef<string>();
    const [conflict, setConflict] = useState<ChatGeneratingConflictRecovery>();
    const recoverDisconnectedRef = useRef<
      ((recovery: ChatStreamDisconnectRecovery) => boolean) | undefined
    >(undefined);
    useLayoutEffect(() => {
      activeChat.current = chatId;
    }, [chatId]);
    input = useChatInputForm({
      sourceKey,
      chatId,
      draftIdentity: { ...identity, tmbId, chatId },
      chatBoxSourceKey: sourceKey,
      chatRecordsLength: records.length,
      chatType: ChatTypeEnum.chat,
      variableList: [],
      TextareaDom: textarea
    });
    generate = useChatGenerate({
      onStartChat: mocks.start,
      onGeneratingMessage: mocks.onGeneratingMessage,
      isRoundPending: pending,
      chatControllerRef: useRef(new AbortController()),
      questionGuideControllerRef: useRef(new AbortController()),
      pluginControllerRef: useRef(new AbortController()),
      resumeControllerRef: resumeController,
      resumedChatTargetRef: resumedChatTarget,
      activeSourceKeyRef: activeSource,
      activeChatIdRef: activeChat,
      TextareaDom: textarea,
      captureSubmittedInput: input.captureSubmittedInput,
      isSubmittedInputCurrent: input.isSubmittedInputCurrent,
      clearSubmittedInput: input.clearSubmittedInput,
      restoreSubmittedInput: input.restoreSubmittedInput,
      setQuestionGuide: () => {},
      createQuestionGuide: mocks.createGuide,
      scrollToBottom: () => {},
      generatingScroll: mocks.scroll,
      notifyChatGenerateStatusChange: mocks.notifyStatus,
      finishChatGenerateStatus: mocks.finishStatus,
      onChatGeneratingConflict: resume ? setConflict : undefined,
      onStreamDisconnected:
        onStreamDisconnected ??
        (resume ? (recovery) => Boolean(recoverDisconnectedRef.current?.(recovery)) : undefined)
    });
    resumeHook = useChatResume({
      enableAutoResume: resume,
      isReady: true,
      resumeTargetAiDataId: records.at(-1)?.dataId,
      activeSourceKeyRef: activeSource,
      activeChatIdRef: activeChat,
      resumedChatTargetRef: resumedChatTarget,
      resumeControllerRef: resumeController,
      generatingMessage: generate.generatingMessage,
      flushGeneratingMessages: generate.flushGeneratingMessages,
      captureActiveAiBubbleBaseline: generate.captureActiveAiBubbleBaseline,
      resetActiveAiBubble: generate.resetActiveAiBubble,
      resetStreamEpochTracker: generate.resetStreamEpochTracker,
      scrollToBottom: mocks.scroll,
      finishChatGenerateStatus: mocks.finishStatus,
      onResumeStart: mocks.onResumeStart,
      onBeforeReconnectBackoff,
      onResumeSettled: (outcome) => {
        mocks.onResumeSettled(outcome);
        onResumeSettled?.({
          ...outcome,
          hasActiveResumeController: Boolean(resumeController.current)
        });
      }
    });
    const { recoverChatGeneratingConflict, recoverDisconnectedStream } = resumeHook;
    useLayoutEffect(() => {
      recoverDisconnectedRef.current = recoverDisconnectedStream;
    }, [recoverDisconnectedStream]);
    useEffect(() => {
      if (!conflict) return;
      setConflict(undefined);
      recoverChatGeneratingConflict(conflict);
    }, [conflict, recoverChatGeneratingConflict]);
    recordActions = useChatRecordActions({ sendPrompt: generate.sendPrompt });
    return withComposer
      ? React.createElement(ChatInput, {
          onSendMessage: generate.sendPrompt,
          onStopChat: async () => {},
          enableInputGuide: false,
          enableVoiceInput: true,
          TextareaDom: textarea,
          textareaRef: input.textareaRef,
          resetInputVal: input.resetInputVal,
          chatForm: input.chatForm
        })
      : React.createElement('textarea', { ref: textarea });
  };

  const Wrapper = ({
    chatId,
    required,
    pending,
    tmbId,
    withComposer,
    resume,
    deriveIsChatting,
    onStreamDisconnected,
    onBeforeReconnectBackoff,
    onResumeSettled
  }: {
    chatId: string;
    required: boolean;
    pending: boolean;
    tmbId: string;
    withComposer: boolean;
    resume: boolean;
    deriveIsChatting: boolean;
    onStreamDisconnected?: (recovery: ChatStreamDisconnectRecovery) => boolean;
    onBeforeReconnectBackoff?: () => boolean;
    onResumeSettled?: (outcome: {
      finalStatus: ChatGenerateStatusEnum;
      sourceKey: string;
      chatId: string;
      completedRecords?: ChatSiteItemType[];
      hasActiveResumeController: boolean;
    }) => void;
  }) => {
    const variablesForm = useForm<ChatBoxInputFormType>({
      defaultValues: { input: '', files: [], chatStarted: false, variables: { required: '' } }
    });
    variablesForm.register('variables.required', { required });
    const [chatRecords, setChatRecords] = useState<ChatSiteItemType[]>(
      resume
        ? [
            {
              dataId: 'resumed-ai',
              obj: ChatRoleEnum.AI,
              status: ChatStatusEnum.loading,
              value: []
            }
          ]
        : []
    );
    records = chatRecords;
    setRecords = setChatRecords;
    const [chatBoxData, setChatBoxData] = useState<
      React.ComponentProps<typeof ChatItemContext.Provider>['value']['chatBoxData']
    >({
      appId: 'app',
      sourceKey,
      chatId,
      chatGenerateStatus: resume ? ChatGenerateStatusEnum.generating : undefined,
      app: { name: 'App', type: AppTypeEnum.simple, pluginInputs: [] }
    });
    setBoxData = setChatBoxData;
    const runtime: React.ComponentProps<typeof WorkflowRuntimeContext.Provider>['value'] = {
      sourceTarget: { sourceType: ChatSourceTypeEnum.app, sourceId: 'app' },
      sourceKey,
      chatId,
      outLinkAuthData: undefined,
      fileUploadMode: 'runtime' as const,
      fileUploading: false,
      setFileUploadingCount: () => {}
    };
    // 仅提供发送 hook 消费的 context 字段；表单校验、records 更新和草稿逻辑均使用真实实现。
    const item: React.ComponentProps<typeof ChatItemContext.Provider>['value'] = {
      ChatBoxRef: null,
      variablesForm,
      pluginRunTab: PluginRunBoxTabEnum.input,
      setPluginRunTab: () => {},
      chatBoxData,
      setChatBoxData,
      isPlugin: false,
      resetVariables: () => {},
      clearChatRecords: () => {},
      setCiteModalData: () => {},
      isVariableVisible: true,
      setIsVariableVisible: () => {},
      resetUIState: () => {},
      showRouteToDatasetDetail: false,
      canDownloadSource: false,
      isShowCite: false,
      isShowFullText: false,
      showRunningStatus: false,
      showSkillReferences: false,
      showWholeResponse: false
    };
    const record: React.ComponentProps<typeof ChatRecordContext.Provider>['value'] = {
      isLoadingRecords: false,
      isInitialLoadingRecords: false,
      chatRecords,
      setChatRecords,
      isChatRecordsLoaded: true,
      totalRecordsCount: chatRecords.length,
      scrollProps: {},
      itemRefs: { current: new Map() },
      refreshChatRecords: async () => {
        const history = await mocks.refreshRecords();
        setChatRecords(history);
        return history;
      },
      truncateChatRecords: async (dataId: string) => {
        const history = await mocks.truncateRecords(dataId);
        setChatRecords(history);
        return history;
      }
    };
    const chat: React.ComponentProps<typeof ChatBoxContext.Provider>['value'] = {
      chatType: ChatTypeEnum.chat,
      welcomeText: '',
      welcomeQuestions: [],
      questionGuide: { open: false },
      ttsConfig: { type: 'none' },
      autoTTSResponse: false,
      isChatting: deriveIsChatting
        ? Boolean(
            chatRecords.length > 0 && chatRecords[chatRecords.length - 1]?.status !== 'finish'
          )
        : false,
      audioLoading: false,
      audioPlaying: false,
      hasAudio: false,
      playAudioByText: async () => ({}),
      cancelAudio: () => {},
      audioPlayingChatId: undefined,
      variableList: [],
      startSegmentedAudio: mocks.startAudio,
      finishSegmentedAudio: mocks.finishAudio,
      setAudioPlayingChatId: () => {},
      splitText2Audio: mocks.splitAudio,
      fileSelectConfig: { canSelectFile: true, canSelectImg: true },
      whisperConfig: { open: true, autoSend: true, autoTTSResponse: false },
      chatInputGuide: { open: false, customUrl: '' },
      getHistoryResponseData: async () => [],
      subAgentStreamStore
    };
    /* eslint-disable react/no-children-prop -- Provider 的 children 为必填，createElement 的第三参无法满足该类型约束。 */
    return React.createElement(WorkflowRuntimeContext.Provider, {
      value: runtime,
      children: React.createElement(ChatItemContext.Provider, {
        value: item,
        children: React.createElement(ChatRecordContext.Provider, {
          value: record,
          children: React.createElement(ChatBoxContext.Provider, {
            value: chat,
            children: React.createElement(Harness, {
              chatId,
              pending,
              tmbId,
              withComposer,
              resume,
              onStreamDisconnected,
              onBeforeReconnectBackoff,
              onResumeSettled
            })
          })
        })
      })
    });
    /* eslint-enable react/no-children-prop */
  };
  let subAgentStreamStore = createSubAgentStreamStore();
  const render = async ({
    chatId = 'A',
    required = false,
    pending = false,
    tmbId = identity.tmbId,
    withComposer = false,
    resume = false,
    deriveIsChatting = false,
    onStreamDisconnected,
    onBeforeReconnectBackoff,
    onResumeSettled
  }: {
    chatId?: string;
    required?: boolean;
    pending?: boolean;
    tmbId?: string;
    withComposer?: boolean;
    resume?: boolean;
    deriveIsChatting?: boolean;
    onStreamDisconnected?: (recovery: ChatStreamDisconnectRecovery) => boolean;
    onBeforeReconnectBackoff?: () => boolean;
    onResumeSettled?: (outcome: {
      finalStatus: ChatGenerateStatusEnum;
      sourceKey: string;
      chatId: string;
      completedRecords?: ChatSiteItemType[];
      hasActiveResumeController: boolean;
    }) => void;
  } = {}) =>
    act(async () =>
      root.render(
        React.createElement(Wrapper, {
          chatId,
          required,
          pending,
          tmbId,
          withComposer,
          resume,
          deriveIsChatting,
          onStreamDisconnected,
          onBeforeReconnectBackoff,
          onResumeSettled
        })
      )
    );
  const edit = async (text: string, files: (typeof file)[] = []) =>
    act(async () => input.resetInputVal({ text, files }));
  const send = async ({ clearInput = true, text = 'submitted', autoTTSResponse = false } = {}) =>
    act(async () => {
      generate.sendPrompt({
        text,
        files: input.chatForm.getValues('files'),
        clearInput,
        autoTTSResponse
      });
      await vi.advanceTimersByTimeAsync(0);
    });

  beforeEach(() => {
    dom = new JSDOM('<div id="root"></div>', {
      url: 'https://fastgpt.example',
      pretendToBeVisual: true
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('FileList', dom.window.FileList);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => callback(0));
    vi.useFakeTimers();
    clearChatInputDrafts();
    vi.clearAllMocks();
    mocks.system.isPc = false;
    mocks.start.mockResolvedValue({ responseText: 'answer' });
    mocks.resume.mockResolvedValue({ responseText: '' });
    mocks.onGeneratingMessage.mockImplementation((message: generatingMessageProps) => {
      if (message.event === AuxiliaryGenerationEventEnum.chatAgentConfig && message.formData) {
        mocks.applyConfig(message.formData);
      }
    });
    mocks.deleteRecords.mockResolvedValue(undefined);
    mocks.truncateRecords.mockImplementation(async (dataId: string) =>
      records.slice(
        0,
        records.findIndex((item) => item.dataId === dataId)
      )
    );
    mocks.startAudio.mockResolvedValue(undefined);
    subAgentStreamStore = createSubAgentStreamStore();
    root = createRoot(document.getElementById('root')!);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.clearAllTimers();
    vi.useRealTimers();
    clearChatInputDrafts();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it.each([undefined, ''])('omits an empty file key from the chat request: %j', async (key) => {
    await render();
    await act(async () => {
      generate.sendPrompt({ text: 'question', files: [{ ...file, key }] });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mocks.start).toHaveBeenCalledOnce();
    const human = records.find((item) => item.obj === ChatRoleEnum.Human);
    expect(human?.value[0]).toMatchObject({ file: { url: file.url, key: undefined } });
    const request = JSON.parse(JSON.stringify(mocks.start.mock.calls[0][0]));
    expect(request.messages[0].content[0]).toEqual({
      type: 'file_url',
      name: file.name,
      url: file.url,
      fileType: 'document'
    });
  });

  it.each(['streaming', 'completed', 'interactive'] as const)(
    'restores a rejected send and recovers the already loaded original AI: %s',
    async (mode) => {
      const original: ChatSiteItemType = {
        id: 'resumed-ai',
        dataId: 'resumed-ai',
        obj: ChatRoleEnum.AI,
        status: ChatStatusEnum.finish,
        value: []
      };
      mocks.resume
        .mockResolvedValueOnce({
          responseText: '',
          completedChat: {
            chatGenerateStatus: ChatGenerateStatusEnum.done,
            records: { list: [original], total: 1, hasMorePrev: false, hasMoreNext: false }
          }
        })
        .mockImplementationOnce(async ({ onmessage }: Parameters<typeof streamResumeFetch>[0]) => {
          if (mode === 'completed') {
            return {
              responseText: '',
              completedChat: {
                chatGenerateStatus: ChatGenerateStatusEnum.done,
                records: {
                  list: [{ ...original, value: [{ text: { content: 'original A answer' } }] }],
                  total: 1,
                  hasMorePrev: false,
                  hasMoreNext: false
                }
              }
            };
          }
          onmessage({ event: SseResponseEventEnum.answer, text: 'original A answer' });
          return { responseText: 'original A answer' };
        });
      mocks.refreshRecords.mockResolvedValueOnce([original]);
      mocks.start.mockRejectedValueOnce(
        createStreamFetchError({
          error: {
            statusText: 'chatIsGenerating',
            data:
              mode === 'interactive'
                ? { reusePreviousAi: true }
                : { responseChatItemId: 'resumed-ai' }
          },
          fallbackMessage: 'Conflict',
          responseText: ''
        })
      );
      await render({ resume: true });
      expect(mocks.resume).toHaveBeenCalledOnce();
      await edit('rejected B text', [file]);
      await send({ text: 'rejected B text' });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1200);
      });
      expect(mocks.start).toHaveBeenCalledOnce();
      expect(input.chatForm.getValues('input')).toBe('rejected B text');
      expect(input.chatForm.getValues('files')[0].key).toBe(file.key);
      expect(readChatInputDraft(identity)?.text).toBe('rejected B text');
      expect(mocks.refreshRecords).toHaveBeenCalledOnce();
      expect(mocks.resume).toHaveBeenCalledTimes(2);
      expect(records).toHaveLength(1);
      expect(records[0].dataId).toBe('resumed-ai');
      if (mode === 'completed') expect(Object.hasOwn(records[0], 'id')).toBe(false);
      expect(JSON.stringify(records[0].value)).toContain('original A answer');
      expect(JSON.stringify(records)).not.toContain('rejected B text');
    }
  );

  it.each(['normal', 'resume'] as const)(
    'applies generated agent configuration once through the %s stream',
    async (mode) => {
      const formData = ChatAgentConfigFormDataSchema.parse({
        systemPrompt: 'Use the generated agent',
        tools: [{ id: 'systemTool-shared', source: 'system' }]
      });
      const chatAgentBuilderVersion = {
        s3Key: 'chat/helper/config.json',
        expiresAt: '2099-01-01T00:00:00.000Z'
      };
      const event = {
        event: AuxiliaryGenerationEventEnum.chatAgentConfig,
        formData,
        chatAgentBuilderVersion
      };
      mocks.start.mockImplementation(async ({ generatingMessage }) => {
        generatingMessage(event);
        return { responseText: '' };
      });
      mocks.resume.mockImplementation(
        async ({ onmessage }: Parameters<typeof streamResumeFetch>[0]) => {
          onmessage(event);
          return { responseText: '' };
        }
      );

      await render({ resume: mode === 'resume' });
      if (mode === 'normal') await send();

      expect(mocks.applyConfig).toHaveBeenCalledExactlyOnceWith(formData);
      expect(mocks.onGeneratingMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining(event)
      );
      expect(records.at(-1)?.value).toEqual(expect.arrayContaining([{ chatAgentBuilderVersion }]));
      expect(records.every((item) => !Object.hasOwn(item, 'id'))).toBe(true);
      expect(mode === 'resume' ? mocks.resume : mocks.start).toHaveBeenCalledOnce();
      expect(mode === 'resume' ? mocks.start : mocks.resume).not.toHaveBeenCalled();
    }
  );

  it('retains a completed configuration reference after reopening without replaying or auto-applying', async () => {
    const chatAgentBuilderVersion = {
      s3Key: 'chat/helper/completed.json',
      expiresAt: '2099-01-01T00:00:00.000Z'
    };
    mocks.resume.mockResolvedValue({
      responseText: '',
      completedChat: {
        chatGenerateStatus: ChatGenerateStatusEnum.done,
        records: {
          list: [
            {
              id: 'resumed-ai',
              dataId: 'resumed-ai',
              obj: ChatRoleEnum.AI,
              value: [{ chatAgentBuilderVersion }]
            }
          ]
        }
      }
    });
    await render({ resume: true });
    expect(records.at(-1)?.value).toEqual([{ chatAgentBuilderVersion }]);
    expect(mocks.applyConfig).not.toHaveBeenCalled();
  });

  it.each(
    (['agentAsk', 'confirm', 'revise', 'cancel'] as const).flatMap((action) => [
      { action, paginated: false },
      { action, paginated: true }
    ])
  )(
    'creates and retries a structured user reply for $action (paginated: $paginated)',
    async ({ action, paginated }) => {
      const select: UserChatSelectType =
        action === 'agentAsk'
          ? {
              type: 'agentAsk',
              questions: [
                { question: 'Choose?', value: 'upload' },
                { question: 'Details?', value: 'Custom feedback' },
                { question: 'Optional?', value: '' }
              ]
            }
          : action === 'revise'
            ? { type: 'workflowBuilderPreview', action: action, reviseText: 'Add a review branch' }
            : { type: 'workflowBuilderPreview', action: action };
      const interactive: ClientInteractiveCard =
        action === 'agentAsk'
          ? {
              type: 'agentAsk',
              interruptId: 'int-ask-1',
              status: 'pending',
              params: {
                toolCallId: 'ask-1',
                arguments: JSON.stringify({
                  reason: '',
                  blockerType: 'user_choice',
                  questions: (select.type === 'agentAsk' ? select.questions : []).map(
                    ({ question }) => ({
                      question,
                      options: [
                        { summary: 'Upload file', value: 'upload' },
                        { summary: 'Paste text', value: 'paste' }
                      ]
                    })
                  )
                })
              }
            }
          : {
              type: 'workflowBuilderPreview',
              interruptId: 'int-preview-1',
              status: 'pending',
              params: {
                toolCallId: 'preview-1',
                arguments: JSON.stringify({
                  title: 'Confirm workflow?',
                  mermaid: 'flowchart LR; A --> B',
                  sections: [{ title: 'Goal', content: 'Build the workflow' }]
                })
              }
            };
      const request = Promise.withResolvers<{ responseText: string }>();
      mocks.start.mockReturnValueOnce(request.promise);
      await render();
      const sourceAi: ChatSiteItemType = {
        id: 'previous-ai',
        dataId: 'previous-ai',
        obj: ChatRoleEnum.AI,
        status: ChatStatusEnum.finish,
        value: [{ interactive }]
      };
      const originalAi = structuredClone(sourceAi);
      await act(async () => setRecords([sourceAi]));
      await act(async () => {
        void generate.sendPrompt({ select, interactive });
      });
      expect(records.map(({ obj }) => obj)).toEqual([
        ChatRoleEnum.AI,
        ChatRoleEnum.Human,
        ChatRoleEnum.AI
      ]);
      const [, user, ai] = records;
      expect(records[0]).toEqual(originalAi);
      expect(user.value).toEqual([{ select }]);
      expect(user.hideInUI).toBe(false);
      expect(ai.dataId).not.toBe('previous-ai');
      expect(mocks.start.mock.calls[0][0].interruptId).toBe(interactive.interruptId);
      expect(
        mocks.start.mock.calls[0][0].messages.filter(
          (message: { role: string }) => message.role === 'user'
        )
      ).toEqual([expect.objectContaining({ content: [{ type: 'select', select }] })]);
      await act(async () => request.resolve({ responseText: 'Continued' }));
      mocks.truncateRecords.mockResolvedValueOnce([sourceAi]);
      if (paginated) await act(async () => setRecords(records.slice(1)));
      await act(async () => recordActions.retryInput(user.dataId)?.());
      expect(mocks.getRecords).not.toHaveBeenCalled();
      expect(mocks.deleteRecords).toHaveBeenCalledTimes(1);
      expect(mocks.deleteRecords.mock.calls[0][0]).not.toHaveProperty('retry');
      expect(mocks.refreshRecords).not.toHaveBeenCalled();
      expect(mocks.truncateRecords).toHaveBeenCalledExactlyOnceWith(user.dataId);
      expect(mocks.truncateRecords.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.deleteRecords.mock.invocationCallOrder[0]
      );
      const retried = records.at(-2);
      expect(retried?.value).toEqual(user.value);
      expect(retried?.dataId).not.toBe(user.dataId);
      expect(mocks.start).toHaveBeenCalledTimes(2);
      expect(
        mocks.start.mock.calls[1][0].messages
          .filter((message: { role: string }) => message.role === 'user')
          .at(-1)
      ).toMatchObject({ content: [{ type: 'select', select }] });
    }
  );

  it('keeps the original structured input when retry deletion fails', async () => {
    await render();
    await act(async () =>
      setRecords([
        {
          id: 'answer-user',
          dataId: 'answer-user',
          obj: ChatRoleEnum.Human,
          status: ChatStatusEnum.finish,
          value: [
            {
              select: {
                type: 'agentAsk',
                questions: [{ question: 'Choose?', value: 'A' }]
              }
            }
          ]
        }
      ])
    );
    const original = records;
    mocks.deleteRecords.mockRejectedValueOnce(new Error('Delete failed'));
    await act(async () => recordActions.retryInput('answer-user')?.());
    expect(records).toBe(original);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.refreshRecords).not.toHaveBeenCalled();
    expect(mocks.truncateRecords).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'warning', title: 'Delete failed' })
    );
  });

  it.each(['agentAsk', 'workflowBuilderPreview'] as const)(
    'does not offer editing for a structured %s user reply',
    async (type) => {
      await render();
      await act(async () =>
        setRecords([
          {
            id: 'answer-user',
            dataId: 'answer-user',
            obj: ChatRoleEnum.Human,
            status: ChatStatusEnum.finish,
            value: [
              {
                select:
                  type === 'agentAsk'
                    ? { type, questions: [{ question: 'Choose?', value: 'confirm' }] }
                    : { type, action: 'confirm' }
              }
            ]
          }
        ])
      );
      const original = records;

      expect(recordActions.editInput('answer-user')).toBeUndefined();
      expect(records).toBe(original);
      expect(recordActions.isRecordActionLoading).toBe(false);
      expect(mocks.deleteRecords).not.toHaveBeenCalled();
      expect(mocks.refreshRecords).not.toHaveBeenCalled();
      expect(mocks.start).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'uses the remaining history before sending an edited message (truncation succeeds: %s)',
    async (succeeds) => {
      await render();
      await act(async () =>
        setRecords([
          {
            id: 'old-user',
            dataId: 'old-user',
            obj: ChatRoleEnum.Human,
            status: ChatStatusEnum.finish,
            value: [{ text: { content: 'Old prompt' } }]
          }
        ])
      );
      if (succeeds) mocks.truncateRecords.mockResolvedValueOnce([]);
      else mocks.truncateRecords.mockRejectedValueOnce(new Error('Truncation failed'));

      await act(async () =>
        recordActions.editInput('old-user')?.({ text: 'Edited prompt', files: [] })
      );

      expect(mocks.deleteRecords).toHaveBeenCalledTimes(1);
      expect(mocks.refreshRecords).not.toHaveBeenCalled();
      expect(mocks.truncateRecords).toHaveBeenCalledExactlyOnceWith('old-user');
      expect(mocks.truncateRecords.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.deleteRecords.mock.invocationCallOrder[0]
      );
      expect(recordActions.isRecordActionLoading).toBe(false);
      if (succeeds) {
        expect(mocks.start).toHaveBeenCalledTimes(1);
        expect(mocks.start.mock.calls[0][0].messages).toEqual([
          expect.objectContaining({ role: 'user', content: 'Edited prompt' })
        ]);
      } else {
        expect(mocks.start).not.toHaveBeenCalled();
        expect(mocks.toast).toHaveBeenCalledWith(
          expect.objectContaining({ status: 'warning', title: 'Truncation failed' })
        );
      }
    }
  );

  it('finishes a tool activity when its completion signal contains an empty response', async () => {
    const request = Promise.withResolvers<{ responseText: string }>();
    mocks.start.mockReturnValueOnce(request.promise);
    await render();
    await send();

    const tool = {
      id: 'skill-reference',
      toolName: 'Read file',
      toolAvatar: '',
      functionName: 'sandbox_read_file',
      params: '',
      hideDetails: true
    };
    const getActivity = () => {
      const response = records.at(-1);
      return response?.obj === ChatRoleEnum.AI ? response.value.at(-1)?.tools?.[0] : undefined;
    };
    await act(async () =>
      generate.generatingMessage({
        event: SseResponseEventEnum.toolCall,
        responseValueId: tool.id,
        tool
      })
    );
    expect(getActivity()?.response).toBeUndefined();

    await act(async () =>
      generate.generatingMessage({
        event: SseResponseEventEnum.toolResponse,
        responseValueId: tool.id,
        tool: { ...tool, response: '' }
      })
    );
    expect(getActivity()).toEqual({ ...tool, response: '' });
    await act(async () => request.resolve({ responseText: '' }));
  });

  it('preserves displayOnly on streamed toolCall so sub-agent sandbox tools do not trigger useAgentSandbox', async () => {
    const request = Promise.withResolvers<{ responseText: string }>();
    mocks.start.mockReturnValueOnce(request.promise);
    await render();
    await send();

    await act(async () =>
      generate.generatingMessage({
        event: SseResponseEventEnum.toolCall,
        responseValueId: 'tool-sub-1',
        displayOnly: true,
        tool: {
          id: 'tool-sub-1',
          toolName: 'Shell',
          toolAvatar: '',
          functionName: 'sandbox_shell',
          params: '{}'
        }
      })
    );

    const response = records.at(-1);
    expect(response?.obj).toBe(ChatRoleEnum.AI);
    if (response?.obj !== ChatRoleEnum.AI) throw new Error('Expected AI response');
    expect(response.value).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'tool-sub-1', displayOnly: true })])
    );
    expect(addStatisticalDataToHistoryItem(response).useAgentSandbox).not.toBe(true);
    await act(async () => request.resolve({ responseText: '' }));
  });

  it('ignores orphan tool deltas and merges later results by tool ID without touching other values', async () => {
    const request = Promise.withResolvers<{ responseText: string }>();
    mocks.start.mockReturnValueOnce(request.promise);
    await render();
    await send();
    const tool = {
      id: 'resumed-tool',
      toolName: 'Plan preview',
      toolAvatar: '',
      functionName: 'ask_user',
      params: ''
    };
    // 刷新恢复或新交互轮次可能只有数据库预创建的空 AI 占位。
    await act(async () =>
      setRecords((state) =>
        state.map((item) => (item.obj === ChatRoleEnum.AI ? { ...item, value: [] } : item))
      )
    );

    for (const event of [
      SseResponseEventEnum.toolParams,
      SseResponseEventEnum.toolResponse
    ] as const) {
      await act(async () =>
        generate.generatingMessage({
          event,
          tool: { ...tool, params: 'orphan', response: 'orphan' }
        })
      );
    }
    expect(records.at(-1)?.value).toEqual([]);

    await act(async () =>
      generate.generatingMessage({ event: SseResponseEventEnum.toolCall, tool })
    );
    await act(async () =>
      generate.generatingMessage({
        event: SseResponseEventEnum.answer,
        responseValueId: 'answer-after-tool',
        text: 'Keep this answer'
      })
    );
    await act(async () =>
      generate.generatingMessage({
        event: SseResponseEventEnum.toolParams,
        responseValueId: 'unrelated-value',
        tool: { ...tool, params: '{}' }
      })
    );
    await act(async () =>
      generate.generatingMessage({
        event: SseResponseEventEnum.toolResponse,
        responseValueId: 'unrelated-value',
        tool: { ...tool, response: 'confirmed' }
      })
    );

    const response = records.at(-1);
    expect(response?.obj).toBe(ChatRoleEnum.AI);
    if (response?.obj !== ChatRoleEnum.AI) throw new Error('Expected AI response');
    expect(response.value).toEqual([
      { id: tool.id, tools: [{ ...tool, params: '{}', response: 'confirmed' }] },
      { id: 'answer-after-tool', text: { content: 'Keep this answer' } }
    ]);
    await act(async () => request.resolve({ responseText: '' }));
  });

  const makePlan = (planId: string, status: 'in_progress' | 'done' = 'in_progress') => ({
    planId,
    name: `Plan ${planId}`,
    steps: [{ id: `s_${planId}`, name: 'Step', status }]
  });
  const startAiStream = async (
    value: Extract<ChatSiteItemType, { obj: ChatRoleEnum.AI }>['value']
  ) => {
    const request = Promise.withResolvers<{ responseText: string }>();
    mocks.start.mockReturnValueOnce(request.promise);
    await render();
    await send();
    await act(async () =>
      setRecords((s) => s.map((item) => (item.obj === ChatRoleEnum.AI ? { ...item, value } : item)))
    );
    return request;
  };
  const emitPlan = (plan: ReturnType<typeof makePlan>, responseValueId?: string) =>
    generate.generatingMessage({ event: SseResponseEventEnum.plan, responseValueId, plan });
  const emitAnswer = (
    responseValueId: string,
    payload: { reasoningText?: string; text?: string }
  ) =>
    generate.generatingMessage({ event: SseResponseEventEnum.answer, responseValueId, ...payload });
  const getAiValue = () => {
    const response = records.at(-1);
    if (response?.obj !== ChatRoleEnum.AI) throw new Error('Expected AI response');
    return response.value;
  };

  it('isolates multiple plans by planId and updates legacy empty-planId plans by responseValueId', async () => {
    const request = await startAiStream([]);
    const [p1, p1Done, p2, legacyV1, legacyV2, legacyOther] = [
      makePlan('plan_1'),
      makePlan('plan_1', 'done'),
      makePlan('plan_2'),
      makePlan(''),
      makePlan('', 'done'),
      makePlan('')
    ];

    await act(async () => {
      emitPlan(p1, 'plan_1');
      emitPlan(p2, 'plan_2');
      emitPlan(p1Done, 'plan_1');
      emitPlan(legacyV1, 'legacy-stream-1');
      emitPlan(legacyV2, 'legacy-stream-1');
      emitPlan(legacyOther, 'legacy-stream-2');
    });
    expect(getAiValue()).toEqual([
      { id: 'plan_1', plan: p1Done },
      { id: 'plan_2', plan: p2 },
      { id: 'legacy-stream-1', plan: legacyV2 },
      { id: 'legacy-stream-2', plan: legacyOther }
    ]);
    await act(async () => request.resolve({ responseText: '' }));
  });

  it('updates resumed plans in place by planId while skipping displayOnly plans and separating reasoning blocks', async () => {
    const [existingPlan, updatedPlan] = [makePlan('plan_resume'), makePlan('plan_resume', 'done')];
    const request = await startAiStream([
      { id: 'plan-turn2', plan: existingPlan, displayOnly: true },
      { id: 'plan-turn1', plan: existingPlan }
    ]);

    await act(async () => {
      emitAnswer('answer-1', { reasoningText: 'First reasoning.' });
      emitAnswer('answer-1', { text: 'Step 1.' });
      emitPlan(updatedPlan, 'plan_resume');
      emitAnswer('answer-2', { reasoningText: 'Second reasoning.' });
      emitAnswer('answer-2', { text: 'Step 2.' });
      await vi.advanceTimersByTimeAsync(150);
    });

    expect(getAiValue()).toEqual([
      { id: 'plan-turn2', plan: existingPlan, displayOnly: true },
      { id: 'plan_resume', plan: updatedPlan },
      { id: 'answer-1', reasoning: { content: 'First reasoning.' }, text: { content: 'Step 1.' } },
      { id: 'answer-2', reasoning: { content: 'Second reasoning.' }, text: { content: 'Step 2.' } }
    ]);
    await act(async () => request.resolve({ responseText: '' }));
  });

  it.each([
    { required: true, pending: false },
    { required: false, pending: true }
  ])('preserves input when submission is blocked by %o', async (options) => {
    await render(options);
    await edit('submitted', [file]);
    await send();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(records).toEqual([]);
    expect(input.chatForm.getValues('input')).toBe('submitted');
    expect(input.chatForm.getValues('files')).toHaveLength(1);
    expect(readChatInputDraft(identity)?.files).toHaveLength(1);
  });

  it('restores voice auto-send text and attachments after a failure through the real input entry', async () => {
    const request = Promise.withResolvers<{ responseText: string }>();
    mocks.start.mockReturnValueOnce(request.promise);
    await render({ withComposer: true });
    await edit('', [file]);
    const voiceButton = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'voice-send'
    );
    expect(voiceButton).toBeDefined();
    await act(async () => voiceButton?.click());
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(input.chatForm.getValues('input')).toBe('');
    expect(input.chatForm.getValues('files')).toEqual([]);
    expect(readChatInputDraft(identity)).toBeUndefined();

    await act(async () => {
      request.reject(new Error('network'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(input.chatForm.getValues('input')).toBe('spoken input');
    expect(input.chatForm.getValues('files')[0].key).toBe(file.key);
    expect(readChatInputDraft(identity)?.files).toHaveLength(1);
  });

  it.each([
    { outcome: 'resolve', nextDraft: '' },
    { outcome: 'reject', nextDraft: '' },
    { outcome: 'reject', nextDraft: 'next unsent draft' }
  ] as const)(
    'preserves only new drafts after refresh ($outcome, nextDraft: "$nextDraft")',
    async ({ outcome, nextDraft }) => {
      const request = Promise.withResolvers<{ responseText: string }>();
      mocks.start.mockReturnValueOnce(request.promise);
      await render({ withComposer: true });
      await edit('', [file]);
      // 直接输入后立刻发送，覆盖尚未完成防抖保存的文字和已上传附件。
      await act(async () => input.chatForm.setValue('input', 'submitted'));
      await send();
      expect(mocks.start).toHaveBeenCalledOnce();
      expect(input.chatForm.getValues('input')).toBe('');
      expect(input.chatForm.getValues('files')).toEqual([]);
      if (nextDraft) await act(async () => input.chatForm.setValue('input', nextDraft));

      for (const event of ['beforeunload', 'pagehide']) {
        await act(async () => window.dispatchEvent(new window.Event(event)));
      }
      const controller = mocks.start.mock.calls[0][0].controller as AbortController;
      expect(controller.signal.aborted).toBe(true);
      expect(controller.signal.reason.message).toBe('leave');
      // 某些流库在关闭时正常返回，另一些以网络错误结束，两者都不能复活已发送内容。
      await act(async () => {
        if (outcome === 'resolve') request.resolve({ responseText: '' });
        else request.reject(new TypeError('Failed to fetch'));
      });
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(input.chatForm.getValues('input')).toBe(nextDraft);
      expect(readChatInputDraft(identity)?.text).toBe(nextDraft || undefined);
      expect(mocks.finishStatus).not.toHaveBeenCalled();
      expect(mocks.createGuide).not.toHaveBeenCalled();

      // 同一 sessionStorage 重挂载输入区，模拟刷新后读取草稿。
      await act(async () => root.unmount());
      root = createRoot(document.getElementById('root')!);
      await render({ withComposer: true });
      expect(input.chatForm.getValues('input')).toBe(nextDraft);
      expect(document.querySelector('textarea')?.value).toBe(nextDraft);
      expect(input.chatForm.getValues('files')).toEqual([]);
    }
  );

  it.each(['cancelled-unload', 'back-forward-cache'] as const)(
    'keeps a stream active for %s and still restores a real failure',
    async (lifecycle) => {
      const request = Promise.withResolvers<{ responseText: string }>();
      mocks.start.mockReturnValueOnce(request.promise);
      await render();
      await edit('submitted', [file]);
      await send();
      await act(async () => window.dispatchEvent(new window.Event('beforeunload')));
      if (lifecycle === 'back-forward-cache') {
        await act(async () =>
          window.dispatchEvent(new window.PageTransitionEvent('pagehide', { persisted: true }))
        );
        await act(async () =>
          window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true }))
        );
      }
      const controller = mocks.start.mock.calls[0][0].controller as AbortController;
      expect(controller.signal.aborted).toBe(false);
      await act(async () => {
        request.reject(new Error('network'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(input.chatForm.getValues('input')).toBe('submitted');
      expect(input.chatForm.getValues('files')[0].key).toBe(file.key);
      expect(readChatInputDraft(identity)?.text).toBe('submitted');
    }
  );

  it('does not restore a draft when browser navigation rejects fetch before pagehide', async () => {
    const request = Promise.withResolvers<{ responseText: string }>();
    mocks.start.mockReturnValueOnce(request.promise);
    await render();
    await edit('submitted', [file]);
    await send();
    await act(async () => {
      request.reject(new TypeError('Failed to fetch'));
      // 真实浏览器先运行 fetch reject 的微任务，随后才通知页面离开。
      await Promise.resolve();
      window.dispatchEvent(new window.PageTransitionEvent('pagehide', { persisted: false }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(input.chatForm.getValues('input')).toBe('');
    expect(input.chatForm.getValues('files')).toEqual([]);
    expect(readChatInputDraft(identity)).toBeUndefined();
    expect(mocks.finishStatus).not.toHaveBeenCalled();
  });

  it('does not restore a submission that already received a partial reply', async () => {
    mocks.start.mockRejectedValueOnce({ responseText: 'partial reply' });
    await render();
    await edit('submitted', [file]);
    await send();
    expect(input.chatForm.getValues('input')).toBe('');
    expect(input.chatForm.getValues('files')).toEqual([]);
    expect(readChatInputDraft(identity)).toBeUndefined();
  });

  it('keeps an independent draft when sending a suggested question', async () => {
    await render();
    await edit('independent draft', [file]);
    await send({ clearInput: false, text: 'suggested question' });
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(input.chatForm.getValues('input')).toBe('independent draft');
    expect(readChatInputDraft(identity)?.text).toBe('independent draft');
  });

  it.each(['resolve', 'reject'] as const)(
    'preserves a pending attachment selected during audio preparation when the submitted request %ss',
    async (outcome) => {
      await render();
      await edit('submitted');
      const audio = Promise.withResolvers<void>();
      mocks.startAudio.mockReturnValueOnce(audio.promise);
      if (outcome === 'reject') mocks.start.mockRejectedValueOnce(new Error('network'));
      await send({ autoTTSResponse: true });
      expect(mocks.start).not.toHaveBeenCalled();

      const pendingFile = {
        id: 'pending-file',
        uploadId: 'pending-upload',
        rawFile: new dom.window.File(['pending'], 'next.pdf'),
        name: 'next.pdf',
        type: 'file' as const,
        status: 0 as const,
        icon: 'icon'
      };
      await act(async () => input.chatForm.setValue('files', [pendingFile]));
      await act(async () => {
        audio.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(mocks.start).toHaveBeenCalledOnce();
      expect(records.find((item) => item.obj === ChatRoleEnum.Human)?.value).toEqual([
        { text: { content: 'submitted' } }
      ]);
      expect(input.chatForm.getValues('files')).toEqual([pendingFile]);
      expect(readChatInputDraft(identity)?.files).toEqual([]);
      expect(mocks.finishAudio).toHaveBeenCalledOnce();
      expect(mocks.finishStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          status: outcome === 'resolve' ? ChatGenerateStatusEnum.done : ChatGenerateStatusEnum.done,
          finishedInActiveChat: true
        })
      );
      expect(records.at(-1)?.status).toBe(ChatStatusEnum.finish);
      if (outcome === 'reject') expect(records.at(-1)?.errorMsg).toBe('network');
    }
  );

  it.each(['resolve', 'reject'] as const)(
    'keeps A generating after leaving for B when the aborted stream %ss',
    async (outcome) => {
      mocks.system.isPc = true;
      mocks.start.mockImplementationOnce(
        ({ controller }: { controller: AbortController }) =>
          new Promise((resolve, reject) => {
            controller.signal.addEventListener(
              'abort',
              () => {
                if (outcome === 'resolve') resolve({ responseText: 'partial answer' });
                else reject(new DOMException('The operation was aborted', 'AbortError'));
              },
              { once: true }
            );
          })
      );
      await render();
      await edit('A question');
      await send({ text: 'A question', autoTTSResponse: true });
      expect(mocks.notifyStatus).toHaveBeenLastCalledWith(
        ChatGenerateStatusEnum.generating,
        expect.objectContaining({ targetChatId: 'A', hasBeenRead: false })
      );

      await render({ chatId: 'B' });
      await edit('B draft');
      await act(async () =>
        setRecords([
          {
            id: 'B-reply',
            dataId: 'B-reply',
            obj: ChatRoleEnum.AI,
            status: ChatStatusEnum.finish,
            value: [{ text: { content: 'B reply' } }]
          }
        ])
      );
      const currentRecords = records;
      const focus = vi.spyOn(document.querySelector('textarea')!, 'focus');
      await act(async () => generate.abortRequest('leave'));
      await act(async () => vi.advanceTimersByTimeAsync(100));

      expect(mocks.start.mock.calls[0][0].controller.signal.reason.message).toBe('leave');
      expect(mocks.finishStatus).not.toHaveBeenCalled();
      expect(mocks.notifyStatus).toHaveBeenCalledOnce();
      expect(records).toBe(currentRecords);
      expect(input.chatForm.getValues('input')).toBe('B draft');
      expect(readChatInputDraft({ ...identity, chatId: 'B' })?.text).toBe('B draft');
      expect(mocks.createGuide).not.toHaveBeenCalled();
      expect(mocks.scroll).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
      expect(mocks.splitAudio).not.toHaveBeenCalled();
      expect(mocks.finishAudio).toHaveBeenCalledOnce();
    }
  );

  it('still finishes the active conversation after an explicit stop', async () => {
    mocks.start.mockImplementationOnce(
      ({ controller }: { controller: AbortController }) =>
        new Promise((resolve) => {
          controller.signal.addEventListener(
            'abort',
            () => resolve({ responseText: 'partial answer' }),
            { once: true }
          );
        })
    );
    await render();
    await send();
    await act(async () => generate.abortRequest('stop'));
    expect(mocks.finishStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: ChatGenerateStatusEnum.done,
        targetChatId: 'A',
        finishedInActiveChat: true
      })
    );
  });

  it('settles active resumed conversation when streamResumeFetch resolves after an explicit stop', async () => {
    mocks.resume.mockImplementationOnce(
      ({ controller, onmessage }: Parameters<typeof streamResumeFetch>[0]) =>
        new Promise((resolve) => {
          controller.signal.addEventListener(
            'abort',
            () => {
              onmessage({
                event: SseResponseEventEnum.answer,
                text: 'partial resumed text'
              });
              resolve({ responseText: 'partial resumed text' });
            },
            { once: true }
          );
        })
    );

    await render({ resume: true });
    await act(async () => generate.abortRequest('stop'));

    expect(mocks.finishStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: ChatGenerateStatusEnum.done,
        targetChatId: 'A',
        finishedInActiveChat: true
      })
    );
    expect(records.at(-1)?.status).toBe(ChatStatusEnum.finish);
    expect(JSON.stringify(records.at(-1)?.value)).toContain('partial resumed text');
  });

  it('does not abort or settle switched generating chat B when chat A stop settles after switching', async () => {
    let controllerB: AbortController | undefined;
    mocks.start.mockImplementationOnce(
      ({ controller }: { controller: AbortController }) =>
        new Promise((resolve) => {
          controller.signal.addEventListener(
            'abort',
            () => {
              resolve({ responseText: '' });
            },
            { once: true }
          );
        })
    );
    mocks.resume.mockImplementationOnce(
      ({ controller }: Parameters<typeof streamResumeFetch>[0]) => {
        controllerB = controller;
        return new Promise(() => {});
      }
    );

    await render({ chatId: 'A' });
    await edit('hello A');
    await send({ text: 'hello A' });

    const generateTarget = generate.getActiveGenerateStopTarget();
    const resumeTarget = resumeHook.getActiveResumeStopTarget();
    const { waitForStreamSettle, abortClientRequest } = createCapturedStopHandlers({
      controllers: [...generateTarget.controllers, resumeTarget.controller],
      streamPromises: [generateTarget.streamPromise, resumeTarget.streamPromise]
    });
    const stopConfirmation = Promise.withResolvers<void>();
    const stopPromise = requestStopAndAbortClient({
      requestStop: () => stopConfirmation.promise,
      waitForStreamSettle,
      settleTimeoutMs: 1000,
      abortClientRequest
    });

    // 停止确认尚未返回前切换到正在生成的会话 B（B 触发 Resume）。
    await act(async () => {
      generate.abortRequest('leave');
      setBoxData((state) => ({
        ...state,
        chatId: 'B',
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      }));
      setRecords([
        {
          dataId: 'resumed-b-ai',
          obj: ChatRoleEnum.AI,
          status: ChatStatusEnum.loading,
          value: []
        }
      ]);
    });
    await render({ chatId: 'B', resume: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(controllerB).toBeDefined();

    stopConfirmation.resolve();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
      await stopPromise;
    });

    expect(controllerB?.signal.aborted).toBe(false);
    expect(mocks.finishStatus).not.toHaveBeenCalledWith(
      expect.objectContaining({ targetChatId: 'B' })
    );
  });

  it.each([{ chatId: 'B' }, { tmbId: 'other member' }])(
    'releases prepared audio and preserves both drafts when ownership changes during initialization: %o',
    async (owner) => {
      await render();
      await edit('submitted');
      const audio = Promise.withResolvers<void>();
      mocks.startAudio.mockReturnValueOnce(audio.promise);
      await send({ autoTTSResponse: true });
      await render(owner);
      await edit('new owner draft');
      await act(async () => audio.resolve());
      expect(mocks.start).not.toHaveBeenCalled();
      expect(mocks.finishAudio).toHaveBeenCalledOnce();
      expect(input.chatForm.getValues('input')).toBe('new owner draft');
      expect(readChatInputDraft(identity)?.text).toBe('submitted');
    }
  );

  it.each([MODERATION_BLOCKED_ERROR_MESSAGE, MODERATION_ERROR_BLOCKED_MESSAGE])(
    'shows a warning toast, rolls back optimistic messages, and restores input when entry moderation blocks: %s',
    async (moderationMessage) => {
      mocks.start.mockRejectedValueOnce(
        createStreamFetchError({
          error: {
            statusText: ChatErrEnum.chatEntryModerationBlocked,
            message: moderationMessage
          },
          fallbackMessage: 'Error',
          responseText: ''
        })
      );

      await render();
      await edit('甲基苯丙胺', [file]);
      await send({ text: '甲基苯丙胺' });

      expect(mocks.start).toHaveBeenCalledOnce();
      expect(mocks.toast).toHaveBeenCalledWith({
        title: moderationMessage,
        status: 'warning'
      });
      expect(records).toEqual([]);
      expect(input.chatForm.getValues('input')).toBe('甲基苯丙胺');
      expect(input.chatForm.getValues('files')[0].key).toBe(file.key);
      expect(readChatInputDraft(identity)?.text).toBe('甲基苯丙胺');
      expect(mocks.finishStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          status: ChatGenerateStatusEnum.done,
          finishedInActiveChat: true
        })
      );
    }
  );

  it('preserves persisted chat round and sets errorMsg when post-persistence moderation fails with empty responseText', async () => {
    mocks.start.mockRejectedValueOnce(
      createStreamFetchError({
        error: {
          statusText: 'error',
          message: MODERATION_BLOCKED_ERROR_MESSAGE
        },
        fallbackMessage: 'Error',
        responseText: ''
      })
    );

    await render();
    await edit('build a workflow', [file]);
    await send({ text: 'build a workflow' });

    expect(mocks.start).toHaveBeenCalledOnce();
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      status: 'finish',
      errorMsg: MODERATION_BLOCKED_ERROR_MESSAGE
    });
  });

  it('routes sub-agent events exclusively to subAgentStreamStore without triggering onGeneratingMessage, root chatRecords, or scroll', async () => {
    const request = Promise.withResolvers<{ responseText: string }>();
    mocks.start.mockReturnValueOnce(request.promise);
    await render();
    await send();

    const generatingMessage = mocks.start.mock.calls[0][0].generatingMessage;
    const recordsBefore = records;
    mocks.scroll.mockClear();
    mocks.onGeneratingMessage.mockClear();

    await act(async () => {
      generatingMessage({
        event: SseResponseEventEnum.subAgentEvent,
        subAgent: {
          toolCallPath: ['call_sub_1'],
          message: {
            event: SseResponseEventEnum.answer,
            text: 'child streaming chunk'
          }
        }
      });
      generatingMessage({
        event: SseResponseEventEnum.subAgentEvent,
        subAgent: {
          toolCallPath: ['call_sub_1'],
          message: {
            event: SseResponseEventEnum.toolCall,
            tool: {
              id: 'inner_1',
              toolName: 'Inner Tool',
              toolAvatar: '',
              functionName: 'inner_tool',
              params: '{}'
            }
          }
        }
      });
    });

    expect(subAgentStreamStore.getSnapshot('call_sub_1')).toEqual([
      { id: undefined, text: { content: 'child streaming chunk' } },
      {
        id: 'inner_1',
        tools: [
          {
            id: 'inner_1',
            toolName: 'Inner Tool',
            toolAvatar: '',
            functionName: 'inner_tool',
            params: '{}'
          }
        ]
      }
    ]);
    expect(records).toBe(recordsBefore);
    expect(mocks.scroll).not.toHaveBeenCalled();
    expect(mocks.onGeneratingMessage).not.toHaveBeenCalled();

    await act(async () => request.resolve({ responseText: '' }));
  });

  it('forwards sub-agent events during stream resume into subAgentStreamStore without flipping resume output state', async () => {
    mocks.resume.mockImplementationOnce(
      async ({ onmessage }: Parameters<typeof streamResumeFetch>[0]) => {
        onmessage({
          event: SseResponseEventEnum.subAgentEvent,
          subAgent: {
            toolCallPath: ['call_resume_1'],
            message: { event: SseResponseEventEnum.answer, text: 'resumed sub token' }
          }
        });
        onmessage({
          event: SseResponseEventEnum.answer,
          text: 'root resumed answer'
        });
        return { responseText: 'root resumed answer' };
      }
    );

    await render({ resume: true });

    expect(subAgentStreamStore.getSnapshot('call_resume_1')).toEqual([
      { id: undefined, text: { content: 'resumed sub token' } }
    ]);
    expect(records.at(-1)?.value).toEqual([
      { id: undefined, text: { content: 'root resumed answer' } }
    ]);
    expect(mocks.onGeneratingMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: SseResponseEventEnum.answer,
        text: 'root resumed answer'
      })
    );
  });

  it('retracts queued and flushed live sub-agent traces on unpersisted toolResponse while preserving persisted and paused traces', async () => {
    const request = Promise.withResolvers<{ responseText: string }>();
    mocks.start.mockReturnValueOnce(request.promise);
    await render();
    await send();

    const emit = mocks.start.mock.calls[0][0].generatingMessage;
    const call = (id: string) => ({
      event: SseResponseEventEnum.toolCall as const,
      tool: { id, toolName: id, toolAvatar: '', functionName: id, params: '{}' }
    });
    const subAns = (toolCallPath: string[], text: string) => ({
      event: SseResponseEventEnum.subAgentEvent as const,
      subAgent: { toolCallPath, message: { event: SseResponseEventEnum.answer as const, text } }
    });

    await act(async () => {
      ['call_blocked', 'call_ok', 'call_paused', 'call_parent'].forEach((id) => emit(call(id)));
      emit({
        event: SseResponseEventEnum.subAgentEvent,
        subAgent: { toolCallPath: ['call_blocked'], message: call('child') }
      });
      emit(subAns(['call_blocked', 'child'], 'nested secret'));
      emit(subAns(['call_ok'], 'ok trace'));
      emit(subAns(['call_paused'], 'paused trace'));
      emit({
        event: SseResponseEventEnum.subAgentEvent,
        subAgent: { toolCallPath: ['call_parent'], message: call('nested_blocked') }
      });
      emit(subAns(['call_parent', 'nested_blocked'], 'depth-2 secret'));
      await vi.advanceTimersByTimeAsync(120);
    });

    const blockedListener = vi.fn();
    const unsubBlocked = subAgentStreamStore.subscribe('call_blocked', blockedListener);

    await act(async () => {
      // Queue an un-flushed chunk right before moderation-blocked toolResponse
      emit(subAns(['call_blocked'], 'late queued secret'));
      emit({
        event: SseResponseEventEnum.toolResponse,
        tool: { id: 'call_blocked', response: MODERATION_BLOCKED_REPLACE_TEXT }
      });
      emit({
        event: SseResponseEventEnum.toolResponse,
        tool: {
          id: 'call_ok',
          response: 'ok',
          subAgentRef: { subSessionId: '68ad85a7463006c963799a05', runSeq: 1, status: 'completed' }
        }
      });
      emit({
        event: SseResponseEventEnum.toolResponse,
        tool: { id: 'call_paused', response: 'none' }
      });
      emit({
        event: SseResponseEventEnum.subAgentEvent,
        subAgent: {
          toolCallPath: ['call_parent'],
          message: {
            event: SseResponseEventEnum.toolResponse,
            tool: { id: 'nested_blocked', response: MODERATION_BLOCKED_REPLACE_TEXT }
          }
        }
      });
    });

    expect(subAgentStreamStore.getSnapshot('call_blocked')).toEqual([]);
    expect(subAgentStreamStore.getSnapshot('call_blocked/child')).toEqual([]);
    expect(blockedListener).toHaveBeenCalledTimes(1);
    expect(subAgentStreamStore.getSnapshot('call_parent/nested_blocked')).toEqual([]);
    expect(subAgentStreamStore.getSnapshot('call_parent')).toHaveLength(1);
    expect(subAgentStreamStore.getSnapshot('call_ok')).toEqual([
      { id: undefined, text: { content: 'ok trace' } }
    ]);
    expect(subAgentStreamStore.getSnapshot('call_paused')).toEqual([
      { id: undefined, text: { content: 'paused trace' } }
    ]);

    unsubBlocked();
    await act(async () => request.resolve({ responseText: '' }));
  });

  it('retracts stale live sub-agent trace on completedChat resume recovery', async () => {
    subAgentStreamStore.applyEvents([
      {
        toolCallPath: ['call_disc_blocked', 'nested'],
        message: { event: SseResponseEventEnum.answer, text: 'secret' }
      },
      {
        toolCallPath: ['call_disc_paused'],
        message: { event: SseResponseEventEnum.answer, text: 'still paused' }
      }
    ]);
    mocks.resume.mockResolvedValueOnce({
      responseText: '',
      completedChat: {
        chatGenerateStatus: ChatGenerateStatusEnum.done,
        records: {
          list: [
            {
              id: 'resumed-ai',
              dataId: 'resumed-ai',
              obj: ChatRoleEnum.AI,
              value: [
                {
                  tools: [
                    {
                      id: 'call_disc_blocked',
                      toolName: 'Sub',
                      toolAvatar: '',
                      functionName: 'sub',
                      params: '{}',
                      response: MODERATION_BLOCKED_REPLACE_TEXT
                    },
                    {
                      id: 'call_disc_paused',
                      toolName: 'Paused',
                      toolAvatar: '',
                      functionName: 'paused',
                      params: '{}',
                      response: 'none'
                    }
                  ]
                }
              ]
            }
          ]
        }
      }
    });

    await render({ resume: true });
    expect(subAgentStreamStore.getSnapshot('call_disc_blocked/nested')).toEqual([]);
    expect(subAgentStreamStore.getSnapshot('call_disc_paused')).toEqual([
      { id: undefined, text: { content: 'still paused' } }
    ]);
  });

  it('clears active AI bubble, responseData, and subAgent trace on monotonic streamReset while ignoring stale/duplicate epochs', async () => {
    const request = Promise.withResolvers<{ responseText: string }>();
    mocks.start.mockReturnValueOnce(request.promise);
    await render();

    await act(async () => {
      void generate.sendPrompt({ text: 'hello' });
    });
    await act(async () => {
      generate.generatingMessage({ event: SseResponseEventEnum.answer, text: 'half-epoch-1 ' });
      generate.generatingMessage({
        event: SseResponseEventEnum.flowNodeResponse,
        nodeResponse: {
          id: 'nr-1',
          nodeId: 'node-llm',
          moduleName: 'LLM',
          moduleType: FlowNodeTypeEnum.chatNode
        }
      });
      subAgentStreamStore.applyEvents([
        {
          toolCallPath: ['sub-1'],
          message: { event: SseResponseEventEnum.answer, text: 'old-sub-trace' }
        }
      ]);
      generate.flushGeneratingMessages();
    });

    expect(records.at(-1)?.value).toEqual([{ text: { content: 'half-epoch-1 ' } }]);
    expect(records.at(-1)?.responseData).toHaveLength(1);
    expect(subAgentStreamStore.getSnapshot('sub-1')).toHaveLength(1);

    // 收到 epoch=2 streamReset：立即清泡、清 responseData、清子 Agent 实时轨，且写入新代次内容不拼接旧半截
    await act(async () => {
      generate.generatingMessage({
        event: SseResponseEventEnum.streamReset,
        epoch: 2,
        reason: 'stall'
      });
      generate.generatingMessage({ event: SseResponseEventEnum.answer, text: 'clean-epoch-2' });
      generate.flushGeneratingMessages();
    });

    expect(records.at(-1)?.value).toEqual([{ text: { content: 'clean-epoch-2' } }]);
    expect(records.at(-1)?.responseData).toEqual([]);
    expect(subAgentStreamStore.getSnapshot('sub-1')).toEqual([]);

    // 重复收到 epoch=2 或更低 epoch=1 的 streamReset 必须按单调递增幂等去重，绝不误清 epoch=2 已渲染内容
    await act(async () => {
      generate.generatingMessage({
        event: SseResponseEventEnum.streamReset,
        epoch: 2,
        reason: 'stall'
      });
      generate.generatingMessage({
        event: SseResponseEventEnum.streamReset,
        epoch: 1,
        reason: 'stall'
      });
      generate.flushGeneratingMessages();
    });
    expect(records.at(-1)?.value).toEqual([{ text: { content: 'clean-epoch-2' } }]);

    await act(async () => request.resolve({ responseText: 'clean-epoch-2' }));
  });

  it('silently hands off post-open main stream disconnect to useChatResume 5s->5min backoff, wakes on online, resets bubble before catchup, and recovers cleanly', async () => {
    await render({ resume: false });
    await render({ resume: true });

    // 主发送流先吐半截内容，再以 streamOpened=true 的传输错误断开（模拟 API Pod 重启）
    mocks.start.mockImplementationOnce(async ({ generatingMessage }) => {
      generatingMessage({ event: SseResponseEventEnum.answer, text: 'partial-before-drop' });
      generate.flushGeneratingMessages();
      throw {
        message: 'Stream disconnected',
        responseText: 'partial-before-drop',
        isTransportError: true,
        streamOpened: true
      };
    });

    // 第 1 次 /resume 重试（5s 后）遇 502 传输错误；第 2 次由 online 事件提前唤醒并从头 catchup 完成
    mocks.resume
      .mockRejectedValueOnce({
        message: '502 Bad Gateway',
        isTransportError: true,
        streamOpened: false
      })
      .mockImplementationOnce(async ({ onResumeReady, onmessage }) => {
        onResumeReady?.();
        onmessage?.({ event: SseResponseEventEnum.answer, text: 'partial-before-drop' });
        onmessage?.({ event: SseResponseEventEnum.answer, text: ' + full-recovered' });
        return { responseText: 'partial-before-drop + full-recovered' };
      });

    await act(async () => {
      generate.sendPrompt({ text: 'recover me' });
      await vi.advanceTimersByTimeAsync(0);
    });

    // 断流后不标错、不结束、不恢复草稿、气泡保持 loading
    expect(mocks.finishStatus).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(records.at(-1)?.status).toBe(ChatStatusEnum.loading);
    expect(mocks.resume).toHaveBeenCalledTimes(0);

    // 4.9s 时仍未触发；满 5s 发起第 1 次 /resume（命中 502）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_900);
    });
    expect(mocks.resume).toHaveBeenCalledTimes(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(mocks.resume).toHaveBeenCalledTimes(1);
    expect(mocks.finishStatus).not.toHaveBeenCalled();

    // 下一次退避为 10s，但在第 1s 派发 online 事件应立即唤醒第 2 次 /resume
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      window.dispatchEvent(new dom.window.Event('online'));
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(mocks.resume).toHaveBeenCalledTimes(2);
    // 收到 catchup 首帧前已自动清泡：最终结果无重复拼接（不会出现 partial-before-droppartial-before-drop）
    expect(records.at(-1)?.status).toBe(ChatStatusEnum.finish);
    expect(records.at(-1)?.value).toEqual([
      { text: { content: 'partial-before-drop + full-recovered' } }
    ]);
    expect(mocks.finishStatus).toHaveBeenCalledTimes(1);
  });

  it('does NOT hand off pre-open POST transport failure to useChatResume and still restores draft input', async () => {
    mocks.start.mockRejectedValueOnce(
      createStreamFetchError({
        error: new Error(i18nT('common:api_error.network_error')),
        fallbackMessage: i18nT('common:response_processing_error'),
        responseText: '',
        isTransportError: true,
        streamOpened: false
      })
    );
    await render({ resume: false });
    await render({ resume: true });

    await act(async () => {
      generate.sendPrompt({ text: 'keep my draft' });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mocks.resume).not.toHaveBeenCalled();
    expect(records.at(-1)?.status).toBe(ChatStatusEnum.finish);
    expect(records.at(-1)?.errorMsg).toBe(i18nT('common:api_error.network_error'));
    expect(mocks.finishStatus).toHaveBeenCalledTimes(1);
  });

  it('exhausts 5s->10s->20s->40s->80s->145s (5min) reconnect budget and settles error, and cancels cleanly on user Stop during backoff wait', async () => {
    await render({ resume: false });
    await render({ resume: true });

    // Case 1: 连续 6 次（5+10+20+40+80+145 = 300s）全部 503 后收口报错
    mocks.start.mockRejectedValueOnce({
      message: 'edge 503',
      responseText: '',
      isTransportError: true,
      streamOpened: true
    });
    mocks.resume.mockRejectedValue({
      message: 'service unavailable',
      isTransportError: true,
      streamOpened: false
    });

    await act(async () => {
      generate.sendPrompt({ text: 'exhaust test' });
      await vi.advanceTimersByTimeAsync(0);
    });

    for (const [idx, delayMs] of [5_000, 10_000, 20_000, 40_000, 80_000, 145_000].entries()) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delayMs);
      });
      expect(mocks.resume).toHaveBeenCalledTimes(idx + 1);
    }

    expect(records.at(-1)?.status).toBe(ChatStatusEnum.finish);
    expect(records.at(-1)?.errorMsg).toBe('service unavailable');
    expect(mocks.toast).toHaveBeenCalled();
    expect(mocks.finishStatus).toHaveBeenCalledTimes(1);

    // Case 2: 退避等待期内用户点击 Stop → 立即取消定时器并收口气泡
    mocks.resume.mockClear();
    mocks.finishStatus.mockClear();
    mocks.start.mockRejectedValueOnce({
      message: 'drop before stop',
      responseText: '',
      isTransportError: true,
      streamOpened: true
    });

    await act(async () => {
      generate.sendPrompt({ text: 'stop during backoff' });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(records.at(-1)?.status).toBe(ChatStatusEnum.loading);

    const resumeStopTarget = resumeHook.getActiveResumeStopTarget();
    expect(resumeStopTarget.controller).toBeDefined();
    await act(async () => {
      const { abortClientRequest } = createCapturedStopHandlers({
        controllers: [resumeStopTarget.controller],
        streamPromises: [resumeStopTarget.streamPromise]
      });
      await requestStopAndAbortClient({
        requestStop: async () => undefined,
        abortClientRequest
      });
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(mocks.resume).not.toHaveBeenCalled();
    expect(records.at(-1)?.status).toBe(ChatStatusEnum.finish);
    expect(mocks.finishStatus).toHaveBeenCalledTimes(1);
  });

  it('hands off only when onStreamDisconnected returns true and falls through to flush + error settlement when it returns false', async () => {
    // 1. onStreamDisconnected 返回 false：不能吞掉错误或卡死 loading，须刷完本地缓冲队列并走常规报错收敛
    const rejectedHandoff = vi.fn(() => false);
    await render({ onStreamDisconnected: rejectedHandoff });

    mocks.start.mockImplementationOnce(async ({ generatingMessage }) => {
      generatingMessage({ event: SseResponseEventEnum.answer, text: 'queued-before-fallback' });
      throw createStreamFetchError({
        error: new Error(i18nT('common:api_error.network_error')),
        fallbackMessage: i18nT('common:response_processing_error'),
        responseText: 'queued-before-fallback',
        isTransportError: true,
        streamOpened: true
      });
    });

    await send({ text: 'fallback case' });

    expect(rejectedHandoff).toHaveBeenCalledExactlyOnceWith({
      responseChatItemId: records.at(-1)?.dataId
    });
    expect(records.at(-1)?.value).toEqual([{ text: { content: 'queued-before-fallback' } }]);
    expect(records.at(-1)?.status).toBe(ChatStatusEnum.finish);
    expect(records.at(-1)?.errorMsg).toBe(i18nT('common:api_error.network_error'));
    expect(mocks.finishStatus).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: ChatGenerateStatusEnum.done })
    );

    // 2. onStreamDisconnected 返回 true：丢弃本地未刷队列并保持 loading，不调用 finishStatus
    mocks.finishStatus.mockClear();
    const acceptedHandoff = vi.fn(() => true);
    await render({ chatId: 'B', onStreamDisconnected: acceptedHandoff });
    await act(async () => setRecords([]));

    mocks.start.mockImplementationOnce(async ({ generatingMessage }) => {
      generatingMessage({ event: SseResponseEventEnum.answer, text: 'queued-before-handoff' });
      throw {
        message: 'disconnected with handoff',
        responseText: 'queued-before-handoff',
        isTransportError: true,
        streamOpened: true
      };
    });

    await send({ text: 'handoff case' });

    expect(acceptedHandoff).toHaveBeenCalledExactlyOnceWith({
      responseChatItemId: records.at(-1)?.dataId
    });
    expect(records.at(-1)?.value).toEqual([{ text: { content: '' } }]);
    expect(records.at(-1)?.status).toBe(ChatStatusEnum.loading);
    expect(records.at(-1)?.errorMsg).toBeUndefined();
    expect(mocks.finishStatus).not.toHaveBeenCalled();
  });

  it('reports finalStatus and authoritative completedRecords across completedChat, live [DONE], stream error, and mid-run disconnect', async () => {
    const makeCompletedChat = (statusA: 'pending' | 'submitted') => ({
      responseText: '',
      completedChat: {
        chatGenerateStatus: ChatGenerateStatusEnum.done,
        records: {
          list: [
            {
              id: 'ai-1',
              dataId: 'ai-1',
              obj: ChatRoleEnum.AI,
              value: (['int-a', 'int-b'] as const).map((id, idx) => ({
                interactive: {
                  type: 'userInput' as const,
                  interruptId: id,
                  status: idx === 0 ? statusA : ('pending' as const),
                  params: {
                    description: '',
                    inputForm: [
                      {
                        type: FlowNodeInputTypeEnum.input,
                        key: 'field',
                        label: 'Field',
                        required: true,
                        value: idx === 0 && statusA === 'submitted' ? 'alpha' : ''
                      }
                    ]
                  }
                }
              }))
            }
          ]
        }
      }
    });

    await render({ resume: false });

    // 1) completedChat 返回服务端权威快照：pending 保留待办、submitted 自动移出活跃列表
    for (const [statusA, expectedPendingIds] of [
      ['pending', ['int-a', 'int-b']],
      ['submitted', ['int-b']]
    ] as const) {
      mocks.resume.mockResolvedValueOnce(makeCompletedChat(statusA));
      await act(async () => {
        expect(resumeHook.attachInterruptStream()).toBe(true);
        await vi.advanceTimersByTimeAsync(0);
      });
      const outcome = mocks.onResumeSettled.mock.calls.at(-1)?.[0];
      expect(outcome).toMatchObject({
        finalStatus: ChatGenerateStatusEnum.done
      });
      expect(
        findAllActivePendingInteractives(outcome.completedRecords).map(
          (item) => item.card.interruptId
        )
      ).toEqual(expectedPendingIds);
    }

    // 2) 实时流 [DONE] 收尾（无 completedRecords）：finalStatus=done，由上层 refreshChatRecords 对齐 DB
    mocks.resume.mockResolvedValueOnce({ responseText: 'finished' });
    await act(async () => {
      expect(resumeHook.attachInterruptStream()).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.onResumeSettled.mock.calls.at(-1)?.[0]).toMatchObject({
      finalStatus: ChatGenerateStatusEnum.done,
      completedRecords: undefined
    });

    // 3) 恢复流明确报错（isStreamError=true）：finalStatus=done；中途网络断流（非 streamError）：finalStatus=generating
    mocks.resume.mockRejectedValueOnce(
      Object.assign(
        createStreamFetchError({
          error: { statusText: 'error', message: 'worker failed' },
          fallbackMessage: 'Error',
          responseText: ''
        }),
        { isStreamError: true }
      )
    );
    await act(async () => {
      expect(resumeHook.attachInterruptStream()).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.onResumeSettled.mock.calls.at(-1)?.[0]).toMatchObject({
      finalStatus: ChatGenerateStatusEnum.done,
      completedRecords: undefined
    });

    mocks.resume.mockRejectedValueOnce(new Error('network reset'));
    await act(async () => {
      expect(resumeHook.attachInterruptStream()).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.onResumeSettled.mock.calls.at(-1)?.[0]).toMatchObject({
      finalStatus: ChatGenerateStatusEnum.generating,
      completedRecords: undefined
    });
  });

  it('preserves submit-resume baseline & active pending interactives across resetActiveAiBubble without duplicating replayed cards', async () => {
    const makeSelectCard = (id: string, status: 'pending' | 'submitted' = 'pending') => ({
      type: 'userSelect' as const,
      interruptId: id,
      status,
      params: {
        description: `Pick ${id}`,
        userSelectOptions: [{ key: 'y', value: 'Yes' }],
        ...(status === 'submitted' ? { userSelectedVal: 'Yes' } : {})
      }
    });

    // 1. submit 续跑场景：streamReset 回滚至续跑基线（保留暂停前文本、已提交卡、兄弟待办卡、既有 responseData）并保活早推 pending 卡
    const reqSubmit = Promise.withResolvers<{ responseText: string }>();
    mocks.start.mockReturnValueOnce(reqSubmit.promise);
    const pausedAiRecord: ChatSiteItemType = {
      dataId: 'ai-paused-1',
      obj: ChatRoleEnum.AI,
      status: ChatStatusEnum.finish,
      value: [
        { text: { content: 'before-pause ' } },
        { interactive: makeSelectCard('int-a', 'pending') },
        { interactive: makeSelectCard('int-b', 'pending') }
      ],
      responseData: [
        {
          id: 'nr-before',
          nodeId: 'n-before',
          moduleName: 'Before',
          moduleType: FlowNodeTypeEnum.chatNode
        }
      ]
    };
    await render();
    await act(async () => setRecords([pausedAiRecord]));

    await act(async () => {
      void generate.sendPrompt({
        text: 'Yes',
        interactive: makeSelectCard('int-a', 'pending'),
        interruptId: 'int-a',
        interruptAnswers: [{ interruptId: 'int-a', payload: 'Yes' }]
      });
    });
    await act(async () => {
      generate.generatingMessage({ event: SseResponseEventEnum.answer, text: 'half-epoch1 ' });
      generate.generatingMessage({
        event: SseResponseEventEnum.interactive,
        interactive: makeSelectCard('int-c', 'pending')
      });
      generate.flushGeneratingMessages();
    });

    await act(async () => {
      generate.generatingMessage({
        event: SseResponseEventEnum.streamReset,
        epoch: 2,
        reason: 'stall'
      });
      generate.generatingMessage({
        event: SseResponseEventEnum.interactive,
        interactive: makeSelectCard('int-c', 'pending')
      });
      generate.generatingMessage({ event: SseResponseEventEnum.answer, text: 'clean-epoch2' });
      generate.flushGeneratingMessages();
    });

    const settled = records.at(-1);
    expect(settled?.obj).toBe(ChatRoleEnum.AI);
    if (settled?.obj === ChatRoleEnum.AI) {
      expect(settled.responseData).toEqual([expect.objectContaining({ id: 'nr-before' })]);
      expect(settled.value.map((v) => v.text?.content).filter(Boolean)).toEqual([
        'before-pause ',
        'clean-epoch2'
      ]);
      const cardIds = settled.value.map((v) => v.interactive?.interruptId).filter(Boolean);
      expect(cardIds).toEqual(['int-a', 'int-b', 'int-c']);
    }
    expect(findAllActivePendingInteractives(records).map((item) => item.card.interruptId)).toEqual([
      'int-b',
      'int-c'
    ]);

    await act(async () => reqSubmit.resolve({ responseText: 'clean-epoch2' }));

    // 2. 全新轮次早推 pending 卡后断流重连：resetActiveAiBubble 保留活跃卡不清空 Dock，重放同卡按 interruptId 去重
    await act(async () => setRecords([]));
    const reqFresh = Promise.withResolvers<{ responseText: string }>();
    mocks.start.mockReturnValueOnce(reqFresh.promise);
    await act(async () => {
      void generate.sendPrompt({ text: 'fresh run' });
    });
    await act(async () => {
      generate.generatingMessage({ event: SseResponseEventEnum.answer, text: 'half ' });
      generate.generatingMessage({
        event: SseResponseEventEnum.interactive,
        interactive: makeSelectCard('int-fresh-1', 'pending')
      });
      generate.generatingMessage({
        event: SseResponseEventEnum.interactive,
        interactive: makeSelectCard('int-fresh-done', 'submitted')
      });
      generate.flushGeneratingMessages();
    });
    await act(async () => {
      generate.resetActiveAiBubble();
    });
    expect(findAllActivePendingInteractives(records).map((item) => item.card.interruptId)).toEqual([
      'int-fresh-1'
    ]);
    await act(async () => {
      generate.generatingMessage({
        event: SseResponseEventEnum.interactive,
        interactive: makeSelectCard('int-fresh-1', 'pending')
      });
      // 重放早期 pending 帧严禁将已确认 submitted 的基线外热卡短暂降级回 pending
      generate.generatingMessage({
        event: SseResponseEventEnum.interactive,
        interactive: makeSelectCard('int-fresh-done', 'pending')
      });
      generate.generatingMessage({ event: SseResponseEventEnum.answer, text: 'replayed' });
      generate.flushGeneratingMessages();
    });
    const freshSettled = records.at(-1);
    expect(freshSettled?.obj).toBe(ChatRoleEnum.AI);
    if (freshSettled?.obj === ChatRoleEnum.AI) {
      expect(
        freshSettled.value.filter((v) => v.interactive?.interruptId === 'int-fresh-1')
      ).toHaveLength(1);
      expect(
        freshSettled.value.find((v) => v.interactive?.interruptId === 'int-fresh-done')?.interactive
          ?.status
      ).toBe('submitted');
      expect(freshSettled.value.map((v) => v.text?.content).filter(Boolean)).toEqual(['replayed']);
    }
    await act(async () => reqFresh.resolve({ responseText: 'replayed' }));
  });

  it('settles reconnect terminal with fromResume + onResumeSettled and lets attachInterruptStream preempt backoff timer & clear pendingAttach', async () => {
    await render({ resume: false });
    await render({ resume: true });

    // 1. 退避预算耗尽收口：必须透传 fromResume: true 且对称调用 onResumeSettled 解锁 submittingIds
    mocks.finishStatus.mockClear();
    mocks.onResumeSettled.mockClear();
    mocks.start.mockRejectedValueOnce({
      message: 'drop 503',
      responseText: '',
      isTransportError: true,
      streamOpened: true
    });
    mocks.resume.mockRejectedValue({
      message: 'still down',
      isTransportError: true,
      streamOpened: false
    });
    await act(async () => {
      void generate.sendPrompt({ text: 'reconnect settle' });
      await vi.advanceTimersByTimeAsync(0);
    });
    for (const delayMs of [5_000, 10_000, 20_000, 40_000, 80_000, 145_000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delayMs);
      });
    }
    expect(mocks.finishStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: ChatGenerateStatusEnum.done, fromResume: true })
    );
    expect(mocks.onResumeSettled).toHaveBeenCalledWith(
      expect.objectContaining({
        finalStatus: ChatGenerateStatusEnum.done,
        sourceKey: 'app:app',
        chatId: 'A'
      })
    );

    // 2. 退避等待期内调用 attachInterruptStream：抢占旧退避定时器、立刻挂接 /resume、触发 onResumeStart 且首帧不清空气泡
    mocks.resume.mockClear();
    mocks.onResumeStart.mockClear();
    mocks.start.mockImplementationOnce(async ({ generatingMessage }) => {
      generatingMessage({ event: SseResponseEventEnum.answer, text: 'keep-me-' });
      generate.flushGeneratingMessages();
      throw {
        message: 'disconnected',
        responseText: 'keep-me-',
        isTransportError: true,
        streamOpened: true
      };
    });
    mocks.resume.mockImplementationOnce(async ({ onmessage }) => {
      onmessage?.({ event: SseResponseEventEnum.answer, text: 'attached' });
      return { responseText: 'attached' };
    });

    await act(async () => {
      void generate.sendPrompt({ text: 'preempt backoff' });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.resume).toHaveBeenCalledTimes(0);

    // 尚未到 5s 退避点即调用 attachInterruptStream 应直接返回 true 并抢占挂接
    await act(async () => {
      expect(resumeHook.attachInterruptStream()).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.onResumeStart).toHaveBeenCalledTimes(1);
    expect(mocks.resume).toHaveBeenCalledTimes(1);
    expect(records.at(-1)?.value).toEqual([{ text: { content: 'keep-me-attached' } }]);

    // 推进原 5s 定时器窗口，确认旧退避定时器已被彻底取消、不会重复发起第二次 /resume
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(mocks.resume).toHaveBeenCalledTimes(1);
  });

  it('handles duplicate extra interruptIds without TypeError, preserves auto-resume persisted baseline, clears stale optimistic baseline on 409/moderation, and drains pendingAttach on disconnect/settle', async () => {
    const makeSelectCard = (id: string, status: 'pending' | 'submitted' = 'pending') => ({
      type: 'userSelect' as const,
      interruptId: id,
      status,
      params: {
        description: `Pick ${id}`,
        userSelectOptions: [{ key: 'y', value: 'Yes' }],
        ...(status === 'submitted' ? { userSelectedVal: 'Yes' } : {})
      }
    });

    // 1. P1 #3 + Note 3: 重复 extra interruptId 原地更新不越界抛 TypeError，且保留基线 durationSeconds
    await render();
    await act(async () => {
      setRecords([
        {
          dataId: 'ai-dup-1',
          obj: ChatRoleEnum.AI,
          status: ChatStatusEnum.finish,
          durationSeconds: 3.5,
          value: [{ text: { content: 'base-text ' } }],
          responseData: []
        }
      ]);
    });
    await act(async () => {
      generate.captureActiveAiBubbleBaseline({ targetAiDataId: 'ai-dup-1', force: true });
      setRecords([
        {
          dataId: 'ai-dup-1',
          obj: ChatRoleEnum.AI,
          status: ChatStatusEnum.loading,
          durationSeconds: 9.9,
          value: [
            { text: { content: 'base-text partial' } },
            { interactive: makeSelectCard('int-dup', 'pending') },
            { interactive: makeSelectCard('int-dup', 'submitted') }
          ],
          responseData: []
        }
      ]);
    });
    await act(async () => {
      generate.resetActiveAiBubble('ai-dup-1');
    });
    const dupAi = records.at(-1);
    expect(dupAi?.obj).toBe(ChatRoleEnum.AI);
    if (dupAi?.obj === ChatRoleEnum.AI) {
      expect(dupAi.durationSeconds).toBe(3.5);
      const dupCards = dupAi.value.filter((v) => v.interactive?.interruptId === 'int-dup');
      expect(dupCards).toHaveLength(1);
      expect(dupCards[0]?.interactive?.status).toBe('submitted');
    }

    // 2. P1 #4 + #5: 409 冲突回滚清掉乐观 submitted 基线，随后冲突恢复刷新捕获持久化基线（保留 pending 卡、历史文本与 responseData）
    const persistedPausedAi: ChatSiteItemType = {
      dataId: 'ai-conflict-1',
      obj: ChatRoleEnum.AI,
      status: ChatStatusEnum.finish,
      durationSeconds: 2.25,
      value: [
        { text: { content: 'persisted-prefix ' } },
        { interactive: makeSelectCard('int-live', 'pending') }
      ],
      responseData: [
        {
          id: 'nr-persisted',
          nodeId: 'n1',
          moduleName: 'Persisted',
          moduleType: FlowNodeTypeEnum.chatNode
        }
      ]
    };
    const refreshDeferred = Promise.withResolvers<ChatSiteItemType[]>();
    mocks.refreshRecords.mockReturnValueOnce(refreshDeferred.promise);
    mocks.resume.mockImplementationOnce(async ({ onmessage }) => {
      onmessage?.({
        event: SseResponseEventEnum.streamReset,
        epoch: 2,
        reason: 'stall'
      });
      onmessage?.({ event: SseResponseEventEnum.answer, text: 'after-reset' });
      return { responseText: 'after-reset' };
    });
    mocks.start.mockRejectedValueOnce({
      code: 500,
      statusText: ChatErrEnum.chatIsGenerating,
      data: { responseChatItemId: 'ai-conflict-1', reusePreviousAi: true }
    });
    await render({ chatId: 'C409', resume: true });
    await act(async () => {
      setBoxData((prev) => ({
        ...prev,
        chatId: 'C409',
        chatGenerateStatus: ChatGenerateStatusEnum.done
      }));
      setRecords([persistedPausedAi]);
    });
    await act(async () => {
      void generate.sendPrompt({
        text: 'Yes',
        interactive: makeSelectCard('int-live', 'pending'),
        interruptId: 'int-live',
        interruptAnswers: [{ interruptId: 'int-live', payload: 'Yes' }]
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    // 409 回滚后立即 resetActiveAiBubble（在 refreshRecords 返回前）：乐观 submitted 基线已清，活 pending 卡绝不被覆写
    await act(async () => {
      generate.resetActiveAiBubble('ai-conflict-1');
    });
    const resetAi = records.at(-1);
    expect(resetAi?.obj).toBe(ChatRoleEnum.AI);
    if (resetAi?.obj === ChatRoleEnum.AI) {
      expect(
        resetAi.value.find((v) => v.interactive?.interruptId === 'int-live')?.interactive?.status
      ).toBe('pending');
    }
    await act(async () => {
      refreshDeferred.resolve([persistedPausedAi]);
      await vi.advanceTimersByTimeAsync(100);
    });
    const conflictAi = records.at(-1);
    expect(conflictAi?.obj).toBe(ChatRoleEnum.AI);
    if (conflictAi?.obj === ChatRoleEnum.AI) {
      expect(conflictAi.durationSeconds).toBe(2.25);
      expect(conflictAi.responseData).toEqual([expect.objectContaining({ id: 'nr-persisted' })]);
      expect(conflictAi.value.map((v) => v.text?.content).filter(Boolean)).toEqual([
        'persisted-prefix ',
        'after-reset'
      ]);
      // 409 回滚必须清除乐观 submitted 基线，否则 streamReset 会把活 pending 卡误覆写为 submitted
      expect(
        conflictAi.value.find((v) => v.interactive?.interruptId === 'int-live')?.interactive?.status
      ).toBe('pending');
    }

    // P1 #5 对称校验：入口审核拦截回滚也清除乐观 submitted 基线
    mocks.start.mockRejectedValueOnce({
      code: 500,
      statusText: ChatErrEnum.chatEntryModerationBlocked,
      message: MODERATION_BLOCKED_ERROR_MESSAGE
    });
    await act(async () => {
      setRecords([persistedPausedAi]);
    });
    await act(async () => {
      void generate.sendPrompt({
        text: 'Yes',
        interactive: makeSelectCard('int-live', 'pending'),
        interruptId: 'int-live',
        interruptAnswers: [{ interruptId: 'int-live', payload: 'Yes' }]
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      generate.resetActiveAiBubble('ai-conflict-1');
    });
    const moderationResetAi = records.at(-1);
    expect(moderationResetAi?.obj).toBe(ChatRoleEnum.AI);
    if (moderationResetAi?.obj === ChatRoleEnum.AI) {
      expect(
        moderationResetAi.value.find((v) => v.interactive?.interruptId === 'int-live')?.interactive
          ?.status
      ).toBe('pending');
    }

    // P1 #4 非刷新路径：页面刷新/切回后自动续连（!shouldRefreshRecords）进入 /resume 前捕获持久化基线，遇 streamReset 保留暂停前文本与卡
    mocks.resume.mockClear();
    mocks.resume.mockImplementationOnce(async ({ onmessage }) => {
      onmessage?.({
        event: SseResponseEventEnum.streamReset,
        epoch: 2,
        reason: 'stall'
      });
      onmessage?.({ event: SseResponseEventEnum.answer, text: 'reloaded-tail' });
      return { responseText: 'reloaded-tail' };
    });
    await render({ chatId: 'CAUTO', resume: false });
    await act(async () => {
      setRecords([
        {
          ...persistedPausedAi,
          dataId: 'ai-auto-1'
        }
      ]);
      setBoxData((prev) => ({
        ...prev,
        chatId: 'CAUTO',
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      }));
    });
    await render({ chatId: 'CAUTO', resume: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const autoAi = records.at(-1);
    expect(autoAi?.obj).toBe(ChatRoleEnum.AI);
    if (autoAi?.obj === ChatRoleEnum.AI) {
      expect(autoAi.value.map((v) => v.text?.content).filter(Boolean)).toEqual([
        'persisted-prefix ',
        'reloaded-tail'
      ]);
      expect(autoAi.responseData).toEqual([expect.objectContaining({ id: 'nr-persisted' })]);
    }

    // 3. P1 #6: 卡死流断连时优先消费 pendingAttach，不进 5s 退避且不抹除 Run 1 暂停前内容
    const session = createInterruptSessionState();
    session.pendingAttach = true;
    const consumePendingAttach = () =>
      drainPendingInterruptAttach({
        session,
        attach: () => resumeHook.attachInterruptStream({ allowWhenChatting: true })
      });
    mocks.resume.mockClear();
    mocks.resume.mockImplementationOnce(async ({ onmessage }) => {
      onmessage?.({ event: SseResponseEventEnum.answer, text: 'run2-reply' });
      return { responseText: 'run2-reply' };
    });
    mocks.start.mockImplementationOnce(async ({ generatingMessage }) => {
      generatingMessage({ event: SseResponseEventEnum.answer, text: 'run1-prefix ' });
      generate.flushGeneratingMessages();
      throw {
        message: 'stalled stream drop',
        responseText: 'run1-prefix ',
        isTransportError: true,
        streamOpened: true
      };
    });
    await render({
      chatId: 'CPEND',
      resume: false,
      onStreamDisconnected: () => consumePendingAttach(),
      onBeforeReconnectBackoff: consumePendingAttach
    });
    await act(async () => {
      void generate.sendPrompt({ text: 'start run 1' });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(session.pendingAttach).toBe(false);
    expect(mocks.resume).toHaveBeenCalledTimes(1);
    expect(records.at(-1)?.value).toEqual([{ text: { content: 'run1-prefix run2-reply' } }]);

    // /resume 流自身传输断连时也优先回调 onBeforeReconnectBackoff（即使 enableAutoResume=false）
    mocks.resume.mockClear();
    session.pendingAttach = true;
    mocks.resume
      .mockRejectedValueOnce({
        message: 'resume stalled drop',
        isTransportError: true,
        streamOpened: true
      })
      .mockImplementationOnce(async ({ onmessage }) => {
        onmessage?.({ event: SseResponseEventEnum.answer, text: '-resumed' });
        return { responseText: '-resumed' };
      });
    await act(async () => {
      expect(resumeHook.attachInterruptStream()).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(session.pendingAttach).toBe(false);
    expect(mocks.resume).toHaveBeenCalledTimes(2);
    expect(records.at(-1)?.value).toEqual([
      { text: { content: 'run1-prefix run2-reply-resumed' } }
    ]);

    // 4. P1 #7: drainPendingInterruptAttach 在 onResumeSettled 场景排空 pendingAttach，且 attach 失败时不丢标记
    const drainSession = createInterruptSessionState();
    drainSession.pendingAttach = true;
    expect(
      drainPendingInterruptAttach({
        session: drainSession,
        canAttach: false,
        attach: () => true
      })
    ).toBe(false);
    expect(drainSession.pendingAttach).toBe(true);
    expect(
      drainPendingInterruptAttach({
        session: drainSession,
        canAttach: true,
        attach: () => false
      })
    ).toBe(false);
    expect(drainSession.pendingAttach).toBe(true);
    expect(
      drainPendingInterruptAttach({
        session: drainSession,
        canAttach: true,
        attach: () => true
      })
    ).toBe(true);
    expect(drainSession.pendingAttach).toBe(false);

    // 5. P1 #2 真实集成回归：动态推导 isChatting=chatRecords.at(-1).status!=='finish'，
    // Run 1 /resume 以 completedChat 收尾瞬间 isChattingRef 仍陈旧为 true；
    // onResumeSettled 经 drainPendingAttachOnResumeSettled 立即挂载 Run 2（不提前解锁 submittingIds），
    // 且 Run 2 在 React 提交 completedChat 后再捕获基线，遇 streamReset 完整保留 Run 1 落库内容而非陈旧 partial。
    const settledSession = createInterruptSessionState();
    settledSession.submittingIds.add('int-b');
    const unlockedSnapshots: boolean[] = [];
    const run1Deferred = Promise.withResolvers<Awaited<ReturnType<typeof streamResumeFetch>>>();
    mocks.resume.mockClear();
    mocks.resume
      .mockReturnValueOnce(run1Deferred.promise)
      .mockImplementationOnce(async ({ onmessage }) => {
        onmessage?.({
          event: SseResponseEventEnum.streamReset,
          epoch: 2,
          reason: 'stall'
        });
        onmessage?.({ event: SseResponseEventEnum.answer, text: 'run2-after-reset' });
        return { responseText: 'run2-after-reset' };
      });
    await render({
      chatId: 'CSETTLE',
      resume: false,
      deriveIsChatting: true,
      onResumeSettled: ({ hasActiveResumeController }) => {
        if (
          drainPendingAttachOnResumeSettled({
            session: settledSession,
            isActiveTarget: true,
            hasActiveResumeController,
            attach: (opts) => resumeHook.attachInterruptStream(opts)
          })
        ) {
          unlockedSnapshots.push(false);
          return;
        }
        settledSession.submittingIds.delete('int-b');
        unlockedSnapshots.push(true);
      }
    });
    await act(async () => {
      setRecords([
        {
          dataId: 'ai-settle-1',
          obj: ChatRoleEnum.AI,
          status: ChatStatusEnum.loading,
          value: [{ text: { content: 'stale-uncommitted-partial' } }],
          responseData: []
        }
      ]);
      setBoxData((prev) => ({
        ...prev,
        chatId: 'CSETTLE',
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      }));
    });
    // 启动 Run 1 /resume（此时 isChatting=true，且运行中途用户冷提交 cardB 置位 pendingAttach=true）
    await act(async () => {
      expect(resumeHook.attachInterruptStream({ allowWhenChatting: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.resume).toHaveBeenCalledTimes(1);
    settledSession.pendingAttach = true;

    // Run 1 返回 completedChat（提交前 isChatting 仍为 true），onResumeSettled 必须立刻排空 pendingAttach 并挂载 Run 2
    await act(async () => {
      run1Deferred.resolve({
        responseText: '',
        completedChat: {
          chatGenerateStatus: ChatGenerateStatusEnum.done,
          hasBeenRead: true,
          records: {
            total: 1,
            hasMorePrev: false,
            hasMoreNext: false,
            list: [
              {
                id: 'ai-settle-1',
                dataId: 'ai-settle-1',
                obj: ChatRoleEnum.AI,
                value: [
                  { text: { content: 'run1-committed ' } },
                  { interactive: makeSelectCard('int-a', 'submitted') },
                  { interactive: makeSelectCard('int-b', 'pending') }
                ]
              }
            ]
          }
        }
      });
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(settledSession.pendingAttach).toBe(false);
    expect(mocks.resume).toHaveBeenCalledTimes(2);
    // Run 1 收尾被 drain 接管跳过过早解锁(false)，仅在 Run 2 完成后真正解锁(true)
    expect(unlockedSnapshots).toEqual([false, true]);
    expect(settledSession.submittingIds.has('int-b')).toBe(false);
    const run2Ai = records.at(-1);
    expect(run2Ai?.obj).toBe(ChatRoleEnum.AI);
    if (run2Ai?.obj === ChatRoleEnum.AI) {
      expect(run2Ai.value.map((v) => v.text?.content).filter(Boolean)).toEqual([
        'run1-committed ',
        'run2-after-reset'
      ]);
      expect(run2Ai.value.map((v) => v.interactive?.interruptId).filter(Boolean)).toEqual([
        'int-a',
        'int-b'
      ]);
    }
  });
});
