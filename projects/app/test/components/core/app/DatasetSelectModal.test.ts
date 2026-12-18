import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetSearchModeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { normalizeSelectedDatasets } from '@fastgpt/global/common/workflow/input';
import { StoredSelectedDatasetSchema } from '@fastgpt/global/core/workflow/type/io';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';

type MockDatasetItem = {
  _id: string;
  type: string;
  name: string;
  avatar?: string;
  vectorModel?: { isActive?: boolean; modelId?: string; model?: string; name?: string };
};

const mocks = vi.hoisted(() => ({
  datasets: [] as MockDatasetItem[],
  defaultRerankModel: { modelId: 'default-rerank', name: 'Default Rerank' } as
    | { modelId: string; name?: string }
    | undefined,
  useModelDefaultCalls: [] as Array<{ enabled: boolean; modelType: ModelTypeEnum }>,
  statefulMode: false,
  hookStates: [] as unknown[],
  hookIndex: 0,
  lastRequestOnSuccess: undefined as
    | ((data: { datasets: MockDatasetItem[]; paths: unknown[] }) => void)
    | undefined,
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

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (!mocks.statefulMode) return actual.useState(initial);
      const index = mocks.hookIndex++;
      if (!(index in mocks.hookStates)) {
        mocks.hookStates[index] =
          typeof initial === 'function' ? (initial as () => unknown)() : initial;
      }
      return [
        mocks.hookStates[index],
        (value: unknown) => {
          mocks.hookStates[index] =
            typeof value === 'function'
              ? (value as (prev: unknown) => unknown)(mocks.hookStates[index])
              : value;
        }
      ];
    }
  };
});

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
vi.mock('@/web/core/ai/model/useModelDefault', () => ({
  useModelDefault: (args: { enabled: boolean; modelType: ModelTypeEnum }) => {
    mocks.useModelDefaultCalls.push(args);
    return {
      model: args.enabled ? mocks.defaultRerankModel : undefined,
      loaded: args.enabled
    };
  }
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (
    _fn: unknown,
    options?: { onSuccess?: (data: { datasets: MockDatasetItem[]; paths: unknown[] }) => void }
  ) => {
    mocks.lastRequestOnSuccess = options?.onSuccess;
    return {
      data: { datasets: mocks.datasets, paths: [] },
      loading: false,
      runAsync: vi.fn()
    };
  }
}));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { DatasetSelectModal } from '@/components/core/app/DatasetSelectModal';

describe('DatasetSelectModal', () => {
  beforeEach(() => {
    mocks.datasets = [];
    mocks.defaultRerankModel = { modelId: 'default-rerank', name: 'Default Rerank' };
    mocks.useModelDefaultCalls = [];
    mocks.statefulMode = false;
    mocks.hookStates = [];
    mocks.hookIndex = 0;
    mocks.lastRequestOnSuccess = undefined;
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
            vectorModel: { modelId: 'model-a', model: 'bge-m3' }
          },
          {
            datasetId: 'ds-b',
            name: 'KB B',
            avatar: '',
            vectorModel: { modelId: 'model-b', model: 'text-embedding-3' }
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

    // 1. 历史已选知识库缺少 vectorModel，通过 StoredSelectedDatasetSchema 在读取边界规范化后，从当前列表按 _id 回填识别跨模型
    const legacySelectedDatasets = normalizeSelectedDatasets([
      StoredSelectedDatasetSchema.parse({ datasetId: 'ds-a', name: 'KB A', avatar: '' }),
      StoredSelectedDatasetSchema.parse({ datasetId: 'ds-b', name: 'KB B', avatar: '' })
    ]);
    const enrichedMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: legacySelectedDatasets,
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
        defaultSelectedDatasets: legacySelectedDatasets,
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
        defaultSelectedDatasets: legacySelectedDatasets,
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

  it('checks real default rerank availability via useModelDefault when prop is omitted', () => {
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
    const selected = [
      {
        datasetId: 'ds-a',
        name: 'KB A',
        avatar: '',
        vectorModel: { modelId: 'model-a', model: 'bge-m3' }
      },
      {
        datasetId: 'ds-b',
        name: 'KB B',
        avatar: '',
        vectorModel: { modelId: 'model-b', model: 'text-embedding-3' }
      }
    ];

    // 1. 存在系统默认重排模型 -> 展示提示
    mocks.defaultRerankModel = { modelId: 'default-rerank', name: 'Default Rerank' };
    const withDefaultMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: selected,
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );
    expect(mocks.useModelDefaultCalls.at(-1)).toEqual({
      enabled: true,
      modelType: ModelTypeEnum.rerank
    });
    expect(withDefaultMarkup).toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_tip'
    );

    // 2. 无系统默认重排模型 -> 隐藏提示
    mocks.defaultRerankModel = undefined;
    const withoutDefaultMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: selected,
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );
    expect(withoutDefaultMarkup).not.toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_tip'
    );
  });

  it('retains backfilled vectorModel across folder switches and searches for multi-embedding detection', () => {
    mocks.statefulMode = true;
    const legacySelected = normalizeSelectedDatasets([
      StoredSelectedDatasetSchema.parse({ datasetId: 'ds-a', name: 'KB A', avatar: '' }),
      StoredSelectedDatasetSchema.parse({ datasetId: 'ds-b', name: 'KB B', avatar: '' })
    ]);
    const renderModal = () => {
      mocks.hookIndex = 0;
      const markup = renderToStaticMarkup(
        React.createElement(DatasetSelectModal, {
          defaultSelectedDatasets: legacySelected,
          onChange: mocks.onChange,
          onClose: vi.fn()
        })
      );
      mocks.lastRequestOnSuccess?.({ datasets: mocks.datasets, paths: [] });
      return markup;
    };

    // 目录 1 加载 ds-a（尚未知 ds-b 的模型 -> 暂不触发多模型提示）
    mocks.datasets = [
      {
        _id: 'ds-a',
        type: DatasetTypeEnum.dataset,
        name: 'KB A',
        avatar: '',
        vectorModel: { isActive: true, modelId: 'model-a', model: 'bge-m3', name: 'BGE-M3' }
      }
    ];
    const folder1Markup = renderModal();
    expect(folder1Markup).toContain('BGE-M3');
    expect(folder1Markup).not.toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_tip'
    );

    // 切换到目录 2 加载 ds-b -> ds-a 的缓存仍保留，两库模型不同触发多模型提示
    mocks.datasets = [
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
    const folder2Markup = renderModal();
    expect(folder2Markup).toContain('BGE-M3');
    expect(folder2Markup).toContain('Text Embedding 3');
    expect(folder2Markup).toContain('common:core.dataset.search.multi_embedding_auto_rerank_tip');

    // 再切到其他无匹配搜索结果页（datasets 仅含不相关项）-> 已选两库回填模型依然保留
    mocks.datasets = [
      {
        _id: 'ds-other',
        type: DatasetTypeEnum.dataset,
        name: 'Other KB',
        avatar: '',
        vectorModel: { isActive: true, modelId: 'model-c', model: 'other', name: 'Other' }
      }
    ];
    const searchMarkup = renderModal();
    expect(searchMarkup).toContain('BGE-M3');
    expect(searchMarkup).toContain('Text Embedding 3');
    expect(searchMarkup).toContain('common:core.dataset.search.multi_embedding_auto_rerank_tip');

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
  });
});

function passthrough({ children }: { children?: React.ReactNode }) {
  return React.createElement(React.Fragment, null, children);
}
