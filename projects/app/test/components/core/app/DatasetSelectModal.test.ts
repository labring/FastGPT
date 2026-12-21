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
  getUserModelCatalog: vi.fn(),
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
vi.mock('@/web/support/user/useUserStore', () => {
  const userState = {
    userInfo: {
      team: { teamId: 'team-1', tmbId: 'member-1', permission: { hasDatasetCreatePer: false } }
    }
  };
  return {
    useUserStore: Object.assign(
      (selector?: (state: typeof userState) => unknown) =>
        selector ? selector(userState) : userState,
      { getState: () => userState }
    )
  };
});
vi.mock('@/web/core/dataset/api', () => ({ getAllDatasets: vi.fn(), getDatasetPaths: vi.fn() }));
vi.mock('@/web/core/ai/model/catalogApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/web/core/ai/model/catalogApi')>()),
  getUserModelCatalog: mocks.getUserModelCatalog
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
import { ensureModelCatalog } from '@/web/core/ai/model/modelData';
import { useUserModelStore } from '@/web/core/ai/model/useUserModelStore';

const makeRerankModel = (modelId: string) => ({
  modelId,
  model: modelId,
  name: modelId,
  provider: 'provider',
  type: ModelTypeEnum.rerank,
  scope: 'system' as const,
  isActive: true,
  config: {}
});

const loadRerankCatalog = async ({
  version,
  rerankModelIds,
  defaultRerankId,
  autoRerankStatus
}: {
  version: string;
  rerankModelIds: string[];
  defaultRerankId?: string;
  autoRerankStatus: 'available' | 'unconfigured' | 'unauthorized';
}) => {
  mocks.getUserModelCatalog.mockResolvedValueOnce({
    version,
    data: {
      models: rerankModelIds.map(makeRerankModel),
      providers: [],
      defaultModelIds: defaultRerankId ? { rerank: defaultRerankId } : {},
      autoRerankStatus
    }
  });
  await ensureModelCatalog({ refresh: true });
};

describe('DatasetSelectModal', () => {
  beforeEach(async () => {
    vi.stubGlobal('localStorage', {
      length: 0,
      setItem: vi.fn(),
      getItem: () => null,
      removeItem: vi.fn(),
      key: () => null
    });
    mocks.datasets = [];
    mocks.getUserModelCatalog.mockReset();
    useUserModelStore.getState().clearAllPersistedCaches();
    await loadRerankCatalog({
      version: 'v-default-rerank',
      rerankModelIds: ['default-rerank'],
      defaultRerankId: 'default-rerank',
      autoRerankStatus: 'available'
    });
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

  it('backfills missing vectorModel from loaded datasets, renders model label in selected panel, preserves Confirm flexShrink, and respects fullTextRecall/no-default-rerank visibility', async () => {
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

    // 3. 系统未配置默认重排（autoRerankStatus=unconfigured）：展示告警条且点击确认时 toast 阻断（不调用 onChange/onClose）
    await loadRerankCatalog({
      version: 'v-no-auto-rerank',
      rerankModelIds: [],
      autoRerankStatus: 'unconfigured'
    });
    const onChangeBlocked = vi.fn();
    const onCloseBlocked = vi.fn();
    mocks.toast.mockClear();
    const noDefaultRerankMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: legacySelectedDatasets,
        onChange: onChangeBlocked,
        onClose: onCloseBlocked
      })
    );
    expect(noDefaultRerankMarkup).not.toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_tip'
    );
    expect(noDefaultRerankMarkup).toContain(
      'common:core.dataset.search.multi_embedding_rerank_unconfigured_tip'
    );
    await mocks.confirm?.();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'common:core.dataset.search.multi_embedding_select_rerank_unconfigured_toast'
    });
    expect(onChangeBlocked).not.toHaveBeenCalled();
    expect(onCloseBlocked).not.toHaveBeenCalled();

    // 3b. 已显式开启 usingReRank=true 时，即使未配置默认重排也放行确认且不显示告警条
    const onChangeExplicit = vi.fn();
    const onCloseExplicit = vi.fn();
    const explicitRerankMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: legacySelectedDatasets,
        usingReRank: true,
        onChange: onChangeExplicit,
        onClose: onCloseExplicit
      })
    );
    expect(explicitRerankMarkup).not.toContain(
      'common:core.dataset.search.multi_embedding_rerank_unconfigured_tip'
    );
    await mocks.confirm?.();
    expect(onChangeExplicit).toHaveBeenCalledTimes(1);
    expect(onCloseExplicit).toHaveBeenCalledTimes(1);

    // 4. 全选/取消全选回调可正常触发（不报错且选中态反映全部可选知识库）
    expect(typeof mocks.selectAllCheckboxOnChange).toBe('function');
    expect(() => mocks.selectAllCheckboxOnChange?.({ target: { checked: false } })).not.toThrow();
    expect(() => mocks.selectAllCheckboxOnChange?.({ target: { checked: true } })).not.toThrow();
  });

  it('hides the auto-rerank tip when member only has secondary rerank R2 and global default R1 is unauthorized', async () => {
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

    // 1. 成员有权使用全局默认重排 R1 -> 展示自动重排提示
    await loadRerankCatalog({
      version: 'v-r1-authorized',
      rerankModelIds: ['rerank-r1', 'rerank-r2'],
      defaultRerankId: 'rerank-r1',
      autoRerankStatus: 'available'
    });
    const withDefaultMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: selected,
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );
    expect(withDefaultMarkup).toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_tip'
    );

    // 2. 全局默认 R1 无权、成员仅有次选 R2 权限（autoRerankStatus=unauthorized）-> 展示无权提示并在确认时 toast 阻断
    await loadRerankCatalog({
      version: 'v-r2-only',
      rerankModelIds: ['rerank-r2'],
      defaultRerankId: 'rerank-r2',
      autoRerankStatus: 'unauthorized'
    });
    const onChangeUnauth = vi.fn();
    mocks.toast.mockClear();
    const r2OnlyMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: selected,
        onChange: onChangeUnauth,
        onClose: vi.fn()
      })
    );
    expect(r2OnlyMarkup).not.toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_tip'
    );
    expect(r2OnlyMarkup).toContain(
      'common:core.dataset.search.multi_embedding_rerank_unauthorized_tip'
    );
    await mocks.confirm?.();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'common:core.dataset.search.multi_embedding_select_rerank_unauthorized_toast'
    });
    expect(onChangeUnauth).not.toHaveBeenCalled();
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
