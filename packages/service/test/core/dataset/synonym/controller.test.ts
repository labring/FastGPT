import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { serviceEnv } from '@fastgpt/service/env';
import { datasetSynonymService } from '@fastgpt/service/core/dataset/synonym/service';
import {
  cleanupUnusedDatasetSynonymMappings,
  searchDatasetSynonymMappings
} from '@fastgpt/service/core/dataset/synonym/controller';

const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;

describe('dataset synonym controller', () => {
  beforeEach(() => {
    serviceEnv.DATASET_SYNONYM_ENABLED = false;
    (global as any).systemInstanceConfig = createDefaultInstanceConfig();
    vi.clearAllMocks();
  });

  afterAll(() => {
    serviceEnv.DATASET_SYNONYM_ENABLED = originalDatasetSynonymEnabled;
  });

  it('cleanupUnusedDatasetSynonymMappings returns early without querying MongoDB when disabled', async () => {
    const findConfig = vi.spyOn(datasetSynonymService, 'getConfig');
    await cleanupUnusedDatasetSynonymMappings({ teamId: 'team-id', datasetId: 'dataset-id' });
    expect(findConfig).not.toHaveBeenCalled();
  });

  it('searches the requested offset, including zero, and falls back to page numbers', async () => {
    (global as any).systemInstanceConfig.feature.datasetSynonymEnabled = true;
    serviceEnv.DATASET_SYNONYM_ENABLED = true;
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const config = await datasetSynonymService.createConfig({
      data: { teamId, datasetId, version: 2 }
    });
    await datasetSynonymService.createMappings({
      items: ['alpha', 'beta', 'gamma'].map((term) => ({
        teamId,
        datasetId,
        synonymFileId: config._id,
        fileVersion: config.version,
        standardizedTerm: term,
        normalizedStandardizedTerm: term,
        synonymTerms: [],
        normalizedSynonymTerms: [],
        allTerms: term,
        fingerprint: term
      }))
    });

    for (const { pagination, expected } of [
      { pagination: { pageNum: 2 }, expected: 'beta' },
      { pagination: { pageNum: 2, offset: 0 }, expected: 'alpha' },
      { pagination: { offset: 2 }, expected: 'gamma' }
    ]) {
      const result = await searchDatasetSynonymMappings({
        teamId,
        datasetId,
        pageSize: 1,
        ...pagination
      });
      expect(result.total).toBe(3);
      expect(result.list.map((item) => item.standardizedTerm)).toEqual([expected]);
    }
  });
});
