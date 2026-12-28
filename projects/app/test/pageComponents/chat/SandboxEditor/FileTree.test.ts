// @vitest-environment jsdom

import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import FileTree, { type TreeNode } from '@/pageComponents/chat/SandboxEditor/components/FileTree';
import { filterTree } from '@/pageComponents/chat/SandboxEditor/utils';

const downloads = vi.hoisted(() => ({ file: vi.fn(), directory: vi.fn(), toast: vi.fn() }));
vi.mock('@/web/common/system/utils', () => ({
  downloadFetch: downloads.file,
  fetchApiResponse: downloads.directory
}));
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

function setupFileTree() {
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
  const download = async (name: string) => {
    await act(async () => {
      item(name)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    });
    await act(async () => item('chat:sandbox_download')!.click());
  };
  downloads.directory.mockResolvedValue({
    json: async () => ({ data: { ticket: 'folder', expiresAt: new Date().toISOString() } })
  });
  onTestFinished(async () => {
    await act(async () => root.unmount());
    document.querySelector('iframe')?.dispatchEvent(new Event('error'));
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });
  return { render, item, download };
}

it('downloads the entire selection when search hides a selected directory', async () => {
  const { render, item, download } = setupFileTree();
  await render('');
  await act(async () => item('articles')!.click());
  await act(async () => {
    item('hello.txt')!.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
  });
  await render('hello');
  expect(item('articles')).toBeUndefined();
  await download('hello.txt');
  expect(downloads.file).toHaveBeenCalledWith(
    expect.objectContaining({
      url: '/api/core/ai/sandbox/download',
      body: expect.objectContaining({ path: 'hello.txt' })
    })
  );
  expect(downloads.directory).toHaveBeenCalledWith({
    url: '/api/core/ai/sandbox/export/getDownloadTicket',
    body: expect.objectContaining({ path: 'articles' })
  });
  expect(downloads.toast).not.toHaveBeenCalled();
});

it('shows the original directory error once when the same download is requested twice', async () => {
  const { render, download } = setupFileTree();
  await render('');
  await download('articles');
  await download('articles');
  expect(downloads.directory).toHaveBeenCalledOnce();
  const frame = document.querySelector('iframe')!;
  const doc = frame.contentDocument!;
  const target = doc.createElement('iframe');
  doc.body.appendChild(target);
  target.contentDocument!.body.textContent = JSON.stringify({ message: 'first denied' });
  await act(async () => {
    frame.dispatchEvent(new Event('load'));
  });
  expect(downloads.toast).toHaveBeenCalledExactlyOnceWith({
    status: 'error',
    title: 'chat:sandbox_download_failed',
    description: 'first denied'
  });
  await download('articles');
  expect(downloads.directory).toHaveBeenCalledTimes(2);
});
