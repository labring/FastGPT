// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { getVariableInputTypeList } from '../../../../components/common/InputTypeSelector/configs';

const reactGlobals = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
reactGlobals.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => `t:${key}`
  })
}));

vi.mock('@chakra-ui/react', () => {
  const MockBox = React.forwardRef<HTMLElement, React.PropsWithChildren<Record<string, unknown>>>(
    function MockBox({ children, as, onClick, ...props }, ref) {
      const tag = typeof as === 'string' ? as : 'div';
      return React.createElement(
        tag,
        {
          ref,
          onClick,
          'data-display': props.display,
          'data-grid-cols': props.gridTemplateColumns,
          'data-gap': props.gap,
          'data-mt': props.mt,
          'data-flex': props.flex,
          'data-flex-shrink': props.flexShrink,
          'data-min-w': props.minW,
          'data-overflow': props.overflow,
          'data-text-overflow': props.textOverflow,
          'data-white-space': props.whiteSpace
        },
        children
      );
    }
  );

  return {
    Box: MockBox,
    Flex: MockBox
  };
});

vi.mock('../../../../components/common/Icon', () => ({
  default: (props: Record<string, unknown>) =>
    React.createElement('svg', {
      'data-icon': props.name,
      'data-flex-shrink': props.flexShrink
    })
}));

vi.mock('../../../../components/common/MyTooltip', () => ({
  default: ({
    children,
    label,
    showOnlyWhenOverflow
  }: React.PropsWithChildren<{
    label?: string;
    showOnlyWhenOverflow?: boolean;
  }>) =>
    React.createElement(
      'div',
      {
        'data-testid': 'overflow-tooltip',
        'data-label': label,
        'data-show-only-when-overflow': String(Boolean(showOnlyWhenOverflow))
      },
      children
    )
}));

vi.mock('../../../../components/common/MyTooltip/QuestionTip', () => ({
  default: ({ label }: { label?: string }) =>
    React.createElement('span', { 'data-testid': 'question-tip', 'data-label': label })
}));

import InputTypeSelector from '../../../../components/common/InputTypeSelector';

describe('InputTypeSelector', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('uses a two-column grid with overflow tooltips and non-shrinking icons/tips', async () => {
    const onTypeChange = vi.fn();
    const inputTypeList = getVariableInputTypeList();

    await act(async () => {
      root.render(
        React.createElement(InputTypeSelector, {
          inputTypeList,
          selectedType: VariableInputEnum.input,
          onTypeChange
        })
      );
    });

    const outer = host.firstElementChild as HTMLElement;
    expect(outer.getAttribute('data-mt')).toBe('3');
    expect(outer.getAttribute('data-gap')).toBe('4');

    const grids = Array.from(host.querySelectorAll('[data-display="grid"]'));
    expect(grids.length).toBe(inputTypeList.length);
    grids.forEach((grid) => {
      expect(grid.getAttribute('data-grid-cols')).toBe('repeat(2, 1fr)');
      expect(grid.getAttribute('data-mt')).toBeNull();
    });

    const tooltips = Array.from(host.querySelectorAll('[data-testid="overflow-tooltip"]'));
    expect(tooltips.length).toBe(inputTypeList.flat().length);
    tooltips.forEach((tooltip) => {
      expect(tooltip.getAttribute('data-show-only-when-overflow')).toBe('true');
      const labelSpan = tooltip.querySelector('span');
      expect(labelSpan?.textContent).toBe(tooltip.getAttribute('data-label'));
      expect(labelSpan?.getAttribute('data-flex')).toBe('1');
      expect(labelSpan?.getAttribute('data-min-w')).toBe('0');
      expect(labelSpan?.getAttribute('data-overflow')).toBe('hidden');
      expect(labelSpan?.getAttribute('data-text-overflow')).toBe('ellipsis');
      expect(labelSpan?.getAttribute('data-white-space')).toBe('nowrap');
    });

    const cards = Array.from(
      host.querySelectorAll('[data-display="grid"] > [data-display="flex"]')
    );
    expect(cards.length).toBe(inputTypeList.flat().length);
    cards.forEach((card) => {
      expect(card.getAttribute('data-min-w')).toBe('0');
      const icon = card.querySelector('svg[data-icon]');
      expect(icon?.getAttribute('data-flex-shrink')).toBe('0');
    });

    const questionTips = Array.from(host.querySelectorAll('[data-testid="question-tip"]'));
    expect(questionTips.length).toBeGreaterThan(0);
    questionTips.forEach((tip) => {
      expect(tip.parentElement?.getAttribute('data-flex-shrink')).toBe('0');
    });

    await act(async () => {
      (cards[1] as HTMLElement).click();
    });
    expect(onTypeChange).toHaveBeenCalledWith(inputTypeList.flat()[1].value);
  });
});
