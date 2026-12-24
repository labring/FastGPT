import React, { act, useState } from 'react';
import { JSDOM } from 'jsdom';
import { createRoot, type Root } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { useForm } from 'react-hook-form';
import { useContext } from 'use-context-selector';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum,
  ChatStatusEnum
} from '@fastgpt/global/core/chat/constants';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type {
  ChatSiteItemType,
  ChatBoxInputFormType
} from '@/components/core/chat/ChatContainer/ChatBox/type';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { defaultChatData } from '@/global/core/chat/constants';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import { WorkflowRuntimeContext } from '@/components/core/chat/ChatContainer/context/workflowRuntimeContext';
import PluginRunContextProvider, {
  PluginRunContext
} from '@/components/core/chat/ChatContainer/PluginRunBox/context';
import { InputTypeEnum } from '@/components/core/app/formRender/constant';
import FileSelector from '@/components/core/app/FileSelector';
import RenderInput, {
  resolvePluginInitialValue
} from '@/components/core/chat/ChatContainer/PluginRunBox/components/RenderInput';

const toast = vi.hoisted(() => vi.fn());
const getPresignedChatFileGetUrlMock = vi.hoisted(() => vi.fn());

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@/web/common/file/api', () => ({
  getPresignedChatFileGetUrl: getPresignedChatFileGetUrlMock,
  getUploadChatFilePresignedUrl: vi.fn(),
  getUploadDraftChatFilePresignedUrl: vi.fn()
}));

vi.mock('@/web/common/file/hooks/useFileUploadLimits', () => ({
  useFileUploadLimits: () => ({ maxUploadFileCount: 10, maxUploadFileSize: 50 })
}));

vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast })
}));

vi.mock('@/web/common/file/hooks/useSelectFile', () => ({
  useSelectFile: () => ({ File: () => null, onOpen: vi.fn() })
}));

vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children)
}));

vi.mock('@fastgpt/web/components/common/MyDivider', () => ({
  default: () => null
}));

vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
}));

vi.mock('@fastgpt/web/components/common/Avatar', () => ({
  default: ({ src }: { src?: string }) =>
    React.createElement('img', { 'data-testid': 'file-preview', src: src ?? '' })
}));

vi.mock('@/components/core/app/FileSelector/useLinkIcons', () => ({
  useFileSelectorLinkIcons: () => new Map()
}));

vi.mock('@/components/Markdown', () => ({
  default: () => null
}));

vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: () => null
}));

vi.mock('@fastgpt/web/components/common/MyBox/FormLabel', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('label', null, children)
}));

vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({
  default: () => null
}));

vi.mock('@fastgpt/web/components/common/MyPopover/PopoverConfirm', () => ({
  default: ({
    Trigger,
    onConfirm
  }: {
    Trigger: React.ReactNode;
    onConfirm: () => Promise<any> | any;
  }) =>
    React.createElement(
      'div',
      null,
      Trigger,
      React.createElement(
        'button',
        { type: 'button', 'data-testid': 'confirm-clear', onClick: () => void onConfirm() },
        'confirm'
      )
    )
}));

vi.mock('@/components/core/app/formRender', () => ({
  default: ({
    inputType,
    value,
    onChange,
    isDisabled,
    fieldName
  }: {
    inputType?: InputTypeEnum;
    value?: any;
    onChange?: (val: any) => void;
    isDisabled?: boolean;
    fieldName?: string;
  }) => {
    if (inputType === InputTypeEnum.fileSelect) {
      return React.createElement(FileSelector, {
        value: Array.isArray(value) ? value : [],
        onChange,
        isDisabled,
        canSelectImg: true,
        canSelectFile: true
      });
    }

    if (inputType === InputTypeEnum.switch) {
      // 模拟真实 Chakra Switch：字符串 "false" 为 truthy 会导致误选中，因此直接按 Boolean(value) 渲染。
      return React.createElement('input', {
        type: 'checkbox',
        'data-testid': fieldName,
        'data-value-type': typeof value,
        disabled: isDisabled,
        checked: Boolean(value),
        onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange?.(e.target.checked)
      });
    }

    if (inputType === InputTypeEnum.multipleSelect) {
      // 模拟真实 MultipleSelect：仅接受数组值，非数组回退为空数组。
      const selected = Array.isArray(value) ? value : [];
      return React.createElement('div', {
        'data-testid': fieldName,
        'data-is-array': String(Array.isArray(value)),
        'data-values': selected.join(',')
      });
    }

    if (inputType === InputTypeEnum.timeRangeSelect) {
      // 模拟真实时间范围控件：按位置读取 [start, end]。
      const range = Array.isArray(value) ? value : [null, null];
      return React.createElement('div', {
        'data-testid': fieldName,
        'data-start': range[0] ?? '',
        'data-end': range[1] ?? ''
      });
    }

    if (inputType === InputTypeEnum.numberInput) {
      return React.createElement('input', {
        type: 'number',
        'data-testid': fieldName,
        'data-value-type': typeof value,
        disabled: isDisabled,
        value: value ?? '',
        onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
          onChange?.(e.target.value === '' ? undefined : Number(e.target.value))
      });
    }

    return React.createElement('input', {
      'data-testid': fieldName,
      disabled: isDisabled,
      value: value ?? '',
      onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange?.(e.target.value)
    });
  }
}));

// Provider 要求 children 出现在 props 中。
const renderProvider = <P extends object>(
  Provider: React.ComponentType<P & { children: React.ReactNode }>,
  props: P,
  ...children: React.ReactNode[]
) => {
  const providerProps = {
    ...props,
    children: React.createElement(React.Fragment, null, ...children)
  };
  return React.createElement(Provider, providerProps);
};

const createPromptInput = (defaultValue?: string): FlowNodeInputItemType => ({
  key: 'prompt',
  label: '绘图提示词',
  valueType: WorkflowIOValueTypeEnum.string,
  required: true,
  renderTypeList: [FlowNodeInputTypeEnum.textarea],
  defaultValue
});

const createHistoryRecord = (input: FlowNodeInputItemType, value: unknown): ChatSiteItemType => ({
  dataId: 'human-1',
  obj: ChatRoleEnum.Human,
  status: ChatStatusEnum.finish,
  value: [
    {
      text: {
        content: JSON.stringify([{ ...input, value }])
      }
    }
  ]
});

describe('PluginRunBox RenderInput clear input', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement);
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('clears an input with undefined defaultValue after Run -> switch back -> Restart', async () => {
    const promptInput = createPromptInput(undefined);
    const onSubmitSpy = vi.fn();

    const Harness = () => {
      const variablesForm = useForm<ChatBoxInputFormType>();
      const [chatRecords, setChatRecords] = useState<ChatSiteItemType[]>([]);
      const [mounted, setMounted] = useState(true);

      return renderProvider(
        ChatItemContext.Provider,
        {
          value: {
            chatBoxData: {
              appId: 'app-1',
              app: {
                name: 'Flux',
                avatar: '',
                type: 'plugin' as any,
                pluginInputs: [promptInput]
              }
            },
            variablesForm
          } as any
        },
        renderProvider(
          ChatRecordContext.Provider,
          {
            value: {
              chatRecords,
              setChatRecords
            } as any
          },
          renderProvider(
            WorkflowRuntimeContext.Provider,
            {
              value: {
                outLinkAuthData: undefined,
                fileUploading: false
              } as any
            },
            renderProvider(
              PluginRunContext.Provider,
              {
                value: {
                  isChatting: false,
                  instruction: '',
                  onStartChat: vi.fn(),
                  onNewChat: () => setChatRecords([]),
                  onSubmit: (formData: ChatBoxInputFormType) => {
                    onSubmitSpy(formData);
                    setChatRecords([createHistoryRecord(promptInput, formData.variables?.prompt)]);
                    setMounted(false);
                  }
                } as any
              },
              React.createElement(
                'button',
                {
                  type: 'button',
                  'data-testid': 'toggle-mount',
                  onClick: () => setMounted((v) => !v)
                },
                'toggle'
              ),
              mounted ? React.createElement(RenderInput) : null
            )
          )
        )
      );
    };

    // 1. 初始打开并输入 SS，点击运行（切到输出 Tab，RenderInput 卸载）
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    const inputEl = container.querySelector<HTMLInputElement>('[data-testid="variables.prompt"]');
    expect(inputEl).not.toBeNull();
    await act(async () => {
      inputEl!.value = 'SS';
      Simulate.change(inputEl!);
    });

    const runBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Run'
    )!;
    await act(async () => {
      Simulate.click(runBtn);
    });
    expect(onSubmitSpy).toHaveBeenCalledTimes(1);
    expect(onSubmitSpy).toHaveBeenLastCalledWith({ variables: { prompt: 'SS' } });

    // 2. 运行一轮后切回输入 Tab：RenderInput 重新挂载并回显历史 SS
    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-testid="toggle-mount"]')!;
    await act(async () => {
      Simulate.click(toggleBtn);
    });

    const mountedWithHistory = container.querySelector<HTMLInputElement>(
      '[data-testid="variables.prompt"]'
    )!;
    expect(mountedWithHistory.value).toBe('SS');
    expect(mountedWithHistory.disabled).toBe(true);

    // 3. 点击重新运行（Restart）：保留 SS 且转为可编辑
    const restartBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Restart'
    )!;
    await act(async () => {
      Simulate.click(restartBtn);
    });

    const afterRestart = container.querySelector<HTMLInputElement>(
      '[data-testid="variables.prompt"]'
    )!;
    expect(afterRestart.disabled).toBe(false);
    expect(afterRestart.value).toBe('SS');

    // 4. 点击清空输入确认：应清空回默认值 undefined，且必填校验阻止提交旧值 SS
    const confirmClearBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="confirm-clear"]'
    )!;
    await act(async () => {
      Simulate.click(confirmClearBtn);
    });

    const afterClear = container.querySelector<HTMLInputElement>(
      '[data-testid="variables.prompt"]'
    )!;
    expect(afterClear.value).toBe('');

    const runAfterClearBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Run'
    )!;
    await act(async () => {
      Simulate.click(runAfterClearBtn);
    });
    expect(onSubmitSpy).toHaveBeenCalledTimes(1);
  });

  it('restores explicit defaultValue on clear and clears stale value when switching histories', async () => {
    const promptInput = createPromptInput('preset');

    const Harness = () => {
      const variablesForm = useForm<ChatBoxInputFormType>();
      const [chatRecords, setChatRecords] = useState<ChatSiteItemType[]>([
        createHistoryRecord(promptInput, 'SS')
      ]);

      return renderProvider(
        ChatItemContext.Provider,
        {
          value: {
            chatBoxData: {
              appId: 'app-1',
              app: {
                name: 'Flux',
                avatar: '',
                type: 'plugin' as any,
                pluginInputs: [promptInput]
              }
            },
            variablesForm
          } as any
        },
        renderProvider(
          ChatRecordContext.Provider,
          {
            value: {
              chatRecords,
              setChatRecords
            } as any
          },
          renderProvider(
            WorkflowRuntimeContext.Provider,
            {
              value: {
                outLinkAuthData: undefined,
                fileUploading: false
              } as any
            },
            renderProvider(
              PluginRunContext.Provider,
              {
                value: {
                  isChatting: false,
                  instruction: '',
                  onStartChat: vi.fn(),
                  onNewChat: () => setChatRecords([]),
                  onSubmit: vi.fn()
                } as any
              },
              React.createElement(
                'button',
                {
                  type: 'button',
                  'data-testid': 'switch-empty-history',
                  onClick: () => setChatRecords([createHistoryRecord(promptInput, undefined)])
                },
                'switch'
              ),
              React.createElement(RenderInput)
            )
          )
        )
      );
    };

    await act(async () => {
      root.render(React.createElement(Harness));
    });
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="variables.prompt"]')?.value
    ).toBe('SS');

    // 切换到该字段为 undefined 的历史记录时，不应残留上一条记录的 SS
    await act(async () => {
      Simulate.click(container.querySelector('[data-testid="switch-empty-history"]')!);
    });
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="variables.prompt"]')?.value
    ).toBe('');

    // 点击清空输入应恢复为配置默认值 'preset'
    await act(async () => {
      Simulate.click(container.querySelector('[data-testid="confirm-clear"]')!);
    });
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="variables.prompt"]')?.value
    ).toBe('preset');
  });

  it('keeps the preview during streaming and only carries external files into a new chat', async () => {
    getPresignedChatFileGetUrlMock.mockReset();
    getPresignedChatFileGetUrlMock.mockImplementation(
      async ({ key }: { key: string }) => `https://signed.example/${key}`
    );

    const fileInput: FlowNodeInputItemType = {
      key: 'files',
      label: '附件',
      valueType: WorkflowIOValueTypeEnum.arrayString,
      required: false,
      renderTypeList: [FlowNodeInputTypeEnum.fileSelect]
    };
    const optionalPromptInput = createPromptInput(undefined);
    optionalPromptInput.required = false;

    const link = {
      url: 'https://example.com/shared.pdf',
      type: ChatFileTypeEnum.document,
      name: 'shared.pdf'
    };
    const attachmentValue = [
      {
        key: 'chat/img-1.png',
        name: 'img-1.png',
        type: ChatFileTypeEnum.image
      },
      link
    ];
    const onSubmitSpy = vi.fn();

    const Harness = () => {
      const variablesForm = useForm<ChatBoxInputFormType>();
      const [chatRecords, setChatRecords] = useState<ChatSiteItemType[]>([
        {
          dataId: 'human-1',
          obj: ChatRoleEnum.Human,
          status: ChatStatusEnum.finish,
          value: [
            {
              text: {
                content: JSON.stringify([
                  { ...fileInput, value: attachmentValue },
                  { ...optionalPromptInput, value: undefined }
                ])
              }
            }
          ]
        },
        {
          dataId: 'ai-1',
          obj: ChatRoleEnum.AI,
          status: ChatStatusEnum.finish,
          value: [{ text: { content: '' } }]
        }
      ]);

      return renderProvider(
        ChatItemContext.Provider,
        {
          value: {
            chatBoxData: {
              appId: 'app-1',
              app: {
                name: 'Flux',
                avatar: '',
                type: 'plugin' as any,
                pluginInputs: [fileInput, optionalPromptInput]
              }
            },
            variablesForm
          } as any
        },
        renderProvider(
          ChatRecordContext.Provider,
          {
            value: {
              chatRecords,
              setChatRecords
            } as any
          },
          renderProvider(
            WorkflowRuntimeContext.Provider,
            {
              value: {
                sourceTarget: { sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1' },
                chatId: chatRecords.length ? 'chat-1' : 'chat-2',
                outLinkAuthData: undefined,
                fileUploadMode: 'runtime',
                fileUploading: false,
                setFileUploadingCount: vi.fn()
              } as any
            },
            renderProvider(
              PluginRunContext.Provider,
              {
                value: {
                  isChatting: false,
                  instruction: '',
                  onStartChat: vi.fn(),
                  onNewChat: () => setChatRecords([]),
                  onSubmit: onSubmitSpy
                } as any
              },
              React.createElement(
                'button',
                {
                  type: 'button',
                  'data-testid': 'stream-chunk',
                  onClick: () =>
                    setChatRecords((prev) =>
                      prev.map((item, idx) =>
                        idx === prev.length - 1
                          ? {
                              ...item,
                              value: [
                                {
                                  text: {
                                    content:
                                      ((item.value?.[0] as any)?.text?.content ?? '') + 'chunk-'
                                  }
                                }
                              ]
                            }
                          : item
                      )
                    )
                },
                'stream'
              ),
              React.createElement(RenderInput)
            )
          )
        )
      );
    };

    await act(async () => {
      root.render(React.createElement(Harness));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(getPresignedChatFileGetUrlMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLImageElement>('[data-testid="file-preview"]')?.src).toBe(
      'https://signed.example/chat/img-1.png'
    );

    // 模拟桌面端持续挂载输入面板时，AI 输出发生 3 次流式更新
    const streamBtn = container.querySelector<HTMLButtonElement>('[data-testid="stream-chunk"]')!;
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        Simulate.click(streamBtn);
      });
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(getPresignedChatFileGetUrlMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLImageElement>('[data-testid="file-preview"]')?.src).toBe(
      'https://signed.example/chat/img-1.png'
    );

    // 新会话不应复用私有附件或再次为旧 key 请求签名，外链继续可用。
    const restartBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Restart'
    )!;
    await act(async () => {
      Simulate.click(restartBtn);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(getPresignedChatFileGetUrlMock).toHaveBeenCalledTimes(1);

    expect(container.textContent).not.toContain('img-1.png');
    expect(container.textContent).toContain('shared.pdf');
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'chat:restart_reupload_files' })
    );
    const runBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Run'
    )!;
    await act(async () => {
      Simulate.click(runBtn);
    });
    expect(onSubmitSpy).toHaveBeenCalledWith({
      variables: { files: [link], prompt: undefined }
    });
    onSubmitSpy.mockClear();

    const confirmClearBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="confirm-clear"]'
    )!;
    await act(async () => {
      Simulate.click(confirmClearBtn);
    });
    expect(container.querySelector('[data-testid="file-preview"]')).toBeNull();

    await act(async () => {
      Simulate.click(runBtn);
    });
    expect(onSubmitSpy).toHaveBeenCalledWith({
      variables: { files: undefined, prompt: undefined }
    });
  });

  it('preserves submitted plugin inputs and restart params when SSE updateVariables fires', async () => {
    const promptInput = createPromptInput(undefined);
    let latestGlobalVariables: Record<string, any> | undefined;
    const setPluginRunTab = vi.fn();

    const Harness = () => {
      const variablesForm = useForm<ChatBoxInputFormType>();
      const [chatRecords, setChatRecords] = useState<ChatSiteItemType[]>([]);

      latestGlobalVariables = variablesForm.watch('variables');

      const resetVariables = ({ variables = {} }: { variables?: Record<string, any> } = {}) => {
        const values = variablesForm.getValues();
        variablesForm.reset({
          ...values,
          variables
        });
      };

      return renderProvider(
        ChatItemContext.Provider,
        {
          value: {
            chatBoxData: {
              appId: 'app-1',
              app: {
                name: 'Flux',
                avatar: '',
                type: 'plugin' as any,
                pluginInputs: [promptInput],
                chatConfig: {}
              }
            },
            variablesForm,
            resetVariables,
            setPluginRunTab
          } as any
        },
        renderProvider(
          ChatRecordContext.Provider,
          {
            value: {
              chatRecords,
              setChatRecords
            } as any
          },
          renderProvider(
            PluginRunContextProvider,
            {
              appId: 'app-1',
              chatId: 'chat-1',
              onNewChat: () => {
                resetVariables({ variables: {} });
                setChatRecords([]);
              },
              onStartChat: async ({ generatingMessage }) => {
                generatingMessage({
                  event: SseResponseEventEnum.updateVariables,
                  variables: { runtimeOnly: 'updated-by-workflow' }
                });
                generatingMessage({
                  event: SseResponseEventEnum.answer,
                  text: 'done'
                });
                return { responseText: 'done' };
              }
            },
            React.createElement(RenderInput)
          )
        )
      );
    };

    await act(async () => {
      root.render(React.createElement(Harness));
    });

    const inputEl = container.querySelector<HTMLInputElement>('[data-testid="variables.prompt"]')!;
    await act(async () => {
      inputEl.value = 'submitted prompt';
      Simulate.change(inputEl);
    });

    const runBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Run'
    )!;
    await act(async () => {
      Simulate.click(runBtn);
    });
    await act(async () => {
      await Promise.resolve();
    });

    // 全局会话变量表单收到运行时更新，但插件历史入参回显不被覆盖
    expect(latestGlobalVariables).toEqual({ runtimeOnly: 'updated-by-workflow' });
    const historyInput = container.querySelector<HTMLInputElement>(
      '[data-testid="variables.prompt"]'
    )!;
    expect(historyInput.disabled).toBe(true);
    expect(historyInput.value).toBe('submitted prompt');

    // 点击重新运行（即使 onNewChat 同时重置全局 variablesForm）仍保留上次提交的参数
    const restartBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Restart'
    )!;
    await act(async () => {
      Simulate.click(restartBtn);
    });

    const restartedInput = container.querySelector<HTMLInputElement>(
      '[data-testid="variables.prompt"]'
    )!;
    expect(restartedInput.disabled).toBe(false);
    expect(restartedInput.value).toBe('submitted prompt');

    // 再点清空输入仍可正常清空
    await act(async () => {
      Simulate.click(container.querySelector('[data-testid="confirm-clear"]')!);
    });
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="variables.prompt"]')?.value
    ).toBe('');
  });

  it('applies and coerces non-empty share initialVariables for string, boolean, multipleSelect, number, and hidden custom inputs while keeping user edits', async () => {
    const regionInput: FlowNodeInputItemType = {
      key: 'region',
      label: 'Region',
      renderTypeList: [FlowNodeInputTypeEnum.input],
      valueType: WorkflowIOValueTypeEnum.string,
      defaultValue: 'cn',
      required: false
    };
    const emptyDefaultInput: FlowNodeInputItemType = {
      key: 'emptyVar',
      label: 'EmptyVar',
      renderTypeList: [FlowNodeInputTypeEnum.input],
      valueType: WorkflowIOValueTypeEnum.string,
      defaultValue: 'keep-default',
      required: false
    };
    const enabledInput: FlowNodeInputItemType = {
      key: 'enabled',
      label: 'Enabled',
      renderTypeList: [FlowNodeInputTypeEnum.switch],
      valueType: WorkflowIOValueTypeEnum.boolean,
      defaultValue: false,
      required: false
    };
    const activeInput: FlowNodeInputItemType = {
      key: 'active',
      label: 'Active',
      renderTypeList: [FlowNodeInputTypeEnum.switch],
      valueType: WorkflowIOValueTypeEnum.boolean,
      defaultValue: false,
      required: false
    };
    const tagsInput: FlowNodeInputItemType = {
      key: 'tags',
      label: 'Tags',
      renderTypeList: [FlowNodeInputTypeEnum.multipleSelect],
      valueType: WorkflowIOValueTypeEnum.arrayString,
      defaultValue: ['fallback'],
      required: false
    };
    const multiTagsInput: FlowNodeInputItemType = {
      key: 'multiTags',
      label: 'MultiTags',
      renderTypeList: [FlowNodeInputTypeEnum.multipleSelect],
      valueType: WorkflowIOValueTypeEnum.arrayString,
      defaultValue: [],
      required: false
    };
    const limitInput: FlowNodeInputItemType = {
      key: 'limit',
      label: 'Limit',
      renderTypeList: [FlowNodeInputTypeEnum.numberInput],
      valueType: WorkflowIOValueTypeEnum.number,
      defaultValue: 5,
      required: false
    };
    const periodInput: FlowNodeInputItemType = {
      key: 'period',
      label: 'Period',
      renderTypeList: [FlowNodeInputTypeEnum.timeRangeSelect],
      valueType: WorkflowIOValueTypeEnum.arrayString,
      defaultValue: undefined,
      required: false
    };
    const hiddenCustomInput: FlowNodeInputItemType = {
      key: 'tenantToken',
      label: 'TenantToken',
      renderTypeList: [FlowNodeInputTypeEnum.customVariable],
      valueType: WorkflowIOValueTypeEnum.string,
      defaultValue: 'default-token',
      required: false
    };

    const submittedVariables: Array<Record<string, any>> = [];
    const setPluginRunTab = vi.fn();

    const Harness = () => {
      const defaultChatItemContext = useContext(ChatItemContext);
      const defaultChatRecordContext = useContext(ChatRecordContext);
      const variablesForm = useForm<ChatBoxInputFormType>();
      const [chatRecords, setChatRecords] = useState<ChatSiteItemType[]>([]);

      return renderProvider<{ value: typeof defaultChatItemContext }>(
        ChatItemContext.Provider,
        {
          value: {
            ...defaultChatItemContext,
            chatBoxData: {
              ...defaultChatData,
              appId: 'app-share-plugin',
              app: {
                ...defaultChatData.app,
                name: 'ShareTool',
                avatar: '',
                type: AppTypeEnum.workflowTool,
                pluginInputs: [
                  regionInput,
                  emptyDefaultInput,
                  enabledInput,
                  activeInput,
                  tagsInput,
                  multiTagsInput,
                  limitInput,
                  periodInput,
                  hiddenCustomInput
                ],
                chatConfig: {}
              }
            },
            variablesForm,
            resetVariables: vi.fn(),
            setPluginRunTab
          }
        },
        renderProvider(
          ChatRecordContext.Provider,
          {
            value: {
              ...defaultChatRecordContext,
              chatRecords,
              setChatRecords
            }
          },
          renderProvider(
            PluginRunContextProvider,
            {
              appId: 'app-share-plugin',
              chatId: 'chat-share-plugin',
              outLinkAuthData: { shareId: 'share-1', outLinkUid: 'uid-1' },
              initialVariables: {
                region: 'us',
                emptyVar: '',
                enabled: 'false',
                active: 'true',
                tags: 'alpha',
                multiTags: ['beta', 'gamma'],
                limit: '12',
                period: ['', '2026-12-02'],
                tenantToken: 'url-token'
              },
              onNewChat: () => setChatRecords([]),
              onStartChat: async ({ variables, generatingMessage }) => {
                submittedVariables.push(variables ?? {});
                generatingMessage({ event: SseResponseEventEnum.answer, text: 'ok' });
                return { responseText: 'ok' };
              }
            },
            React.createElement(RenderInput)
          )
        )
      );
    };

    await act(async () => {
      root.render(React.createElement(Harness));
    });

    const regionEl = container.querySelector<HTMLInputElement>('[data-testid="variables.region"]')!;
    const emptyEl = container.querySelector<HTMLInputElement>(
      '[data-testid="variables.emptyVar"]'
    )!;
    const enabledEl = container.querySelector<HTMLInputElement>(
      '[data-testid="variables.enabled"]'
    )!;
    const activeEl = container.querySelector<HTMLInputElement>('[data-testid="variables.active"]')!;
    const tagsEl = container.querySelector<HTMLDivElement>('[data-testid="variables.tags"]')!;
    const multiTagsEl = container.querySelector<HTMLDivElement>(
      '[data-testid="variables.multiTags"]'
    )!;
    const limitEl = container.querySelector<HTMLInputElement>('[data-testid="variables.limit"]')!;
    const periodEl = container.querySelector<HTMLDivElement>('[data-testid="variables.period"]')!;

    expect(regionEl.value).toBe('us');
    expect(emptyEl.value).toBe('keep-default');
    // 布尔开关：?enabled=false 渲染为未选中且初值为 boolean false；?active=true 渲染为选中且初值为 boolean true
    expect(enabledEl.checked).toBe(false);
    expect(enabledEl.getAttribute('data-value-type')).toBe('boolean');
    expect(activeEl.checked).toBe(true);
    expect(activeEl.getAttribute('data-value-type')).toBe('boolean');
    // 多选控件：单个 URL 字符串自动转为数组，数组 URL 参数保持数组
    expect(tagsEl.getAttribute('data-is-array')).toBe('true');
    expect(tagsEl.getAttribute('data-values')).toBe('alpha');
    expect(multiTagsEl.getAttribute('data-is-array')).toBe('true');
    expect(multiTagsEl.getAttribute('data-values')).toBe('beta,gamma');
    // 数字输入转换为真实 number
    expect(limitEl.value).toBe('12');
    expect(limitEl.getAttribute('data-value-type')).toBe('number');
    // 时间范围：只指定结束日期时保留空起点位置，避免结束日期前移为开始日期
    expect(periodEl.getAttribute('data-start')).toBe('');
    expect(periodEl.getAttribute('data-end')).toBe('2026-12-02');
    // 分享页中 customVariable 隐藏不渲染输入框，但表单仍应携带非空 URL 初值
    expect(container.querySelector('[data-testid="variables.tenantToken"]')).toBeNull();

    // 直接运行：带入类型转换后的预设值（含布尔、多选数组、数字、时间范围与隐藏 customVariable），空值回退 defaultValue
    const runBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Run'
    )!;
    await act(async () => {
      Simulate.click(runBtn);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(submittedVariables[0]).toMatchObject({
      region: 'us',
      emptyVar: 'keep-default',
      enabled: false,
      active: true,
      tags: ['alpha'],
      multiTags: ['beta', 'gamma'],
      limit: 12,
      period: ['', '2026-12-02'],
      tenantToken: 'url-token'
    });

    // 重启后用户手动修改 region，提交以用户编辑值为准
    const restartBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Restart'
    )!;
    await act(async () => {
      Simulate.click(restartBtn);
    });

    const editedRegionEl = container.querySelector<HTMLInputElement>(
      '[data-testid="variables.region"]'
    )!;
    await act(async () => {
      editedRegionEl.value = 'jp';
      Simulate.change(editedRegionEl);
    });

    const runAgainBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Run'
    )!;
    await act(async () => {
      Simulate.click(runAgainBtn);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(submittedVariables[1]).toMatchObject({
      region: 'jp',
      emptyVar: 'keep-default',
      enabled: false,
      active: true,
      tags: ['alpha'],
      multiTags: ['beta', 'gamma'],
      limit: 12,
      tenantToken: 'url-token'
    });
  });
});

describe('resolvePluginInitialValue', () => {
  it('coerces boolean, multipleSelect, number, password, JSONEditor, and array presets with safe default fallback', () => {
    const switchInput: FlowNodeInputItemType = {
      key: 'flag',
      label: 'Flag',
      renderTypeList: [FlowNodeInputTypeEnum.switch],
      valueType: WorkflowIOValueTypeEnum.boolean,
      defaultValue: true
    };
    expect(resolvePluginInitialValue(switchInput, 'false')).toBe(false);
    expect(resolvePluginInitialValue(switchInput, '0')).toBe(false);
    expect(resolvePluginInitialValue(switchInput, 'TRUE')).toBe(true);
    expect(resolvePluginInitialValue(switchInput, 'invalid')).toBe(true);
    expect(resolvePluginInitialValue(switchInput, '')).toBe(true);

    const multiInput: FlowNodeInputItemType = {
      key: 'tags',
      label: 'Tags',
      renderTypeList: [FlowNodeInputTypeEnum.multipleSelect],
      valueType: WorkflowIOValueTypeEnum.arrayString,
      defaultValue: ['defaultTag']
    };
    expect(resolvePluginInitialValue(multiInput, 'single')).toEqual(['single']);
    expect(resolvePluginInitialValue(multiInput, '["a","b"]')).toEqual(['a', 'b']);
    expect(resolvePluginInitialValue(multiInput, ['', ''])).toEqual(['defaultTag']);

    const numberInput: FlowNodeInputItemType = {
      key: 'count',
      label: 'Count',
      renderTypeList: [FlowNodeInputTypeEnum.numberInput],
      valueType: WorkflowIOValueTypeEnum.number,
      defaultValue: 3
    };
    expect(resolvePluginInitialValue(numberInput, '0')).toBe(0);
    expect(resolvePluginInitialValue(numberInput, 'not-a-number')).toBe(3);

    const passwordInput: FlowNodeInputItemType = {
      key: 'secret',
      label: 'Secret',
      renderTypeList: [FlowNodeInputTypeEnum.password],
      valueType: WorkflowIOValueTypeEnum.string,
      defaultValue: undefined
    };
    expect(resolvePluginInitialValue(passwordInput, 'top-secret')).toEqual({
      value: 'top-secret'
    });

    const jsonEditorInput: FlowNodeInputItemType = {
      key: 'payload',
      label: 'Payload',
      renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
      valueType: WorkflowIOValueTypeEnum.arrayString,
      defaultValue: '[]'
    };
    expect(resolvePluginInitialValue(jsonEditorInput, '["raw"]')).toBe('["raw"]');

    const timeRangeInput: FlowNodeInputItemType = {
      key: 'period',
      label: 'Period',
      renderTypeList: [FlowNodeInputTypeEnum.timeRangeSelect],
      valueType: WorkflowIOValueTypeEnum.arrayString,
      defaultValue: ['2026-01-01', '2026-01-31']
    };
    expect(resolvePluginInitialValue(timeRangeInput, ['', '2026-12-02'])).toEqual([
      '',
      '2026-12-02'
    ]);
    expect(resolvePluginInitialValue(timeRangeInput, '["","2026-12-02"]')).toEqual([
      '',
      '2026-12-02'
    ]);
    expect(resolvePluginInitialValue(timeRangeInput, '2026-12-01')).toEqual(['2026-12-01', '']);
    expect(resolvePluginInitialValue(timeRangeInput, ['', ''])).toEqual([
      '2026-01-01',
      '2026-01-31'
    ]);
  });
});
