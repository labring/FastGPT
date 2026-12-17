import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useForm } from 'react-hook-form';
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
            'data-w': props.w === undefined ? undefined : String(props.w),
            'data-min-w': props.minW === undefined ? undefined : String(props.minW),
            'data-max-w': props.maxW === undefined ? undefined : String(props.maxW),
            'data-min-h': props.minH === undefined ? undefined : String(props.minH),
            'data-h': props.h === undefined ? undefined : String(props.h),
            'data-flex': props.flex === undefined ? undefined : String(props.flex),
            'data-flex-shrink':
              props.flexShrink === undefined ? undefined : String(props.flexShrink),
            'data-overflow': props.overflow === undefined ? undefined : String(props.overflow),
            'data-overflow-y': props.overflowY === undefined ? undefined : String(props.overflowY),
            'data-gap': props.gap === undefined ? undefined : String(props.gap),
            'data-px': props.px === undefined ? undefined : String(props.px)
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
      return React.createElement('textarea', {
        ref,
        rows: props.rows,
        placeholder: props.placeholder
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

const InputTypeConfigHarness = ({ isEdit }: { isEdit: boolean }) => {
  const form = useForm({
    defaultValues: {
      key: isEdit ? 'k1' : '',
      label: '',
      description: '',
      type: VariableInputEnum.input,
      valueType: WorkflowIOValueTypeEnum.string,
      required: true,
      defaultValue: ''
    }
  });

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
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Node', dom.window.Node);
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

  it('uses minW without fixed width on action buttons and sets minW=0 on the right config panel', async () => {
    await act(async () => {
      root.render(React.createElement(InputTypeConfigHarness, { isEdit: false }));
    });

    const panel = host.firstElementChild as HTMLElement;
    expect(panel.getAttribute('data-flex')).toBe('1');
    expect(panel.getAttribute('data-min-w')).toBe('0');
    expect(panel.getAttribute('data-min-h')).toBe('0');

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

    const footer = buttons[0].parentElement as HTMLElement;
    expect(footer.getAttribute('data-gap')).toBe('3');
    expect(footer.getAttribute('data-px')).toBe('8');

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
      expect(leftStack.getAttribute('data-flex-shrink')).toBe('0');
      expect(leftStack.getAttribute('data-min-w')).toBe('min(460px, 50%)');
      expect(leftStack.getAttribute('data-max-w')).toBe('50%');
      expect(leftStack.getAttribute('data-min-h')).toBe('0');
      expect(leftStack.getAttribute('data-overflow-y')).toBe('auto');
    }
  );
});
