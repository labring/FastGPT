// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { InputTypeEnum } from '@/components/core/app/formRender/constant';
import { variableInputTypeToInputType } from '@/components/core/app/formRender/utils';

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
  type MockBoxProps = React.PropsWithChildren<
    Pick<React.ComponentPropsWithoutRef<'div'>, 'onClick'> & { as?: string }
  >;
  const createBox = (roleName: string) =>
    React.forwardRef<HTMLElement, MockBoxProps>(function MockChakra(
      { children, as, onClick },
      ref
    ) {
      const tag = typeof as === 'string' ? as : 'div';
      return React.createElement(tag, { ref, onClick, 'data-chakra': roleName }, children);
    });

  type MockButtonProps = React.PropsWithChildren<
    Pick<React.ComponentPropsWithoutRef<'button'>, 'onClick'>
  >;
  const Button = React.forwardRef<HTMLButtonElement, MockButtonProps>(function MockButton(
    { children, onClick },
    ref
  ) {
    return React.createElement('button', { ref, type: 'button', onClick }, children);
  });

  type MockInputProps = Pick<
    React.ComponentPropsWithoutRef<'input'>,
    'name' | 'placeholder' | 'onChange' | 'onBlur'
  >;
  const Input = React.forwardRef<HTMLInputElement, MockInputProps>(function MockInput(
    { name, placeholder, onChange, onBlur },
    ref
  ) {
    return React.createElement('input', { ref, name, placeholder, onChange, onBlur });
  });

  type MockTextareaProps = Pick<
    React.ComponentPropsWithoutRef<'textarea'>,
    'name' | 'placeholder' | 'onChange' | 'onBlur'
  >;
  const Textarea = React.forwardRef<HTMLTextAreaElement, MockTextareaProps>(function MockTextarea(
    { name, placeholder, onChange, onBlur },
    ref
  ) {
    return React.createElement('textarea', { ref, name, placeholder, onChange, onBlur });
  });

  type MockSwitchProps = Pick<
    React.ComponentPropsWithoutRef<'input'>,
    'name' | 'onChange' | 'onBlur'
  > & { isChecked?: boolean };
  const Switch = React.forwardRef<HTMLInputElement, MockSwitchProps>(function MockSwitch(
    { name, isChecked, onChange, onBlur },
    ref
  ) {
    return React.createElement('input', {
      ref,
      type: 'checkbox',
      name,
      defaultChecked: Boolean(isChecked),
      onChange,
      onBlur
    });
  });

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
  default: ({
    inputTypeList,
    selectedType,
    onTypeChange
  }: {
    inputTypeList: Array<Array<{ value: string; label: string }>>;
    selectedType: string;
    onTypeChange: (type: string) => void;
  }) =>
    React.createElement(
      'div',
      { 'data-testid': 'input-type-selector', 'data-selected-type': selectedType },
      inputTypeList.flat().map((item) =>
        React.createElement(
          'button',
          {
            key: item.value,
            type: 'button',
            'data-type-option': item.value,
            'aria-pressed': selectedType === item.value,
            onClick: () => onTypeChange(item.value)
          },
          item.label
        )
      )
    )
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
  default: ({
    value,
    placeholder,
    onChange
  }: {
    value?: number | string;
    placeholder?: string;
    onChange?: (val?: number | string) => void;
  }) =>
    React.createElement('input', {
      'data-testid': 'max-length-input',
      placeholder,
      value: value ?? '',
      onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange?.(e.target.value)
    })
}));
vi.mock('@fastgpt/web/components/common/MySelect', () => ({
  default: ({ value, list }: { value?: string; list: Array<{ label: string; value: string }> }) =>
    React.createElement(
      'div',
      { 'data-testid': 'value-type-select', 'data-value': value ?? '' },
      list.find((item) => item.value === value)?.label ?? ''
    )
}));
vi.mock('@fastgpt/web/components/common/MySelect/MultipleSelect', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Textarea/JsonEditor', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MySlider/InputSlider', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Radio/RadioGroup', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/core/app/FileTypeSelector', () => ({
  FileTypeSelectorPanel: () => null
}));
vi.mock('@fastgpt/web/components/core/workflow/NodeInputSelect', () => ({ default: () => null }));
vi.mock('@/components/common/Textarea/MyTextarea', () => ({
  default: ({
    value,
    onChange
  }: {
    value?: string;
    onChange?: React.ChangeEventHandler<HTMLTextAreaElement>;
  }) =>
    React.createElement('textarea', {
      'data-testid': 'default-value-input',
      value: value ?? '',
      onChange
    })
}));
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
vi.mock('@/components/core/app/VariableEdit', () => ({
  addVariable: () => ({
    key: '',
    label: '',
    type: VariableInputEnum.input,
    description: '',
    required: true,
    valueType: WorkflowIOValueTypeEnum.string
  })
}));
vi.mock('@/components/core/app/utils/formValidation', () => ({
  useValidateFieldName: () => () => true,
  useSubmitErrorHandler: () => () => {}
}));

import VariableEditModal from '@/components/core/app/VariableEditModal';

const setInputValue = (input: HTMLInputElement, value: string) => {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value'
  )?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
};

describe('VariableEditModal legacy textarea compatibility', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  const findConfirmButton = () => {
    const button = Array.from(host.querySelectorAll('button')).find(
      (el) => el.textContent === 'common:Confirm'
    );
    if (!button) throw new Error('Confirm button not found');
    return button;
  };

  const queryRequiredInput = (selector: string): HTMLInputElement => {
    const el = host.querySelector(selector);
    if (!(el instanceof HTMLInputElement)) {
      throw new Error(`Expected HTMLInputElement for selector: ${selector}`);
    }
    return el;
  };

  const queryRequiredTextarea = (selector: string): HTMLTextAreaElement => {
    const el = host.querySelector(selector);
    if (!(el instanceof HTMLTextAreaElement)) {
      throw new Error(`Expected HTMLTextAreaElement for selector: ${selector}`);
    }
    return el;
  };

  const queryRequiredButton = (selector: string): HTMLButtonElement => {
    const el = host.querySelector(selector);
    if (!(el instanceof HTMLButtonElement)) {
      throw new Error(`Expected HTMLButtonElement for selector: ${selector}`);
    }
    return el;
  };

  it.each([
    {
      name: 'with valueType string',
      variable: {
        key: 'legacyWithVt',
        label: '历史多行变量',
        description: '保留说明',
        type: VariableInputEnum.textarea,
        valueType: WorkflowIOValueTypeEnum.string,
        required: false,
        defaultValue: '第一行\n第二行',
        maxLength: 500
      } satisfies VariableItemType
    },
    {
      name: 'with missing valueType',
      variable: {
        key: 'legacyNoVt',
        label: '缺失类型多行变量',
        description: '',
        type: VariableInputEnum.textarea,
        required: true,
        defaultValue: '默认多行内容',
        maxLength: 200
      } satisfies VariableItemType
    }
  ])(
    'displays textInput + String for legacy textarea ($name) and preserves textarea, defaultValue, and maxLength across confirm, rename, and reopen',
    async ({ variable }) => {
      const onChange = vi.fn<(variables: VariableItemType[]) => void>();
      const onClose = vi.fn();

      // 1. 打开弹窗验证回显
      await act(async () => {
        root.render(
          React.createElement(VariableEditModal, {
            variable,
            variables: [variable],
            onChange,
            onClose
          })
        );
      });

      const selector = host.querySelector('[data-testid="input-type-selector"]')!;
      expect(selector.getAttribute('data-selected-type')).toBe(VariableInputEnum.input);
      expect(
        host
          .querySelector(`[data-type-option="${VariableInputEnum.input}"]`)
          ?.getAttribute('aria-pressed')
      ).toBe('true');
      expect(host.textContent).toContain('String');
      expect(queryRequiredInput('[data-testid="max-length-input"]').value).toBe(
        String(variable.maxLength)
      );
      expect(queryRequiredTextarea('[data-testid="default-value-input"]').value).toBe(
        variable.defaultValue
      );

      // 2. 点击已高亮的「文本输入框」不改变历史 textarea 类型，直接确认保留全部未编辑配置
      const textInputOption = queryRequiredButton(
        `[data-type-option="${VariableInputEnum.input}"]`
      );
      await act(async () => {
        textInputOption.click();
      });
      await act(async () => {
        findConfirmButton().click();
      });

      expect(onChange).toHaveBeenCalledTimes(1);
      const savedAfterConfirm = onChange.mock.calls[0][0][0];
      expect(savedAfterConfirm).toMatchObject({
        key: variable.key,
        label: variable.label,
        type: VariableInputEnum.textarea,
        valueType: WorkflowIOValueTypeEnum.string,
        defaultValue: variable.defaultValue,
        maxLength: variable.maxLength,
        required: variable.required
      });
      expect(
        variableInputTypeToInputType(savedAfterConfirm.type, savedAfterConfirm.valueType)
      ).toBe(InputTypeEnum.textarea);

      // 3. 重新打开并仅修改名称保存，仍保留 textarea、valueType: string、默认值与长度限制
      onChange.mockClear();
      await act(async () => {
        root.render(
          React.createElement(VariableEditModal, {
            variable: savedAfterConfirm,
            variables: [savedAfterConfirm],
            onChange,
            onClose
          })
        );
      });

      const labelInput = queryRequiredInput('input[name="label"]');
      await act(async () => {
        setInputValue(labelInput, `${variable.label}-改名`);
      });
      await act(async () => {
        findConfirmButton().click();
      });

      expect(onChange).toHaveBeenCalledTimes(1);
      const savedAfterRename = onChange.mock.calls[0][0][0];
      expect(savedAfterRename).toMatchObject({
        key: variable.key,
        label: `${variable.label}-改名`,
        type: VariableInputEnum.textarea,
        valueType: WorkflowIOValueTypeEnum.string,
        defaultValue: variable.defaultValue,
        maxLength: variable.maxLength,
        required: variable.required
      });
      expect(variableInputTypeToInputType(savedAfterRename.type, savedAfterRename.valueType)).toBe(
        InputTypeEnum.textarea
      );

      // 4. 改名保存后重新打开，回显依然选中「文本输入框」且显示 String、默认值与长度限制
      await act(async () => {
        root.render(
          React.createElement(VariableEditModal, {
            variable: savedAfterRename,
            variables: [savedAfterRename],
            onChange,
            onClose
          })
        );
      });
      expect(
        host
          .querySelector('[data-testid="input-type-selector"]')
          ?.getAttribute('data-selected-type')
      ).toBe(VariableInputEnum.input);
      expect(host.textContent).toContain('String');
      expect(queryRequiredInput('input[name="label"]').value).toBe(`${variable.label}-改名`);
      expect(queryRequiredInput('[data-testid="max-length-input"]').value).toBe(
        String(variable.maxLength)
      );
      expect(queryRequiredTextarea('[data-testid="default-value-input"]').value).toBe(
        variable.defaultValue
      );
    }
  );

  it('switches legacy textarea to a new type when the user explicitly selects another type', async () => {
    const legacy: VariableItemType = {
      key: 'legacySwitch',
      label: '可切换变量',
      description: '',
      type: VariableInputEnum.textarea,
      valueType: WorkflowIOValueTypeEnum.string,
      required: false,
      defaultValue: 'hello',
      maxLength: 100
    };
    const onChange = vi.fn<(variables: VariableItemType[]) => void>();

    await act(async () => {
      root.render(
        React.createElement(VariableEditModal, {
          variable: legacy,
          variables: [legacy],
          onChange,
          onClose: vi.fn()
        })
      );
    });

    // 先切换到密码，再切回「文本输入框」时，应保存为新类型 input
    await act(async () => {
      queryRequiredButton(`[data-type-option="${VariableInputEnum.password}"]`).click();
    });
    await act(async () => {
      queryRequiredButton(`[data-type-option="${VariableInputEnum.input}"]`).click();
    });
    await act(async () => {
      findConfirmButton().click();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    const saved = onChange.mock.calls[0][0][0];
    expect(saved.type).toBe(VariableInputEnum.input);
    expect(saved.valueType).toBe(WorkflowIOValueTypeEnum.string);
    expect(variableInputTypeToInputType(saved.type, saved.valueType)).toBe(InputTypeEnum.input);
  });
});
