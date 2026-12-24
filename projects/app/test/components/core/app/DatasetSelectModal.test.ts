import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetSearchModeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  normalizeSelectedDatasets,
  parseSelectedDatasetSnapshots
} from '@fastgpt/global/common/workflow/input';
import { StoredSelectedDatasetSchema } from '@fastgpt/global/core/workflow/type/io';
import { hasMultipleDatasetEmbeddingModels } from '@fastgpt/global/core/dataset/search/utils';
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

  const kbA = {
    _id: 'ds-a',
    type: DatasetTypeEnum.dataset,
    name: 'KB A',
    avatar: '',
    vectorModel: { isActive: true, modelId: 'model-a', model: 'bge-m3', name: 'BGE-M3' }
  };
  const kbB = {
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
  };
  const selectedA = {
    datasetId: 'ds-a',
    name: 'KB A',
    avatar: '',
    vectorModel: { modelId: 'model-a', model: 'bge-m3' }
  };
  const selectedB = {
    datasetId: 'ds-b',
    name: 'KB B',
    avatar: '',
    vectorModel: { modelId: 'model-b', model: 'text-embedding-3' }
  };

  it('allows multi-embedding selection, handles selectAll/backfill/fullText/explicit rerank, and blocks unconfigured default rerank', async () => {
    mocks.datasets = [
      { _id: 'folder-1', type: DatasetTypeEnum.folder, name: 'Folder', avatar: '' },
      {
        _id: 'ds-inactive',
        type: DatasetTypeEnum.dataset,
        name: 'Inactive KB',
        avatar: '',
        vectorModel: { isActive: false, modelId: 'model-off', name: 'Disabled' }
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

    // 跨模型可选 + 历史缺 vectorModel 回填 + 自动重排提示
    mocks.rowCheckboxesDisabled = [];
    mocks.datasets = [kbA, kbB];
    const legacySelected = normalizeSelectedDatasets([
      StoredSelectedDatasetSchema.parse({ datasetId: 'ds-a', name: 'KB A', avatar: '' }),
      StoredSelectedDatasetSchema.parse({ datasetId: 'ds-b', name: 'KB B', avatar: '' })
    ]);
    const markup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: legacySelected,
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );
    expect(mocks.rowCheckboxesDisabled).toEqual([false, false]);
    expect(mocks.selectAllCheckboxDisabled).toBe(false);
    expect(mocks.selectAllCheckboxChecked).toBe(true);
    expect(mocks.confirmButtonFlexShrink).toBe(0);
    expect(markup).toContain('common:core.dataset.search.multi_embedding_auto_rerank_tip');
    expect(markup).toContain('BGE-M3');
    expect(markup).toContain('Text Embedding 3');
    await mocks.confirm?.();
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

    // fullTextRecall 隐藏自动重排提示
    const fullTextMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: legacySelected,
        searchMode: DatasetSearchModeEnum.fullTextRecall,
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );
    expect(fullTextMarkup).not.toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_tip'
    );

    // 系统未配置默认重排（unconfigured）：始终展示告警并阻断确认；显式 usingReRank=true 则放行
    await loadRerankCatalog({
      version: 'v-unconfigured',
      rerankModelIds: [],
      autoRerankStatus: 'unconfigured'
    });
    const onChangeBlocked = vi.fn();
    const onCloseBlocked = vi.fn();
    mocks.toast.mockClear();
    const blockedMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: legacySelected,
        onChange: onChangeBlocked,
        onClose: onCloseBlocked
      })
    );
    expect(blockedMarkup).toContain(
      'common:core.dataset.search.multi_embedding_rerank_unconfigured_tip'
    );
    await mocks.confirm?.();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'common:core.dataset.search.multi_embedding_select_rerank_unconfigured_toast'
    });
    expect(onChangeBlocked).not.toHaveBeenCalled();
    expect(onCloseBlocked).not.toHaveBeenCalled();

    const onChangeExplicit = vi.fn();
    const onCloseExplicit = vi.fn();
    const explicitMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: legacySelected,
        usingReRank: true,
        onChange: onChangeExplicit,
        onClose: onCloseExplicit
      })
    );
    expect(explicitMarkup).not.toContain(
      'common:core.dataset.search.multi_embedding_rerank_unconfigured_tip'
    );
    await mocks.confirm?.();
    expect(onChangeExplicit).toHaveBeenCalledTimes(1);
    expect(onCloseExplicit).toHaveBeenCalledTimes(1);
  });

  it('blocks unauthorized default rerank only when newly introducing multi-embedding, while allowing collaborator edits on already multi-embedding apps', async () => {
    mocks.datasets = [kbA, kbB];
    await loadRerankCatalog({
      version: 'v-r2-only',
      rerankModelIds: ['rerank-r2'],
      defaultRerankId: 'rerank-r2',
      autoRerankStatus: 'unauthorized'
    });

    // 1. 原本为单模型，新勾选不同模型（新引入跨模型）-> unauthorized 拦截
    mocks.statefulMode = true;
    const onChangeNew = vi.fn();
    const onCloseNew = vi.fn();
    mocks.toast.mockClear();
    const renderNew = () => {
      mocks.hookIndex = 0;
      mocks.datasetRowClicks = [];
      return renderToStaticMarkup(
        React.createElement(DatasetSelectModal, {
          defaultSelectedDatasets: [selectedA],
          onChange: onChangeNew,
          onClose: onCloseNew
        })
      );
    };
    renderNew();
    mocks.datasetRowClicks[1]?.();
    const newlyMultiMarkup = renderNew();
    expect(newlyMultiMarkup).toContain(
      'common:core.dataset.search.multi_embedding_rerank_unauthorized_tip'
    );
    await mocks.confirm?.();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'common:core.dataset.search.multi_embedding_select_rerank_unauthorized_toast'
    });
    expect(onChangeNew).not.toHaveBeenCalled();

    // 2. 打开前原本已是多模型绑定（协作者微调已继承 R1 快照的应用）-> 不因 unauthorized 在前端阻断（由后端发布兜底）
    mocks.statefulMode = false;
    const onChangeCollab = vi.fn();
    const onCloseCollab = vi.fn();
    mocks.toast.mockClear();
    const collabMarkup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [selectedA, selectedB],
        onChange: onChangeCollab,
        onClose: onCloseCollab
      })
    );
    expect(collabMarkup).not.toContain(
      'common:core.dataset.search.multi_embedding_rerank_unauthorized_tip'
    );
    expect(collabMarkup).toContain('common:core.dataset.search.multi_embedding_auto_rerank_tip');
    await mocks.confirm?.();
    expect(onChangeCollab).toHaveBeenCalledTimes(1);
    expect(onCloseCollab).toHaveBeenCalledTimes(1);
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

    mocks.datasets = [kbA];
    expect(renderModal()).not.toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_tip'
    );

    mocks.datasets = [kbB];
    expect(renderModal()).toContain('common:core.dataset.search.multi_embedding_auto_rerank_tip');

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
  });

  it('allows selecting external datasets alongside native or other external datasets and shows auto-rerank tip', () => {
    const extA = {
      _id: 'ds-ext-a',
      type: DatasetTypeEnum.externalDataset,
      name: 'Dify KB',
      avatar: ''
    };
    const extB = {
      _id: 'ds-ext-b',
      type: DatasetTypeEnum.externalDataset,
      name: 'RAGFlow KB',
      avatar: ''
    };
    mocks.datasets = [kbA, extA, extB];

    const markup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [
          {
            datasetId: 'ds-a',
            name: 'KB A',
            avatar: '',
            type: DatasetTypeEnum.dataset,
            vectorModel: { modelId: 'model-a', model: 'bge-m3' }
          },
          {
            datasetId: 'ds-ext-a',
            name: 'Dify KB',
            avatar: '',
            type: DatasetTypeEnum.externalDataset,
            vectorModel: { model: '' }
          }
        ],
        searchMode: DatasetSearchModeEnum.fullTextRecall,
        onChange: mocks.onChange,
        onClose: vi.fn()
      })
    );

    expect(mocks.rowCheckboxesDisabled).toEqual([false, false, false]);
    expect(mocks.selectAllCheckboxChecked).toBe(false);
    expect(mocks.selectAllCheckboxDisabled).toBe(false);
    expect(markup).toContain('common:core.dataset.search.multi_embedding_auto_rerank_tip');
  });

  it('round-trips external dataset type across stored snapshot parsing, folder switches, save and auto-rerank detection without vectorModel', async () => {
    mocks.statefulMode = true;
    const extDataset = {
      _id: 'ds-ext-no-vec',
      type: DatasetTypeEnum.externalDataset,
      name: 'Dify KB',
      avatar: ''
    };
    // 旧快照缺少 type 且外部库无 vectorModel；新快照含 type
    const parsedSnapshots = parseSelectedDatasetSnapshots([
      StoredSelectedDatasetSchema.parse({
        datasetId: 'ds-a',
        name: 'KB A',
        avatar: '',
        type: DatasetTypeEnum.dataset,
        vectorModel: { model: 'bge-m3' }
      }),
      StoredSelectedDatasetSchema.parse({
        datasetId: 'ds-ext-no-vec',
        name: 'Dify KB',
        avatar: ''
      })
    ]);
    expect(parsedSnapshots[0].type).toBe(DatasetTypeEnum.dataset);

    const normalized = normalizeSelectedDatasets(parsedSnapshots);
    expect(normalized[0].type).toBe(DatasetTypeEnum.dataset);
    expect(normalized[0].vectorModel?.model).toBe('bge-m3');

    const onChange = vi.fn();
    const renderModal = () => {
      mocks.hookIndex = 0;
      const markup = renderToStaticMarkup(
        React.createElement(DatasetSelectModal, {
          defaultSelectedDatasets: normalized,
          onChange,
          onClose: vi.fn()
        })
      );
      mocks.lastRequestOnSuccess?.({ datasets: mocks.datasets, paths: [] });
      return markup;
    };

    // 第 1 次加载包含无 vectorModel 的外部库，验证被缓存并回填 type
    mocks.datasets = [extDataset];
    renderModal();

    // 第 2 次切目录（外部库不在当前列表），确认回填的 type 仍保留，且触发多源自动重排提示
    mocks.datasets = [kbA];
    const secondMarkup = renderModal();
    expect(secondMarkup).toContain('common:core.dataset.search.multi_embedding_auto_rerank_tip');

    await mocks.confirm?.();
    expect(onChange).toHaveBeenCalledTimes(1);
    const saved = onChange.mock.calls[0]?.[0];
    expect(saved).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          datasetId: 'ds-a',
          type: DatasetTypeEnum.dataset
        }),
        expect.objectContaining({
          datasetId: 'ds-ext-no-vec',
          type: DatasetTypeEnum.externalDataset
        })
      ])
    );

    // 用保存后的快照验证多源自动重排判定（原生 + 无 vectorModel 外部库）
    expect(hasMultipleDatasetEmbeddingModels(saved)).toBe(true);
  });

  it('blocks confirming mixed native + external datasets when default rerank model is unconfigured', async () => {
    const extDataset = {
      _id: 'ds-ext-1',
      type: DatasetTypeEnum.externalDataset,
      name: 'External KB',
      avatar: ''
    };
    mocks.datasets = [kbA, extDataset];
    await loadRerankCatalog({
      version: 'v-no-rerank',
      rerankModelIds: [],
      autoRerankStatus: 'unconfigured'
    });

    const onChange = vi.fn();
    const markup = renderToStaticMarkup(
      React.createElement(DatasetSelectModal, {
        defaultSelectedDatasets: [
          {
            datasetId: 'ds-a',
            name: 'KB A',
            avatar: '',
            type: DatasetTypeEnum.dataset,
            vectorModel: { modelId: 'model-a', model: 'bge-m3' }
          },
          {
            datasetId: 'ds-ext-1',
            name: 'External KB',
            avatar: '',
            type: DatasetTypeEnum.externalDataset,
            vectorModel: { model: '' }
          }
        ],
        onChange,
        onClose: vi.fn()
      })
    );

    expect(markup).toContain('common:core.dataset.search.multi_embedding_rerank_unconfigured_tip');
    await mocks.confirm?.();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'common:core.dataset.search.multi_embedding_select_rerank_unconfigured_toast'
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});

function passthrough({ children }: { children?: React.ReactNode }) {
  return React.createElement(React.Fragment, null, children);
}
