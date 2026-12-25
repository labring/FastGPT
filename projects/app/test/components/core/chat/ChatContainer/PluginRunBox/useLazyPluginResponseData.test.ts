import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ChatRoleEnum,
  ChatSourceTypeEnum,
  ChatStatusEnum
} from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import { WorkflowRuntimeContext } from '@/components/core/chat/ChatContainer/context/workflowRuntimeContext';
import { PluginRunContext } from '@/components/core/chat/ChatContainer/PluginRunBox/context';
import {
  useLazyPluginResponseData,
  type LazyPluginResponseDataState
} from '@/components/core/chat/ChatContainer/PluginRunBox/hooks/useLazyPluginResponseData';
import type { ChatSiteItemType } from '@/components/core/chat/ChatContainer/ChatBox/type';

const mocks = vi.hoisted(() => ({
  getChatResData: vi.fn()
}));

vi.mock('@/web/core/chat/record/api', () => ({
  getChatResData: mocks.getChatResData
}));

const STABLE_SOURCE_TARGET = {
  sourceType: ChatSourceTypeEnum.app as const,
  sourceId: '507f1f77bcf86cd799439011'
};

describe('useLazyPluginResponseData', () => {
  let dom: JSDOM;
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      IS_REACT_ACT_ENVIRONMENT: true
    });
    container = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    dom.window.close();
  });

  const makeAiRecord = (
    dataId: string,
    responseData?: ChatHistoryItemResType[]
  ): ChatSiteItemType => ({
    dataId,
    obj: ChatRoleEnum.AI,
    value: [{ text: { content: 'ok' } }],
    status: ChatStatusEnum.finish,
    ...(responseData !== undefined ? { responseData } : {})
  });

  const Probe = ({ onState }: { onState: (state: LazyPluginResponseDataState) => void }) => {
    onState(useLazyPluginResponseData());
    return null;
  };

  const provide = <T>(
    Provider: React.ComponentType<{ value: T; children: React.ReactNode }>,
    opts: { value: T; child: React.ReactNode }
  ) => {
    const providerProps = { value: opts.value, children: opts.child };
    return React.createElement(Provider, providerProps);
  };

  const renderHarness = async (props: {
    chatId: string;
    loadedChatId?: string;
    isChatRecordsLoaded?: boolean;
    isChatting?: boolean;
    chatRecords: ChatSiteItemType[];
    setChatRecords: React.Dispatch<React.SetStateAction<ChatSiteItemType[]>>;
    onState: (state: LazyPluginResponseDataState) => void;
  }) => {
    const workflowValue = {
      sourceTarget: STABLE_SOURCE_TARGET,
      sourceKey: `app:${STABLE_SOURCE_TARGET.sourceId}`,
      chatId: props.chatId,
      fileUploadMode: 'runtime' as const,
      fileUploading: false,
      setFileUploadingCount: () => {}
    };
    const recordValue = {
      isLoadingRecords: false,
      isInitialLoadingRecords: false,
      chatRecords: props.chatRecords,
      setChatRecords: props.setChatRecords,
      refreshChatRecords: async () => [],
      truncateChatRecords: async () => [],
      isChatRecordsLoaded: props.isChatRecordsLoaded ?? true,
      loadedChatId: props.loadedChatId,
      totalRecordsCount: props.chatRecords.length,
      scrollProps: {},
      itemRefs: { current: new Map<string, HTMLElement | null>() }
    };
    const pluginValue = {
      isChatting: props.isChatting ?? false,
      onSubmit: async () => {},
      instruction: ''
    };

    await act(async () => {
      root.render(
        provide(WorkflowRuntimeContext.Provider, {
          value: workflowValue,
          child: provide(ChatRecordContext.Provider, {
            value: recordValue,
            child: provide(PluginRunContext.Provider, {
              value: pluginValue,
              child: React.createElement(Probe, { onState: props.onState })
            })
          })
        })
      );
    });
  };

  it('guards cross-chat mismatch, aborts on chat switch, and retries cleanly after 503 without caching empty responseData', async () => {
    let latestState!: LazyPluginResponseDataState;
    const setChatRecords = vi.fn<React.Dispatch<React.SetStateAction<ChatSiteItemType[]>>>();
    const record = makeAiRecord('ai-1');

    // 1. Cross-chat guard: loadedChatId !== chatId must NOT fire getChatResData
    await renderHarness({
      chatId: 'chat-new',
      loadedChatId: 'chat-old',
      chatRecords: [record],
      setChatRecords,
      onState: (s) => {
        latestState = s;
      }
    });
    expect(mocks.getChatResData).not.toHaveBeenCalled();

    // 2. Matching chatId fires getChatResData; 503 surfaces error without writing empty [] cache
    mocks.getChatResData.mockRejectedValueOnce(new Error('503 unavailable'));
    await renderHarness({
      chatId: 'chat-new',
      loadedChatId: 'chat-new',
      chatRecords: [record],
      setChatRecords,
      onState: (s) => {
        latestState = s;
      }
    });
    expect(mocks.getChatResData).toHaveBeenCalledTimes(1);
    expect(latestState.hasError).toBe(true);
    expect(setChatRecords).not.toHaveBeenCalled();

    // 3. Retry succeeds and updates matching AI record
    const hydrated: ChatHistoryItemResType[] = [
      {
        id: 'out-1',
        nodeId: 'out',
        moduleName: 'Out',
        moduleType: FlowNodeTypeEnum.pluginOutput,
        pluginOutput: { v: 1 }
      }
    ];
    mocks.getChatResData.mockResolvedValueOnce(hydrated);
    await act(async () => {
      latestState.retry();
    });
    expect(mocks.getChatResData).toHaveBeenCalledTimes(2);
    expect(latestState.hasError).toBe(false);
    expect(setChatRecords).toHaveBeenCalledTimes(1);
    const updater = setChatRecords.mock.calls[0][0];
    expect(typeof updater).toBe('function');
    if (typeof updater === 'function') {
      expect(updater([record])[0].responseData).toEqual(hydrated);
    }

    // 4. Switching chat aborts in-flight request via AbortController
    let capturedSignal: AbortSignal | undefined;
    mocks.getChatResData.mockImplementationOnce(
      (_params: unknown, config?: { cancelToken?: AbortController }) => {
        capturedSignal = config?.cancelToken?.signal;
        return new Promise(() => {});
      }
    );
    await renderHarness({
      chatId: 'chat-a',
      loadedChatId: 'chat-a',
      chatRecords: [makeAiRecord('ai-a')],
      setChatRecords,
      onState: (s) => {
        latestState = s;
      }
    });
    expect(capturedSignal?.aborted).toBe(false);
    await renderHarness({
      chatId: 'chat-b',
      loadedChatId: undefined,
      chatRecords: [makeAiRecord('ai-a')],
      setChatRecords,
      onState: (s) => {
        latestState = s;
      }
    });
    expect(capturedSignal?.aborted).toBe(true);
  });
});
