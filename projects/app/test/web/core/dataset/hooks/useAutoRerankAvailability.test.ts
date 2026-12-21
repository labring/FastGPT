import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';

const mocks = vi.hoisted(() => ({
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

import {
  ensureModelCatalog,
  getAutoRerankStatus,
  getModelDefault,
  peekAutoRerankStatus
} from '@/web/core/ai/model/modelData';
import { useUserModelStore } from '@/web/core/ai/model/useUserModelStore';
import { useAutoRerankAvailability } from '@/web/core/dataset/hooks/useAutoRerankAvailability';

const renderHookResult = (props: Parameters<typeof useAutoRerankAvailability>[0]) => {
  let latest: ReturnType<typeof useAutoRerankAvailability> | undefined;
  const Probe = () => {
    latest = useAutoRerankAvailability(props);
    return null;
  };
  renderToStaticMarkup(React.createElement(Probe));
  if (!latest) throw new Error('Expected hook result');
  return latest;
};

describe('useAutoRerankAvailability', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      length: 0,
      setItem: vi.fn(),
      getItem: () => null,
      removeItem: vi.fn(),
      key: () => null
    });
    mocks.getUserModelCatalog.mockReset();
    useUserModelStore.getState().clearAllPersistedCaches();
  });

  it('reports unauthorized block reason when member only has secondary rerank R2 while preserving explicit R2 fallback in getModelDefault', async () => {
    mocks.getUserModelCatalog.mockResolvedValueOnce({
      version: 'v-r2-only',
      data: {
        models: [
          {
            modelId: 'rerank-r2',
            model: 'bge-reranker-r2',
            name: 'Rerank R2',
            provider: 'provider',
            type: ModelTypeEnum.rerank,
            scope: 'system',
            isActive: true,
            config: {}
          }
        ],
        providers: [],
        defaultModelIds: { rerank: 'rerank-r2' },
        autoRerankStatus: 'unauthorized'
      }
    });
    await ensureModelCatalog({ refresh: true });

    // 显式选模默认模型仍保留成员内 R2 回退。
    expect(await getModelDefault({ modelType: ModelTypeEnum.rerank })).toMatchObject({
      modelId: 'rerank-r2'
    });
    expect(await getAutoRerankStatus()).toBe('unauthorized');
    expect(peekAutoRerankStatus()).toBe('unauthorized');

    expect(
      renderHookResult({
        hasMultiEmbeddingModels: true,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      })
    ).toMatchObject({
      isCandidate: true,
      autoRerankStatus: 'unauthorized',
      hasDefaultRerankModel: false,
      isAutoReRank: false,
      autoRerankBlockReason: 'unauthorized'
    });
  });

  it('reports unconfigured block reason when system has no default rerank model', async () => {
    mocks.getUserModelCatalog.mockResolvedValueOnce({
      version: 'v-unconfigured',
      data: {
        models: [],
        providers: [],
        defaultModelIds: {},
        autoRerankStatus: 'unconfigured'
      }
    });
    await ensureModelCatalog({ refresh: true });

    expect(
      renderHookResult({
        hasMultiEmbeddingModels: true,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      })
    ).toMatchObject({
      isCandidate: true,
      autoRerankStatus: 'unconfigured',
      hasDefaultRerankModel: false,
      isAutoReRank: false,
      autoRerankBlockReason: 'unconfigured'
    });
  });

  it('returns isAutoReRank=true only when catalog marks autoRerankStatus=available and search is a multi-embedding non-fullText candidate', async () => {
    mocks.getUserModelCatalog.mockResolvedValueOnce({
      version: 'v-r1-ok',
      data: {
        models: [
          {
            modelId: 'rerank-r1',
            model: 'bge-reranker-r1',
            name: 'Rerank R1',
            provider: 'provider',
            type: ModelTypeEnum.rerank,
            scope: 'system',
            isActive: true,
            config: {}
          }
        ],
        providers: [],
        defaultModelIds: { rerank: 'rerank-r1' },
        autoRerankStatus: 'available'
      }
    });
    await ensureModelCatalog({ refresh: true });

    expect(
      renderHookResult({
        hasMultiEmbeddingModels: true,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      })
    ).toMatchObject({
      isCandidate: true,
      autoRerankStatus: 'available',
      hasDefaultRerankModel: true,
      isAutoReRank: true,
      autoRerankBlockReason: undefined
    });

    expect(
      renderHookResult({
        hasMultiEmbeddingModels: true,
        searchMode: DatasetSearchModeEnum.fullTextRecall,
        usingReRank: false
      })
    ).toMatchObject({
      isCandidate: false,
      hasDefaultRerankModel: false,
      isAutoReRank: false,
      autoRerankBlockReason: undefined
    });
  });
});
