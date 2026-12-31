import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  previewEnabled: false,
  getHtmlPreviewLink: vi.fn(),
  windowOpen: vi.fn(),
  nullComp: { default: () => null },
  passChildren: { default: ({ children }: { children: React.ReactNode }) => children }
}));

vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: (
    selector: (s: { feConfigs?: { agentSandboxPreviewEnabled?: boolean } }) => unknown
  ) => selector({ feConfigs: { agentSandboxPreviewEnabled: mocks.previewEnabled } })
}));
vi.mock('@/pageComponents/chat/SandboxEditor/api', () => ({
  getHtmlPreviewLink: mocks.getHtmlPreviewLink
}));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@monaco-editor/react', () => mocks.nullComp);
vi.mock('@fastgpt/web/components/common/Icon', () => mocks.nullComp);
vi.mock('@fastgpt/web/components/common/MyTooltip', () => mocks.passChildren);
vi.mock('@fastgpt/web/components/common/Markdown', () => mocks.nullComp);
vi.mock('@fastgpt/web/components/common/Tabs/FillRowTabs', () => mocks.nullComp);
vi.mock('@fastgpt/web/components/common/Tag/index', () => mocks.nullComp);
vi.mock('@fastgpt/web/components/common/Image/PhotoView', () => mocks.nullComp);
vi.mock('@chakra-ui/react', () => {
  const div = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children);
  return {
    Box: div,
    Flex: div,
    Center: div,
    IconButton: (p: { 'aria-label': string; onClick?: () => void }) =>
      React.createElement('button', { 'aria-label': p['aria-label'], onClick: p.onClick })
  };
});

import EditorContent from '@/pageComponents/chat/SandboxEditor/components/EditorContent';

describe('SandboxEditor EditorContent HTML preview gating', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    dom.window.open = mocks.windowOpen;
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    mocks.getHtmlPreviewLink
      .mockReset()
      .mockResolvedValue('https://preview.example.com/preview/s/index.html');
    mocks.windowOpen.mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('hides HTML preview when disabled/download and opens with noopener,noreferrer when enabled', async () => {
    const props = {
      activeFile: {
        name: 'index.html',
        path: 'index.html',
        language: 'html',
        content: '<p>hi</p>',
        isBinary: false,
        isDirty: false
      },
      activeFilePath: 'index.html',
      downloadingFile: false,
      downloadCurrentFile: vi.fn(),
      saveFile: vi.fn(),
      setOpenedFiles: vi.fn(),
      openedFiles: [],
      editorRef: { current: undefined },
      sandboxTarget: { appId: 'app-1' },
      chatId: 'chat-1'
    };

    mocks.previewEnabled = false;
    await act(async () => root.render(React.createElement(EditorContent, props)));
    expect(container.querySelector('button[aria-label="chat:sandbox_html_preview"]')).toBeNull();
    expect(container.querySelector('button[aria-label="chat:sandbox_download"]')).not.toBeNull();

    mocks.previewEnabled = true;
    await act(async () => root.render(React.createElement(EditorContent, props)));
    const btn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat:sandbox_html_preview"]'
    );
    expect(btn).not.toBeNull();
    await act(async () => btn!.click());
    expect(mocks.windowOpen).toHaveBeenCalledWith(
      'https://preview.example.com/preview/s/index.html',
      '_blank',
      'noopener,noreferrer'
    );
  });
});
