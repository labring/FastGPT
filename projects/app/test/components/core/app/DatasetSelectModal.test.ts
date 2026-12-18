import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetSearchModeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';

const mocks = vi.hoisted(() => ({
  datasets: [] as Array<{
    _id: string;
    type: string;
    name: string;
    avatar?: string;
    vectorModel?: { isActive?: boolean; modelId?: string; model?: string; name?: string };
  }>,
  datasetRowClicks: [] as Array<() => void>,
  rowCheckboxesDisabled: [] as boolean[],
  selectAllCheckboxDisabled: undefined as boolean | undefined,
  selectAllCheckboxChecked: undefined as boolean | undefined,
  selectAllCheckboxOnChange: undefined as
    | ((e: { target: { checked: boolean } }) => void)
    | undefined,
  confirmButtonFlexShrink: undefined as number | undefined,
  confirm: undefined as (() => void) | undefined,
  onChange: vi.fn(),
  toast: vi.fn()
}));

vi.mock('@chakra-ui/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chakra-ui/react')>();
  const passthrough = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children);

  return {
    ...actual,
    Flex: ({
      children,
      cursor,
      onClick
    }: {
      children?: React.ReactNode;
      cursor?: string;
      onClick?: () => void;
    }) => {
      if (cursor === 'pointer' && onClick) mocks.datasetRowClicks.push(onClick);
      return React.createElement(React.Fragment, null, children);
    },
    Box: ({ children, color }: { children?: React.ReactNode; color?: string }) =>
      React.createElement('div', { 'data-color': color }, children),
    Button: ({
      children,
      onClick,
      flexShrink
    }: {
      children?: React.ReactNode;
      onClick?: () => void;
      flexShrink?: number;
    }) => {
      if (children === 'common:Confirm') {
        mocks.confirm = onClick;
        mocks.confirmButtonFlexShrink = flexShrink;
      }
      return React.createElement(React.Fragment, null, children);
    },
    Checkbox: ({
      children,
      isDisabled,
      isChecked,
      onChange
    }: {
      children?: React.ReactNode;
      isDisabled?: boolean;
      isChecked?: boolean;
      onChange?: (e: { target: { checked: boolean } }) => void;
    }) => {
      if (children) {
        mocks.selectAllCheckboxDisabled = Boolean(isDisabled);
        mocks.selectAllCheckboxChecked = Boolean(isChecked);
        mocks.selectAllCheckboxOnChange = onChange;
      } else {
        mocks.rowCheckboxesDisabled.push(Boolean(isDisabled));
      }
      return React.createElement(React.Fragment, null, children);
    },
    ModalBody: passthrough,
    ModalFooter: passthrough,
    Grid: passthrough,
    VStack: passthrough,
    HStack: passthrough,
    Spacer: () => null,
    IconButton: () => null,
    useDisclosure: () => ({ isOpen: false, onOpen: vi.fn(), onClose: vi.fn() })
  };
});

vi.mock('@chakra-ui/icons', () => ({ ChevronRightIcon: () => null, CloseIcon: () => null }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({ default: passthrough }));
vi.mock('@fastgpt/web/components/common/MyModal', () => ({ default: passthrough }));
vi.mock('@fastgpt/web/components/common/Input/SearchInput', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({ default: () => null }));
vi.mock('@/components/common/folder/Path', () => ({ default: () => null }));
vi.mock('@/pageComponents/app/detail/components/QuickCreateDatasetModal', () => ({
  default: () => null
}));
vi.mock('@/web/support/user/useUserStore', () => ({ useUserStore: () => ({}) }));
vi.mock('@/web/core/dataset/api', () => ({ getAllDatasets: vi.fn(), getDatasetPaths: vi.fn() }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: () => ({
    data: { datasets: mocks.datasets, paths: [] },
    loading: false,
    runAsync: vi.fn()
  })
}));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { DatasetSelectModal } from '@/components/core/app/DatasetSelectModal';

describe('DatasetSelectModal', () => {
  beforeEach(() => {
    mocks.datasets = [];
    mocks.datasetRowClicks = [];
    mocks.rowCheckboxesDisabled = [];
    mocks.selectAllCheckboxDisabled = undefined;
    mocks.selectAllCheckboxChecked = undefined;
    mocks.selectAllCheckboxOnChange = undefined;
    mocks.confirmButtonFlexShrink = undefined;
    mocks.confirm = undefined;
    mocks.onChange.mockClear();
    mocks.toast.mockClear();
  });

  it('marks a dataset without an active index model and blocks selecting it', () => {
    mocks.datasets = [
      {
        _id: 'dataset-missing-index-model',
        type: DatasetTypeEnum.dataset,
        name: 'Missing index model',
        avatar: ''
      }
    ];
    const markup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [],
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );

    expect(markup).toContain('data-color="red.500"');
    expect(markup).toContain('app:dataset.Missing_index_model');
    expect(mocks.rowCheckboxesDisabled).toEqual([true]);
    expect(mocks.selectAllCheckboxDisabled).toBe(true);
    expect(mocks.datasetRowClicks).toHaveLength(1);

    mocks.datasetRowClicks[0]();

    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'error',
      title: 'app:dataset.Missing_index_model_select_tip'
    });
    mocks.confirm?.();
    expect(mocks.onChange).toHaveBeenCalledWith([]);
  });

  it('disables selecting an unknown dataset type without showing missing-index-model error', () => {
    mocks.datasets = [
      {
        _id: 'dataset-unknown-type',
        type: UNKNOWN_ENUM_VALUE,
        name: 'Future Dataset',
        avatar: '',
        vectorModel: { isActive: true, modelId: 'm1', name: 'Embed' }
      }
    ];
    const markup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [],
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );

    expect(markup).toContain('common:UnKnow');
    expect(markup).not.toContain('app:dataset.Missing_index_model');
    expect(mocks.rowCheckboxesDisabled).toEqual([true]);
    expect(mocks.selectAllCheckboxDisabled).toBe(true);

    mocks.datasetRowClicks[0]?.();
    expect(mocks.toast).not.toHaveBeenCalled();
    mocks.confirm?.();
    expect(mocks.onChange).toHaveBeenCalledWith([]);
  });

  it('allows selecting datasets with different active embedding models and shows the auto-rerank tip when multiple models are selected', () => {
    mocks.datasets = [
      {
        _id: 'ds-a',
        type: DatasetTypeEnum.dataset,
        name: 'KB A',
        avatar: '',
        vectorModel: { isActive: true, modelId: 'model-a', name: 'BGE-M3' }
      },
      {
        _id: 'ds-b',
        type: DatasetTypeEnum.dataset,
        name: 'KB B',
        avatar: '',
        vectorModel: { isActive: true, modelId: 'model-b', name: 'Text Embedding 3' }
      }
    ];
    const markup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [
          {
            datasetId: 'ds-a',
            name: 'KB A',
            avatar: '',
            vectorModel: { isActive: true, modelId: 'model-a', name: 'BGE-M3' } as any
          },
          {
            datasetId: 'ds-b',
            name: 'KB B',
            avatar: '',
            vectorModel: { isActive: true, modelId: 'model-b', name: 'Text Embedding 3' } as any
          }
        ],
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );

    expect(mocks.rowCheckboxesDisabled).toEqual([false, false]);
    expect(mocks.selectAllCheckboxDisabled).toBe(false);
    expect(markup).toContain('common:core.dataset.search.multi_embedding_auto_rerank_tip');
    expect(markup).not.toContain('app:dataset.Select_dataset_model_tip');
  });

  it('disables Select_all when current view only has folders or inactive index models and enables it when at least one selectable dataset exists', () => {
    mocks.datasets = [
      {
        _id: 'folder-1',
        type: DatasetTypeEnum.folder,
        name: 'Folder Only',
        avatar: ''
      }
    ];
    renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [],
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );

    expect(mocks.rowCheckboxesDisabled).toEqual([]);
    expect(mocks.selectAllCheckboxDisabled).toBe(true);

    mocks.rowCheckboxesDisabled = [];
    mocks.selectAllCheckboxDisabled = undefined;
    mocks.datasets = [
      {
        _id: 'ds-inactive',
        type: DatasetTypeEnum.dataset,
        name: 'Inactive Index KB',
        avatar: '',
        vectorModel: { isActive: false, modelId: 'model-inactive', name: 'Disabled Embed' }
      }
    ];
    renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [],
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );

    expect(mocks.rowCheckboxesDisabled).toEqual([true]);
    expect(mocks.selectAllCheckboxDisabled).toBe(true);

    mocks.rowCheckboxesDisabled = [];
    mocks.selectAllCheckboxDisabled = undefined;
    mocks.datasets = [
      {
        _id: 'folder-1',
        type: DatasetTypeEnum.folder,
        name: 'Folder',
        avatar: ''
      },
      {
        _id: 'ds-active',
        type: DatasetTypeEnum.dataset,
        name: 'Active KB',
        avatar: '',
        vectorModel: { isActive: true, modelId: 'model-a', name: 'BGE-M3' }
      }
    ];
    renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [],
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );

    expect(mocks.rowCheckboxesDisabled).toEqual([false]);
    expect(mocks.selectAllCheckboxDisabled).toBe(false);
  });

  it('backfills missing vectorModel from loaded datasets, renders model label in selected panel, preserves Confirm flexShrink, and respects fullTextRecall/no-default-rerank visibility', () => {
    mocks.datasets = [
      {
        _id: 'ds-a',
        type: DatasetTypeEnum.dataset,
        name: 'KB A',
        avatar: '',
        vectorModel: { isActive: true, modelId: 'model-a', model: 'bge-m3', name: 'BGE-M3' }
      },
      {
        _id: 'ds-b',
        type: DatasetTypeEnum.dataset,
        name: 'KB B',
        avatar: '',
        vectorModel: {
          isActive: true,
          modelId: 'model-b',
          model: 'text-embedding-3',
          name: 'Text Embedding 3'
        }
      }
    ];

    // 1. 历史已选知识库缺少 vectorModel，从当前列表按 _id 回填后能识别跨模型并显示模型标签与提示
    const enrichedMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [
          { datasetId: 'ds-a', name: 'KB A', avatar: '' } as any,
          { datasetId: 'ds-b', name: 'KB B', avatar: '' } as any
        ],
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );
    expect(enrichedMarkup).toContain('common:core.dataset.search.multi_embedding_auto_rerank_tip');
    expect(enrichedMarkup).toContain('BGE-M3');
    expect(enrichedMarkup).toContain('Text Embedding 3');
    expect(mocks.confirmButtonFlexShrink).toBe(0);
    expect(mocks.selectAllCheckboxChecked).toBe(true);
    mocks.confirm?.();
    expect(mocks.onChange).toHaveBeenCalledWith([
      expect.objectContaining({
        datasetId: 'ds-a',
        vectorModel: expect.objectContaining({ modelId: 'model-a' })
      }),
      expect.objectContaining({
        datasetId: 'ds-b',
        vectorModel: expect.objectContaining({ modelId: 'model-b' })
      })
    ]);

    // 2. fullTextRecall 模式隐藏自动重排提示
    const fullTextMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [
          { datasetId: 'ds-a', name: 'KB A', avatar: '' } as any,
          { datasetId: 'ds-b', name: 'KB B', avatar: '' } as any
        ],
        searchMode: DatasetSearchModeEnum.fullTextRecall,
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );
    expect(fullTextMarkup).not.toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_tip'
    );

    // 3. 明确无可用默认 Rerank 时隐藏自动重排提示
    const noDefaultRerankMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [
          { datasetId: 'ds-a', name: 'KB A', avatar: '' } as any,
          { datasetId: 'ds-b', name: 'KB B', avatar: '' } as any
        ],
        hasDefaultRerankModel: false,
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );
    expect(noDefaultRerankMarkup).not.toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_tip'
    );

    // 4. 全选/取消全选回调可正常触发（不报错且选中态反映全部可选知识库）
    expect(typeof mocks.selectAllCheckboxOnChange).toBe('function');
    expect(() => mocks.selectAllCheckboxOnChange?.({ target: { checked: false } })).not.toThrow();
    expect(() => mocks.selectAllCheckboxOnChange?.({ target: { checked: true } })).not.toThrow();
  });
});

function passthrough({ children }: { children?: React.ReactNode }) {
  return React.createElement(React.Fragment, null, children);
}
