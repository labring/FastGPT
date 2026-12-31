import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { serviceEnv } from '@fastgpt/service/env';

const mocks = vi.hoisted(() => ({
  reRankRecall: vi.fn(),
  runtimeConfig: vi.fn()
}));

vi.mock('@fastgpt/service/core/dataset/synonym/service', () => ({
  getDatasetSynonymRuntimeConfig: mocks.runtimeConfig
}));
vi.mock('@fastgpt/service/core/ai/rerank', () => ({
  reRankRecall: mocks.reRankRecall
}));

import { rerankDatasetWithSynonyms } from '@fastgpt/service/core/dataset/synonym/rerank';

const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
const matcher = {
  hasMappings: true,
  transform: (text: string) => ({
    transformedText: text.replaceAll('alias', 'standard'),
    usedMappings: []
  })
};
const documents = [{ id: 'a', datasetId: 'd1', text: 'plain text' }];

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
  mocks.runtimeConfig.mockResolvedValue({
    config: { enabled: true, version: 2 },
    active: { version: 2, matcher }
  });
  mocks.reRankRecall.mockResolvedValue({ results: [{ id: 'a', score: 0.2 }], inputTokens: 10 });
});

afterAll(() => {
  Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: originalDatasetSynonymEnabled });
});

describe('rerankDatasetWithSynonyms', () => {
  it('prepares synonym text without waiting for the baseline rerank to finish', async () => {
    let resolveBaseline!: (value: {
      results: { id: string; score: number }[];
      inputTokens: number;
    }) => void;
    mocks.reRankRecall
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveBaseline = resolve;
        })
      )
      .mockResolvedValueOnce({ results: [{ id: 'a', score: 0.9 }], inputTokens: 8 });

    const onSynonymRerankResult = vi.fn();
    const onUsage = vi.fn();
    const resultPromise = rerankDatasetWithSynonyms({
      onUsage,
      teamId: 't1',
      query: 'alias',
      documents,
      onSynonymRerankResult
    });
    // 基线 rerank 尚未返回时，同义词准备阶段已经启动。
    await vi.waitFor(() => expect(mocks.runtimeConfig).toHaveBeenCalled());
    resolveBaseline({ results: [{ id: 'a', score: 0.2 }], inputTokens: 10 });
    const result = await resultPromise;

    expect(onSynonymRerankResult).toHaveBeenCalledWith({ triggered: true, failed: false });
    expect(result.inputTokens).toBe(18);
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(18);
    expect(result.results).toEqual([{ id: 'a', score: 0.9 }]);
    expect(mocks.reRankRecall).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        query: 'standard',
        documents: [{ id: 'a', text: 'plain text' }]
      })
    );
  });

  it('keeps the baseline score as a floor for unchanged documents', async () => {
    mocks.reRankRecall.mockResolvedValueOnce({
      results: [{ id: 'a', score: 0.9 }],
      inputTokens: 10
    });
    mocks.reRankRecall.mockResolvedValueOnce({
      results: [{ id: 'a', score: 0.1 }],
      inputTokens: 8
    });

    const result = await rerankDatasetWithSynonyms({ teamId: 't1', query: 'alias', documents });

    expect(result.results).toEqual([{ id: 'a', score: 0.9 }]);
    expect(result.inputTokens).toBe(18);
  });

  it('propagates baseline failures', async () => {
    mocks.reRankRecall.mockRejectedValueOnce(new Error('rerank down'));
    await expect(
      rerankDatasetWithSynonyms({ teamId: 't1', query: 'alias', documents })
    ).rejects.toThrow('rerank down');
  });

  it('skips the second pass when nothing changes or synonyms are disabled', async () => {
    mocks.runtimeConfig.mockResolvedValue({
      config: { enabled: true, version: 2 },
      active: {
        version: 2,
        matcher: {
          hasMappings: true,
          transform: (text: string) => ({ transformedText: text, usedMappings: [] })
        }
      }
    });
    await rerankDatasetWithSynonyms({ teamId: 't1', query: 'alias', documents });
    expect(mocks.reRankRecall).toHaveBeenCalledTimes(1);

    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
    await rerankDatasetWithSynonyms({ teamId: 't1', query: 'alias', documents });
    expect(mocks.reRankRecall).toHaveBeenCalledTimes(2);
  });

  it('reports failed=true via onSynonymRerankResult when second pass rerank fails silently', async () => {
    mocks.reRankRecall
      .mockResolvedValueOnce({ results: [{ id: 'a', score: 0.8 }], inputTokens: 10 })
      .mockImplementationOnce(async ({ onPartialUsage }) => {
        onPartialUsage(7);
        throw new Error('second pass timeout');
      });
    const onUsage = vi.fn();
    const onSynonymRerankResult = vi.fn();

    const result = await rerankDatasetWithSynonyms({
      onUsage,
      teamId: 't1',
      query: 'alias',
      documents,
      onSynonymRerankResult
    });

    expect(result.results).toEqual([{ id: 'a', score: 0.8 }]);
    expect(result.inputTokens).toBe(17);
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(17);
    expect(onSynonymRerankResult).toHaveBeenCalledWith({ triggered: true, failed: true });
  });

  it('reports failed=true when per-dataset synonym config load throws or second pass returns empty results', async () => {
    // 1. Per-dataset config load error silently falls back to baseline
    mocks.runtimeConfig.mockRejectedValueOnce(new Error('mongo read timeout'));
    const onConfigErr = vi.fn();
    const res1 = await rerankDatasetWithSynonyms({
      teamId: 't1',
      query: 'alias',
      documents,
      onSynonymRerankResult: onConfigErr
    });
    expect(res1.results).toEqual([{ id: 'a', score: 0.2 }]);
    expect(onConfigErr).toHaveBeenCalledWith({ triggered: false, failed: true });

    // 2. Second pass returns empty results list without throwing
    mocks.runtimeConfig.mockResolvedValueOnce({
      config: { enabled: true, version: 2 },
      active: { version: 2, matcher }
    });
    mocks.reRankRecall
      .mockResolvedValueOnce({ results: [{ id: 'a', score: 0.7 }], inputTokens: 10 })
      .mockResolvedValueOnce({ results: [], inputTokens: 0 });
    const onEmptyPass = vi.fn();
    const res2 = await rerankDatasetWithSynonyms({
      teamId: 't1',
      query: 'alias',
      documents,
      onSynonymRerankResult: onEmptyPass
    });
    expect(res2.results).toEqual([{ id: 'a', score: 0.7 }]);
    expect(onEmptyPass).toHaveBeenCalledWith({ triggered: true, failed: true });
  });

  it('returns empty results immediately when stopSignal is already aborted', async () => {
    const stopController = new AbortController();
    stopController.abort();

    const result = await rerankDatasetWithSynonyms({
      teamId: 't1',
      query: 'alias',
      documents,
      stopSignal: stopController.signal
    });

    expect(result).toEqual({ results: [], inputTokens: 0 });
    expect(mocks.reRankRecall).not.toHaveBeenCalled();
  });

  it('passes stopSignal to reRankRecall and skips second pass when aborted during baseline', async () => {
    const stopController = new AbortController();
    mocks.reRankRecall.mockImplementationOnce(async ({ signal }: { signal?: AbortSignal }) => {
      expect(signal).toBe(stopController.signal);
      stopController.abort();
      return { results: [{ id: 'a', score: 0.4 }], inputTokens: 6 };
    });

    const result = await rerankDatasetWithSynonyms({
      teamId: 't1',
      query: 'alias',
      documents,
      stopSignal: stopController.signal
    });

    expect(result).toEqual({ results: [{ id: 'a', score: 0.4 }], inputTokens: 6 });
    expect(mocks.reRankRecall).toHaveBeenCalledTimes(1);
  });
});
