import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelReferenceSourcesResponse } from '@fastgpt/global/openapi/core/ai/model/references';
import { getModelTestDefaults } from '@test/modelCache';
import {
  getInvalidModelImpactExists,
  getModelImpactExists,
  getModelReferenceSources
} from '@/web/core/ai/model/api';
import { loadModelReferenceStatus } from '@/pageComponents/model/ReplaceModelsModal';

vi.mock('@/web/core/ai/model/api', () => ({
  getInvalidModelImpactExists: vi.fn(),
  getInvalidModelImpactSummary: vi.fn(),
  getModelImpactExists: vi.fn(),
  getModelImpactSummary: vi.fn(),
  getModelReferenceSources: vi.fn(),
  postReplaceModelReferences: vi.fn()
}));

const makeSources = (
  models: Array<{ modelId: string; isActive?: boolean; isUpcomingDeprecation?: boolean }>
): ModelReferenceSourcesResponse => {
  const { llm } = getModelTestDefaults();
  if (!llm) throw new Error('Expected the default LLM test fixture');
  return {
    models: models.map((item) => ({
      ...llm,
      model: item.modelId,
      name: item.modelId,
      ...item
    })),
    providers: []
  };
};

describe('loadModelReferenceStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('skips the disabled exists query when no invalid references exist', async () => {
    vi.mocked(getModelReferenceSources).mockResolvedValue(
      makeSources([
        { modelId: 'disabled-1', isActive: false },
        { modelId: 'upcoming-1', isActive: true, isUpcomingDeprecation: true },
        { modelId: 'active-1', isActive: true }
      ])
    );
    vi.mocked(getInvalidModelImpactExists).mockResolvedValue({ exists: false });
    vi.mocked(getModelImpactExists).mockResolvedValue({ exists: true });

    const status = await loadModelReferenceStatus();

    expect(getInvalidModelImpactExists).toHaveBeenCalledTimes(1);
    expect(getModelImpactExists).toHaveBeenCalledTimes(1);
    expect(getModelImpactExists).toHaveBeenCalledWith({ modelIds: ['upcoming-1'] });
    expect(status.badges).toEqual({ invalid: false, disabled: false, upcoming: true });
    expect(status.hasAnyBadge).toBe(true);
  });

  it('queries disabled models only when invalid references exist and aggregates badges', async () => {
    vi.mocked(getModelReferenceSources).mockResolvedValue(
      makeSources([
        { modelId: 'disabled-1', isActive: false },
        { modelId: 'disabled-upcoming', isActive: false, isUpcomingDeprecation: true },
        { modelId: 'active-1', isActive: true }
      ])
    );
    vi.mocked(getInvalidModelImpactExists).mockResolvedValue({ exists: true });
    vi.mocked(getModelImpactExists).mockResolvedValue({ exists: true });

    const status = await loadModelReferenceStatus();

    expect(getInvalidModelImpactExists).toHaveBeenCalledTimes(1);
    expect(getModelImpactExists).toHaveBeenCalledTimes(1);
    expect(getModelImpactExists).toHaveBeenCalledWith({
      modelIds: ['disabled-1', 'disabled-upcoming']
    });
    expect(status.badges).toEqual({ invalid: true, disabled: true, upcoming: false });
    expect(status.hasAnyBadge).toBe(true);
  });
});
