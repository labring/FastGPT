import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseWorkflowBuilderPreviewArguments } from '@fastgpt/global/core/workflow/builder/utils';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { ChakraProvider } from '@chakra-ui/react';
import { useContextSelector } from 'use-context-selector';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ChatRoleEnum, ChatStatusEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatSiteItemType } from '@/components/core/chat/ChatContainer/ChatBox/type';
import ChatItemContextProvider, {
  ChatItemContext,
  type QuoteDataType
} from '@/web/core/chat/context/chatItemContext';
import type AIChatBubble from '@/components/core/chat/ChatContainer/ChatBox/components/AIChatBubble';
import ChatItem from '@/components/core/chat/ChatContainer/ChatBox/components/ChatItem';
import type { WorkflowBuilderPreviewInteractive } from '@fastgpt/global/core/workflow/builder/type';

const aiBubbleState = vi.hoisted(() => ({
  latestProps: undefined as React.ComponentProps<typeof AIChatBubble> | undefined
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'workflow:workflow_builder_preview_confirm': '确认并开始搭建',
        'workflow:workflow_builder_preview_revise': '修改方案',
        'workflow:workflow_builder_preview_cancel': '取消本次搭建',
        'common:api_error.network_error': '网络连接异常'
      })[key] ?? key
  })
}));
// 图标异步加载不参与 SSR，用可查询的标记验证真实气泡的编辑入口。
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name: string }) => React.createElement('svg', { 'data-icon': name })
}));
// 只隔离 AI 叶子展示和操作区，保留 ChatItem 分组和用户气泡的真实渲染。
vi.mock('@/components/core/chat/ChatContainer/ChatBox/components/AIChatBubble', () => ({
  default: (props: React.ComponentProps<typeof AIChatBubble>) => {
    aiBubbleState.latestProps = props;
    const { chatValue, hasError, children } = props;
    return React.createElement(
      'section',
      { 'data-ai-message': '', 'data-has-error': String(hasError) },
      chatValue
        .map((value) => {
          if (value.interactive?.type === 'workflowBuilderPreview') {
            return (
              parseWorkflowBuilderPreviewArguments(value.interactive.params.arguments)
                ?.sections.map((section) => `${section.title}${section.content}`)
                .join('') ?? ''
            );
          }
          return value.text?.content ?? '';
        })
        .join(''),
      children
    );
  }
}));

const answeredAsk: Extract<ChatSiteItemType, { obj: ChatRoleEnum.AI }> = {
  id: 'ai-1',
  dataId: 'ai-1',
  obj: ChatRoleEnum.AI,
  status: ChatStatusEnum.finish,
  value: [
    {
      interactive: {
        type: 'agentAsk',
        interruptId: 'int-ask-1',
        status: 'submitted',
        params: {
          toolCallId: 'ask-1',
          arguments: JSON.stringify({
            reason: '',
            blockerType: 'user_choice',
            questions: [{ question: 'Question', options: [] }]
          })
        }
      }
    }
  ]
};

/** SSR 足以验证消息归属与顺序，避免为纯展示路由引入请求或生成状态 mock。 */
const renderChatItem = (
  chat: ChatSiteItemType | ChatSiteItemType[],
  children?: React.ReactNode
) => {
  const chats = Array.isArray(chat) ? chat : [chat];
  const markup = renderToStaticMarkup(
    React.createElement(
      ChakraProvider,
      null,
      chats.map((item, index) =>
        React.createElement(
          ChatItem,
          { key: item.dataId, chat: item, isLastChild: index === chats.length - 1 },
          children
        )
      )
    )
  );
  const dom = new JSDOM(markup, { url: 'https://fastgpt.example' });
  dom.window.document.querySelectorAll('style').forEach((style) => style.remove());
  return dom;
};

describe('ChatItem interactive replies', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());

  it('renders Ask only on its real user record and preserves both AI segments', () => {
    const user: ChatSiteItemType = {
      id: 'answer-user',
      dataId: 'answer-user',
      obj: ChatRoleEnum.Human,
      status: ChatStatusEnum.finish,
      value: [
        {
          select: {
            type: 'agentAsk',
            questions: [{ question: 'Question', value: 'Answer' }]
          }
        }
      ]
    };
    const dom = renderChatItem([
      { ...answeredAsk, value: [{ text: { content: 'Before ask' } }, ...answeredAsk.value] },
      user,
      {
        ...answeredAsk,
        id: 'continued-ai',
        dataId: 'continued-ai',
        value: [{ text: { content: 'After ask' } }]
      }
    ]);
    const document = dom.window.document;
    const cards = [...document.querySelectorAll('.chat-box-card')];
    expect(cards.map((card) => card.textContent)).toEqual([
      'Before ask',
      'QuestionAnswer',
      'After ask'
    ]);
    const replyCard = document.querySelector('[data-chat-id="answer-user"] .chakra-card');
    expect(replyCard?.textContent).toBe('QuestionAnswer');
    expect(replyCard?.querySelector('[data-ai-message]')).toBeNull();
    expect(document.querySelector('[data-chat-id="ai-1"]')?.textContent).not.toContain('Question');
    expect(document.body.textContent).not.toContain('answers');
    dom.window.close();

    // 分页加载时即使没有原来的提问 AI，user 消息仍能独立渲染问答。
    const standalone = renderChatItem(user);
    expect(standalone.window.document.querySelector('.chakra-card')?.textContent).toBe(
      'QuestionAnswer'
    );
    standalone.window.close();
  });

  it('keeps resume errors and feedback on the AI record without rendering a user reply there', () => {
    const dom = renderChatItem(
      { ...answeredAsk, errorMsg: 'Resume failed' },
      React.createElement('div', null, 'Feedback')
    );
    const cards = [...dom.window.document.querySelectorAll('.chat-box-card')];
    expect(cards).toHaveLength(1);
    expect(cards[0].textContent).toContain('Resume failed');
    expect(cards[0].textContent).toContain('Feedback');
    expect(cards[0].querySelector('[data-ai-message]')).not.toBeNull();
    expect(dom.window.document.querySelector('.chakra-card')).toBeNull();
    dom.window.close();

    const networkErrDom = renderChatItem({
      ...answeredAsk,
      errorMsg: i18nT('common:api_error.network_error')
    });
    expect(networkErrDom.window.document.body.textContent).toContain('网络连接异常');
    expect(networkErrDom.window.document.body.textContent).not.toContain(
      'common:api_error.network_error'
    );
    networkErrDom.window.close();
  });

  it('uses the same readonly question/answer layout for custom and skipped Ask answers', () => {
    const dom = renderChatItem({
      id: 'answer-user',
      dataId: 'answer-user',
      obj: ChatRoleEnum.Human,
      status: ChatStatusEnum.finish,
      value: [
        {
          text: { content: '{"answers":["custom",""]}' },
          select: {
            type: 'agentAsk',
            questions: [
              { question: 'Question 1', value: 'custom' },
              { question: 'Question 2', value: '' }
            ]
          }
        }
      ]
    });
    expect(dom.window.document.querySelector('.chakra-card')?.textContent).toBe(
      'Question 1customQuestion 2chat:interactive.agent_ask.unanswered'
    );
    expect(dom.window.document.body.textContent).not.toContain('answers');
    expect(dom.window.document.querySelector('[data-icon="copy"]')).not.toBeNull();
    expect(dom.window.document.querySelector('[data-icon="edit"]')).toBeNull();
    dom.window.close();
  });

  it('keeps the edit action for an ordinary text user message', () => {
    const dom = renderChatItem({
      id: 'plain-user',
      dataId: 'plain-user',
      obj: ChatRoleEnum.Human,
      status: ChatStatusEnum.finish,
      value: [{ text: { content: 'Plain input' } }]
    });
    expect(dom.window.document.querySelector('[data-icon="edit"]')).not.toBeNull();
    dom.window.close();
  });

  it('does not render a consultation row or an empty AI bubble while waiting for an answer', () => {
    const dom = renderChatItem(answeredAsk);
    const cards = [...dom.window.document.querySelectorAll('.chat-box-card')];
    expect(cards).toHaveLength(0);
    expect(dom.window.document.querySelector('[data-ai-message]')).toBeNull();
    dom.window.close();
  });

  it.each([
    { answerValue: 'confirm', answerText: undefined, expected: '确认并开始搭建' },
    { answerValue: 'revise', answerText: '增加审核分支', expected: '增加审核分支' },
    { answerValue: 'cancel', answerText: undefined, expected: '取消本次搭建' }
  ] as const)(
    'renders a persisted $answerValue user reply once before the next AI message',
    (response) => {
      const preview: WorkflowBuilderPreviewInteractive = {
        type: 'workflowBuilderPreview',

        params: {
          toolCallId: 'preview-1',
          arguments: JSON.stringify({
            title: '确认工作流方案？',
            mermaid: 'flowchart LR\n  A --> B',
            sections: [{ title: '工作流说明', content: '预览内容' }]
          })
        }
      };
      const dom = renderChatItem([
        {
          ...answeredAsk,
          value: [
            {
              interactive: {
                ...preview,
                interruptId: 'int-preview-1',
                status: 'submitted'
              }
            }
          ]
        },
        {
          id: 'preview-reply',
          dataId: 'preview-reply',
          obj: ChatRoleEnum.Human,
          status: ChatStatusEnum.finish,
          value: [
            {
              text: { content: response.expected },
              select:
                response.answerValue === 'revise'
                  ? {
                      type: 'workflowBuilderPreview',
                      action: response.answerValue,
                      reviseText: response.answerText
                    }
                  : { type: 'workflowBuilderPreview', action: response.answerValue }
            }
          ]
        },
        {
          ...answeredAsk,
          id: 'continued-ai',
          dataId: 'continued-ai',
          value: [{ text: { content: '继续搭建' } }]
        }
      ]);
      const cards = [...dom.window.document.querySelectorAll('.chat-box-card')];
      expect(cards.map((card) => card.textContent)).toEqual([
        '工作流说明预览内容',
        response.answerValue === 'revise' ? `修改方案\n\n${response.expected}` : response.expected,
        '继续搭建'
      ]);
      expect(dom.window.document.querySelector('[data-chat-id="preview-reply"] .chakra-card')).toBe(
        cards[1].querySelector('.chakra-card')
      );
      expect(dom.window.document.querySelector('[data-chat-id="ai-1"]')?.textContent).not.toContain(
        response.expected
      );
      expect(cards[0].querySelector('[data-ai-message]')).not.toBeNull();
      expect(cards[1].querySelector('.chakra-card')).not.toBeNull();
      expect(cards[1].querySelector('[data-ai-message]')).toBeNull();
      expect(cards[1].querySelector('[data-icon="copy"]')).not.toBeNull();
      expect(cards[1].querySelector('[data-icon="edit"]')).toBeNull();
      expect(dom.window.document.body.textContent).not.toContain(
        'interactive.user_select.selected'
      );
      expect(dom.window.document.body.textContent).not.toContain('interactive.agent_ask.waiting');
      dom.window.close();
    }
  );

  it('passes unified hasError to AIChatBubble for responseData-derived errors and suppresses error card for caught nodes', () => {
    const derivedErrorDom = renderChatItem({
      id: 'ai-derived-err',
      dataId: 'ai-derived-err',
      obj: ChatRoleEnum.AI,
      status: ChatStatusEnum.finish,
      value: [],
      responseData: [
        {
          id: 'agent-1',
          nodeId: 'agent-node',
          moduleName: 'Agent',
          moduleType: FlowNodeTypeEnum.agent,
          errorText: 'Sandbox error: runtime failed'
        }
      ]
    });
    expect(
      derivedErrorDom.window.document
        .querySelector('[data-ai-message]')
        ?.getAttribute('data-has-error')
    ).toBe('true');
    expect(derivedErrorDom.window.document.body.textContent).toContain(
      'Sandbox error: runtime failed'
    );
    derivedErrorDom.window.close();

    const caughtErrorDom = renderChatItem({
      id: 'ai-caught-err',
      dataId: 'ai-caught-err',
      obj: ChatRoleEnum.AI,
      status: ChatStatusEnum.finish,
      value: [],
      responseData: [
        {
          id: 'agent-2',
          nodeId: 'agent-node',
          moduleName: 'Agent',
          moduleType: FlowNodeTypeEnum.agent,
          errorText: 'Sandbox error: handled by branch',
          errorCaptured: true
        }
      ]
    });
    expect(
      caughtErrorDom.window.document
        .querySelector('[data-ai-message]')
        ?.getAttribute('data-has-error')
    ).toBe('false');
    caughtErrorDom.window.close();
  });

  it('normalizes citation IDs when building allowedCitationIds and opening single-quote modal with uppercase IDs', async () => {
    const lowerQuoteId = '6b23712932c96383a778abc6';
    const upperQuoteId = lowerQuoteId.toUpperCase();
    const collectionId = '6b23712832c96383a778abbc';
    const datasetId = '6b237128e09dd5cc72890a4f';

    const quote = {
      id: upperQuoteId,
      collectionId,
      datasetId,
      sourceName: '客服手册',
      sourceId: 'manual.pdf',
      chunkIndex: 0,
      score: []
    };
    const chat: ChatSiteItemType = {
      id: 'ai-cite-case',
      dataId: 'ai-cite-case',
      obj: ChatRoleEnum.AI,
      status: ChatStatusEnum.finish,
      value: [{ text: { content: `参见 [${upperQuoteId}](CITE)` } }],
      totalQuoteList: [quote]
    };

    let latestCiteModalData: QuoteDataType | undefined;
    const CiteStateProbe = () => {
      latestCiteModalData = useContextSelector(ChatItemContext, (v) => v.datasetCiteData);
      return null;
    };

    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://fastgpt.example' });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      dom.window.setTimeout(() => cb(Date.now()), 0)
    );
    vi.stubGlobal('cancelAnimationFrame', (id: number) => dom.window.clearTimeout(id));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const container = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(container);
    const root = createRoot(container);

    const renderWithFullText = async (isShowFullText: boolean) => {
      latestCiteModalData = undefined;
      const providerProps: Parameters<typeof ChatItemContextProvider>[0] = {
        showRouteToDatasetDetail: false,
        canDownloadSource: false,
        isShowCite: true,
        isShowFullText,
        showRunningStatus: false,
        showSkillReferences: false,
        showWholeResponse: false,
        children: React.createElement(
          React.Fragment,
          null,
          React.createElement(ChatItem, { chat, isLastChild: true }),
          React.createElement(CiteStateProbe)
        )
      };
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(ChatItemContextProvider, providerProps)
          )
        );
      });
    };

    try {
      await renderWithFullText(true);
      expect(Array.from(aiBubbleState.latestProps?.allowedCitationIds ?? [])).toEqual([
        lowerQuoteId
      ]);

      await act(async () => {
        aiBubbleState.latestProps?.onOpenCiteModal({
          quoteId: upperQuoteId,
          singleQuote: true
        });
      });
      expect(latestCiteModalData).toEqual({
        rawSearch: [quote],
        singleQuote: true,
        metadata: expect.objectContaining({
          collectionId,
          collectionIdList: [collectionId],
          quoteId: lowerQuoteId
        })
      });

      // 关闭全文模式下单条点击仍应匹配成功，但不回传 collectionId / quoteId 全文阅读入口。
      await renderWithFullText(false);
      await act(async () => {
        aiBubbleState.latestProps?.onOpenCiteModal({
          quoteId: upperQuoteId,
          singleQuote: true
        });
      });
      expect(latestCiteModalData).toEqual({
        rawSearch: [quote],
        singleQuote: true,
        metadata: expect.objectContaining({
          collectionIdList: [collectionId]
        })
      });
      expect(latestCiteModalData?.metadata).not.toHaveProperty('collectionId');
      expect(latestCiteModalData?.metadata).not.toHaveProperty('quoteId');
    } finally {
      await act(async () => root.unmount());
      dom.window.close();
    }
  });
});
