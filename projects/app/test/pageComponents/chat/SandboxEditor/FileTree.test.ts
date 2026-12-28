// @vitest-environment jsdom

import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import FileTree, { type TreeNode } from '@/pageComponents/chat/SandboxEditor/components/FileTree';
import { filterTree } from '@/pageComponents/chat/SandboxEditor/utils';

const downloads = vi.hoisted(() => ({ file: vi.fn(), directory: vi.fn(), toast: vi.fn() }));
vi.mock('@/web/common/system/useExportDownload', () => ({
  useExportDownload: () => downloads.directory
}));
vi.mock('@/web/common/system/utils', () => ({ downloadFetch: downloads.file }));
vi.mock('@/web/common/api/request', () => ({ POST: vi.fn(), POSTRawFile: vi.fn() }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: downloads.toast }) }));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({ ConfirmModal: () => null })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: React.PropsWithChildren) => children
}));

it('downloads the entire selection when search hides a selected directory', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const fileTree: TreeNode[] = [
    { name: 'articles', path: 'articles', type: 'directory', level: 0 },
    { name: 'hello.txt', path: 'hello.txt', type: 'file', level: 0 }
  ];
  function Tree({ searchQuery }: { searchQuery: string }) {
    const [selectedPath, setSelectedPath] = useState('');
    const props = {
      fileTree,
      filteredTree: filterTree(fileTree, searchQuery),
      searchQuery,
      setSearchQuery: vi.fn(),
      selectedPath,
      setSelectedPath,
      enableMultiSelect: true,
      expandedDirs: new Set<string>(),
      loadingDirs: new Set<string>(),
      setExpandedDirs: vi.fn(),
      activeFilePath: '',
      openFile: vi.fn(),
      toggleDirectory: vi.fn(),
      onCreateNode: vi.fn(),
      onRenameComplete: vi.fn(),
      onMoveFiles: vi.fn(),
      onDeleteFile: vi.fn(),
      onUploadFiles: vi.fn(),
      onRefreshWorkspace: vi.fn(),
      sessionWorkDirectory: '/workspace',
      sandboxTarget: { skillId: '507f1f77bcf86cd799439013' },
      chatId: 'edit'
    };
    return React.createElement(FileTree, props);
  }
  const render = (searchQuery: string) =>
    act(async () => root.render(React.createElement(Tree, { searchQuery })));
  const item = (text: string) =>
    Array.from(host.querySelectorAll('p')).find((p) => p.textContent === text);
  try {
    await render('');
    await act(async () => item('articles')!.click());
    await act(async () => {
      item('hello.txt')!.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    });
    await render('hello');
    expect(item('articles')).toBeUndefined();
    await act(async () => {
      item('hello.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    });
    await act(async () => item('chat:sandbox_download')!.click());
    expect(downloads.file).toHaveBeenCalledWith(
      expect.objectContaining({
        url: '/api/core/ai/sandbox/download',
        body: expect.objectContaining({ path: 'hello.txt' })
      })
    );
    expect(downloads.directory).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'articles' }),
      { key: 'articles' }
    );
    expect(downloads.toast).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
