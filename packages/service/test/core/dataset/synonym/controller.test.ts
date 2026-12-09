import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { serviceEnv } from '@fastgpt/service/env';
import {
  datasetSynonymService,
  getDatasetSynonymMatcher
} from '@fastgpt/service/core/dataset/synonym/service';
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

  it('cleanupUnusedDatasetSynonymMappings rejects mismatched tx/session even when feature is disabled', async () => {
    const otherSession = await connectionMongo.startSession();
    try {
      await runInTransaction(
        async (tx) => {
          await expect(
            cleanupUnusedDatasetSynonymMappings(
              { teamId: createEntityId(), datasetId: createEntityId(), tx },
              otherSession
            )
          ).rejects.toBeInstanceOf(DbConfigurationError);
        },
        { dialect: 'mongo' }
      );
    } finally {
      await otherSession.endSession();
    }
  });

  it('cleanupUnusedDatasetSynonymMappings defers matcher cache invalidation until transaction commit', async () => {
    serviceEnv.DATASET_SYNONYM_ENABLED = true;
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const config = await datasetSynonymService.createConfig({
      data: { teamId, datasetId, version: 2, enabled: true }
    });
    await datasetSynonymService.createMappings({
      items: [1, 2].map((fileVersion) => ({
        teamId,
        datasetId,
        synonymFileId: config._id,
        fileVersion,
        standardizedTerm: `term-${fileVersion}`,
        normalizedStandardizedTerm: `term-${fileVersion}`,
        synonymTerms: [`alias-${fileVersion}`],
        normalizedSynonymTerms: [`alias-${fileVersion}`],
        allTerms: `term-${fileVersion} alias-${fileVersion}`,
        fingerprint: `fp-${fileVersion}`
      }))
    });

    // 预热 v1 matcher 缓存
    const warmV1 = await getDatasetSynonymMatcher({ teamId, datasetId, fileVersion: 1 });
    expect(warmV1.hasMappings).toBe(true);

    // 事务回滚时缓存不能被提前失效
    const getMappingsSpy = vi.spyOn(datasetSynonymService, 'getMappings');
    await expect(
      runInTransaction(
        async (tx) => {
          await cleanupUnusedDatasetSynonymMappings({ teamId, datasetId, tx });
          throw new Error('abort cleanup');
        },
        { dialect: 'mongo' }
      )
    ).rejects.toThrow('abort cleanup');
    expect(await getDatasetSynonymMatcher({ teamId, datasetId, fileVersion: 1 })).toBe(warmV1);
    expect(getMappingsSpy).not.toHaveBeenCalled();
    getMappingsSpy.mockRestore();

    // 事务提交后 v1 映射已删且缓存已失效
    await runInTransaction(
      async (tx) => {
        await cleanupUnusedDatasetSynonymMappings({ teamId, datasetId, tx });
      },
      { dialect: 'mongo' }
    );
    const afterCommitV1 = await getDatasetSynonymMatcher({ teamId, datasetId, fileVersion: 1 });
    expect(afterCommitV1.hasMappings).toBe(false);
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
