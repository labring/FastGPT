import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useForm, type UseFormReturn } from 'react-hook-form';
import ResizeTextarea from 'react-textarea-autosize';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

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

vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: vi.fn() })
}));

const capturedTextareaProps: Array<{
  as: unknown;
  minRows: unknown;
  maxRows: unknown;
  minH: unknown;
}> = [];

vi.mock('@chakra-ui/react', () => {
  const createBox = (roleName: string) =>
    React.forwardRef<HTMLElement, React.PropsWithChildren<Record<string, unknown>>>(
      function MockChakra({ children, as, onClick, ...props }, ref) {
        const tag = typeof as === 'string' ? as : 'div';
        return React.createElement(
          tag,
          {
            ref,
            onClick,
            'data-chakra': roleName,
            'data-min-w': props.minW === undefined ? undefined : String(props.minW),
            'data-max-w': props.maxW === undefined ? undefined : String(props.maxW),
            'data-overflow-y': props.overflowY === undefined ? undefined : String(props.overflowY)
          },
          children
        );
      }
    );

  const Button = React.forwardRef<
    HTMLButtonElement,
    React.PropsWithChildren<Record<string, unknown>>
  >(function MockButton({ children, onClick, ...props }, ref) {
    return React.createElement(
      'button',
      {
        ref,
        type: 'button',
        onClick,
        'data-w': props.w === undefined ? undefined : String(props.w),
        'data-min-w': props.minW === undefined ? undefined : String(props.minW)
      },
      children
    );
  });

  const Input = React.forwardRef<HTMLInputElement, Record<string, unknown>>(
    function MockInput(props, ref) {
      return React.createElement('input', { ref, placeholder: props.placeholder });
    }
  );

  const Textarea = React.forwardRef<HTMLTextAreaElement, Record<string, unknown>>(
    function MockTextarea(props, ref) {
      capturedTextareaProps.push({
        as: props.as,
        minRows: props.minRows,
        maxRows: props.maxRows,
        minH: props.minH
      });
      const Component = (props.as ?? 'textarea') as React.ElementType;
      return React.createElement(Component, {
        ref,
        name: props.name,
        minRows: props.minRows,
        maxRows: props.maxRows,
        placeholder: props.placeholder,
        onChange: props.onChange,
        onBlur: props.onBlur
      });
    }
  );

  const Switch = React.forwardRef<HTMLInputElement, Record<string, unknown>>(
    function MockSwitch(props, ref) {
      return React.createElement('input', {
        ref,
        type: 'checkbox',
        defaultChecked: Boolean(props.isChecked)
      });
    }
  );

  return {
    Box: createBox('Box'),
    Button,
    Checkbox: createBox('Checkbox'),
    Flex: createBox('Flex'),
    FormControl: createBox('FormControl'),
    Grid: createBox('Grid'),
    HStack: createBox('HStack'),
    Input,
    Stack: createBox('Stack'),
    Switch,
    Textarea,
    useDisclosure: () => ({ isOpen: false, onOpen: vi.fn(), onClose: vi.fn() })
  };
});

vi.mock('@fastgpt/web/components/common/MyModal', () => ({
  default: ({ children }: React.PropsWithChildren) =>
    React.createElement('div', { 'data-testid': 'my-modal' }, children)
}));
vi.mock('@fastgpt/web/components/common/InputTypeSelector', () => ({
  default: () => React.createElement('div', { 'data-testid': 'input-type-selector' })
}));
vi.mock('@fastgpt/web/components/common/MyBox/FormLabel', () => ({
  default: ({ children }: React.PropsWithChildren) => React.createElement('label', null, children)
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/DndDrag', () => ({
  default: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children),
  Draggable: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children)
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Input/NumberInput', () => ({
  default: ({ placeholder }: { placeholder?: string }) =>
    React.createElement('input', { 'data-testid': 'number-input', placeholder })
}));
vi.mock('@fastgpt/web/components/common/MySelect', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MySelect/MultipleSelect', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Textarea/JsonEditor', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MySlider/InputSlider', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Radio/RadioGroup', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/core/app/FileTypeSelector', () => ({
  FileTypeSelectorPanel: () => null
}));
vi.mock('@fastgpt/web/components/core/workflow/NodeInputSelect', () => ({ default: () => null }));
vi.mock('@/components/common/Textarea/MyTextarea', () => ({ default: () => null }));
vi.mock('@/components/core/app/formRender/TimeInput', () => ({ default: () => null }));
vi.mock('@/components/core/app/DatasetSelectModal', () => ({ DatasetSelectModal: () => null }));
vi.mock('@/components/Select/AIModelSelector', () => ({ default: () => null }));
vi.mock('@/web/common/file/hooks/useFileUploadLimits', () => ({
  useFileUploadLimits: () => ({ maxUploadFileCount: 10 })
}));
vi.mock('@/pageComponents/app/detail/context', () => ({
  AppContext: React.createContext({ appId: 'app-1' })
}));
vi.mock('use-context-selector', () => ({
  useContextSelector: () => 'app-1'
}));
vi.mock(
  '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/RenderInput/templates/Reference',
  () => ({
    ReferSelector: () => null,
    useReference: () => ({ referenceList: [] })
  })
);
vi.mock('@/web/core/workflow/editor/session/workflowSession', () => ({
  useWorkflowRuntime: () => null
}));
vi.mock('@/components/core/app/VariableEdit', () => ({
  addVariable: () => ({})
}));
vi.mock('@/components/core/app/utils/formValidation', () => ({
  useValidateFieldName: () => () => true,
  useSubmitErrorHandler: () => () => {}
}));

import InputTypeConfig from '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/NodePluginIO/InputTypeConfig';
import VariableEditModal from '@/components/core/app/VariableEditModal';
import InputFormEditModal, {
  defaultFormInput
} from '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/NodeFormInput/InputFormEditModal';
import InputEditModal, {
  defaultInput
} from '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/NodePluginIO/InputEditModal';

const InputTypeConfigHarness = ({
  isEdit,
  initialDescription = '',
  onFormReady
}: {
  isEdit: boolean;
  initialDescription?: string;
  onFormReady?: (form: UseFormReturn<any>) => void;
}) => {
  const form = useForm({
    defaultValues: {
      key: isEdit ? 'k1' : '',
      label: '',
      description: initialDescription,
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string,
      required: true,
      defaultValue: ''
    }
  });
  onFormReady?.(form);

  return React.createElement(InputTypeConfig, {
    form,
    type: 'variable',
    isEdit,
    inputType: VariableInputEnum.input,
    defaultValueType: WorkflowIOValueTypeEnum.string,
    onClose: vi.fn(),
    onSubmitSuccess: vi.fn(),
    onSubmitError: vi.fn()
  });
};

describe('InputTypeConfig and split edit modal layout', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    capturedTextareaProps.length = 0;
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('Event', dom.window.Event);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    window.close();
    vi.unstubAllGlobals();
  });

  it('uses ResizeTextarea for description with uncapped placeholder height when empty and maxRows=3 when non-empty', async () => {
    let formApi: UseFormReturn<any> | null = null;

    await act(async () => {
      root.render(
        React.createElement(InputTypeConfigHarness, {
          isEdit: false,
          onFormReady: (f) => {
            formApi = f;
          }
        })
      );
    });

    const textarea = host.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    expect(capturedTextareaProps.at(-1)).toEqual({
      as: ResizeTextarea,
      minRows: 3,
      maxRows: undefined,
      minH: '76px'
    });

    // 非空时限制为最多 3 行，保持 76px 最小高度并允许长文滚动
    await act(async () => {
      formApi!.setValue('description', 'Line 1\nLine 2\nLine 3\nLine 4');
    });
    expect(textarea.value).toBe('Line 1\nLine 2\nLine 3\nLine 4');
    expect(capturedTextareaProps.at(-1)).toEqual({
      as: ResizeTextarea,
      minRows: 3,
      maxRows: 3,
      minH: '76px'
    });

    // 清空后取消行数上限，允许窄屏按 placeholder 完整撑高
    await act(async () => {
      formApi!.setValue('description', '');
    });
    expect(textarea.value).toBe('');
    expect(capturedTextareaProps.at(-1)?.maxRows).toBeUndefined();

    // 再次写入后执行表单 reset（如“继续添加”），同样恢复无上限空态
    await act(async () => {
      formApi!.setValue('description', 'Custom description');
    });
    expect(capturedTextareaProps.at(-1)?.maxRows).toBe(3);

    await act(async () => {
      formApi!.reset({
        key: '',
        label: '',
        description: '',
        type: VariableInputEnum.input,
        valueType: WorkflowIOValueTypeEnum.string,
        required: true,
        defaultValue: ''
      });
    });
    expect(textarea.value).toBe('');
    expect(capturedTextareaProps.at(-1)?.maxRows).toBeUndefined();
  });

  it('uses minW without fixed width on action buttons for create and edit modes', async () => {
    await act(async () => {
      root.render(React.createElement(InputTypeConfigHarness, { isEdit: false }));
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    expect(buttons.map((b) => b.textContent)).toEqual([
      'common:Close',
      'common:Confirm',
      'common:Continue_Adding'
    ]);
    buttons.forEach((button) => {
      expect(button.getAttribute('data-min-w')).toBe('20');
      expect(button.getAttribute('data-w')).toBeNull();
    });

    await act(async () => {
      root.render(React.createElement(InputTypeConfigHarness, { isEdit: true }));
    });
    const editButtons = Array.from(host.querySelectorAll('button'));
    expect(editButtons.map((b) => b.textContent)).toEqual(['common:Close', 'common:Confirm']);
  });

  it.each([
    [
      'VariableEditModal',
      () =>
        React.createElement(VariableEditModal, {
          variable: {
            key: '',
            label: '',
            description: '',
            type: VariableInputEnum.input,
            valueType: WorkflowIOValueTypeEnum.string,
            required: true,
            defaultValue: ''
          },
          variables: [],
          onChange: vi.fn(),
          onClose: vi.fn()
        })
    ],
    [
      'InputFormEditModal',
      () =>
        React.createElement(InputFormEditModal, {
          nodeId: 'node-1',
          defaultValue: defaultFormInput,
          keys: [],
          onSubmit: vi.fn(),
          onClose: vi.fn()
        })
    ],
    [
      'InputEditModal',
      () =>
        React.createElement(InputEditModal, {
          defaultValue: {
            ...defaultInput,
            renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.input
          },
          keys: [],
          hasDynamicInput: false,
          showAgentGenerated: true,
          onSubmit: vi.fn(),
          onClose: vi.fn()
        })
    ]
  ] as const)(
    '%s constrains the left type selector panel width and vertical scroll',
    async (_name, renderEl) => {
      await act(async () => {
        root.render(renderEl());
      });

      const selector = host.querySelector('[data-testid="input-type-selector"]')!;
      const leftStack = selector.parentElement as HTMLElement;
      expect(leftStack.getAttribute('data-min-w')).toBe('min(460px, 50%)');
      expect(leftStack.getAttribute('data-max-w')).toBe('50%');
      expect(leftStack.getAttribute('data-overflow-y')).toBe('auto');
    }
  );
});
