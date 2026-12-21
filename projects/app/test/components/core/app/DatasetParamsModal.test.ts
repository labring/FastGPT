import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DatasetSearchModeEnum,
  DatasetTagFilterLogicEnum
} from '@fastgpt/global/core/dataset/constants';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';

const mocks = vi.hoisted(() => ({
  selectAiModel: vi.fn(),
  modalProps: undefined as Record<string, unknown> | undefined,
  tagFilterRowsProps: undefined as Record<string, unknown> | undefined,
  llmModels: [] as { modelId: string; model: string; name: string }[],
  defaultModelId: undefined as string | undefined,
  defaultRerankId: undefined as string | undefined,
  getUserModelCatalog: vi.fn(),
  rerankToggle: undefined as ((event: { target: { checked: boolean } }) => void) | undefined,
  tab: 'searchMode',
  setTab: vi.fn(),
  toggle: undefined as ((event: { target: { checked: boolean } }) => void) | undefined,
  toast: vi.fn(),
  completeDisabled: undefined as boolean | undefined,
  complete: undefined as (() => void) | undefined
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (initial: unknown) =>
      initial === 'searchMode' ? [mocks.tab, mocks.setTab] : actual.useState(initial)
  };
});
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('react-hook-form', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-hook-form')>();
  return {
    ...actual,
    useForm: (...args: Parameters<typeof actual.useForm>) => {
      const form = actual.useForm(...args);
      // SSR harness 不执行挂载 effect；模拟已挂载表单，异步 handler 的 getValues 才读取最新字段。
      form.control._stateFlags.mount = true;
      return form;
    }
  };
});

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@/web/support/user/useUserStore', () => {
  const userState = { userInfo: { team: { teamId: 'team-1', tmbId: 'member-1' } } };
  return {
    useUserStore: Object.assign(
      (selector?: (state: typeof userState) => unknown) =>
        selector ? selector(userState) : userState,
      { getState: () => userState }
    )
  };
});
vi.mock('@/web/core/ai/model/catalogApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/web/core/ai/model/catalogApi')>()),
  getUserModelCatalog: mocks.getUserModelCatalog
}));
vi.mock('@/web/core/ai/model/modelData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/web/core/ai/model/modelData')>();
  return {
    ...actual,
    getModelDefault: vi.fn(async ({ modelType }) => {
      if (modelType === 'rerank') return { modelId: mocks.defaultRerankId ?? 'rerank-id' };
      return (
        mocks.llmModels.find((model) => model.modelId === mocks.defaultModelId) ??
        mocks.llmModels[0]
      );
    })
  };
});
vi.mock('@/components/Select/AIModelSelector', () => ({
  default: (props: unknown) => {
    mocks.selectAiModel(props);
    return null;
  }
}));
vi.mock('@/components/common/Textarea/MyTextarea', () => ({ default: () => null }));
vi.mock('@/components/core/dataset/DatasetTagFilterRows', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/core/dataset/DatasetTagFilterRows')>();
  return {
    ...actual,
    default: (props: Record<string, unknown>) => {
      mocks.tagFilterRowsProps = props;
      return null;
    }
  };
});
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({
    children,
    footer,
    ...rest
  }: {
    children: React.ReactNode;
    footer?: React.ReactNode;
  }) => {
    mocks.modalProps = rest;
    return React.createElement(React.Fragment, null, children, footer);
  }
}));
vi.mock('@chakra-ui/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chakra-ui/react')>();
  return {
    ...actual,
    Switch: ({ name, onChange }: { name?: string; onChange?: typeof mocks.toggle }) => {
      if (name === 'datasetSearchUsingExtensionQuery') mocks.toggle = onChange;
      if (name === 'usingReRank') mocks.rerankToggle = onChange;
      return null;
    },
    Button: ({
      children,
      onClick,
      isDisabled
    }: {
      children: React.ReactNode;
      onClick?: () => void;
      isDisabled?: boolean;
    }) => {
      if (children === 'common:Done') {
        mocks.complete = onClick;
        mocks.completeDisabled = isDisabled;
      }
      return null;
    },
    ModalBody: ({ children }: { children: React.ReactNode }) => children,
    ModalFooter: ({ children }: { children: React.ReactNode }) => children
  };
});

import DatasetParamsModal, {
  formatDatasetParamsForSubmit,
  type DatasetParamsModalFormType
} from '@/components/core/app/DatasetParamsModal';
import { ensureModelCatalog } from '@/web/core/ai/model/modelData';
import { useUserModelStore } from '@/web/core/ai/model/useUserModelStore';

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
      models: rerankModelIds.map((modelId) => ({
        modelId,
        model: modelId,
        name: modelId,
        provider: 'provider',
        type: ModelTypeEnum.rerank,
        scope: 'system' as const,
        isActive: true,
        config: {}
      })),
      providers: [],
      defaultModelIds: defaultRerankId ? { rerank: defaultRerankId } : {},
      autoRerankStatus
    }
  });
  await ensureModelCatalog({ refresh: true });
};

describe('DatasetParamsModal', () => {
  beforeEach(async () => {
    vi.stubGlobal('localStorage', {
      length: 0,
      setItem: vi.fn(),
      getItem: () => null,
      removeItem: vi.fn(),
      key: () => null
    });
    mocks.selectAiModel.mockClear();
    mocks.modalProps = undefined;
    mocks.tagFilterRowsProps = undefined;
    mocks.llmModels = [];
    mocks.defaultModelId = undefined;
    mocks.defaultRerankId = undefined;
    mocks.getUserModelCatalog.mockReset();
    useUserModelStore.getState().clearAllPersistedCaches();
    await loadRerankCatalog({
      version: 'v-default-rerank',
      rerankModelIds: ['rerank-id'],
      defaultRerankId: 'rerank-id',
      autoRerankStatus: 'available'
    });
    mocks.rerankToggle = undefined;
    mocks.complete = undefined;
    mocks.completeDisabled = undefined;
    mocks.tab = 'searchMode';
    mocks.setTab.mockClear();
    mocks.toast.mockClear();
    mocks.toggle = undefined;
  });

  it.each([undefined, 'second'])(
    'blocks an enabled empty model on confirmation instead of silently filling it (default=%s)',
    async (defaultModelId) => {
      mocks.llmModels = [
        { modelId: 'first', model: 'first-model', name: 'First' },
        { modelId: 'second', model: 'second-model', name: 'Second' }
      ];
      mocks.defaultModelId = defaultModelId;
      const onSuccess = vi.fn();
      const onClose = vi.fn();
      renderToStaticMarkup(
        React.createElement(DatasetParamsModal, {
          searchMode: DatasetSearchModeEnum.embedding,
          datasetSearchUsingExtensionQuery: true,
          datasetSearchExtensionModelId: '',
          onClose,
          onSuccess
        })
      );
      expect(mocks.completeDisabled).not.toBe(true);
      mocks.complete?.();
      await vi.waitFor(() =>
        expect(mocks.toast).toHaveBeenCalledWith({
          status: 'warning',
          title: 'common:core.workflow.check.model_required_short'
        })
      );
      expect(onSuccess).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(mocks.setTab).toHaveBeenCalledWith('queryExtension');
    }
  );

  it('writes the default model when the user enables query extension and submits that ID', async () => {
    mocks.tab = 'queryExtension';
    mocks.defaultModelId = 'default-query-model';
    mocks.llmModels = [
      { modelId: 'first-query-model', model: 'first', name: 'First' },
      { modelId: 'default-query-model', model: 'default', name: 'Default' }
    ];
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        datasetSearchUsingExtensionQuery: false,
        onClose,
        onSuccess
      })
    );
    expect(mocks.toggle).toBeDefined();
    await mocks.toggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          datasetSearchUsingExtensionQuery: true,
          datasetSearchExtensionModelId: 'default-query-model'
        })
      )
    );
    expect(onClose).toHaveBeenCalledOnce();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('preserves an existing nonempty model instead of replacing it with the default', async () => {
    mocks.tab = 'queryExtension';
    mocks.defaultModelId = 'default-query-model';
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        datasetSearchUsingExtensionQuery: true,
        datasetSearchExtensionModelId: 'selected-query-model',
        onClose: vi.fn(),
        onSuccess
      })
    );
    await mocks.toggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          datasetSearchExtensionModelId: 'selected-query-model'
        })
      )
    );
  });

  it.each([undefined, 'unavailable-default'])(
    'uses the first candidate when enabling without an available default (%s)',
    async (defaultModelId) => {
      mocks.tab = 'queryExtension';
      mocks.defaultModelId = defaultModelId;
      mocks.llmModels = [{ modelId: 'first-query-model', model: 'first', name: 'First' }];
      const onSuccess = vi.fn();
      renderToStaticMarkup(
        React.createElement(DatasetParamsModal, {
          searchMode: DatasetSearchModeEnum.embedding,
          datasetSearchUsingExtensionQuery: false,
          onClose: vi.fn(),
          onSuccess
        })
      );
      await mocks.toggle?.({ target: { checked: true } });
      mocks.complete?.();
      await vi.waitFor(() =>
        expect(onSuccess).toHaveBeenCalledWith(
          expect.objectContaining({
            datasetSearchUsingExtensionQuery: true,
            datasetSearchExtensionModelId: 'first-query-model'
          })
        )
      );
    }
  );

  it('does not fill an already-on empty query-extension selection on another checked event', async () => {
    mocks.tab = 'queryExtension';
    mocks.defaultModelId = 'first-query-model';
    mocks.llmModels = [{ modelId: 'first-query-model', model: 'first', name: 'First' }];
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        datasetSearchUsingExtensionQuery: true,
        onClose: vi.fn(),
        onSuccess
      })
    );
    await mocks.toggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalled());
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('warns and keeps the modal open if enabling cannot find a default', async () => {
    mocks.tab = 'queryExtension';
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        datasetSearchUsingExtensionQuery: false,
        onClose,
        onSuccess
      })
    );
    await mocks.toggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledOnce());
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('allows confirmation without a model when query extension is disabled', async () => {
    mocks.tab = 'queryExtension';
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        datasetSearchUsingExtensionQuery: true,
        onClose: vi.fn(),
        onSuccess
      })
    );
    await mocks.toggle?.({ target: { checked: false } });
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          datasetSearchUsingExtensionQuery: false
        })
      )
    );
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('uses the rerank model type for the rerank selector', () => {
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: true,
        rerankModelId: 'rerank-id',
        rerankWeight: 0.5,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );

    expect(mocks.selectAiModel).toHaveBeenCalledWith(
      expect.objectContaining({
        modelType: ModelTypeEnum.rerank,
        value: 'rerank-id'
      })
    );
  });

  it('does not fill an already enabled empty rerank model when opening the modal', () => {
    mocks.defaultRerankId = 'rerank-id';
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: true,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(mocks.selectAiModel).toHaveBeenCalledWith(
      expect.objectContaining({
        modelType: ModelTypeEnum.rerank,
        value: undefined
      })
    );
  });

  it('preserves a saved legacy rerank selection without replacing it with a default', () => {
    mocks.defaultRerankId = 'other-default';
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: true,
        rerankModel: 'rerank-model',
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(mocks.selectAiModel).toHaveBeenCalledWith(
      expect.objectContaining({
        modelType: ModelTypeEnum.rerank,
        value: 'rerank-model'
      })
    );
  });

  it('writes and submits the default only when rerank is switched on', async () => {
    mocks.defaultRerankId = 'rerank-id';
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        onClose: vi.fn(),
        onSuccess
      })
    );
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ usingReRank: false, rerankModelId: undefined })
      )
    );
    onSuccess.mockClear();
    await mocks.rerankToggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ usingReRank: true, rerankModelId: 'rerank-id' })
      )
    );
  });

  it('preserves a nonempty rerank selection when toggling the feature', async () => {
    mocks.defaultRerankId = 'rerank-id';
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        rerankModelId: 'saved-id',
        onClose: vi.fn(),
        onSuccess
      })
    );
    await mocks.rerankToggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ usingReRank: true, rerankModelId: 'saved-id' })
      )
    );
  });

  it('delegates scrolling to the tab content container and enables portal popovers in limit tab tag filter', () => {
    mocks.tab = 'limit';
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        showTagFilter: true,
        datasetIds: ['ds-1'],
        collectionFilterMatch: {
          logic: DatasetTagFilterLogicEnum.AND,
          conditions: [],
          open: true
        },
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );

    expect(mocks.modalProps).toEqual(
      expect.objectContaining({
        bodyStyles: {
          overflow: 'hidden',
          px: 0
        }
      })
    );
    expect(mocks.tagFilterRowsProps).toEqual(
      expect.objectContaining({
        usePortal: true,
        datasetIds: ['ds-1']
      })
    );
  });

  it('normalizes a cleared rerank candidate num on submit', () => {
    const clearedForm: Record<string, unknown> = {
      searchMode: DatasetSearchModeEnum.embedding,
      rerankCandidateNum: ''
    };
    expect(Reflect.apply(formatDatasetParamsForSubmit, undefined, [clearedForm])).toMatchObject({
      rerankCandidateNum: 100
    });

    expect(
      formatDatasetParamsForSubmit({
        searchMode: DatasetSearchModeEnum.embedding,
        rerankCandidateNum: 20
      } as DatasetParamsModalFormType)
    ).toMatchObject({ rerankCandidateNum: 20 });
  });

  it('shows automatic rerank description for multi-embedding non-fullText mode when rerank switch is off', async () => {
    const autoHtml = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        hasMultiEmbeddingModels: true,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(autoHtml).toContain('common:core.dataset.search.auto_rerank_label');
    expect(autoHtml).toContain('common:core.dataset.search.multi_embedding_auto_rerank_desc');

    const fullTextHtml = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.fullTextRecall,
        usingReRank: false,
        hasMultiEmbeddingModels: true,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(fullTextHtml).not.toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_desc'
    );

    // 未部署重排模型（usingReRank 为 undefined，即 !showReRank）时不展示矛盾的“自动使用默认重排模型融合”提示
    const noRerankDeployedHtml = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: undefined,
        hasMultiEmbeddingModels: true,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(noRerankDeployedHtml).toContain('common:core.ai.Not deploy rerank model');
    expect(noRerankDeployedHtml).not.toContain('common:core.dataset.search.auto_rerank_label');
    expect(noRerankDeployedHtml).not.toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_desc'
    );

    // 成员无全局默认 R1 权限、仅有次选 R2 权限（autoRerankStatus=unauthorized）+ usingReRank=false：
    // 展示无权告警并在点击完成时阻断保存，仍保持隐藏无效的最低相关度阈值。
    await loadRerankCatalog({
      version: 'v-r2-only',
      rerankModelIds: ['rerank-r2'],
      defaultRerankId: 'rerank-r2',
      autoRerankStatus: 'unauthorized'
    });
    const onSuccessUnauth = vi.fn();
    mocks.toast.mockClear();
    const r2OnlySearchTabHtml = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        similarity: 0.6,
        hasMultiEmbeddingModels: true,
        onClose: vi.fn(),
        onSuccess: onSuccessUnauth
      })
    );
    expect(r2OnlySearchTabHtml).not.toContain('common:core.dataset.search.auto_rerank_label');
    expect(r2OnlySearchTabHtml).toContain('common:core.dataset.search.rerank_required_label');
    expect(r2OnlySearchTabHtml).toContain(
      'common:core.dataset.search.multi_embedding_rerank_unauthorized_desc'
    );
    await mocks.complete?.();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'dataset:search_default_rerank_unauthorized'
    });
    expect(onSuccessUnauth).not.toHaveBeenCalled();

    // 系统未配置默认重排（autoRerankStatus=unconfigured）+ usingReRank=false：展示未配置告警并阻断保存
    await loadRerankCatalog({
      version: 'v-unconfigured',
      rerankModelIds: [],
      autoRerankStatus: 'unconfigured'
    });
    const onSuccessUnconfigured = vi.fn();
    mocks.toast.mockClear();
    const unconfiguredSearchTabHtml = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        similarity: 0.6,
        hasMultiEmbeddingModels: true,
        onClose: vi.fn(),
        onSuccess: onSuccessUnconfigured
      })
    );
    expect(unconfiguredSearchTabHtml).toContain(
      'common:core.dataset.search.multi_embedding_rerank_unconfigured_desc'
    );
    await mocks.complete?.();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'warning',
      title: 'dataset:search_default_rerank_not_configured'
    });
    expect(onSuccessUnconfigured).not.toHaveBeenCalled();

    mocks.tab = 'limit';
    const r2OnlyLimitTabHtml = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        similarity: 0.6,
        hasMultiEmbeddingModels: true,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(r2OnlyLimitTabHtml).toContain('common:core.dataset.search.No support similarity');
  });
});
