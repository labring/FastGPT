import { describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { getPersonalReplacementModelType } from '@/pageComponents/model/personalReplacement';
import { GET } from '@/web/common/api/request';
import {
  getModelImpactSummary,
  getModelIssues,
  getModelReferenceSources
} from '@/web/core/ai/model/api';

vi.mock('@/web/common/api/request', () => ({
  DELETE: vi.fn(),
  GET: vi.fn(),
  POST: vi.fn(),
  PUT: vi.fn()
}));

describe('model references response boundary', () => {
  it('keeps a future issue visible without making an index replacement available', async () => {
    const issue = { modelId: 'old-embedding', status: 'disabled', slot: 'embedding' };
    vi.mocked(GET).mockResolvedValueOnce({
      total: 1,
      resources: [
        {
          id: 'dataset-1',
          name: 'Knowledge base',
          type: 'dataset',
          issues: [issue, { ...issue, modelId: 'future-model', status: 'future_status' }]
        }
      ],
      models: [],
      embeddingDatasetCount: 1
    });

    const { resources } = await getModelIssues({ category: 'dataset', pageNum: 1, pageSize: 30 });
    const [knownIssue, futureIssue] = resources[0].issues;
    expect(getPersonalReplacementModelType('dataset', knownIssue)).toBe(ModelTypeEnum.embedding);
    expect(futureIssue).toMatchObject({ modelId: 'future-model', status: UNKNOWN_ENUM_VALUE });
    expect(getPersonalReplacementModelType('dataset', futureIssue)).toBeUndefined();
  });

  it('normalizes future replacement source types and scopes', async () => {
    vi.mocked(GET).mockResolvedValueOnce({
      models: [
        {
          modelId: 'future-model',
          name: 'Future model',
          provider: 'provider',
          scope: 'future_scope',
          type: 'future_type',
          isActive: false
        }
      ],
      providers: []
    });

    const { models } = await getModelReferenceSources();
    expect(models).toMatchObject([
      { modelId: 'future-model', scope: UNKNOWN_ENUM_VALUE, type: UNKNOWN_ENUM_VALUE }
    ]);
  });

  it('preserves impact counts for future statuses', async () => {
    vi.mocked(GET).mockResolvedValueOnce({
      items: [
        {
          modelId: 'future-model',
          name: 'Future model',
          source: ModelScopeEnum.system,
          status: 'future_status',
          type: ModelTypeEnum.llm,
          appCount: 1,
          datasetCount: 0
        }
      ],
      appCount: 1,
      datasetCount: 0,
      embeddingDatasetCount: 0
    });

    const result = await getModelImpactSummary({ modelIds: ['future-model'] });
    expect(result.items).toMatchObject([
      { modelId: 'future-model', status: UNKNOWN_ENUM_VALUE, appCount: 1 }
    ]);
  });
});
