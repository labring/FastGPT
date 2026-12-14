import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { clearCache } from 'ahooks';
import { useContext } from 'use-context-selector';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODERATION_BLOCKED_REPLACE_TEXT } from '@fastgpt/global/core/plugin/moderation/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import type { OutLinkChatAuthProps } from '@fastgpt/global/support/permission/chat';
import { ChatBoxContext } from '@/components/core/chat/ChatContainer/ChatBox/Provider';
import { WorkflowRuntimeContextProvider } from '@/components/core/chat/ChatContainer/context/workflowRuntimeContext';
import {
  createSubAgentStreamStore,
  type SubAgentStreamStore
} from '@/components/core/chat/ChatContainer/ChatBox/utils/subAgentStreamStore';
import RenderTool from '@/components/core/chat/components/AIResponseBox/RenderTool';
import SubAgentTracePanel from '@/components/core/chat/components/AIResponseBox/SubAgentTracePanel';
import type { ChatSourceTarget } from '@/web/core/chat/utils';

const mocks = vi.hoisted(() => ({ getSubAgentItems: vi.fn() }));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/web/core/chat/record/api', () => ({ getSubAgentItems: mocks.getSubAgentItems }));
vi.mock('@/components/Markdown', () => ({
  default: ({ source }: { source: string }) => React.createElement('pre', null, source)
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({
  default: () => React.createElement('span', { 'data-avatar': '' })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: () => React.createElement('span', { 'data-icon': '' })
}));

const StoreWrapper = ({ store, child }: { store: SubAgentStreamStore; child: React.ReactNode }) => {
  const providerProps: React.ComponentProps<typeof ChatBoxContext.Provider> = {
    value: { ...useContext(ChatBoxContext), subAgentStreamStore: store },
    children: child
  };
  return React.createElement(ChatBoxContext.Provider, providerProps);
};

describe('SubAgentTracePanel', () => {
  let dom: JSDOM;
  let root: Root;
  let container: HTMLElement;

  const renderWithContext = async (
    node: React.ReactNode,
    {
      store,
      sourceTarget = { sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1' },
      chatId = 'chat-1',
      outLinkAuthData
    }: {
      store?: SubAgentStreamStore;
      sourceTarget?: ChatSourceTarget;
      chatId?: string;
      outLinkAuthData?: OutLinkChatAuthProps;
    } = {}
  ) => {
    const wrapped = store ? React.createElement(StoreWrapper, { store, child: node }) : node;
    const providerProps: Parameters<typeof WorkflowRuntimeContextProvider>[0] = {
      sourceTarget,
      chatId,
      outLinkAuthData,
      fileUploadMode: 'runtime',
      children: wrapped
    };
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          null,
          React.createElement(WorkflowRuntimeContextProvider, providerProps)
        )
      );
    });
  };

  const renderPanel = async ({
    toolPathKey = 'call_1',
    subAgentRef,
    isToolGenerating = false,
    ...ctx
  }: {
    store?: SubAgentStreamStore;
    toolPathKey?: string;
    subAgentRef?: { subSessionId: string; runSeq: number; status: 'completed' };
    isToolGenerating?: boolean;
    sourceTarget?: ChatSourceTarget;
    chatId?: string;
    outLinkAuthData?: OutLinkChatAuthProps;
  } = {}) =>
    renderWithContext(
      React.createElement(SubAgentTracePanel, {
        toolPathKey,
        subAgentRef,
        isToolGenerating,
        renderSubValues: (values, chatting, pathKey) =>
          React.createElement(
            'div',
            {
              'data-sub-values': 'true',
              'data-chatting': String(chatting),
              'data-path-key': pathKey
            },
            values.map((v) => v.text?.content || '').join('|')
          ),
        fallback: React.createElement('div', { 'data-fallback': 'true' }, 'ToolDetail')
      }),
      ctx
    );

  beforeEach(() => {
    vi.clearAllMocks();
    dom = new JSDOM('<!doctype html><div id="root"></div>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => (cb(0), 0));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    container = document.getElementById('root')!;
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    clearCache();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('renders live values inside [data-no-sticky-clip] and switches smoothly to persisted trace', async () => {
    const store = createSubAgentStreamStore();
    await renderPanel({ store, isToolGenerating: true });
    expect(container.querySelector('[data-fallback]')).not.toBeNull();
    expect(mocks.getSubAgentItems).not.toHaveBeenCalled();

    await act(async () => {
      store.applyEvents([
        {
          toolCallPath: ['call_1'],
          message: { event: SseResponseEventEnum.answer, text: 'streaming token' }
        }
      ]);
    });
    expect(container.querySelector('[data-fallback]')).toBeNull();
    expect(container.querySelector('[data-no-sticky-clip]')).not.toBeNull();
    const subNode = container.querySelector('[data-sub-values]');
    expect([
      subNode?.textContent,
      subNode?.getAttribute('data-chatting'),
      subNode?.getAttribute('data-path-key')
    ]).toEqual(['streaming token', 'true', 'call_1']);

    const deferred = Promise.withResolvers<AIChatItemValueItemType[]>();
    mocks.getSubAgentItems.mockReturnValueOnce(deferred.promise);
    await renderPanel({
      store,
      isToolGenerating: false,
      subAgentRef: { subSessionId: '68ad85a7463006c963799a06', runSeq: 1, status: 'completed' }
    });
    expect(mocks.getSubAgentItems).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-sub-values]')?.textContent).toBe('streaming token');

    await act(async () => {
      deferred.resolve([
        { text: { content: 'pre-pause step' } },
        { text: { content: 'post-resume step' } }
      ]);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-sub-values]')?.textContent).toBe(
      'pre-pause step|post-resume step'
    );
  });

  it('lazy-loads persisted items without ChatBoxContext (PluginRunBox) and isolates cache by auth scope', async () => {
    const subAgentRef = {
      subSessionId: '68ad85a7463006c963799a05',
      runSeq: 2,
      status: 'completed' as const
    };
    mocks.getSubAgentItems
      .mockResolvedValueOnce([{ text: { content: 'admin persisted answer' } }])
      .mockResolvedValueOnce([{ text: { content: 'share persisted answer' } }]);

    await renderPanel({ subAgentRef });
    expect(mocks.getSubAgentItems).toHaveBeenCalledExactlyOnceWith({
      appId: 'app-1',
      chatId: 'chat-1',
      subSessionId: subAgentRef.subSessionId,
      runSeq: 2
    });
    expect(container.querySelector('[data-sub-values]')?.textContent).toBe(
      'admin persisted answer'
    );

    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPanel({ subAgentRef });
    expect(mocks.getSubAgentItems).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPanel({
      subAgentRef,
      outLinkAuthData: { shareId: 'share-1', outLinkUid: 'uid-1' }
    });
    expect(mocks.getSubAgentItems).toHaveBeenCalledTimes(2);
    expect(mocks.getSubAgentItems).toHaveBeenLastCalledWith({
      outLinkAuthData: { shareId: 'share-1', outLinkUid: 'uid-1' },
      chatId: 'chat-1',
      subSessionId: subAgentRef.subSessionId,
      runSeq: 2
    });
    expect(container.querySelector('[data-sub-values]')?.textContent).toBe(
      'share persisted answer'
    );
  });

  it('handles empty/missing-chatId fallback, error retry, and clearPath live retraction', async () => {
    const subAgentRef = {
      subSessionId: '68ad85a7463006c963799a05',
      runSeq: 1,
      status: 'completed' as const
    };
    mocks.getSubAgentItems
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('load failed'))
      .mockResolvedValueOnce([{ text: { content: 'recovered trace' } }]);

    await renderPanel({ subAgentRef, chatId: '' });
    expect(mocks.getSubAgentItems).not.toHaveBeenCalled();
    expect(container.querySelector('[data-fallback]')).not.toBeNull();

    await renderPanel({ subAgentRef, chatId: 'chat-1' });
    expect(container.querySelector('[data-fallback]')).not.toBeNull();

    clearCache();
    await renderPanel({ subAgentRef: { ...subAgentRef, runSeq: 2 } });
    expect(container.textContent).toContain('common:load_failed');
    await act(async () => container.querySelector('button')!.click());
    expect(container.querySelector('[data-sub-values]')?.textContent).toBe('recovered trace');

    const store = createSubAgentStreamStore();
    await renderPanel({ store, toolPathKey: 'call_parent/call_child', isToolGenerating: true });
    await act(async () => {
      store.applyEvents([
        {
          toolCallPath: ['call_parent'],
          message: { event: SseResponseEventEnum.answer, text: 'parent' }
        },
        {
          toolCallPath: ['call_parent', 'call_child'],
          message: { event: SseResponseEventEnum.answer, text: 'nested' }
        }
      ]);
    });
    expect(container.querySelector('[data-sub-values]')?.textContent).toBe('nested');
    await act(async () => store.clearPath(['call_parent']));
    expect(container.querySelector('[data-sub-values]')).toBeNull();
    expect(container.querySelector('[data-fallback]')).not.toBeNull();
  });

  it('RenderTool ignores stale nested live trace for terminal unpersisted tools while preserving paused and persisted sub-agents', async () => {
    const store = createSubAgentStreamStore();
    store.applyEvents([
      {
        toolCallPath: ['call_root', 'call_blocked'],
        message: { event: SseResponseEventEnum.answer, text: 'stale nested secret' }
      },
      {
        toolCallPath: ['call_root', 'call_paused'],
        message: { event: SseResponseEventEnum.answer, text: 'paused nested live' }
      },
      {
        toolCallPath: ['call_root', 'call_ok'],
        message: { event: SseResponseEventEnum.answer, text: 'stale ok live' }
      }
    ]);
    mocks.getSubAgentItems.mockResolvedValueOnce([{ text: { content: 'persisted child step' } }]);

    const renderNested = (tool: Parameters<typeof RenderTool>[0]['tool']) =>
      renderWithContext(
        React.createElement(RenderTool, {
          showAnimation: false,
          defaultExpanded: true,
          toolPathKey: `call_root/${tool.id}`,
          tool,
          renderSubValues: (values) =>
            React.createElement(
              'div',
              { 'data-sub-values': 'true' },
              values.map((v) => v.text?.content || '').join('|')
            )
        }),
        { store }
      );

    await renderNested({
      id: 'call_blocked',
      toolName: 'Child',
      toolAvatar: '',
      functionName: 'child',
      params: '{}',
      response: MODERATION_BLOCKED_REPLACE_TEXT
    });
    expect(container.textContent).toContain(MODERATION_BLOCKED_REPLACE_TEXT);
    expect(container.textContent).not.toContain('stale nested secret');
    expect(container.querySelector('[data-sub-values]')).toBeNull();

    await renderNested({
      id: 'call_paused',
      toolName: 'Paused',
      toolAvatar: '',
      functionName: 'paused',
      params: '{}',
      response: 'none'
    });
    expect(container.querySelector('[data-sub-values]')?.textContent).toBe('paused nested live');

    await renderNested({
      id: 'call_ok',
      toolName: 'Persisted',
      toolAvatar: '',
      functionName: 'persisted',
      params: '{}',
      response: 'done',
      subAgentRef: { subSessionId: '68ad85a7463006c963799a08', runSeq: 1, status: 'completed' }
    });
    expect(mocks.getSubAgentItems).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-sub-values]')?.textContent).toBe('persisted child step');
  });
});
