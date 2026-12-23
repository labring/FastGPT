// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { getVariableInputTypeList } from '../../../../components/common/InputTypeSelector/configs';

const reactGlobals = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
reactGlobals.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => (key.endsWith('multipleSelect') ? 'Multiple selection boxes' : `t:${key}`)
  })
}));

vi.mock('../../../../components/common/Icon', () => ({
  default: React.forwardRef<SVGSVGElement, Record<string, unknown>>(function MockIcon(props, ref) {
    return React.createElement('svg', {
      ref,
      'data-icon': props.name
    });
  })
}));

import InputTypeSelector from '../../../../components/common/InputTypeSelector';

const flushUi = async () => {
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
};

describe('InputTypeSelector', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  it('renders native focusable buttons in a two-column grid and reveals full label on focus only when overflowing', async () => {
    const onTypeChange = vi.fn();
    const inputTypeList = getVariableInputTypeList();

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          null,
          React.createElement(InputTypeSelector, {
            inputTypeList,
            selectedType: VariableInputEnum.input,
            onTypeChange
          })
        )
      );
    });
    await flushUi();

    const buttons = Array.from(host.querySelectorAll('button'));
    expect(buttons.length).toBe(inputTypeList.flat().length);

    // 验证两列网格与原生按钮语义（含 aria-pressed）
    const firstGrid = buttons[0].parentElement?.parentElement as HTMLElement;
    expect(window.getComputedStyle(firstGrid).gridTemplateColumns).toBe('repeat(2, 1fr)');
    expect(buttons[0].type).toBe('button');
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
    expect(buttons[1].getAttribute('aria-pressed')).toBe('false');

    // 模拟窄屏下 Multiple selection boxes 按钮文本溢出，而短文案按钮未溢出
    const multiSelectButton = buttons.find(
      (btn) => btn.textContent === 'Multiple selection boxes'
    ) as HTMLButtonElement;
    expect(multiSelectButton).toBeTruthy();

    Object.defineProperty(multiSelectButton, 'clientWidth', { configurable: true, value: 110 });
    Object.defineProperty(multiSelectButton, 'scrollWidth', { configurable: true, value: 185 });
    Object.defineProperty(buttons[0], 'clientWidth', { configurable: true, value: 110 });
    Object.defineProperty(buttons[0], 'scrollWidth', { configurable: true, value: 80 });
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });

    // 未溢出按钮聚焦时不弹出冗余提示
    await act(async () => {
      buttons[0].focus();
    });
    await flushUi();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // 溢出按钮通过键盘焦点触发 Tooltip 显示完整名称
    await act(async () => {
      multiSelectButton.focus();
    });
    await flushUi();
    expect(document.activeElement).toBe(multiSelectButton);

    const tooltip = document.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toBe('Multiple selection boxes');
    expect(multiSelectButton.getAttribute('aria-describedby')).toBe(tooltip?.id);

    // 触发按钮激活切换类型
    await act(async () => {
      multiSelectButton.click();
    });
    expect(onTypeChange).toHaveBeenCalledWith(VariableInputEnum.multipleSelect);
  });

  it('keeps question tips independent from the type selection button', async () => {
    const onTypeChange = vi.fn();
    const inputTypeList = getVariableInputTypeList();

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          null,
          React.createElement(InputTypeSelector, {
            inputTypeList,
            selectedType: VariableInputEnum.input,
            onTypeChange
          })
        )
      );
    });
    await flushUi();

    const helpIcons = Array.from(host.querySelectorAll('svg[data-icon="help"]'));
    expect(helpIcons.length).toBeGreaterThan(0);

    helpIcons.forEach((helpIcon) => {
      // 问号提示不得嵌套在原生按钮内
      expect(helpIcon.closest('button')).toBeNull();
    });

    await act(async () => {
      helpIcons[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onTypeChange).not.toHaveBeenCalled();
  });
});
