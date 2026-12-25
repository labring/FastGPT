import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatItemObjItemType } from '@fastgpt/global/core/chat/type';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  getActivePendingInteractiveState,
  type DockInteractiveCard
} from '@/components/core/chat/ChatContainer/ChatBox/utils/interactiveCard';
import {
  createInterruptSessionState,
  executeInterruptSubmit
} from '@/components/core/chat/ChatContainer/ChatBox/utils/stop';
import PendingInterruptDock from '@/components/core/chat/ChatContainer/ChatBox/Input/PendingInterruptDock';

type FormControlCapture = {
  value: unknown;
  onChange?: (val: unknown) => void;
};

const testState = vi.hoisted(() => ({
  controls: new Map<string, FormControlCapture>()
}));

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
  const { createElement, forwardRef } = await import('react');
  const Box = forwardRef<
    HTMLElement,
    {
      as?: 'form' | 'div' | 'span';
      id?: string;
      noValidate?: boolean;
      onSubmit?: React.FormEventHandler;
      children?: React.ReactNode;
      display?: string;
      maxH?: string;
      overflowY?: string;
    }
  >(({ as, id, noValidate, onSubmit, children, display, maxH, overflowY }, ref) => {
    const tag = as === 'form' ? 'form' : as === 'span' ? 'span' : 'div';
    return createElement(
      tag,
      {
        ref,
        id,
        noValidate,
        onSubmit,
        'data-display': display,
        'data-max-h': maxH,
        'data-overflow-y': overflowY
      },
      children
    );
  });

  return {
    Box,
    Flex: Box,
    useColorMode: () => ({ colorMode: 'light' }),
    Button: ({
      children,
      onClick,
      isDisabled,
      isLoading,
      type = 'button',
      form,
      'aria-label': ariaLabel
    }: {
      children?: React.ReactNode;
      onClick?: () => void;
      isDisabled?: boolean;
      isLoading?: boolean;
      type?: 'button' | 'submit' | 'reset';
      form?: string;
      'aria-label'?: string;
    }) =>
      createElement(
        'button',
        {
          type,
          form,
          onClick,
          disabled: Boolean(isDisabled || isLoading),
          'aria-label': ariaLabel
        },
        children
      ),
    FormControl: ({ children, isInvalid }: { children?: React.ReactNode; isInvalid?: boolean }) =>
      createElement('div', { 'data-invalid': String(Boolean(isInvalid)) }, children),
    FormErrorMessage: ({ children }: { children?: React.ReactNode }) =>
      createElement('span', { role: 'alert' }, children)
  };
});

vi.mock('@/components/Markdown', () => ({
  default: ({ source }: { source: string }) =>
    React.createElement('div', { 'data-markdown': 'true' }, source)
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
  required = true,
  description = ''
): Extract<DockInteractiveCard, { type: 'userInput' }> => ({
  type: 'userInput',
  interruptId,
  nodeName,
  status: 'pending',
  params: {
    description,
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
          submittingIds: new Set<string>(),
          isCancelling: false,
          onSubmitCard: vi.fn(),
          onSubmitAgentAsk: vi.fn(),
          ...props
        })
      );
    });
  };

  it('pages across multi-card forms, renders header description once, validates/submits via external formId footer, and terminates directly without confirm or re-entry', async () => {
    const formA = createFormCard('int-a', '分支 A 表单', 'fieldA', true, '请填写分支 A 说明');
    const formB = createFormCard('int-b', '分支 B 表单', 'fieldB', true, '');
    const onSubmitCard = vi.fn();
    const onSelectInterruptId = vi.fn();
    let resolveCancel: (() => void) | undefined;
    const onCancelAll = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        })
    );
    const baseProps = {
      cards: [formA, formB],
      onSelectInterruptId,
      onSubmitCard,
      onCancelAll
    };

    await renderDock({ ...baseProps, activeInterruptId: 'int-a' });

    // 多卡展示 < 1 / 2 > 分页器；DOM 不存在 v 收起按钮与裸 × 图标按钮
    const prevBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat:Previous"]'
    );
    const nextBtn = container.querySelector<HTMLButtonElement>('button[aria-label="chat:Next"]');
    expect(prevBtn?.disabled).toBe(true);
    expect(nextBtn?.disabled).toBe(false);
    expect(container.textContent).toContain('分支 A 表单');
    expect(container.textContent).toContain('1/2');
    expect(container.querySelector('[data-icon="core/chat/chevronDown"]')).toBeNull();
    expect(container.querySelector('[data-icon="common/closeLight"]')).toBeNull();

    // 整块 Dock 外框限高 min(420px, 45vh)；说明位于唯一滚动 Body 顶部（与表单同容器且 DOM 仅出现 1 次）
    expect(container.querySelector('[data-max-h="min(420px, 45vh)"]')).not.toBeNull();
    const scrollBodies = container.querySelectorAll('[data-overflow-y="auto"]');
    expect(scrollBodies).toHaveLength(1);
    const descMatches = container.querySelectorAll('[data-markdown="true"]');
    expect(descMatches).toHaveLength(1);
    expect(descMatches[0]?.textContent).toBe('请填写分支 A 说明');
    expect(scrollBodies[0]?.contains(descMatches[0] ?? null)).toBe(true);
    expect(scrollBodies[0]?.querySelector('form')).not.toBeNull();

    // 外置固定 Footer 提交按钮通过 form={formId} 触发必填校验拦截
    const footerSubmitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(footerSubmitBtn?.getAttribute('form')).toBeTruthy();
    await act(async () => {
      footerSubmitBtn?.click();
    });
    expect(onSubmitCard).not.toHaveBeenCalled();
    expect(container.querySelector('[data-invalid="true"]')).not.toBeNull();

    // 在分支 A 填值，克隆引用刷新后草稿保留
    await act(async () => {
      testState.controls.get('fieldA')?.onChange?.('alpha');
    });
    await renderDock({
      ...baseProps,
      cards: [structuredClone(formA), structuredClone(formB)],
      activeInterruptId: 'int-a'
    });
    expect(testState.controls.get('fieldA')?.value).toBe('alpha');

    // 切到 description 为空的分支 B 时不渲染多余 Markdown 占位，再切回分支 A 草稿仍在
    await act(async () => {
      nextBtn?.click();
    });
    expect(onSelectInterruptId).toHaveBeenCalledWith('int-b');
    await renderDock({ ...baseProps, activeInterruptId: 'int-b' });
    expect(container.querySelectorAll('[data-markdown="true"]')).toHaveLength(0);

    await renderDock({ ...baseProps, activeInterruptId: 'int-a' });
    expect(testState.controls.get('fieldA')?.value).toBe('alpha');

    // 外置 Footer 提交有效表单
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    });
    expect(onSubmitCard).toHaveBeenCalledExactlyOnceWith({
      interruptId: 'int-a',
      payload: { fieldA: 'alpha' }
    });

    // 点击「终止对话」直接调用 onCancelAll（无二次确认弹窗），父级 isCancelling=true 期间按钮禁用且不重入
    const terminateBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('chat:interactive.dock.terminate')
    );
    expect(terminateBtn).toBeTruthy();
    expect(terminateBtn?.querySelector('[data-icon="core/chat/sidebar/logout"]')).not.toBeNull();
    await act(async () => {
      terminateBtn?.click();
    });
    expect(onCancelAll).toHaveBeenCalledTimes(1);

    await renderDock({ ...baseProps, activeInterruptId: 'int-a', isCancelling: true });
    const cancellingBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('chat:interactive.dock.terminate')
    );
    expect(cancellingBtn?.disabled).toBe(true);
    await act(async () => {
      cancellingBtn?.click();
    });
    expect(onCancelAll).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCancel?.();
    });
  });

  it('hides pager for single userSelect card, renders header description once, and submits selected option immediately', async () => {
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

    await renderDock({ cards: [selectCard], onSubmitCard, onCancelAll: vi.fn() });

    expect(container.querySelector('button[aria-label="chat:Previous"]')).toBeNull();
    expect(container.querySelector('button[aria-label="chat:Next"]')).toBeNull();
    expect(container.textContent).toContain('人工确认');
    expect(container.querySelectorAll('[data-markdown="true"]')).toHaveLength(1);
    expect(container.querySelector('button[type="submit"]')).toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-option="Approve"]')?.click();
    });
    expect(onSubmitCard).toHaveBeenCalledExactlyOnceWith({
      interruptId: 'int-select',
      payload: 'Approve'
    });
  });

  it('renders standalone Priority 2 Composers without outer dock chrome or nested pagers even with multiple query cards', async () => {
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
    const askCard2: Extract<DockInteractiveCard, { type: 'agentAsk' }> = {
      ...askCard,
      interruptId: 'int-ask-2'
    };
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

    for (const cards of [[askCard], [askCard, askCard2], [askCard, previewCard]]) {
      await renderDock({ cards, onCancelAll: vi.fn() });
      expect(container.querySelector('[data-agent-ask="Which environment?"]')).not.toBeNull();
      expect(container.querySelector('button[aria-label="chat:Previous"]')).toBeNull();
      expect(container.textContent).not.toContain('chat:interactive.dock.terminate');
    }

    await renderDock({ cards: [previewCard], onCancelAll: vi.fn() });
    expect(container.querySelector('[data-builder-preview="1"]')).not.toBeNull();
    expect(container.textContent).not.toContain('chat:interactive.dock.terminate');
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

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    });

    expect(onSubmitCard).toHaveBeenCalledExactlyOnceWith({
      interruptId: 'int-file-form',
      payload: {
        attachments: [],
        note: '默认备注'
      }
    });
  });

  it('keeps userInput draft mounted across paymentPause takeover and resume, and unmounts cleanly on terminal status or chat switch', async () => {
    const formCardA = createFormCard('int-form-a', '填报节点A', 'fieldA', true);
    const formCardB = createFormCard('int-form-keep', '填报节点B', 'fieldKeep', true);
    const resignedFormCardA = createFormCard('int-form-a-resigned', '填报节点A', 'fieldA', true);
    const payCard: Extract<ClientInteractiveCard, { type: 'paymentPause' }> = {
      type: 'paymentPause',
      interruptId: 'int-pay-keep',
      status: 'pending',
      params: { description: 'chat:balance_not_enough_pause' }
    };
    const onSubmitCard = vi.fn();

    const renderWithRecords = async (
      records: readonly (ChatItemObjItemType & { dataId?: string })[],
      activeIdOverride?: string
    ) => {
      const state = getActivePendingInteractiveState(records);
      const canMount = state.mountedDockCards.length > 0;
      const isHidden = canMount && state.hasPendingPaymentPause;
      const activeInterruptId =
        activeIdOverride &&
        state.mountedDockCards.some((card) => card.interruptId === activeIdOverride)
          ? activeIdOverride
          : (state.mountedDockCards[0]?.interruptId ?? '');

      await act(async () => {
        root.render(
          React.createElement(
            'div',
            null,
            React.createElement('div', {
              'data-testid': 'chat-input-slot',
              'data-display': canMount && !isHidden ? 'none' : 'visible'
            }),
            canMount
              ? React.createElement(
                  'div',
                  {
                    'data-testid': 'dock-wrapper',
                    'data-display': isHidden ? 'none' : 'visible'
                  },
                  React.createElement(PendingInterruptDock, {
                    cards: state.mountedDockCards,
                    activeInterruptId,
                    onSelectInterruptId: vi.fn(),
                    submittingIds: new Set<string>(),
                    isCancelling: false,
                    isSuspended: state.hasPendingPaymentPause,
                    onSubmitCard,
                    onSubmitAgentAsk: vi.fn(),
                    onCancelAll: vi.fn()
                  })
                )
              : null
          )
        );
      });
      return state;
    };

    const makeAi = (
      cards: ClientInteractiveCard[],
      dataId = 'ai-1'
    ): ChatItemObjItemType & { dataId: string } => ({
      obj: ChatRoleEnum.AI,
      dataId,
      value: cards.map((interactive) => ({ interactive }))
    });

    // 1. 双卡早推 A、B，在 B 填入草稿 'keep-B' 后切回 A
    await renderWithRecords([makeAi([formCardA, formCardB])], formCardB.interruptId);
    await act(async () => {
      testState.controls.get('fieldKeep')?.onChange?.('keep-B');
    });
    expect(
      (container.querySelector('input[data-field="fieldKeep"]') as HTMLInputElement)?.value
    ).toBe('keep-B');
    await renderWithRecords([makeAi([formCardA, formCardB])], formCardA.interruptId);

    // 2. 热提交 A 命中欠费并触发自动回读：历史返回 [payCard, 原 ID formCardB]（无 A 虚假已回复），Dock 隐藏且保活 B 草稿
    const freshFormBClone = createFormCard('int-form-keep', '填报节点B', 'fieldKeep', true);
    const payState = await renderWithRecords([makeAi([payCard, freshFormBClone])]);
    expect(payState.hasPendingPaymentPause).toBe(true);
    expect(payState.operableDockCards).toEqual([]);
    expect(payState.mountedDockCards.map((c) => c.interruptId)).toEqual([formCardB.interruptId]);
    expect(
      container.querySelector('[data-testid="dock-wrapper"]')?.getAttribute('data-display')
    ).toBe('none');
    const suspendedInput = container.querySelector(
      'input[data-field="fieldKeep"]'
    ) as HTMLInputElement | null;
    expect(suspendedInput?.disabled).toBe(true);
    expect(suspendedInput?.value).toBe('keep-B');
    expect(container.querySelector('button[type="submit"]')).toBeNull();

    // 3. 继续运行后恢复 [重签 A', 原 ID B]：B 未卸载且保留 'keep-B'，可直接提交
    const resumedState = await renderWithRecords(
      [
        makeAi([
          resignedFormCardA,
          createFormCard('int-form-keep', '填报节点B', 'fieldKeep', true),
          { ...payCard, status: 'submitted' }
        ])
      ],
      formCardB.interruptId
    );
    expect(resumedState.hasPendingPaymentPause).toBe(false);
    expect(
      (container.querySelector('input[data-field="fieldKeep"]') as HTMLInputElement)?.value
    ).toBe('keep-B');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    });
    expect(onSubmitCard).toHaveBeenCalledExactlyOnceWith({
      interruptId: 'int-form-keep',
      payload: { fieldKeep: 'keep-B' }
    });

    // 4. 卡片终态或切换会话后正常卸载
    await renderWithRecords([makeAi([{ ...freshFormBClone, status: 'submitted' }])]);
    expect(container.querySelector('[data-testid="dock-wrapper"]')).toBeNull();
    await renderWithRecords([makeAi([freshFormBClone], 'ai-2')]);
    await renderWithRecords([makeAi([{ ...freshFormBClone, status: 'expired' }], 'ai-2')]);
    expect(container.querySelector('[data-testid="dock-wrapper"]')).toBeNull();
    await renderWithRecords([makeAi([freshFormBClone], 'ai-3')]);
    await renderWithRecords([]);
    expect(container.querySelector('[data-testid="dock-wrapper"]')).toBeNull();
  });

  it('resets Dock scroll container scrollTop to 0 when switching activeInterruptId and delegates duplicate-click locking to shared submit entry and disabled props', async () => {
    const selectA: Extract<DockInteractiveCard, { type: 'userSelect' }> = {
      type: 'userSelect',
      interruptId: 'int-sel-a',
      nodeName: '选择节点A',
      status: 'pending',
      params: {
        description: 'Pick A',
        userSelectOptions: [{ key: 'opt-1', value: 'Yes' }]
      }
    };
    const selectB: Extract<DockInteractiveCard, { type: 'userSelect' }> = {
      type: 'userSelect',
      interruptId: 'int-sel-b',
      nodeName: '选择节点B',
      status: 'pending',
      params: {
        description: 'Pick B',
        userSelectOptions: [{ key: 'opt-2', value: 'No' }]
      }
    };
    const session = createInterruptSessionState<string>();
    const submitDeferred = Promise.withResolvers<{
      streamMode: 'existing' | 'attach';
      acceptedInterruptIds: string[];
    }>();
    const submitApi = vi.fn(() => submitDeferred.promise);
    const onSubmitCard = vi.fn((answer: { interruptId: string; payload?: unknown }) =>
      executeInterruptSubmit({
        session,
        isSessionActive: () => true,
        answerId: answer.interruptId,
        submit: submitApi,
        isStreamActive: () => false,
        isRoundPending: () => false,
        isChatTest: false,
        draftPromptInput: String(answer.payload ?? ''),
        onAccepted: vi.fn(),
        onRefreshRecords: vi.fn(async () => undefined),
        onAttachStream: vi.fn(() => true),
        onSendPrompt: vi.fn(),
        onError: vi.fn()
      })
    );
    const renderDockWithProps = async (
      activeInterruptId: string,
      submittingIds: ReadonlySet<string> = new Set<string>()
    ) => {
      await act(async () => {
        root.render(
          React.createElement(PendingInterruptDock, {
            cards: [selectA, selectB],
            activeInterruptId,
            onSelectInterruptId: vi.fn(),
            submittingIds,
            isCancelling: false,
            onSubmitCard,
            onSubmitAgentAsk: vi.fn(),
            onCancelAll: vi.fn()
          })
        );
      });
    };

    await renderDockWithProps('int-sel-a');
    const scrollBox = container.querySelector<HTMLDivElement>('[data-overflow-y="auto"]');
    expect(scrollBox).not.toBeNull();
    scrollBox!.scrollTop = 180;
    expect(scrollBox!.scrollTop).toBe(180);

    // 切换卡签后滚动条自动归零
    await renderDockWithProps('int-sel-b');
    expect(scrollBox!.scrollTop).toBe(0);

    // 同一渲染帧内双击选项按钮，由公共提交入口单一锁同步拦截，仅发 1 次底层请求
    const optBtn = container.querySelector<HTMLButtonElement>('button[data-option="No"]');
    expect(optBtn).not.toBeNull();
    await act(async () => {
      optBtn!.click();
      optBtn!.click();
    });
    expect(submitApi).toHaveBeenCalledTimes(1);

    // Dock 本身仅消费 submittingIds 禁用态 props
    await renderDockWithProps('int-sel-b', new Set(['int-sel-b']));
    expect(container.querySelector<HTMLButtonElement>('button[data-option="No"]')?.disabled).toBe(
      true
    );
    submitDeferred.resolve({ streamMode: 'attach', acceptedInterruptIds: ['int-sel-b'] });
  });
});
