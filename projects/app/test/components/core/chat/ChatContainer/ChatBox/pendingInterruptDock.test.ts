import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import PendingInterruptDock from '@/components/core/chat/ChatContainer/ChatBox/Input/PendingInterruptDock';

type FormControlCapture = {
  value: unknown;
  onChange?: (val: unknown) => void;
};

const testState = vi.hoisted(() => ({
  controls: new Map<string, FormControlCapture>(),
  pendingConfirmCallback: undefined as (() => void) | undefined
}));

vi.mock('@fastgpt/web/hooks/useConfirm', async () => {
  const { createElement } = await import('react');
  return {
    useConfirm: () => ({
      openConfirm:
        ({ onConfirm }: { onConfirm?: () => void }) =>
        () => {
          testState.pendingConfirmCallback = onConfirm;
        },
      ConfirmModal: () =>
        createElement('button', {
          type: 'button',
          'data-testid': 'confirm-cancel-modal-ok',
          onClick: () => testState.pendingConfirmCallback?.()
        })
    })
  };
});

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.count !== undefined ? `${key}:${params.count}` : key
  })
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.count !== undefined ? `${key}:${params.count}` : key
  })
}));

vi.mock('@chakra-ui/react', async () => {
  const { createElement } = await import('react');
  const Div = ({ children, display }: { children?: React.ReactNode; display?: string }) =>
    createElement('div', { 'data-display': display }, children);

  return {
    Box: Div,
    Flex: Div,
    Button: ({
      children,
      onClick,
      isDisabled,
      'aria-label': ariaLabel
    }: {
      children?: React.ReactNode;
      onClick?: () => void;
      isDisabled?: boolean;
      'aria-label'?: string;
    }) =>
      createElement(
        'button',
        { type: 'button', onClick, disabled: isDisabled, 'aria-label': ariaLabel },
        children
      ),
    IconButton: ({
      icon,
      onClick,
      isDisabled,
      'aria-label': ariaLabel
    }: {
      icon?: React.ReactNode;
      onClick?: () => void;
      isDisabled?: boolean;
      'aria-label'?: string;
    }) =>
      createElement(
        'button',
        { type: 'button', onClick, disabled: isDisabled, 'aria-label': ariaLabel },
        icon
      ),
    FormControl: ({ children, isInvalid }: { children?: React.ReactNode; isInvalid?: boolean }) =>
      createElement('div', { 'data-invalid': String(Boolean(isInvalid)) }, children),
    FormErrorMessage: ({ children }: { children?: React.ReactNode }) =>
      createElement('span', { role: 'alert' }, children)
  };
});

vi.mock('@/components/Markdown', () => ({
  default: ({ source }: { source: string }) => React.createElement('div', null, source)
}));

vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name })
}));

vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
}));

vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({
  default: () => null
}));

vi.mock('@fastgpt/web/components/common/MyBox/FormLabel', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('label', null, children)
}));

vi.mock('@fastgpt/web/components/common/Radio/LeftRadio', () => ({
  default: ({
    list,
    onChange,
    isDisabled
  }: {
    list: Array<{ value: string }>;
    onChange: (val: string) => void;
    isDisabled?: boolean;
  }) =>
    React.createElement(
      'div',
      { 'data-radio': 'true' },
      list.map((opt) =>
        React.createElement(
          'button',
          {
            key: opt.value,
            type: 'button',
            disabled: isDisabled,
            'data-option': opt.value,
            onClick: () => onChange(opt.value)
          },
          opt.value
        )
      )
    )
}));

vi.mock('@/components/core/app/formRender', () => ({
  default: ({
    value,
    onChange,
    label,
    isDisabled
  }: {
    value: unknown;
    onChange?: (val: unknown) => void;
    label?: string;
    isDisabled?: boolean;
  }) => {
    if (label) {
      testState.controls.set(label, { value, onChange });
    }
    return React.createElement('input', {
      'data-field': label,
      value: typeof value === 'string' ? value : '',
      disabled: isDisabled,
      onChange: () => {}
    });
  }
}));

vi.mock('@/components/core/app/formRender/utils', () => ({
  nodeInputTypeToInputType: () => 'input'
}));

vi.mock('use-context-selector', () => ({
  createContext: (value: unknown) => value,
  useContextSelector: () => undefined
}));

vi.mock('@/components/core/chat/ChatContainer/context/workflowRuntimeContext', () => ({
  WorkflowRuntimeContext: {}
}));

vi.mock('@/components/core/chat/ChatContainer/ChatBox/Input/AgentAskComposer', () => ({
  default: ({ questions }: { questions: Array<{ question: string }> }) =>
    React.createElement('div', { 'data-agent-ask': questions[0]?.question })
}));

vi.mock(
  '@/components/core/chat/components/AIResponseBox/WorkflowBuilder/WorkflowBuilderPreviewComposer',
  () => ({
    WorkflowBuilderPreviewComposer: () =>
      React.createElement('div', { 'data-builder-preview': '1' })
  })
);

const createFormCard = (
  interruptId: string,
  nodeName: string,
  fieldKey: string,
  required = true
): Extract<ClientInteractiveCard, { type: 'userInput' }> => ({
  type: 'userInput',
  interruptId,
  nodeName,
  status: 'pending',
  params: {
    description: '',
    inputForm: [
      {
        type: FlowNodeInputTypeEnum.input,
        key: fieldKey,
        label: fieldKey,
        required
      }
    ]
  }
});

describe('PendingInterruptDock', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = dom.window.document.getElementById('root') as HTMLDivElement;
    root = createRoot(container);
    testState.controls.clear();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.unstubAllGlobals();
  });

  it('preserves form drafts across Tab switches and collapse/expand, and batch-submits all valid forms', async () => {
    const formA = createFormCard('int-a', '分支 A 表单', 'fieldA', true);
    const formB = createFormCard('int-b', '分支 B 表单', 'fieldB', true);
    const onSubmitCards = vi.fn();
    const onSelectInterruptId = vi.fn();
    const onToggleCollapse = vi.fn();
    const onCancelAll = vi.fn();

    const renderDock = async (overrides: { activeInterruptId?: string; isCollapsed?: boolean }) => {
      await act(async () => {
        root.render(
          React.createElement(PendingInterruptDock, {
            cards: [formA, formB],
            activeInterruptId: overrides.activeInterruptId ?? 'int-a',
            onSelectInterruptId,
            isCollapsed: overrides.isCollapsed ?? false,
            onToggleCollapse,
            dockMode: 'bottom',
            submittingIds: new Set<string>(),
            isCancelling: false,
            onSubmitCards,
            onSubmitAgentAsk: vi.fn(),
            onCancelAll
          })
        );
      });
    };

    await renderDock({ activeInterruptId: 'int-a' });

    // 在分支 A 填值
    await act(async () => {
      testState.controls.get('fieldA')?.onChange?.('alpha');
    });
    expect(testState.controls.get('fieldA')?.value).toBe('alpha');

    // 模拟并行流式输出每 50ms 重新 safeParse 构造全新 card/inputForm 引用，表单内已输入草稿绝不被清空
    await act(async () => {
      root.render(
        React.createElement(PendingInterruptDock, {
          cards: [structuredClone(formA), structuredClone(formB)],
          activeInterruptId: 'int-a',
          onSelectInterruptId,
          isCollapsed: false,
          onToggleCollapse,
          dockMode: 'bottom',
          submittingIds: new Set<string>(),
          isCancelling: false,
          onSubmitCards,
          onSubmitAgentAsk: vi.fn(),
          onCancelAll
        })
      );
    });
    expect(testState.controls.get('fieldA')?.value).toBe('alpha');

    // 切换到分支 B 再切回分支 A，已填草稿不丢失
    await renderDock({ activeInterruptId: 'int-b' });
    await renderDock({ activeInterruptId: 'int-a' });
    expect(testState.controls.get('fieldA')?.value).toBe('alpha');

    // 收起再展开，已填草稿仍保留
    await renderDock({ activeInterruptId: 'int-a', isCollapsed: true });
    await renderDock({ activeInterruptId: 'int-a', isCollapsed: false });
    expect(testState.controls.get('fieldA')?.value).toBe('alpha');

    // 分支 B 尚未填必填项时点击“全部提交 (2)”，应拦截提交并自动聚焦到分支 B
    const findButtonByText = (text: string) =>
      Array.from(container.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes(text)
      );

    await act(async () => {
      findButtonByText('chat:interactive.dock.submit_all:2')?.click();
    });
    expect(onSubmitCards).not.toHaveBeenCalled();
    expect(onSelectInterruptId).toHaveBeenCalledWith('int-b');

    // 补填分支 B 后再点“全部提交 (2)”，一次性携带两张表单答卷提交
    await act(async () => {
      testState.controls.get('fieldB')?.onChange?.('beta');
    });
    await act(async () => {
      findButtonByText('chat:interactive.dock.submit_all:2')?.click();
    });
    expect(onSubmitCards).toHaveBeenCalledExactlyOnceWith([
      { interruptId: 'int-a', payload: { fieldA: 'alpha' } },
      { interruptId: 'int-b', payload: { fieldB: 'beta' } }
    ]);

    // 点击放弃交互必须先经过 useConfirm 二次确认，未确认前不立即调用 onCancelAll
    testState.pendingConfirmCallback = undefined;
    await act(async () => {
      findButtonByText('chat:interactive.dock.cancel')?.click();
    });
    expect(onCancelAll).not.toHaveBeenCalled();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="confirm-cancel-modal-ok"]')
        ?.click();
    });
    expect(onCancelAll).toHaveBeenCalledTimes(1);
  });

  it('submits userSelect options and paymentPause continue action with structured interruptAnswers', async () => {
    const selectCard: Extract<ClientInteractiveCard, { type: 'userSelect' }> = {
      type: 'userSelect',
      interruptId: 'int-select',
      nodeName: '人工确认',
      status: 'pending',
      params: {
        description: 'Pick one',
        userSelectOptions: [{ key: 'k1', value: 'Approve' }]
      }
    };
    const onSubmitCards = vi.fn();

    await act(async () => {
      root.render(
        React.createElement(PendingInterruptDock, {
          cards: [selectCard],
          activeInterruptId: 'int-select',
          onSelectInterruptId: vi.fn(),
          isCollapsed: false,
          onToggleCollapse: vi.fn(),
          dockMode: 'bottom',
          submittingIds: new Set<string>(),
          isCancelling: false,
          onSubmitCards,
          onSubmitAgentAsk: vi.fn()
        })
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-option="Approve"]')?.click();
    });
    expect(onSubmitCards).toHaveBeenCalledExactlyOnceWith([
      { interruptId: 'int-select', payload: 'Approve' }
    ]);

    onSubmitCards.mockClear();
    const payCard: Extract<ClientInteractiveCard, { type: 'paymentPause' }> = {
      type: 'paymentPause',
      interruptId: 'int-pay',
      status: 'pending',
      params: { description: 'chat:balance_not_enough_pause' }
    };
    await act(async () => {
      root.render(
        React.createElement(PendingInterruptDock, {
          cards: [payCard],
          activeInterruptId: 'int-pay',
          onSelectInterruptId: vi.fn(),
          isCollapsed: false,
          onToggleCollapse: vi.fn(),
          dockMode: 'side',
          submittingIds: new Set<string>(),
          isCancelling: false,
          onSubmitCards,
          onSubmitAgentAsk: vi.fn()
        })
      );
    });

    await act(async () => {
      const continueBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('chat:continue_run')
      );
      continueBtn?.click();
    });
    expect(onSubmitCards).toHaveBeenCalledExactlyOnceWith([{ interruptId: 'int-pay' }]);
  });

  it('renders standalone AgentAskComposer without duplicate dock chrome when single agentAsk is open at bottom', async () => {
    const askCard: Extract<ClientInteractiveCard, { type: 'agentAsk' }> = {
      type: 'agentAsk',
      interruptId: 'int-ask',
      status: 'pending',
      params: {
        toolCallId: 'tc-1',
        arguments: JSON.stringify({
          reason: 'Need target environment',
          blockerType: 'user_choice',
          questions: [
            {
              question: 'Which environment?',
              options: [
                { value: 'prod', summary: 'Prod' },
                { value: 'staging', summary: 'Staging' }
              ]
            }
          ]
        })
      }
    };

    const onCancelAsk = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(PendingInterruptDock, {
          cards: [askCard],
          activeInterruptId: 'int-ask',
          onSelectInterruptId: vi.fn(),
          isCollapsed: false,
          onToggleCollapse: vi.fn(),
          dockMode: 'bottom',
          submittingIds: new Set<string>(),
          isCancelling: false,
          onSubmitCards: vi.fn(),
          onSubmitAgentAsk: vi.fn(),
          onCancelAll: onCancelAsk
        })
      );
    });

    expect(container.querySelector('[data-agent-ask="Which environment?"]')).not.toBeNull();
    expect(container.textContent).not.toContain('chat:interactive.dock.pending_count');
    // 单张追问卡片同样提供二次确认放弃入口，确保版本漂移时可退出恢复普通输入
    testState.pendingConfirmCallback = undefined;
    await act(async () => {
      const cancelBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('chat:interactive.dock.cancel')
      );
      cancelBtn?.click();
    });
    expect(onCancelAsk).not.toHaveBeenCalled();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="confirm-cancel-modal-ok"]')
        ?.click();
    });
    expect(onCancelAsk).toHaveBeenCalledTimes(1);
  });
});
