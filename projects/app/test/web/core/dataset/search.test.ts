import { describe, expect, it } from 'vitest';
import { isAutoDatasetReRank, isSingleExternalDatasetOnly } from '@/web/core/dataset/search';

describe('isSingleExternalDatasetOnly', () => {
  it('returns true only when exactly one external dataset is selected', () => {
    expect(isSingleExternalDatasetOnly([])).toBe(false);
    expect(isSingleExternalDatasetOnly(undefined)).toBe(false);
    expect(isSingleExternalDatasetOnly([{ type: 'dataset' }])).toBe(false);
    expect(isSingleExternalDatasetOnly([{ type: 'externalDataset' }])).toBe(true);
    expect(isSingleExternalDatasetOnly([{ type: 'dataset' }, { type: 'externalDataset' }])).toBe(
      false
    );
    expect(
      isSingleExternalDatasetOnly([{ type: 'externalDataset' }, { type: 'externalDataset' }])
    ).toBe(false);
  });
});

describe('isAutoDatasetReRank', () => {
  it('shows automatic reranking for mixed full text sources, but not native full text or explicit rerank', () => {
    const fullText = { searchMode: 'fullTextRecall', hasMultiEmbeddingModels: true } as const;
    expect(isAutoDatasetReRank(fullText)).toBe(false);
    expect(isAutoDatasetReRank({ ...fullText, hasExternalDataset: true })).toBe(true);
    expect(isAutoDatasetReRank({ ...fullText, hasExternalDataset: true, usingReRank: true })).toBe(
      false
    );
  });
});
