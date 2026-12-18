import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';

const exportMocks = vi.hoisted(() => ({
  copyData: vi.fn(),
  fileDownload: vi.fn(),
  getModelList: vi.fn().mockResolvedValue([])
}));

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useCopyData', () => ({
  useCopyData: () => ({ copyData: exportMocks.copyData })
}));
vi.mock('@/web/common/file/utils', () => ({
  fileDownload: exportMocks.fileDownload
}));
vi.mock('@/web/core/ai/model/modelData', () => ({
  getModelList: exportMocks.getModelList
}));

it.each(['trigger', 'content'])('closes the inner popover first from %s', async (focus) => {
  const { window } = new JSDOM('', { pretendToBeVisual: true });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('navigator', window.navigator);
  for (const name of [
    'Element',
    'HTMLElement',
    'SVGElement',
    'Node',
    'MutationObserver'
  ] as const) {
    vi.stubGlobal(name, window[name]);
  }
  vi.stubGlobal('getComputedStyle', window.getComputedStyle.bind(window));
  vi.stubGlobal('requestAnimationFrame', window.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', window.cancelAnimationFrame);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  const pressEscape = (element: HTMLElement) => {
    element.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  };

  try {
    const { ChakraProvider, Popover, PopoverContent, PopoverTrigger } =
      await import('@chakra-ui/react');
    const { default: ExportConfigPopover } =
      await import('@/pageComponents/app/detail/ExportConfigPopover');
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          null,
          React.createElement(
            Popover,
            { isLazy: true },
            React.createElement(
              PopoverTrigger,
              null,
              React.createElement('button', { type: 'button' }, 'More')
            ),
            React.createElement(
              PopoverContent,
              null,
              React.createElement(ExportConfigPopover, {
                appType: AppTypeEnum.chatAgent,
                appName: 'Agent',
                getWorkflowData: () => undefined,
                trigger: 'click'
              })
            )
          )
        )
      );
    });

    const buttons = () => Array.from(container.querySelectorAll('button'));
    const more = buttons().find((button) => button.textContent === 'More');
    if (!more) throw new Error('Missing More trigger');
    await act(async () => more.click());

    const exportButton = buttons().find((button) => button.textContent === 'app:export_configs');
    if (!exportButton) throw new Error('Missing Export trigger');
    await act(async () => {
      exportButton.focus();
      exportButton.click();
    });
    expect(exportButton.getAttribute('aria-expanded')).toBe('true');

    const focusedButton =
      focus === 'trigger'
        ? exportButton
        : buttons().find((button) => button.textContent === 'common:copy_to_clipboard');
    if (!focusedButton) throw new Error('Missing Copy button');
    await act(async () => {
      focusedButton.focus();
      pressEscape(focusedButton);
    });

    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(exportButton.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(exportButton);

    await act(async () => pressEscape(exportButton));
    expect(more.getAttribute('aria-expanded')).toBe('false');
  } finally {
    await act(async () => root.unmount());
    window.close();
    vi.unstubAllGlobals();
  }
});

it('restores preserved unknown reasoningEffort to public aiChatReasoningEffort and strips internal key on copy and JSON export', async () => {
  exportMocks.copyData.mockReset();
  exportMocks.fileDownload.mockReset();
  exportMocks.getModelList.mockResolvedValue([]);

  const { window } = new JSDOM('', { pretendToBeVisual: true });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('navigator', window.navigator);
  for (const name of [
    'Element',
    'HTMLElement',
    'SVGElement',
    'Node',
    'MutationObserver'
  ] as const) {
    vi.stubGlobal(name, window[name]);
  }
  vi.stubGlobal('getComputedStyle', window.getComputedStyle.bind(window));
  vi.stubGlobal('requestAnimationFrame', window.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', window.cancelAnimationFrame);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  const formWithPreservedEffort = {
    ...getDefaultAppForm(),
    aiSettings: {
      ...getDefaultAppForm().aiSettings,
      aiChatReasoningEffort: undefined,
      rawAiChatReasoningEffort: 'max'
    }
  };

  try {
    const { ChakraProvider } = await import('@chakra-ui/react');
    const { default: ExportConfigPopover } =
      await import('@/pageComponents/app/detail/ExportConfigPopover');
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          null,
          React.createElement(ExportConfigPopover, {
            appType: AppTypeEnum.simple,
            appName: 'SimpleApp',
            appForm: formWithPreservedEffort,
            trigger: 'click'
          })
        )
      );
    });

    const buttons = () => Array.from(container.querySelectorAll('button'));
    const exportTrigger = buttons().find((button) => button.textContent === 'app:export_configs');
    if (!exportTrigger) throw new Error('Missing export trigger');
    await act(async () => exportTrigger.click());

    const copyButton = buttons().find(
      (button) => button.textContent === 'common:copy_to_clipboard'
    );
    const jsonButton = buttons().find((button) => button.textContent === 'common:export_to_json');
    if (!copyButton || !jsonButton) throw new Error('Missing export action buttons');

    await act(async () => {
      copyButton.click();
      await Promise.resolve();
    });
    expect(exportMocks.copyData).toHaveBeenCalledTimes(1);
    const copiedJson = JSON.parse(exportMocks.copyData.mock.calls[0][0]);
    expect(copiedJson.aiSettings.aiChatReasoningEffort).toBe('max');
    expect(copiedJson.aiSettings).not.toHaveProperty('rawAiChatReasoningEffort');

    await act(async () => {
      jsonButton.click();
      await Promise.resolve();
    });
    expect(exportMocks.fileDownload).toHaveBeenCalledTimes(1);
    const downloadedJson = JSON.parse(exportMocks.fileDownload.mock.calls[0][0].text);
    expect(downloadedJson.aiSettings.aiChatReasoningEffort).toBe('max');
    expect(downloadedJson.aiSettings).not.toHaveProperty('rawAiChatReasoningEffort');
  } finally {
    await act(async () => root.unmount());
    window.close();
    vi.unstubAllGlobals();
  }
});
