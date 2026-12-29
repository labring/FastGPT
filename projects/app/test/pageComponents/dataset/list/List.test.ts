// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { MenuItemData } from '@fastgpt/web/components/common/MyMenu';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import List from '@/pageComponents/dataset/list/List';

const mocks = vi.hoisted(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  return { post: vi.fn(), toast: vi.fn() };
});
vi.mock('@/web/common/system/utils', () => ({ fetchApiResponse: mocks.post }));
vi.mock('@/web/common/system/api', () => ({ getOperationalAd: vi.fn() }));
vi.mock('@/web/core/dataset/api', () => ({}));
vi.mock('@/web/core/dataset/api/collaborator', () => ({}));
vi.mock('@/web/support/user/useUserStore', () => ({ useUserStore: () => ({}) }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: {} }) }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: false }) }));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({ ConfirmModal: () => null })
}));
vi.mock('@/pageComponents/dataset/list/context', async () => ({
  DatasetsContext: (await import('use-context-selector')).createContext({
    myDatasets: [{ _id: 'kb', type: DatasetTypeEnum.dataset, permission: { hasWritePer: true } }],
    listFilters: { creator: { tmbIds: [] } },
    searchKey: '',
    selectedDatasetIds: []
  })
}));
vi.mock('@fastgpt/web/hooks/useVirtualView', () => ({
  useVirtualGridView: <T>({ list }: { list: T[] }) => ({
    renderVirtualGridItems: (render: (item: T) => React.ReactNode) => list.map(render)
  })
}));
vi.mock('@/components/common/folder/useFolderDrag', () => ({
  useFolderDrag: () => ({ getBoxProps: () => ({}) })
}));
vi.mock('@fastgpt/web/components/common/MyMenu', () => ({
  default: ({ menuList }: { menuList: MenuItemData[] }) => {
    const item = menuList.flatMap(({ children }) => children).find((i) => i.icon === 'export');
    return item && React.createElement('button', { onClick: item.onClick }, item.label);
  }
}));
vi.mock('@fastgpt/web/components/common/ScrollList', () => ({
  default: ({ children }: React.PropsWithChildren) => children
}));
vi.mock('@/pageComponents/dashboard/ResourceListCard', () => ({
  default: ({ children }: React.PropsWithChildren) => children
}));
vi.mock('@/pageComponents/dashboard/ReferencedAppsPopover', () => ({ default: () => null }));
vi.mock('@/components/support/permission/IconText', () => ({ default: () => null }));
vi.mock('@/components/support/permission/ConfigPerModal', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/UserBox', () => ({ default: () => null }));

it('allows retry after a rejected backup and releases the loading overlay on navigation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  mocks.post.mockRejectedValueOnce(new Error('cooldown')).mockResolvedValueOnce({
    json: async () => ({ data: { ticket: 'backup', expiresAt: new Date().toISOString() } })
  });
  try {
    await act(async () => root.render(React.createElement(List)));
    const submit = () => act(async () => host.querySelector('button')!.click());
    await submit();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({ status: 'error', title: 'cooldown' });
    expect(document.querySelector('iframe')).toBeNull();
    expect(useSystemStore.getState().loading).toBe(false);
    await submit();
    expect(mocks.post).toHaveBeenCalledTimes(2);
    const frame = document.querySelector('iframe');
    expect(frame?.srcdoc).toContain('/api/core/dataset/exportAll?ticket=backup');
    expect(useSystemStore.getState().loading).toBe(true);
    await act(async () => root.render(null));
    expect(useSystemStore.getState().loading).toBe(false);
    expect(frame?.isConnected).toBe(true);
    expect(mocks.toast).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    document.querySelector('iframe')?.remove();
    vi.unstubAllGlobals();
  }
});
