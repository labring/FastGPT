// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import DataCard from '@/pageComponents/dataset/detail/DataCard';

const mocks = vi.hoisted(() => ({ post: vi.fn(), toast: vi.fn() }));
vi.mock('@/web/common/system/utils', () => ({ fetchApiResponse: mocks.post }));
vi.mock('@/web/common/system/useSystemStore', () => ({ useSystemStore: () => ({}) }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: { collectionId: 'doc' } }) }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: true }) }));
vi.mock('@/web/core/dataset/context/datasetPageContext', async () => ({
  DatasetPageContext: (await import('use-context-selector')).createContext({
    datasetDetail: { permission: {} },
    datasetId: 'kb'
  })
}));
vi.mock('@/web/core/dataset/api/collection', () => ({
  getDatasetCollectionById: async (_id: string) => ({ _id, type: 'virtual' })
}));
vi.mock('@/web/core/dataset/api/data', () => ({ getDatasetDataList: vi.fn() }));
vi.mock('@/web/core/dataset/hooks/useIndexingDataRefresh', () => ({
  useIndexingDataRefresh: vi.fn()
}));
vi.mock('@fastgpt/web/hooks/useScrollPagination', () => ({
  useScrollPagination: () => ({ data: [], total: 0 })
}));
vi.mock('@/pageComponents/dataset/detail/NavBar', () => ({ TabEnum: {} }));
vi.mock('@/pageComponents/dataset/detail/components/InputDataModal', () => ({
  default: () => null
}));
vi.mock('@/pageComponents/dataset/detail/CollectionCard/TrainingStates', () => ({
  default: () => null
}));
vi.mock('@/pageComponents/dataset/detail/CollectionCard/TagsPopOver', () => ({
  default: () => null
}));
vi.mock('@/components/Markdown', () => ({ default: () => null }));
vi.mock('@/components/core/dataset/RawSourceBox', () => ({ default: () => null }));
vi.mock('@/components/core/dataset/MediaSegmentPlayer', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/ScrollList', () => ({ default: () => null }));

it('submits only the collection ID and restores the export button on a rejected ticket', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  mocks.post.mockRejectedValueOnce(new Error('denied'));
  try {
    await act(async () => root.render(React.createElement(DataCard)));
    const button = Array.from(host.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('dataset:collection.export_all_chunks')
    )!;
    await act(async () => button.click());
    expect(mocks.post).toHaveBeenCalledExactlyOnceWith({
      url: '/api/core/dataset/collection/export/getDownloadTicket',
      body: { collectionId: 'doc' }
    });
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({ status: 'error', title: 'denied' });
    expect(document.querySelector('iframe')).toBeNull();
    expect(button.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
