import SearchParamsTip from '@/components/core/dataset/SearchParamsTip';
import { ensureModelCatalog } from '@/web/core/ai/model/modelData';
import { useUserModelStore } from '@/web/core/ai/model/useUserModelStore';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loading: false,
  error: false,
  getUserModelCatalog: vi.fn()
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
vi.mock('@/web/core/ai/model/useModelSummary', () => ({
  useModelSummary: ({ modelId }: { modelId?: string }) => ({
    loading: mocks.loading,
    error: mocks.error,
    detail: !modelId
      ? undefined
      : modelId === 'active'
        ? { modelId, status: 'active', name: 'Active model' }
        : modelId === 'inactive'
          ? { modelId, status: 'disabled', name: 'Old model' }
          : modelId === 'forbidden'
            ? { modelId, status: 'forbidden', name: 'Restricted model' }
            : { modelId, status: 'deleted' }
  })
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { model: string }) =>
      key === 'common:model_disabled'
        ? `${values?.model}已停用`
        : key === 'common:model_delisted'
          ? '该模型已下架'
          : key === 'common:model_forbidden'
            ? `无权使用 ${values?.model}`
            : key
  })
}));
vi.mock('@chakra-ui/react', () => {
  const Element = ({ children, color }: { children: React.ReactNode; color?: string }) =>
    React.createElement('div', { 'data-color': color }, children);
  return {
    Flex: Element,
    Box: Element,
    Spinner: () => React.createElement('span', { 'data-spinner': true }),
    Table: Element,
    Thead: Element,
    Tbody: Element,
    Tr: Element,
    Th: Element,
    Td: Element,
    TableContainer: Element
  };
});
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
// 此处只验证模型状态展示，将 Tooltip 隔离为透明的 UI 容器。
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children: React.ReactNode }) => children
}));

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

describe('SearchParamsTip', () => {
  beforeEach(async () => {
    vi.stubGlobal('localStorage', {
      length: 0,
      setItem: vi.fn(),
      getItem: () => null,
      removeItem: vi.fn(),
      key: () => null
    });
    mocks.loading = false;
    mocks.error = false;
    mocks.getUserModelCatalog.mockReset();
    useUserModelStore.getState().clearAllPersistedCaches();
    await loadRerankCatalog({
      version: 'v-default-rerank',
      rerankModelIds: ['default-rerank'],
      defaultRerankId: 'default-rerank',
      autoRerankStatus: 'available'
    });
  });
  const render = (queryExtensionModel?: string, usingExtensionQuery = true) =>
    renderToStaticMarkup(
      React.createElement(SearchParamsTip, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingExtensionQuery,
        queryExtensionModel
      })
    );
  it('shows the selected model without a default or legacy-name fallback', () => {
    expect(render('active')).toContain('Active model');
    expect(render()).toContain('common:not_model_config');
    expect(render()).not.toContain('Active model');
    expect(render('legacy-active')).toContain('该模型已下架');
  });
  it('shows disabled and delisted models in red', () => {
    expect(render('inactive')).toContain('data-color="red.500"');
    expect(render('inactive')).toContain('Old model已停用');
    expect(render('deleted')).toContain('data-color="red.500">该模型已下架');
    expect(render('forbidden')).toContain('data-color="red.500"');
    expect(render('forbidden')).toContain('无权使用 Restricted model');
  });
  it('does not confuse loading or a disabled feature with delisted state', () => {
    mocks.loading = true;
    expect(render('active')).toContain('common:model_loading_label');
    expect(render('active')).not.toContain('data-spinner');
    expect(render('active')).not.toContain('该模型已下架');
    expect(render('active', false)).toContain('common:core.app.whisper.Close');
  });
  it('shows request failure without claiming the model was deleted', () => {
    mocks.error = true;
    expect(render('active')).toContain('common:model_detail_load_failed');
    expect(render('active')).not.toContain('该模型已下架');
  });
  it('shows automatic rerank label and hides similarity filter for multi-embedding non-fullText search when usingReRank is off', async () => {
    const autoMarkup = renderToStaticMarkup(
      React.createElement(SearchParamsTip, {
        searchMode: DatasetSearchModeEnum.embedding,
        similarity: 0.6,
        usingReRank: false,
        hasMultiEmbeddingModels: true
      })
    );
    expect(autoMarkup).toContain('common:core.dataset.search.auto_rerank_label');
    expect(autoMarkup).toContain('common:core.dataset.search.Nonsupport');

    const fullTextMarkup = renderToStaticMarkup(
      React.createElement(SearchParamsTip, {
        searchMode: DatasetSearchModeEnum.fullTextRecall,
        usingReRank: false,
        hasMultiEmbeddingModels: true
      })
    );
    expect(fullTextMarkup).not.toContain('common:core.dataset.search.auto_rerank_label');
    expect(fullTextMarkup).toContain('common:core.app.whisper.Close');

    // 成员无全局默认 R1 权限（autoRerankStatus=unauthorized）+ usingReRank=false：
    // 展示“需配置重排”告警态，仍隐藏无效的最低相关度阈值。
    await loadRerankCatalog({
      version: 'v-r2-only',
      rerankModelIds: ['rerank-r2'],
      defaultRerankId: 'rerank-r2',
      autoRerankStatus: 'unauthorized'
    });
    const r2OnlyMarkup = renderToStaticMarkup(
      React.createElement(SearchParamsTip, {
        searchMode: DatasetSearchModeEnum.embedding,
        similarity: 0.6,
        usingReRank: false,
        hasMultiEmbeddingModels: true
      })
    );
    expect(r2OnlyMarkup).not.toContain('common:core.dataset.search.auto_rerank_label');
    expect(r2OnlyMarkup).toContain('common:core.dataset.search.rerank_required_label');
    expect(r2OnlyMarkup).toContain('common:core.dataset.search.Nonsupport');

    // 系统未配置默认重排（autoRerankStatus=unconfigured）+ usingReRank=false：同样展示“需配置重排”告警态
    await loadRerankCatalog({
      version: 'v-unconfigured',
      rerankModelIds: [],
      autoRerankStatus: 'unconfigured'
    });
    const unconfiguredMarkup = renderToStaticMarkup(
      React.createElement(SearchParamsTip, {
        searchMode: DatasetSearchModeEnum.embedding,
        similarity: 0.6,
        usingReRank: false,
        hasMultiEmbeddingModels: true
      })
    );
    expect(unconfiguredMarkup).toContain('common:core.dataset.search.rerank_required_label');
  });
});
