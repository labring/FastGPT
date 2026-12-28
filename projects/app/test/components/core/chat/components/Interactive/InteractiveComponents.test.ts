import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatRoleEnum, ChatStatusEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type {
  ClientInteractiveCard,
  UserInputFormItemType
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { rewriteHistoriesByInteractiveResponse } from '@/components/core/chat/ChatContainer/ChatBox/utils/interactive';
import RenderUserFormInteractive from '@/components/core/chat/components/AIResponseBox/RenderUserFormInteractive';
import {
  FormInputComponent,
  SelectOptionsComponent
} from '@/components/core/chat/components/Interactive/InteractiveComponents';

type CapturedFieldControl = {
  key: string;
  inputType: string;
  value: unknown;
  isDisabled?: boolean;
  isInvalid?: boolean;
  onChange?: (val: unknown) => void;
  onFileErrorChange?: (hasError: boolean) => void;
};

type CapturedSubmitState = {
  isFileUploading: boolean;
  hasFileError: boolean;
  onSubmit: Parameters<
    NonNullable<React.ComponentProps<typeof FormInputComponent>['SubmitButton']>
  >[0]['onSubmit'];
};

const testState = vi.hoisted(() => ({
  runtimeFileUploading: false,
  continueInteractive: vi.fn(),
  controls: new Map<string, CapturedFieldControl>(),
  submitState: undefined as CapturedSubmitState | undefined
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@chakra-ui/react', async () => {
  const { createElement } = await import('react');
  const Div = ({ children, w, maxW }: { children?: React.ReactNode; w?: string; maxW?: string }) =>
    createElement('div', { 'data-w': w, 'data-max-w': maxW }, children);
  return {
    Box: Div,
    Button: ({
      children,
      onClick,
      isDisabled
    }: {
      children?: React.ReactNode;
      onClick?: () => void;
      isDisabled?: boolean;
    }) => createElement('button', { type: 'button', onClick, disabled: isDisabled }, children),
    Card: Div,
    Flex: Div,
    FormControl: ({ children, isInvalid }: { children?: React.ReactNode; isInvalid?: boolean }) =>
      createElement('div', { 'data-invalid': String(Boolean(isInvalid)) }, children),
    FormErrorMessage: ({ children }: { children?: React.ReactNode }) =>
      createElement('span', { role: 'alert' }, children)
  };
});

vi.mock('@/components/Markdown', () => ({
  default: ({ source }: { source: string }) => React.createElement('div', null, source)
}));

vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({
  default: () => null
}));

vi.mock('@fastgpt/web/components/common/MyBox/FormLabel', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('label', null, children)
}));

vi.mock('@fastgpt/web/components/common/Radio/LeftRadio', () => ({
  default: () => null
}));

vi.mock('use-context-selector', () => ({
  createContext: (value: unknown) => value,
  useContextSelector: (
    _context: unknown,
    selector: (value: { fileUploading: boolean; outLinkAuthData?: unknown }) => unknown
  ) =>
    selector({
      fileUploading: testState.runtimeFileUploading,
      outLinkAuthData: undefined
    })
}));

vi.mock('@/components/core/chat/ChatContainer/context/workflowRuntimeContext', () => ({
  WorkflowRuntimeContext: {}
}));

vi.mock('@/components/core/chat/ChatContainer/context/chatInstanceActionsContext', () => ({
  useChatInstanceActions: () => ({
    sendMessage: vi.fn(),
    fillInput: vi.fn(),
    continueInteractive: testState.continueInteractive
  })
}));

vi.mock('@/components/core/app/formRender', () => ({
  default: (props: {
    key?: string;
    label?: string;
    inputType: string;
    value: unknown;
    isDisabled?: boolean;
    isInvalid?: boolean;
    onChange?: (val: unknown) => void;
    onFileErrorChange?: (hasError: boolean) => void;
  }) => {
    const fieldKey = props.label ?? '';
    testState.controls.set(fieldKey, {
      key: fieldKey,
      inputType: props.inputType,
      value: props.value,
      isDisabled: props.isDisabled,
      isInvalid: props.isInvalid,
      onChange: props.onChange,
      onFileErrorChange: props.onFileErrorChange
    });

    return React.createElement(props.inputType === 'textarea' ? 'textarea' : 'input', {
      ...(props.inputType === 'textarea' ? {} : { type: 'text' }),
      'data-field': fieldKey,
      'data-value': JSON.stringify(props.value ?? null),
      'data-disabled': String(Boolean(props.isDisabled)),
      'data-invalid': String(Boolean(props.isInvalid)),
      readOnly: true
    });
  }
}));

describe('FormInputComponent special-character field keys', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    testState.runtimeFileUploading = false;
    testState.continueInteractive.mockReset();
    testState.controls.clear();
    testState.submitState = undefined;

    const { createRoot } = await import('react-dom/client');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    window.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const renderForm = async (props: {
    inputForm: UserInputFormItemType[];
    defaultValues?: Record<string, unknown>;
    isDisabled?: boolean;
  }) => {
    await act(async () => {
      root.render(
        React.createElement(FormInputComponent, {
          interactiveParams: {
            description: '',
            inputForm: props.inputForm
          },
          defaultValues: props.defaultValues,
          isDisabled: props.isDisabled,
          SubmitButton: (submitProps) => {
            testState.submitState = submitProps;
            return React.createElement('button', { type: 'button' }, 'submit');
          }
        })
      );
    });
  };

  it('isolates quoted and unquoted sibling select keys on change, submit, and post-submit echo', async () => {
    const plainKey = '请输入轴位信息';
    const quotedKey = '请输入"轴位"信息';
    const options = [
      { label: '1', value: '1' },
      { label: '2', value: '2' },
      { label: '3', value: '3' }
    ];
    const inputForm: UserInputFormItemType[] = [
      {
        type: FlowNodeInputTypeEnum.select,
        key: plainKey,
        label: plainKey,
        required: false,
        defaultValue: '',
        list: options
      },
      {
        type: FlowNodeInputTypeEnum.select,
        key: quotedKey,
        label: quotedKey,
        required: false,
        defaultValue: '',
        list: options
      }
    ];

    await renderForm({
      inputForm,
      defaultValues: {
        [plainKey]: '',
        [quotedKey]: ''
      }
    });

    // 仅给含双引号字段赋值，不能串写到无引号同名对照字段。
    await act(async () => {
      testState.controls.get(quotedKey)?.onChange?.('1');
    });

    expect(testState.controls.get(plainKey)?.value).toBe('');
    expect(testState.controls.get(quotedKey)?.value).toBe('1');

    // 再修改无引号字段，确认两者完全隔离。
    await act(async () => {
      testState.controls.get(plainKey)?.onChange?.('2');
    });

    expect(testState.controls.get(plainKey)?.value).toBe('2');
    expect(testState.controls.get(quotedKey)?.value).toBe('1');

    const onValid = vi.fn();
    await act(async () => {
      await testState.submitState?.onSubmit(onValid)();
    });

    expect(onValid).toHaveBeenCalledTimes(1);
    expect(onValid.mock.calls[0][0]).toEqual({
      [plainKey]: '2',
      [quotedKey]: '1'
    });

    // 模拟提交后回显（isDisabled=true + 更新后的 defaultValues）。
    await renderForm({
      inputForm,
      isDisabled: true,
      defaultValues: {
        [plainKey]: '2',
        [quotedKey]: '1'
      }
    });

    expect(testState.controls.get(plainKey)?.value).toBe('2');
    expect(testState.controls.get(quotedKey)?.value).toBe('1');
    expect(testState.controls.get(quotedKey)?.isDisabled).toBe(true);
  });

  it('preserves literal keys containing quotes, dots, brackets, pipes, and commas across input types', async () => {
    const inputForm: UserInputFormItemType[] = [
      {
        type: FlowNodeInputTypeEnum.input,
        key: "用户'偏好'",
        label: "用户'偏好'",
        required: false,
        defaultValue: ''
      },
      {
        type: FlowNodeInputTypeEnum.select,
        key: 'config.env',
        label: 'config.env',
        required: false,
        defaultValue: '',
        list: [{ label: 'prod', value: 'prod' }]
      },
      {
        type: FlowNodeInputTypeEnum.multipleSelect,
        key: 'items[0].tags',
        label: 'items[0].tags',
        required: false,
        defaultValue: [],
        list: [
          { label: 'a', value: 'a' },
          { label: 'b', value: 'b' }
        ]
      },
      {
        type: FlowNodeInputTypeEnum.input,
        key: '选项A|选项B,备注',
        label: '选项A|选项B,备注',
        required: false,
        defaultValue: ''
      }
    ];

    await renderForm({
      inputForm,
      defaultValues: {
        "用户'偏好'": '',
        'config.env': '',
        'items[0].tags': [],
        '选项A|选项B,备注': ''
      }
    });

    await act(async () => {
      testState.controls.get("用户'偏好'")?.onChange?.('深色模式');
      testState.controls.get('config.env')?.onChange?.('prod');
      testState.controls.get('items[0].tags')?.onChange?.(['a', 'b']);
      testState.controls.get('选项A|选项B,备注')?.onChange?.('已确认');
    });

    const onValid = vi.fn();
    await act(async () => {
      await testState.submitState?.onSubmit(onValid)();
    });

    expect(onValid).toHaveBeenCalledTimes(1);
    expect(onValid.mock.calls[0][0]).toEqual({
      "用户'偏好'": '深色模式',
      'config.env': 'prod',
      'items[0].tags': ['a', 'b'],
      '选项A|选项B,备注': '已确认'
    });
  });

  it('validates required and password fields and maps invalid error keys back to business keys', async () => {
    const selectKey = '请输入"轴位"信息';
    const passwordKey = 'secret.pass[0]';
    const inputForm: UserInputFormItemType[] = [
      {
        type: FlowNodeInputTypeEnum.select,
        key: selectKey,
        label: selectKey,
        required: true,
        defaultValue: '',
        list: [{ label: '1', value: '1' }]
      },
      {
        type: FlowNodeInputTypeEnum.password,
        key: passwordKey,
        label: passwordKey,
        required: true,
        minLength: 4,
        defaultValue: { value: '' }
      }
    ];

    await renderForm({
      inputForm,
      defaultValues: {
        [selectKey]: '',
        [passwordKey]: { value: '' }
      }
    });

    const onValid = vi.fn();
    const onInvalid = vi.fn();
    await act(async () => {
      await testState.submitState?.onSubmit(onValid, onInvalid)();
    });

    expect(onValid).not.toHaveBeenCalled();
    expect(onInvalid).toHaveBeenCalledTimes(1);
    const invalidErrors = onInvalid.mock.calls[0][0] as Record<string, { ref?: { name?: string } }>;
    expect(Object.keys(invalidErrors).sort()).toEqual([passwordKey, selectKey].sort());
    expect(invalidErrors[selectKey]?.ref?.name).toBe(selectKey);
    expect(invalidErrors[passwordKey]?.ref?.name).toBe(passwordKey);
    expect(testState.controls.get(selectKey)?.isInvalid).toBe(true);
    expect(testState.controls.get(passwordKey)?.isInvalid).toBe(true);

    // 密码长度不足仍应拦截，填写合法值后正常提交。
    await act(async () => {
      testState.controls.get(selectKey)?.onChange?.('1');
      testState.controls.get(passwordKey)?.onChange?.({ value: '12' });
    });

    await act(async () => {
      await testState.submitState?.onSubmit(onValid, onInvalid)();
    });
    expect(onValid).not.toHaveBeenCalled();
    expect(container.textContent).toContain('common:min_length');

    await act(async () => {
      testState.controls.get(passwordKey)?.onChange?.({ value: '1234' });
    });

    await act(async () => {
      await testState.submitState?.onSubmit(onValid, onInvalid)();
    });
    expect(onValid).toHaveBeenCalledTimes(1);
    expect(onValid.mock.calls[0][0]).toEqual({
      [selectKey]: '1',
      [passwordKey]: { value: '1234' }
    });
  });

  it('tracks fileSelect uploading and error states for keys with quotes and path syntax', async () => {
    const fileKey = '附件"列表".files[0]';
    const inputForm: UserInputFormItemType[] = [
      {
        type: FlowNodeInputTypeEnum.fileSelect,
        key: fileKey,
        label: fileKey,
        required: true,
        defaultValue: []
      }
    ];

    await renderForm({
      inputForm,
      defaultValues: {
        [fileKey]: []
      }
    });

    expect(testState.submitState?.isFileUploading).toBe(false);
    expect(testState.submitState?.hasFileError).toBe(false);

    // 上传中文件尚未具备 key/url/error，应阻塞提交按钮。
    await act(async () => {
      testState.controls.get(fileKey)?.onChange?.([{ name: 'report.pdf' }]);
    });
    expect(testState.submitState?.isFileUploading).toBe(true);

    // 触发与清除文件错误态。
    await act(async () => {
      testState.controls.get(fileKey)?.onFileErrorChange?.(true);
    });
    expect(testState.submitState?.hasFileError).toBe(true);

    await act(async () => {
      testState.controls.get(fileKey)?.onFileErrorChange?.(false);
    });
    expect(testState.submitState?.hasFileError).toBe(false);

    // 上传完成后恢复可提交，且载荷使用原始字段键。
    const uploadedFiles = [
      { key: 'file-key-1', url: 'https://example.com/report.pdf', name: 'report.pdf' }
    ];
    await act(async () => {
      testState.controls.get(fileKey)?.onChange?.(uploadedFiles);
    });
    expect(testState.submitState?.isFileUploading).toBe(false);

    const onValid = vi.fn();
    await act(async () => {
      await testState.submitState?.onSubmit(onValid)();
    });
    expect(onValid).toHaveBeenCalledTimes(1);
    expect(onValid.mock.calls[0][0]).toEqual({
      [fileKey]: uploadedFiles
    });
  });

  it('round-trips RenderUserFormInteractive submit and submitted history echo for quoted keys', async () => {
    const plainKey = '请输入轴位信息';
    const quotedKey = '请输入"轴位"信息';
    const options = [
      { label: '1', value: '1' },
      { label: '2', value: '2' },
      { label: '3', value: '3' }
    ];
    const pendingCard: Extract<ClientInteractiveCard, { type: 'userInput' }> = {
      type: 'userInput',
      interruptId: 'int-quoted-1',
      status: 'pending',
      params: {
        description: '',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.select,
            key: plainKey,
            label: plainKey,
            required: false,
            defaultValue: '',
            list: options
          },
          {
            type: FlowNodeInputTypeEnum.select,
            key: quotedKey,
            label: quotedKey,
            required: false,
            defaultValue: '',
            list: options
          }
        ]
      }
    };

    // 表单编辑与提交由交互面板内的 FormInputComponent 承接，气泡内 RenderUserFormInteractive 仅做只读回执展示。
    await act(async () => {
      root.render(
        React.createElement(FormInputComponent, {
          key: pendingCard.interruptId,
          interactiveParams: pendingCard.params,
          defaultValues: { [plainKey]: '', [quotedKey]: '' },
          SubmitButton: ({ onSubmit }) =>
            React.createElement('button', {
              type: 'button',
              onClick: onSubmit((data) => {
                testState.continueInteractive({
                  interruptId: pendingCard.interruptId,
                  text: JSON.stringify(data)
                });
              })
            })
        })
      );
    });

    await act(async () => {
      testState.controls.get(plainKey)?.onChange?.('1');
      testState.controls.get(quotedKey)?.onChange?.('1');
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button')?.click();
    });

    expect(testState.continueInteractive).toHaveBeenCalledTimes(1);
    const submittedPayload = testState.continueInteractive.mock.calls[0][0] as {
      text: string;
      interruptId: string;
    };
    expect(submittedPayload.interruptId).toBe('int-quoted-1');
    expect(JSON.parse(submittedPayload.text)).toEqual({
      [plainKey]: '1',
      [quotedKey]: '1'
    });

    // 通过真实本地回写函数生成 submitted 卡片，再用只读 RenderUserFormInteractive 验证双字段均正常回显。
    const rewritten = rewriteHistoriesByInteractiveResponse({
      histories: [
        {
          dataId: 'ai-1',
          obj: ChatRoleEnum.AI,
          status: ChatStatusEnum.finish,
          value: [{ interactive: pendingCard }]
        },
        {
          dataId: 'human-tmp',
          obj: ChatRoleEnum.Human,
          status: ChatStatusEnum.finish,
          value: []
        },
        {
          dataId: 'ai-tmp',
          obj: ChatRoleEnum.AI,
          status: ChatStatusEnum.loading,
          value: []
        }
      ],
      interactiveVal: submittedPayload.text,
      interactive: pendingCard
    });

    const rewrittenAi = rewritten[0];
    expect(rewrittenAi?.obj).toBe(ChatRoleEnum.AI);
    if (!rewrittenAi || rewrittenAi.obj !== ChatRoleEnum.AI) {
      throw new Error('Expected rewritten AI history item');
    }

    const submittedCard = rewrittenAi.value[0]?.interactive;
    expect(submittedCard?.type).toBe('userInput');
    if (!submittedCard || submittedCard.type !== 'userInput') {
      throw new Error('Expected submitted userInput interactive card');
    }
    expect(submittedCard.status).toBe('submitted');

    await act(async () => {
      root.render(
        React.createElement(RenderUserFormInteractive, {
          interactive: submittedCard
        })
      );
    });

    expect(testState.controls.get(plainKey)?.value).toBe('1');
    expect(testState.controls.get(quotedKey)?.value).toBe('1');
    expect(testState.controls.get(quotedKey)?.isDisabled).toBe(true);
  });

  it('isolates form state when FormInputComponent switches to a new interrupt card key', async () => {
    const submittedOldCard: Extract<ClientInteractiveCard, { type: 'userInput' }> = {
      type: 'userInput',
      interruptId: 'int-old',
      status: 'submitted',
      params: {
        description: '',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.select,
            key: 'first',
            label: 'first',
            required: true,
            value: 'A',
            list: [{ label: 'A', value: 'A' }]
          }
        ]
      }
    };

    await act(async () => {
      root.render(
        React.createElement(RenderUserFormInteractive, {
          interactive: submittedOldCard
        })
      );
    });
    expect(testState.controls.get('first')?.value).toBe('A');

    // 切换为无默认值的必填单选新卡（异名字段），未选时必须拦截提交，不得串入旧值 A。
    const pendingNewCard: Extract<ClientInteractiveCard, { type: 'userInput' }> = {
      type: 'userInput',
      interruptId: 'int-new',
      status: 'pending',
      params: {
        description: '',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.select,
            key: 'second',
            label: 'second',
            required: true,
            list: [
              { label: 'A', value: 'A' },
              { label: 'B', value: 'B' }
            ]
          }
        ]
      }
    };

    const renderEditableCard = async (
      card: Extract<ClientInteractiveCard, { type: 'userInput' }>
    ) => {
      await act(async () => {
        root.render(
          React.createElement(FormInputComponent, {
            key: card.interruptId,
            interactiveParams: card.params,
            SubmitButton: ({ onSubmit }) =>
              React.createElement('button', {
                type: 'button',
                onClick: onSubmit((data) => {
                  testState.continueInteractive({
                    interruptId: card.interruptId,
                    text: JSON.stringify(data)
                  });
                })
              })
          })
        );
      });
    };

    await renderEditableCard(pendingNewCard);
    expect(testState.controls.get('second')?.value).toBeUndefined();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button')?.click();
    });
    expect(testState.continueInteractive).not.toHaveBeenCalled();
    expect(testState.controls.get('second')?.isInvalid).toBe(true);

    // 主动选择有效值后应正常提交。
    await act(async () => {
      testState.controls.get('second')?.onChange?.('B');
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button')?.click();
    });
    expect(testState.continueInteractive).toHaveBeenCalledExactlyOnceWith({
      interruptId: 'int-new',
      text: JSON.stringify({ second: 'B' })
    });

    // 再切换到同名字段的第三张待填卡，仍须按 interruptId 隔离，不得继承上一张卡的 B。
    testState.continueInteractive.mockClear();
    const pendingSameKeyCard: Extract<ClientInteractiveCard, { type: 'userInput' }> = {
      type: 'userInput',
      interruptId: 'int-same-key',
      status: 'pending',
      params: {
        description: '',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.select,
            key: 'second',
            label: 'second',
            required: true,
            list: [
              { label: 'A', value: 'A' },
              { label: 'B', value: 'B' }
            ]
          }
        ]
      }
    };

    await renderEditableCard(pendingSameKeyCard);
    expect(testState.controls.get('second')?.value).toBeUndefined();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button')?.click();
    });
    expect(testState.continueInteractive).not.toHaveBeenCalled();
    expect(testState.controls.get('second')?.isInvalid).toBe(true);
  });

  it('does not leak values between different field keys when reusing FormInputComponent', async () => {
    await renderForm({
      inputForm: [
        {
          type: FlowNodeInputTypeEnum.select,
          key: 'first',
          label: 'first',
          required: true,
          list: [{ label: 'A', value: 'A' }]
        }
      ],
      defaultValues: { first: 'A' },
      isDisabled: true
    });
    expect(testState.controls.get('first')?.value).toBe('A');

    await renderForm({
      inputForm: [
        {
          type: FlowNodeInputTypeEnum.select,
          key: 'second',
          label: 'second',
          required: true,
          list: [{ label: 'A', value: 'A' }]
        }
      ],
      defaultValues: { second: undefined },
      isDisabled: false
    });

    expect(testState.controls.get('second')?.value).toBeUndefined();

    const onValid = vi.fn();
    await act(async () => {
      await testState.submitState?.onSubmit(onValid)();
    });
    expect(onValid).not.toHaveBeenCalled();
    expect(testState.controls.get('second')?.isInvalid).toBe(true);
  });

  it('blocks implicit Enter submission on inputs while preserving IME/textarea Enter and guarding disabled/uploading/fileError submits on external formId', async () => {
    const onSubmitForm = vi.fn();
    const inputForm: UserInputFormItemType[] = [
      {
        type: FlowNodeInputTypeEnum.input,
        key: 'title',
        label: 'title',
        required: false,
        defaultValue: 'ok'
      },
      {
        type: FlowNodeInputTypeEnum.textarea,
        key: 'notes',
        label: 'notes',
        required: false,
        defaultValue: ''
      },
      {
        type: FlowNodeInputTypeEnum.fileSelect,
        key: 'files',
        label: 'files',
        required: false,
        defaultValue: []
      }
    ];

    const renderExternalForm = async (isDisabled = false, includeHandler = true) => {
      await act(async () => {
        root.render(
          React.createElement(FormInputComponent, {
            interactiveParams: { description: '', inputForm },
            defaultValues: { title: 'ok', notes: '', files: [] },
            formId: 'dock-form-guard',
            ...(includeHandler ? { onSubmitForm } : {}),
            isDisabled
          })
        );
      });
    };
    const pressEnter = async (el: HTMLElement | null, init?: KeyboardEventInit) => {
      el?.focus();
      const evt = new window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        ...init
      });
      await act(async () => {
        el?.dispatchEvent(evt);
      });
      return evt;
    };
    const submitForm = async () => {
      const form = container.querySelector<HTMLFormElement>('form#dock-form-guard');
      expect(form).not.toBeNull();
      const evt = new window.Event('submit', { bubbles: true, cancelable: true });
      await act(async () => {
        form?.dispatchEvent(evt);
      });
      return evt;
    };

    await renderExternalForm(false);
    const textInput = container.querySelector<HTMLInputElement>('input[data-field="title"]');
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[data-field="notes"]');
    // 单行 input 按 Enter 必须 preventDefault 拦截原生隐式提交；IME 组合键与 textarea 换行放行
    expect((await pressEnter(textInput)).defaultPrevented).toBe(true);
    expect((await pressEnter(textInput, { isComposing: true })).defaultPrevented).toBe(false);
    expect((await pressEnter(textarea)).defaultPrevented).toBe(false);

    // 独立验证缺 onSubmitForm / isDisabled / isFileUploading / hasFileError 四项提交守卫
    await renderExternalForm(false, false);
    expect((await submitForm()).defaultPrevented).toBe(true);

    await renderExternalForm(true);
    expect((await submitForm()).defaultPrevented).toBe(true);
    expect(onSubmitForm).not.toHaveBeenCalled();

    await renderExternalForm(false);
    await act(async () => {
      testState.controls.get('files')?.onChange?.([{ name: 'uploading.pdf' }]);
    });
    expect((await submitForm()).defaultPrevented).toBe(true);
    expect(onSubmitForm).not.toHaveBeenCalled();

    await act(async () => {
      testState.controls.get('files')?.onChange?.([]);
      testState.controls.get('files')?.onFileErrorChange?.(true);
    });
    expect((await submitForm()).defaultPrevented).toBe(true);
    expect(onSubmitForm).not.toHaveBeenCalled();

    // 守卫解除后表单提交正常放行
    await act(async () => {
      testState.controls.get('files')?.onFileErrorChange?.(false);
    });
    await submitForm();
    expect(onSubmitForm).toHaveBeenCalledTimes(1);
    expect(onSubmitForm.mock.calls[0]?.[0]).toEqual({
      title: 'ok',
      notes: '',
      files: []
    });
  });

  it('renders SelectOptionsComponent with responsive full width instead of hardcoded 250px', async () => {
    await act(async () => {
      root.render(
        React.createElement(SelectOptionsComponent, {
          interactiveParams: {
            description: 'Choose',
            userSelectOptions: [{ key: 'k1', value: 'Long option label' }]
          },
          onSelect: vi.fn()
        })
      );
    });
    const widthBox = container.querySelector<HTMLDivElement>('[data-w]');
    expect(widthBox?.getAttribute('data-w')).toBe('100%');
    expect(widthBox?.getAttribute('data-max-w')).toBe('100%');
    expect(container.innerHTML).not.toContain('250px');
  });
});
