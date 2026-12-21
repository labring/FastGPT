import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { DockInteractiveCard } from '@/components/core/chat/ChatContainer/ChatBox/utils/interactiveCard';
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
    t: (key: string) => key
  })
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string) => key
  })
}));

vi.mock('@chakra-ui/react', async () => {
  const { createElement } = await import('react');
  const Div = ({ children, display }: { children?: React.ReactNode; display?: string }) =>
    createElement('div', { 'data-display': display }, children);

  return {
    Box: Div,
    Flex: Div,
    useColorMode: () => ({ colorMode: 'light' }),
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
): Extract<DockInteractiveCard, { type: 'userInput' }> => ({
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

  const renderDock = async (
    props: Partial<React.ComponentProps<typeof PendingInterruptDock>> & {
      cards: readonly DockInteractiveCard[];
    }
  ) => {
    await act(async () => {
      root.render(
        React.createElement(PendingInterruptDock, {
          activeInterruptId: props.cards[0]?.interruptId ?? '',
          onSelectInterruptId: vi.fn(),
          onCollapse: vi.fn(),
          submittingIds: new Set<string>(),
          isCancelling: false,
          onSubmitCard: vi.fn(),
          onSubmitAgentAsk: vi.fn(),
          ...props
        })
      );
    });
  };

  it('pages across multi-card forms while preserving drafts, submits single card, and requires confirm on cancel', async () => {
    const formA = createFormCard('int-a', '分支 A 表单', 'fieldA', true);
    const formB = createFormCard('int-b', '分支 B 表单', 'fieldB', true);
    const onSubmitCard = vi.fn();
    const onSelectInterruptId = vi.fn();
    const onCollapse = vi.fn();
    const onCancelAll = vi.fn();
    const baseProps = {
      cards: [formA, formB],
      onSelectInterruptId,
      onCollapse,
      onSubmitCard,
      onCancelAll
    };

    await renderDock({ ...baseProps, activeInterruptId: 'int-a' });

    // 多卡仅展示 < 1 / 2 > 翻页器，不展示节点 Tab 栏或批量提交按钮
    const prevBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat:Previous"]'
    );
    const nextBtn = container.querySelector<HTMLButtonElement>('button[aria-label="chat:Next"]');
    expect(prevBtn?.disabled).toBe(true);
    expect(nextBtn?.disabled).toBe(false);
    expect(container.textContent).toContain('分支 A 表单');
    expect(container.textContent).toContain('1/2');

    // 在分支 A 填值
    await act(async () => {
      testState.controls.get('fieldA')?.onChange?.('alpha');
    });
    expect(testState.controls.get('fieldA')?.value).toBe('alpha');

    // 模拟并行流式输出重新 safeParse 构造全新 card/inputForm 引用，已输入草稿不被清空
    await renderDock({
      ...baseProps,
      cards: [structuredClone(formA), structuredClone(formB)],
      activeInterruptId: 'int-a'
    });
    expect(testState.controls.get('fieldA')?.value).toBe('alpha');

    // 点击下一页翻页到分支 B，再翻回分支 A，草稿保留
    await act(async () => {
      nextBtn?.click();
    });
    expect(onSelectInterruptId).toHaveBeenCalledWith('int-b');

    await renderDock({ ...baseProps, activeInterruptId: 'int-b' });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="chat:Previous"]')?.click();
    });
    expect(onSelectInterruptId).toHaveBeenLastCalledWith('int-a');

    await renderDock({ ...baseProps, activeInterruptId: 'int-a' });
    expect(testState.controls.get('fieldA')?.value).toBe('alpha');

    // 点击收起图标直接通知父级隐藏 Dock（不再存在折叠态单行提醒条），表单草稿仍保持挂载
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="chat:interactive.dock.collapse"]')
        ?.click();
    });
    expect(onCollapse).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-icon="core/chat/chevronUp"]')).toBeNull();
    expect(testState.controls.get('fieldA')?.value).toBe('alpha');

    // 单卡提交当前激活表单（分支 A）
    const activeSubmitBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Submit' && btn.closest('[data-display="block"]') !== null
    );
    await act(async () => {
      activeSubmitBtn?.click();
    });
    expect(onSubmitCard).toHaveBeenCalledExactlyOnceWith({
      interruptId: 'int-a',
      payload: { fieldA: 'alpha' }
    });

    // 点击右上角 × 必须先经过 useConfirm 二次确认，未确认前不立即调用 onCancelAll
    testState.pendingConfirmCallback = undefined;
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="chat:interactive.dock.cancel"]')
        ?.click();
    });
    expect(onCancelAll).not.toHaveBeenCalled();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="confirm-cancel-modal-ok"]')
        ?.click();
    });
    expect(onCancelAll).toHaveBeenCalledTimes(1);
  });

  it('hides pager for single userSelect card and submits selected option immediately', async () => {
    const selectCard: Extract<DockInteractiveCard, { type: 'userSelect' }> = {
      type: 'userSelect',
      interruptId: 'int-select',
      nodeName: '人工确认',
      status: 'pending',
      params: {
        description: 'Pick one',
        userSelectOptions: [{ key: 'k1', value: 'Approve' }]
      }
    };
    const onSubmitCard = vi.fn();

    await renderDock({ cards: [selectCard], onSubmitCard });

    // 单卡不渲染翻页器
    expect(container.querySelector('button[aria-label="chat:Previous"]')).toBeNull();
    expect(container.querySelector('button[aria-label="chat:Next"]')).toBeNull();
    expect(container.textContent).toContain('人工确认');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-option="Approve"]')?.click();
    });
    expect(onSubmitCard).toHaveBeenCalledExactlyOnceWith({
      interruptId: 'int-select',
      payload: 'Approve'
    });
  });

  it('renders standalone AgentAskComposer and WorkflowBuilderPreviewComposer with zero extra chrome or cancel button', async () => {
    const askCard: Extract<DockInteractiveCard, { type: 'agentAsk' }> = {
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

    await renderDock({ cards: [askCard], onCancelAll: vi.fn() });

    expect(container.querySelector('[data-agent-ask="Which environment?"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="chat:interactive.dock.cancel"]')).toBeNull();
    expect(
      container.querySelector('button[aria-label="chat:interactive.dock.collapse"]')
    ).toBeNull();

    const previewCard: Extract<DockInteractiveCard, { type: 'workflowBuilderPreview' }> = {
      type: 'workflowBuilderPreview',
      interruptId: 'int-preview',
      status: 'pending',
      params: {
        toolCallId: 'tc-preview',
        arguments: JSON.stringify({
          title: 'Build approval flow',
          mermaid: 'flowchart LR; A --> B',
          sections: [{ title: 'Plan', content: 'Steps' }]
        })
      }
    };

    await renderDock({ cards: [previewCard], onCancelAll: vi.fn() });

    expect(container.querySelector('[data-builder-preview="1"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="chat:interactive.dock.cancel"]')).toBeNull();

    // 多张纯追问组合（双 agentAsk、agentAsk + workflowBuilderPreview）不展示收起按钮，避免收起后无气泡胶囊重开
    const askCard2: Extract<DockInteractiveCard, { type: 'agentAsk' }> = {
      ...askCard,
      interruptId: 'int-ask-2'
    };
    await renderDock({ cards: [askCard, askCard2], onCancelAll: vi.fn() });
    expect(
      container.querySelector('button[aria-label="chat:interactive.dock.collapse"]')
    ).toBeNull();
    expect(container.textContent).toContain('1/2');

    await renderDock({ cards: [askCard, previewCard], onCancelAll: vi.fn() });
    expect(
      container.querySelector('button[aria-label="chat:interactive.dock.collapse"]')
    ).toBeNull();

    // 混合组含表单胶囊卡时展示收起按钮
    const formCard = createFormCard('int-mix-form', '表单节点', 'fieldMix', true);
    await renderDock({ cards: [formCard, askCard], onCancelAll: vi.fn() });
    expect(
      container.querySelector('button[aria-label="chat:interactive.dock.collapse"]')
    ).not.toBeNull();
  });

  it('normalizes optional fileSelect defaults from empty string to empty array on submit', async () => {
    const fileFormCard: Extract<DockInteractiveCard, { type: 'userInput' }> = {
      type: 'userInput',
      interruptId: 'int-file-form',
      nodeName: '附件上传',
      status: 'pending',
      params: {
        description: 'Optional file',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.fileSelect,
            key: 'attachments',
            label: '附件',
            required: false,
            value: '',
            defaultValue: ''
          },
          {
            type: FlowNodeInputTypeEnum.input,
            key: 'note',
            label: '备注',
            required: false,
            value: null,
            defaultValue: '默认备注'
          }
        ]
      }
    };
    const onSubmitCard = vi.fn();

    await renderDock({ cards: [fileFormCard], onSubmitCard });

    const submitBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Submit'
    );
    await act(async () => {
      submitBtn?.click();
    });

    expect(onSubmitCard).toHaveBeenCalledExactlyOnceWith({
      interruptId: 'int-file-form',
      payload: {
        attachments: [],
        note: '默认备注'
      }
    });
  });
});
