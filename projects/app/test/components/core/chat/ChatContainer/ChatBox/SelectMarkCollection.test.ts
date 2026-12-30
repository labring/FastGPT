import React, { act, useState } from 'react';
import { JSDOM } from 'jsdom';
import { createRoot, type Root } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminFbkType } from '@fastgpt/global/core/chat/type';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';

const getDatasetDataItemByIdMock = vi.hoisted(() => vi.fn());
const toastMock = vi.hoisted(() => vi.fn());

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: toastMock })
}));

vi.mock('@fastgpt/web/components/common/MyModal', () => ({
  default: ({
    title,
    children
  }: {
    title?: React.ReactNode;
    children?: React.ReactNode;
    isOpen?: boolean;
    onClose?: () => void;
  }) =>
    React.createElement(
      'div',
      { 'data-testid': 'legacy-resolve-error-modal' },
      React.createElement('div', { 'data-testid': 'modal-title' }, title),
      children
    )
}));

vi.mock('@chakra-ui/react', () => ({
  useTheme: () => ({ borders: { base: '1px solid #eee' } }),
  Box: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  Button: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
    React.createElement('button', { type: 'button', onClick }, children),
  Card: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
    React.createElement('div', { 'data-testid': 'dataset-card', onClick }, children),
  Flex: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  Grid: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  ModalBody: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'modal-body' }, children),
  ModalFooter: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'modal-footer' }, children)
}));

vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name: string }) => React.createElement('i', { 'data-icon': name })
}));
vi.mock('@fastgpt/web/components/common/ScrollList', () => ({
  default: ({ children }: { children?: React.ReactNode }) => children
}));
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
}));
vi.mock('@fastgpt/web/hooks/useVirtualView', () => ({
  useVirtualGridView: ({ list }: { list: any[] }) => ({
    renderVirtualGridItems: (fn: (item: any) => React.ReactNode) => list.map(fn)
  })
}));
vi.mock('@/components/core/dataset/SelectModal', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'dataset-select-modal' }, children),
  useDatasetSelect: () => ({
    paths: [],
    setParentId: vi.fn(),
    datasets: [
      { _id: 'f1', type: DatasetTypeEnum.folder, name: 'Folder' },
      { _id: 'f2', type: DatasetTypeEnum.folder, name: 'Legacy', vectorModel: { name: 'Old' } },
      { _id: 'd1', type: DatasetTypeEnum.dataset, name: 'KB', vectorModel: { name: 'Embed' } },
      { _id: 'd2', type: DatasetTypeEnum.dataset, name: 'Offline' }
    ],
    isFetching: false,
    scrollProps: {},
    parentId: ''
  })
}));
vi.mock('@/web/core/dataset/components/SelectCollections', () => ({
  default: ({ onChange }: { onChange: (v: { collectionIds: string[] }) => void }) =>
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'select-collection-b',
        onClick: () => onChange({ collectionIds: ['68ad85a7463006c963799b02'] })
      },
      'Select Collection B'
    )
}));
vi.mock('next/dynamic', () => ({
  default: () =>
    function MockInputDataModal({
      collectionId,
      dataId,
      defaultValue,
      onSuccess,
      onClose
    }: {
      collectionId: string;
      dataId?: string;
      defaultValue?: { q: string; a?: string };
      onSuccess: (data: { dataId: string; q: string; a?: string }) => void;
      onClose: () => void;
    }) {
      return React.createElement(
        'div',
        { 'data-testid': 'input-data-modal', 'data-collection-id': collectionId },
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'save-mark',
            onClick: () =>
              onSuccess({
                dataId: dataId || '68ad85a7463006c963799d01',
                q: `${defaultValue?.q || ''} updated`,
                a: defaultValue?.a
              })
          },
          'Save'
        ),
        React.createElement(
          'button',
          { type: 'button', 'data-testid': 'close-mark', onClick: onClose },
          'Close'
        )
      );
    }
}));
vi.mock('@/web/core/dataset/api/data', () => ({
  getDatasetDataItemById: getDatasetDataItemByIdMock
}));

import SelectMarkCollection, {
  type AdminMarkType
} from '@/components/core/chat/ChatContainer/ChatBox/components/SelectMarkCollection';

describe('SelectMarkCollection', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://localhost/'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = dom.window.document.getElementById('root') as HTMLDivElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.unstubAllGlobals();
    dom.window.close();
  });

  it('shows index model information only on datasets, even when folders carry a model', async () => {
    await act(async () => {
      root.render(
        React.createElement(SelectMarkCollection, {
          adminMarkData: { q: 'question' },
          setAdminMarkData: vi.fn(),
          onSuccess: vi.fn(),
          onClose: vi.fn()
        })
      );
    });

    const cards = Array.from(container.querySelectorAll('[data-testid="dataset-card"]'));
    const [folder, legacyFolder, dataset, offlineDataset] = cards;
    expect(folder.textContent).toBe('Folder');
    expect(legacyFolder.textContent).toBe('Legacy');
    expect(dataset.textContent).toContain('Embed');
    expect(offlineDataset.textContent).toContain('dataset:index_model_unavailable');
    expect(cards.filter((card) => card.querySelector('[data-icon="kbTest"]'))).toEqual([
      dataset,
      offlineDataset
    ]);
  });

  it('resolves legacy feedback collection A by feedbackDataId instead of prompting collection B', async () => {
    const datasetId = '68ad85a7463006c963799a01';
    const collectionAId = '68ad85a7463006c963799b01';
    const feedbackDataId = '68ad85a7463006c963799c01';

    getDatasetDataItemByIdMock.mockResolvedValue({
      id: feedbackDataId,
      datasetId,
      collectionId: collectionAId,
      q: 'legacy q',
      a: 'legacy a'
    });

    const savedFeedbacks: AdminFbkType[] = [];
    const onClose = vi.fn();

    const Harness = () => {
      const [markData, setMarkData] = useState<AdminMarkType>({
        datasetId,
        collectionId: '',
        feedbackDataId,
        q: 'legacy q',
        a: 'legacy a'
      });
      return React.createElement(SelectMarkCollection, {
        adminMarkData: markData,
        setAdminMarkData: setMarkData,
        onSuccess: (fb) => savedFeedbacks.push(fb),
        onClose
      });
    };

    await act(async () => {
      root.render(React.createElement(Harness));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(getDatasetDataItemByIdMock).toHaveBeenCalledWith(feedbackDataId);
    expect(container.querySelector('[data-testid="select-collection-b"]')).toBeNull();

    const modal = container.querySelector('[data-testid="input-data-modal"]');
    expect(modal?.getAttribute('data-collection-id')).toBe(collectionAId);

    const saveBtn = container.querySelector('[data-testid="save-mark"]')!;
    await act(async () => {
      Simulate.click(saveBtn);
    });

    expect(savedFeedbacks).toEqual([
      {
        feedbackDataId,
        datasetId,
        collectionId: collectionAId,
        q: 'legacy q updated',
        a: 'legacy a'
      }
    ]);
  });

  it('preserves feedbackDataId and blocks create flow when legacy detail lookup rejects, supporting retry and close', async () => {
    const datasetId = '68ad85a7463006c963799a01';
    const collectionAId = '68ad85a7463006c963799b01';
    const feedbackDataId = '68ad85a7463006c963799c01';

    getDatasetDataItemByIdMock
      .mockRejectedValueOnce(new Error('504 Gateway Timeout'))
      .mockResolvedValueOnce({
        id: feedbackDataId,
        datasetId,
        collectionId: collectionAId,
        q: 'legacy q',
        a: 'legacy a'
      });

    const latestMarkRef: { current?: AdminMarkType } = {};
    const onClose = vi.fn();

    const Harness = () => {
      const [markData, setMarkData] = useState<AdminMarkType>({
        datasetId,
        collectionId: '',
        feedbackDataId,
        q: 'legacy q',
        a: 'legacy a'
      });
      latestMarkRef.current = markData;
      return React.createElement(SelectMarkCollection, {
        adminMarkData: markData,
        setAdminMarkData: setMarkData,
        onSuccess: vi.fn(),
        onClose
      });
    };

    await act(async () => {
      root.render(React.createElement(Harness));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // 请求失败后不得清空 feedbackDataId，也不得退回选择集合或新建流程
    expect(latestMarkRef.current?.feedbackDataId).toBe(feedbackDataId);
    expect(container.querySelector('[data-testid="select-collection-b"]')).toBeNull();
    expect(container.querySelector('[data-testid="input-data-modal"]')).toBeNull();
    expect(container.querySelector('[data-testid="legacy-resolve-error-modal"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="modal-body"]')?.textContent).toContain(
      '504 Gateway Timeout'
    );
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', title: '504 Gateway Timeout' })
    );

    // 点击关闭可直接退出
    const closeBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Close'
    )!;
    await act(async () => {
      Simulate.click(closeBtn);
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 点击重试仍携带原 feedbackDataId，成功后打开原集合编辑弹窗
    const retryBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:password_verification_retry'
    )!;
    await act(async () => {
      Simulate.click(retryBtn);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(getDatasetDataItemByIdMock).toHaveBeenCalledTimes(2);
    expect(getDatasetDataItemByIdMock).toHaveBeenNthCalledWith(2, feedbackDataId);
    expect(latestMarkRef.current?.feedbackDataId).toBe(feedbackDataId);
    expect(
      container
        .querySelector('[data-testid="input-data-modal"]')
        ?.getAttribute('data-collection-id')
    ).toBe(collectionAId);
  });
});
