// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import { Permission } from '@fastgpt/global/support/permission/controller';
import TrainingErrorList from '@/pageComponents/dataset/detail/CollectionCard/TrainingErrorList';

const api = vi.hoisted(() => ({
  getDatasetTrainingError: vi.fn(),
  getDatasetTrainingErrorItems: vi.fn(),
  deleteTrainingData: vi.fn()
}));
vi.mock('@/web/core/dataset/api/training', () => api);
vi.mock('@/components/core/dataset/RawSourceBox', () => ({ default: () => null }));
vi.mock('@/pageComponents/dataset/detail/CollectionCard/TrainingErrorEditView', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({ ConfirmModal: () => null })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({ children }: React.PropsWithChildren) => children
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: React.PropsWithChildren) => children
}));
vi.mock('@fastgpt/web/components/common/Icon/button', () => ({
  default: ({ icon, onClick }: { icon: string; onClick: () => void }) =>
    React.createElement('button', { 'data-icon': icon, onClick })
}));

it('aborts the stale group page on deletion and resumes at the remaining server position', async () => {
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const collectionId = 'collection';
  const item = (_id: string) => ({
    _id,
    collectionId,
    mode: TrainingModeEnum.index,
    errorMsg: 'error-' + _id
  });
  api.getDatasetTrainingError.mockResolvedValue({
    total: 1,
    list: [
      {
        collection: { collectionId },
        items: ['1', '2', '3', '4', '5'].map(item),
        errorCount: 7,
        hasMoreItems: true
      }
    ]
  });
  const stale = Promise.withResolvers<{
    list: ReturnType<typeof item>[];
    total: number;
    hasMore: boolean;
  }>();
  api.getDatasetTrainingErrorItems
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce({ list: [item('6'), item('7')], total: 6, hasMore: false });
  api.deleteTrainingData.mockResolvedValue(undefined);
  const more = () =>
    Array.from(host.querySelectorAll('button')).find(
      (node) => node.textContent === 'common:request_more'
    );
  try {
    await act(async () =>
      root.render(
        React.createElement(TrainingErrorList, {
          scope: { type: 'dataset', datasetId: 'dataset' },
          permission: new Permission({ isOwner: true })
        })
      )
    );
    await act(async () => more()!.click());
    expect(api.getDatasetTrainingErrorItems.mock.calls[0][0].offset).toBe(5);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-icon="delete"]')!.click());
    expect(api.deleteTrainingData).toHaveBeenCalledWith({ collectionId, dataId: '1' });
    expect(api.getDatasetTrainingErrorItems.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () => stale.resolve({ list: [item('stale')], total: 7, hasMore: false }));
    await act(async () => more()!.click());
    expect(api.getDatasetTrainingErrorItems.mock.calls[1][0].offset).toBe(4);
    expect(host.textContent).toContain('error-6');
    expect(host.textContent).toContain('error-7');
    expect(host.textContent).not.toContain('error-stale');
    expect(host.textContent).not.toContain('error-1');
    expect(more()).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
