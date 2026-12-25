import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import type {
  ClientInteractiveCard,
  InteractiveCardStatus
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import AIResponseBox from '@/components/core/chat/components/AIResponseBox';
import RenderPaymentPauseInteractive from '@/components/core/chat/components/AIResponseBox/RenderPaymentPauseInteractive';
import RenderUserFormInteractive from '@/components/core/chat/components/AIResponseBox/RenderUserFormInteractive';
import RenderUserSelectInteractive from '@/components/core/chat/components/AIResponseBox/RenderUserSelectInteractive';

const mockContext = vi.hoisted(() => ({
  chatRecords: [] as ChatItemMiniType[],
  continueInteractive: vi.fn(),
  focusInterrupt: vi.fn() as ReturnType<typeof vi.fn> | undefined,
  lastButtonOnClick: undefined as (() => void) | undefined,
  lastSelectProps: undefined as
    | { interactiveParams: any; isDisabled?: boolean; onSelect: (value: string) => void }
    | undefined,
  lastFormProps: undefined as
    | {
        interactiveParams: any;
        isDisabled?: boolean;
        defaultValues?: Record<string, any>;
        SubmitButton: (props: {
          onSubmit: (cb: (data: Record<string, any>) => void) => () => void;
          isFileUploading: boolean;
          hasFileError: boolean;
        }) => React.JSX.Element;
      }
    | undefined
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  Flex: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  Collapse: ({
    in: isOpen,
    unmountOnExit,
    children
  }: {
    in?: boolean;
    unmountOnExit?: boolean;
    children?: React.ReactNode;
  }) =>
    !isOpen && unmountOnExit
      ? null
      : React.createElement('div', { 'data-collapse': String(Boolean(isOpen)) }, children),
  Button: ({
    children,
    onClick,
    isDisabled,
    'aria-expanded': ariaExpanded
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    isDisabled?: boolean;
    'aria-expanded'?: boolean;
  }) => {
    mockContext.lastButtonOnClick = onClick;
    return React.createElement(
      'button',
      { type: 'button', onClick, disabled: isDisabled, 'aria-expanded': ariaExpanded },
      children
    );
  },
  useMergeRefs: () => undefined
}));
vi.mock('use-context-selector', () => ({
  createContext: (value: unknown) => value,
  useContextSelector: (_context: unknown, selector: (value: object) => unknown) =>
    selector(mockContext)
}));
vi.mock('ahooks', () => ({ useMemoizedFn: (fn: unknown) => fn }));
vi.mock('@/web/core/chat/context/chatItemContext', () => ({ ChatItemContext: {} }));
vi.mock('@/web/core/chat/context/chatRecordContext', () => ({ ChatRecordContext: {} }));
vi.mock('@/components/core/chat/ChatContainer/context/quickReplyContext', () => ({
  QuickReplyContext: {}
}));
vi.mock('@/components/core/chat/ChatContainer/context/chatInstanceActionsContext', () => ({
  useChatInstanceActions: () => ({
    sendMessage: vi.fn(),
    fillInput: vi.fn(),
    continueInteractive: mockContext.continueInteractive,
    focusInterrupt: mockContext.focusInterrupt
  })
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({
    children,
    label,
    showOnlyWhenOverflow
  }: {
    children?: React.ReactNode;
    label?: React.ReactNode;
    showOnlyWhenOverflow?: boolean;
  }) =>
    React.createElement(
      'span',
      {
        'data-tooltip-label': typeof label === 'string' ? label : undefined,
        'data-tooltip-overflow': showOnlyWhenOverflow ? 'true' : undefined
      },
      children
    )
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name })
}));
vi.mock('@/components/core/chat/components/AIResponseBox/InteractiveCard', () => ({
  default: ({ children, title }: { children?: React.ReactNode; title?: string }) =>
    React.createElement(
      'section',
      { 'data-card': 'interactive', 'data-title': title ?? '' },
      children
    )
}));
vi.mock('@/components/core/chat/components/Interactive/InteractiveChoiceCollapse', () => ({
  ChoiceCollapseToggleButton: () =>
    React.createElement('button', { type: 'button', 'data-secondary-collapse': 'true' }, 'toggle'),
  SelectedAnswerText: ({ answer }: { answer: string }) =>
    React.createElement('span', { 'data-selected': answer }, answer),
  useInteractiveChoiceCollapse: ({
    defaultCollapsed
  }: {
    isSelected: boolean;
    defaultCollapsed?: boolean;
  }) => ({
    isOptionsExpanded: !defaultCollapsed,
    selectedAnswerPlacement: defaultCollapsed ? 'below-description' : 'none',
    shouldShowOptions: !defaultCollapsed,
    collapseOptions: vi.fn(),
    toggleOptionsExpanded: vi.fn()
  })
}));
vi.mock('@/components/core/chat/components/Interactive/InteractiveComponents', () => ({
  SelectOptionsComponent: (props: any) => {
    mockContext.lastSelectProps = props;
    return React.createElement('div', {
      'data-select-disabled': String(Boolean(props.isDisabled))
    });
  },
  FormInputComponent: (props: any) => {
    mockContext.lastFormProps = props;
    return React.createElement(
      'div',
      {
        'data-form-submitted': String(Boolean(props.isDisabled)),
        'data-default-values': JSON.stringify(props.defaultValues)
      },
      !props.isDisabled && props.SubmitButton
        ? props.SubmitButton({
            onSubmit: (cb: (data: Record<string, any>) => void) => () =>
              cb(props.defaultValues ?? {}),
            isFileUploading: false,
            hasFileError: false
          })
        : null
    );
  }
}));
vi.mock('@/components/core/chat/components/AIResponseBox/RenderPlan', () => ({
  default: () => React.createElement('span', null, 'interactive')
}));
vi.mock('@/components/core/chat/components/AIResponseBox/RenderChatAgentBuilderVersion', () => ({
  default: ({ isChatting }: { isChatting: boolean }) =>
    React.createElement('button', { disabled: isChatting }, 'interactive')
}));
vi.mock('@/components/core/chat/components/AIResponseBox/RenderProcessingCollapse', () => ({
  default: () => React.createElement('span', null, 'interactive')
}));
vi.mock('@/components/core/chat/components/AIResponseBox/RenderReasoningContent', () => ({
  default: () => React.createElement('span', null, 'interactive')
}));
vi.mock('@/components/core/chat/components/AIResponseBox/RenderSkill', () => ({
  default: () => React.createElement('span', null, 'interactive')
}));
vi.mock('@/components/core/chat/components/AIResponseBox/RenderTool', () => ({
  default: () => React.createElement('span', null, 'interactive')
}));
vi.mock(
  '@/components/core/chat/components/AIResponseBox/WorkflowBuilder/RenderWorkflowBuilderVersion',
  () => ({ default: () => React.createElement('span', null, 'interactive') })
);
vi.mock(
  '@/components/core/chat/components/AIResponseBox/WorkflowBuilder/RenderWorkflowBuilderPreview',
  () => ({
    default: ({ isPending }: { isPending: boolean }) =>
      React.createElement('span', { 'data-pending': isPending }, 'interactive')
  })
);
vi.mock('@/components/core/chat/components/AIResponseBox/RenderText', () => ({
  default: ({ text }: { text: string }) => React.createElement('span', null, text)
}));

/** 保留正文，避免历史交互载荷缺失时连带隐藏整条回答。 */
const render = (interactive: unknown) =>
  renderToStaticMarkup(
    React.createElement(AIResponseBox, {
      chatItemDataId: 'ai-1',
      value: {
        text: { content: 'Answer text' },
        interactive: interactive as ClientInteractiveCard
      },
      isLastResponseValue: true,
      isLastChild: true,
      isChatting: false
    })
  );

describe('AIResponseBox interactive history compatibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockContext.chatRecords = [];
    mockContext.focusInterrupt = vi.fn();
    mockContext.lastButtonOnClick = undefined;
    mockContext.lastSelectProps = undefined;
    mockContext.lastFormProps = undefined;
  });

  it.each([
    { name: 'current preview', expected: true },
    { name: 'earlier display group', isLastChild: false, expected: true },
    { name: 'presentation appended after preview', displayOnly: true, expected: true },
    { name: 'not the last displayed value', isLastResponseValue: false, expected: true },
    { name: 'answered preview', answered: true, expected: false },
    { name: 'superseded preview', superseded: true, expected: false },
    {
      name: 'interruptId reused in a newer message',
      superseded: true,
      reuseInterruptId: true,
      expected: false
    },
    { name: 'expired preview', status: 'expired' as InteractiveCardStatus, expected: false },
    { name: 'streaming preview', isChatting: true, expected: false }
  ])('uses the active interaction for $name', (state) => {
    const preview: Extract<ClientInteractiveCard, { type: 'workflowBuilderPreview' }> = {
      type: 'workflowBuilderPreview',
      interruptId: 'int-preview-1',
      status: state.status ?? 'pending',
      params: {
        toolCallId: 'preview-1',
        arguments: JSON.stringify({
          title: 'Plan',
          mermaid: 'flowchart LR; A --> B',
          sections: [{ title: 'Details', content: 'Plan' }]
        })
      }
    };
    mockContext.chatRecords = [
      {
        obj: ChatRoleEnum.AI,
        dataId: 'preview',
        value: [
          { interactive: preview },
          ...(state.displayOnly ? [{ displayOnly: true, text: { content: 'Presentation' } }] : [])
        ]
      }
    ];
    if (state.answered) {
      mockContext.chatRecords.push({ obj: ChatRoleEnum.Human, value: [] });
    }
    if (state.superseded) {
      mockContext.chatRecords.push({
        obj: ChatRoleEnum.AI,
        dataId: 'newer-preview',
        value: [
          {
            interactive: {
              ...preview,
              interruptId: state.reuseInterruptId ? 'int-preview-1' : 'int-preview-2',
              params: {
                ...preview.params,
                toolCallId: state.reuseInterruptId ? 'preview-1' : 'preview-2'
              }
            }
          }
        ]
      });
    }
    const html = renderToStaticMarkup(
      React.createElement(AIResponseBox, {
        chatItemDataId: 'preview',
        value: { interactive: preview },
        isLastChild: state.isLastChild ?? true,
        isLastResponseValue: state.isLastResponseValue ?? true,
        isChatting: state.isChatting ?? false
      })
    );
    expect(html).toContain(`data-pending="${state.expected}"`);
  });

  it.each([true, false])(
    'only blocks the configuration card of the generating message (last: %s)',
    (isLastChild) => {
      const html = renderToStaticMarkup(
        React.createElement(AIResponseBox, {
          chatItemDataId: 'ai-1',
          value: {
            chatAgentBuilderVersion: {
              s3Key: 'chat/helper/config.json',
              expiresAt: '2099-01-01T00:00:00.000Z'
            }
          },
          isLastResponseValue: true,
          isLastChild,
          isChatting: true
        })
      );
      expect(html.includes('disabled')).toBe(isLastChild);
    }
  );
  it.each(['userSelect', 'userInput', 'paymentPause', 'agentAsk', 'workflowBuilderPreview'])(
    'preserves the answer while skipping invalid %s cards',
    (type) => {
      for (const params of [
        undefined,
        null,
        'legacy',
        { userSelectOptions: null, inputForm: null }
      ]) {
        if (type === 'paymentPause' && typeof params === 'object' && params !== null) continue;
        const html = render({
          interruptId: 'int-invalid',
          status: 'pending',
          type,
          params
        });
        expect(html).toContain('Answer text');
        expect(html).not.toContain('interactive');
      }
    }
  );

  it('ignores legacy wrapper payloads without breaking answer text', () => {
    for (const childrenResponse of [undefined, null, 'legacy', {}]) {
      expect(render({ type: 'childrenInteractive', params: { childrenResponse } })).toBe(
        '<span>Answer text</span>'
      );
    }
  });

  it('renders unified 3-state bubble rows for userSelect/userInput (pending focus, submitted collapse/expand, static expired), omits agentAsk, and keeps paymentPause/workflowBuilderPreview', async () => {
    const pendingSelect: ClientInteractiveCard = {
      type: 'userSelect',
      interruptId: 'int-select-1',
      status: 'pending',
      nodeName: '审批分支',
      params: { description: '', userSelectOptions: [{ key: 'a', value: 'A' }] }
    };
    const pendingInput: ClientInteractiveCard = {
      type: 'userInput',
      interruptId: 'int-input-1',
      status: 'pending',
      nodeName: '财务填报',
      params: { description: '', inputForm: [] }
    };
    mockContext.chatRecords = [
      {
        obj: ChatRoleEnum.AI,
        dataId: 'ai-1',
        value: [{ interactive: pendingSelect }, { interactive: pendingInput }]
      }
    ];

    const clickLastButton = () => {
      mockContext.lastButtonOnClick?.();
    };

    // pending（待回复）：恒定右箭头 >，点击直接聚焦底部面板，不在气泡内展开卡片
    const selectHtml = render(pendingSelect);
    expect(selectHtml).toContain('审批分支');
    expect(selectHtml).toContain('data-tooltip-label="审批分支"');
    expect(selectHtml).toContain('data-tooltip-overflow="true"');
    expect(selectHtml).toContain('chat:interactive.pill.pending');
    expect(selectHtml).toContain('data-icon="core/chat/chevronRight"');
    expect(selectHtml).not.toContain('data-card="interactive"');
    expect(selectHtml).toContain('<button');
    clickLastButton();
    expect(mockContext.focusInterrupt).toHaveBeenCalledWith('int-select-1');

    const inputHtml = render(pendingInput);
    expect(inputHtml).toContain('财务填报');
    expect(inputHtml).toContain('chat:interactive.pill.pending');
    expect(inputHtml).toContain('data-icon="core/chat/chevronRight"');
    clickLastButton();
    expect(mockContext.focusInterrupt).toHaveBeenCalledWith('int-input-1');

    // 日志回看/非活跃态无 focusInterrupt 时退化为静态行，不渲染按钮与误导性右箭头
    mockContext.focusInterrupt = undefined;
    mockContext.lastButtonOnClick = undefined;
    const readOnlyPendingHtml = render(pendingInput);
    expect(readOnlyPendingHtml).toContain('财务填报');
    expect(readOnlyPendingHtml).toContain('chat:interactive.pill.pending');
    expect(readOnlyPendingHtml).not.toContain('<button');
    expect(readOnlyPendingHtml).not.toContain('data-icon="core/chat/chevronRight"');

    // expired（已跳过）：纯静态不可点击行，无按钮、无箭头、不可展开
    const expiredSelectHtml = render({ ...pendingSelect, status: 'expired' });
    expect(expiredSelectHtml).toContain('审批分支');
    expect(expiredSelectHtml).toContain('chat:interactive.pill.skipped');
    expect(expiredSelectHtml).not.toContain('<button');
    expect(expiredSelectHtml).not.toContain('data-icon="core/chat/chevronRight"');
    expect(expiredSelectHtml).not.toContain('data-card="interactive"');

    // submitted（已回复）：默认折叠，点击展开只读 InteractiveCard，再次点击收起（覆盖 userSelect 与 userInput）
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const rootEl = dom.window.document.getElementById('root');
    if (!rootEl) throw new Error('Expected root container');
    const root = createRoot(rootEl);
    try {
      for (const submittedCard of [
        {
          ...pendingSelect,
          status: 'submitted' as const,
          params: { ...pendingSelect.params, userSelectedVal: 'A' }
        },
        {
          ...pendingInput,
          status: 'submitted' as const
        }
      ]) {
        await act(async () => {
          root.render(
            React.createElement(AIResponseBox, {
              chatItemDataId: 'ai-1',
              value: { interactive: submittedCard },
              isLastResponseValue: true,
              isLastChild: true,
              isChatting: false
            })
          );
        });
        const toggleBtn = rootEl.querySelector<HTMLButtonElement>('button');
        expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
        expect(rootEl.querySelector('[data-icon="check"]')).not.toBeNull();
        expect(rootEl.textContent).toContain('chat:interactive.pill.replied');
        expect(rootEl.querySelector('[data-card="interactive"]')).toBeNull();

        await act(async () => {
          toggleBtn?.click();
        });
        expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
        expect(rootEl.querySelector('[data-collapse="true"]')).not.toBeNull();
        const expandedCard = rootEl.querySelector('[data-card="interactive"]');
        expect(expandedCard).not.toBeNull();
        // #11②: 气泡行已展示节点名，展开只读卡片内部 hideTitle 且禁用 userSelect 二级折叠按钮
        expect(expandedCard?.getAttribute('data-title')).toBe('');
        expect(rootEl.querySelector('[data-secondary-collapse="true"]')).toBeNull();

        await act(async () => {
          toggleBtn?.click();
        });
        expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
        expect(rootEl.querySelector('[data-collapse="true"]')).toBeNull();
        expect(rootEl.querySelector('[data-card="interactive"]')).toBeNull();
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      vi.unstubAllGlobals();
    }

    // agentAsk 气泡内不渲染占位行
    const pendingAsk: ClientInteractiveCard = {
      type: 'agentAsk',
      interruptId: 'int-ask-1',
      status: 'pending',
      params: {
        toolCallId: 'ask-1',
        arguments: JSON.stringify({
          reason: 'Need clarification',
          blockerType: 'user_choice',
          questions: [{ question: 'Env?', options: [{ value: 'prod', summary: 'Prod' }] }]
        })
      }
    };
    expect(render(pendingAsk)).toBe('<span>Answer text</span>');

    const pendingPay: ClientInteractiveCard = {
      type: 'paymentPause',
      interruptId: 'int-pay-1',
      status: 'pending',
      params: { description: 'chat:insufficient_points' }
    };
    const payHtml = render(pendingPay);
    expect(payHtml).toContain('chat:insufficient_points');
    expect(payHtml).toContain('chat:continue_run');
    clickLastButton();
    expect(mockContext.continueInteractive).toHaveBeenCalledWith({
      text: 'Continue',
      interruptId: 'int-pay-1'
    });

    const pendingPreview: ClientInteractiveCard = {
      type: 'workflowBuilderPreview',
      interruptId: 'int-preview-1',
      status: 'pending',
      params: {
        toolCallId: 'preview',
        arguments: JSON.stringify({
          title: 'Plan',
          mermaid: 'flowchart LR; A --> B',
          sections: [{ title: 'Goal', content: 'Build' }]
        })
      }
    };
    expect(render(pendingPreview)).toContain('data-pending=');

    // 早推 userSelect(pending) 后同消息追加 paymentPause(pending) 时，欠费卡优先接管并隐藏业务行，
    // 待 paymentPause 转为 submitted 后原业务行自动恢复可点击
    mockContext.focusInterrupt = vi.fn();
    mockContext.chatRecords = [
      {
        obj: ChatRoleEnum.AI,
        dataId: 'ai-1',
        value: [{ interactive: pendingSelect }, { interactive: pendingPay }]
      }
    ];
    expect(render(pendingSelect)).toBe('<span>Answer text</span>');
    expect(pendingSelect.status).toBe('pending');
    const activePayHtml = render(pendingPay);
    expect(activePayHtml).toContain('chat:insufficient_points');
    expect(activePayHtml).toContain('chat:continue_run');

    mockContext.chatRecords = [
      {
        obj: ChatRoleEnum.AI,
        dataId: 'ai-1',
        value: [
          { interactive: pendingSelect },
          { interactive: { ...pendingPay, status: 'submitted' } }
        ]
      }
    ];
    const restoredSelectHtml = render(pendingSelect);
    expect(restoredSelectHtml).toContain('审批分支');
    expect(restoredSelectHtml).toContain('chat:interactive.pill.pending');
    clickLastButton();
    expect(mockContext.focusInterrupt).toHaveBeenCalledWith('int-select-1');
  });

  it('keeps bubble interactive renderers strictly read-only and hydrates submitted userInput from matching responseData', () => {
    const selectCard: Extract<ClientInteractiveCard, { type: 'userSelect' }> = {
      type: 'userSelect',
      interruptId: 'int-select-1',
      status: 'submitted',
      params: {
        description: 'Pick one',
        userSelectOptions: [{ key: 'a', value: 'A' }],
        userSelectedVal: 'A'
      }
    };
    expect(
      renderToStaticMarkup(
        React.createElement(RenderUserSelectInteractive, { interactive: selectCard })
      )
    ).toContain('data-select-disabled="true"');
    mockContext.lastSelectProps?.onSelect('A');
    expect(mockContext.continueInteractive).not.toHaveBeenCalled();

    expect(
      renderToStaticMarkup(
        React.createElement(RenderUserSelectInteractive, {
          interactive: { ...selectCard, status: 'expired' }
        })
      )
    ).toContain('data-select-disabled="true"');

    const formCard: Extract<ClientInteractiveCard, { type: 'userInput' }> = {
      type: 'userInput',
      interruptId: 'int-form-1',
      status: 'pending',
      params: {
        description: 'Fill form',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.input,
            key: 'name',
            label: 'Name',
            required: false,
            defaultValue: 'Default'
          }
        ]
      }
    };
    // 气泡内表单始终只读，且 pending 态不盗用前序已提交表单的 responseData
    expect(
      renderToStaticMarkup(
        React.createElement(RenderUserFormInteractive, {
          interactive: formCard,
          responseData: [
            { nodeId: 'form-node-1', formInputResult: { name: 'Earlier node' } } as any
          ]
        })
      )
    ).toContain('data-form-submitted="true"');
    expect(mockContext.lastFormProps?.defaultValues).toEqual({ name: 'Default' });

    // submitted 卡片在未回填 item.value 时，仅当同条 AI 消息总共仅有 1 条 formInputResult 时才兜底恢复；显式空串始终保留
    expect(
      renderToStaticMarkup(
        React.createElement(RenderUserFormInteractive, {
          interactive: {
            ...formCard,
            status: 'submitted',
            params: {
              description: 'Single form',
              inputForm: [
                formCard.params.inputForm[0],
                {
                  type: FlowNodeInputTypeEnum.input,
                  key: 'note',
                  label: 'Note',
                  required: false,
                  value: ''
                }
              ]
            }
          },
          responseData: [
            {
              nodeId: 'form-node-1',
              formInputResult: { name: 'Matched node', note: 'Old' }
            } as any,
            { nodeId: 'chat-node-1', text: 'Non-form node' } as any
          ]
        })
      )
    ).toContain('data-form-submitted="true"');
    expect(mockContext.lastFormProps?.defaultValues).toEqual({ name: 'Matched node', note: '' });

    // 同条 AI 消息含多张表单（含父子节点嵌套 childrenResponses）：即使某可选字段仅在另一张结果中出现，也不得跨卡串值
    for (const multiResponseData of [
      [
        { nodeId: 'form-1', formInputResult: {} } as any,
        { nodeId: 'form-2', formInputResult: { note: 'Second text' } } as any
      ],
      [
        {
          id: 'parent-app',
          nodeId: 'parent-app',
          childrenResponses: [{ id: 'child-form', nodeId: 'child-form', formInputResult: {} }]
        } as any,
        { id: 'root-form', nodeId: 'root-form', formInputResult: { note: 'Root answer' } } as any
      ]
    ]) {
      renderToStaticMarkup(
        React.createElement(RenderUserFormInteractive, {
          interactive: {
            ...formCard,
            status: 'submitted',
            params: {
              description: 'First form',
              inputForm: [
                {
                  type: FlowNodeInputTypeEnum.input,
                  key: 'note',
                  label: 'Note',
                  required: false
                }
              ]
            }
          },
          responseData: multiResponseData
        })
      );
      expect(mockContext.lastFormProps?.defaultValues).toEqual({ note: undefined });
    }

    expect(
      renderToStaticMarkup(
        React.createElement(RenderUserFormInteractive, {
          interactive: { ...formCard, status: 'expired' }
        })
      )
    ).toContain('data-form-submitted="true"');

    const payCard: Extract<ClientInteractiveCard, { type: 'paymentPause' }> = {
      type: 'paymentPause',
      interruptId: 'int-pay-1',
      status: 'submitted',
      params: { description: 'chat:insufficient_points' }
    };
    const submittedPayHtml = renderToStaticMarkup(
      React.createElement(RenderPaymentPauseInteractive, { interactive: payCard })
    );
    expect(submittedPayHtml).toContain('chat:task_has_continued');
    expect(submittedPayHtml).not.toContain('<button');

    const expiredPayHtml = renderToStaticMarkup(
      React.createElement(RenderPaymentPauseInteractive, {
        interactive: { ...payCard, status: 'expired' }
      })
    );
    expect(expiredPayHtml).toContain('chat:insufficient_points');
    expect(expiredPayHtml).not.toContain('<button');
  });
});
