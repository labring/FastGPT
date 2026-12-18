import SearchParamsTip from '@/components/core/dataset/SearchParamsTip';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loading: false,
  error: false,
  defaultRerankModel: { modelId: 'default-rerank', name: 'Default Rerank' } as
    | { modelId: string; name?: string }
    | undefined,
  useModelDefaultCalls: [] as Array<{ enabled: boolean; modelType: ModelTypeEnum }>
}));
vi.mock('@/web/core/ai/model/useModelDefault', () => ({
  useModelDefault: (args: { enabled: boolean; modelType: ModelTypeEnum }) => {
    mocks.useModelDefaultCalls.push(args);
    return {
      model: args.enabled ? mocks.defaultRerankModel : undefined,
      loaded: args.enabled
    };
  }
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

describe('SearchParamsTip', () => {
  beforeEach(() => {
    mocks.loading = false;
    mocks.error = false;
    mocks.defaultRerankModel = { modelId: 'default-rerank', name: 'Default Rerank' };
    mocks.useModelDefaultCalls = [];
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
  it('shows automatic rerank label and hides similarity filter for multi-embedding non-fullText search when usingReRank is off', () => {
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

    // 空重排模型目录（无可用默认重排模型）+ usingReRank=false：不展示“自动”，仍隐藏无效的最低相关度阈值。
    mocks.defaultRerankModel = undefined;
    mocks.useModelDefaultCalls = [];
    const emptyCatalogMarkup = renderToStaticMarkup(
      React.createElement(SearchParamsTip, {
        searchMode: DatasetSearchModeEnum.embedding,
        similarity: 0.6,
        usingReRank: false,
        hasMultiEmbeddingModels: true
      })
    );
    expect(mocks.useModelDefaultCalls.at(-1)).toEqual({
      enabled: true,
      modelType: ModelTypeEnum.rerank
    });
    expect(emptyCatalogMarkup).not.toContain('common:core.dataset.search.auto_rerank_label');
    expect(emptyCatalogMarkup).toContain('common:core.app.whisper.Close');
    expect(emptyCatalogMarkup).toContain('common:core.dataset.search.Nonsupport');
  });
});
