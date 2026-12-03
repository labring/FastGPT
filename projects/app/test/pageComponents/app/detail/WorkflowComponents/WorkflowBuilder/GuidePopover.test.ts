import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WorkflowBuilderGuidePopover from '@/pageComponents/app/detail/WorkflowComponents/WorkflowBuilder/presentation/GuidePopover';

const mocks = vi.hoisted(() => ({
  popoverProps: [] as Array<Record<string, unknown>>
}));

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyPopover', () => ({
  default: ({
    Trigger,
    children,
    ...rest
  }: {
    Trigger: React.ReactNode;
    children: (args: { onClose: () => void }) => React.ReactNode;
    [key: string]: unknown;
  }) => {
    mocks.popoverProps.push(rest);
    return React.createElement(
      'div',
      null,
      Trigger,
      rest.isOpen ? children({ onClose: () => {} }) : null
    );
  }
}));
vi.mock('@chakra-ui/react', () => {
  const Box = React.forwardRef<HTMLDivElement, { children?: React.ReactNode }>(function MockBox(
    { children },
    ref
  ) {
    return React.createElement('div', { ref }, children);
  });
  return {
    Box,
    Flex: Box,
    PopoverBody: Box,
    Text: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('p', null, children),
    Button: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
      React.createElement('button', { onClick }, children),
    IconButton: ({
      onClick,
      'aria-label': ariaLabel
    }: {
      onClick?: () => void;
      'aria-label'?: string;
    }) => React.createElement('button', { onClick, 'aria-label': ariaLabel })
  };
});

describe('WorkflowBuilderGuidePopover', () => {
  let dom: JSDOM;
  let root: Root;

  beforeEach(() => {
    mocks.popoverProps.length = 0;
    dom = new JSDOM('<div id="root"></div>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    root = createRoot(document.getElementById('root')!);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('keeps popper z-index above the workflow builder panel and below modal overlays', async () => {
    const onConfirm = vi.fn();
    await act(async () =>
      root.render(
        React.createElement(
          WorkflowBuilderGuidePopover,
          {
            isOpen: true,
            title: 'AI 辅助生成',
            description: '一句话生成工作流',
            onConfirm
          },
          React.createElement('button', null, 'Trigger')
        )
      )
    );

    const lastProps = mocks.popoverProps.at(-1);
    expect(lastProps).toBeDefined();
    expect(lastProps?.rootProps).toEqual({ zIndex: 350 });
    expect(lastProps?.zIndex).toBe(350);
    expect(lastProps?.closeOnBlur).toBe(false);

    const buttons = Array.from(document.querySelectorAll('button'));
    const gotItBtn = buttons.find((btn) => btn.textContent === 'workflow_builder_guide_got_it');
    expect(gotItBtn).toBeDefined();
    await act(async () => gotItBtn!.click());
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
