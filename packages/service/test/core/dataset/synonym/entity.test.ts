import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { serviceEnv } from '@fastgpt/service/env';
import {
  assertDatasetSynonymEnabled,
  datasetSynonymService,
  getCachedDatasetSynonymConfig,
  getDatasetSynonymMatcher,
  getDatasetSynonymRuntimeConfig,
  getDatasetSynonymTransformContext,
  invalidateDatasetSynonymMatcherCache
} from '@fastgpt/service/core/dataset/synonym/service';

const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;

describe('dataset synonym feature switch', () => {
  beforeEach(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
  });

  afterAll(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: originalDatasetSynonymEnabled });
  });

  it('returns no-op runtime values without querying MongoDB when disabled', async () => {
    const findConfig = vi.spyOn(datasetSynonymService, 'getConfig');
    try {
      await expect(
        getDatasetSynonymRuntimeConfig({ teamId: 'team-id', datasetId: 'dataset-id' })
      ).resolves.toBeNull();
      const context = await getDatasetSynonymTransformContext({
        teamId: 'team-id',
        datasetId: 'dataset-id'
      });

      expect(context.version).toBe(0);
      expect(context.transformText('keep original text')).toBe('keep original text');
      await expect(context.isCurrent()).resolves.toBe(true);
      expect(findConfig).not.toHaveBeenCalled();
    } finally {
      findConfig.mockRestore();
    }
  });

  it('rejects management operations with HTTP 403 when disabled', () => {
    try {
      assertDatasetSynonymEnabled();
      throw new Error('Expected assertDatasetSynonymEnabled to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiHttpError);
      expect(error).toMatchObject({
        statusCode: 403,
        message: '知识库同义词功能未启用'
      });
    }
  });

  it('reads the latest synonym config for writes with a stale local cache', async () => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    const scope = { teamId: createEntityId(), datasetId: createEntityId() };
    await expect(getCachedDatasetSynonymConfig(scope)).resolves.toBeNull();

    // 模拟另一个进程保存并发布词表，本地缓存仍持有旧快照。
    const config = await datasetSynonymService.createConfig({
      data: { ...scope, version: 1, enabled: true }
    });
    await datasetSynonymService.createMappings({
      items: [
        {
          ...scope,
          synonymFileId: config._id,
          fileVersion: 1,
          standardizedTerm: '退款',
          normalizedStandardizedTerm: '退款',
          synonymTerms: ['退钱'],
          normalizedSynonymTerms: ['退钱'],
          allTerms: '退款 退钱',
          fingerprint: 'version-1'
        }
      ]
    });

    const context = await getDatasetSynonymTransformContext(scope);
    expect(context.version).toBe(1);
    expect(context.transformText('如何退钱')).toBe('如何退款');
    await expect(context.isCurrent()).resolves.toBe(true);

    await runInTransaction(
      async (tx) => {
        await datasetSynonymService.disableVersion({
          data: { id: config._id, ...scope, expectedVersion: 1, version: 2 },
          tx
        });
        // 只有同一会话能看到尚未提交的版本变化。
        await expect(context.isCurrent(tx)).resolves.toBe(false);
      },
      { repos: [DatasetSynonymRepoToken] }
    );
    await expect(context.isCurrent()).resolves.toBe(false);
    const disabled = await getDatasetSynonymTransformContext(scope);
    expect(disabled.version).toBe(2);
    expect(disabled.transformText('如何退钱')).toBe('如何退钱');
    await expect(disabled.isCurrent()).resolves.toBe(true);
  });

  it.each(['null', 'missing'] as const)(
    'treats legacy synonym records with %s enabled as disabled during retrieval and transform',
    async (variant) => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const synonymId = createEntityId();
      const db = connectionMongo.connection.db;
      if (!db) {
        throw new Error('MongoDB test connection is not ready');
      }

      await db.collection('dataset_synonyms').insertOne({
        _id: new Types.ObjectId(synonymId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        version: 1,
        ...(variant === 'null' ? { enabled: null } : {}),
        updateTime: new Date('2026-01-01T00:00:00.000Z')
      });
      await datasetSynonymService.createMappings({
        items: [
          {
            teamId,
            datasetId,
            synonymFileId: synonymId,
            fileVersion: 1,
            standardizedTerm: '退款',
            normalizedStandardizedTerm: '退款',
            synonymTerms: ['退钱'],
            normalizedSynonymTerms: ['退钱'],
            allTerms: '退款 退钱',
            fingerprint: `legacy-${variant}`
          }
        ]
      });

      const runtimeConfig = await getDatasetSynonymRuntimeConfig({ teamId, datasetId });
      expect(runtimeConfig?.config.enabled).toBe(false);
      expect(runtimeConfig?.active).toBeUndefined();

      const context = await getDatasetSynonymTransformContext({ teamId, datasetId });
      expect(context.transformText('如何退钱')).toBe('如何退钱');
      await expect(context.isCurrent()).resolves.toBe(true);
    }
  );

  it('normalizes 24-hex entity ID case across matcher/config caches and invalidation', async () => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    const teamIdLower = createEntityId();
    const datasetIdLower = createEntityId();
    const teamIdUpper = teamIdLower.toUpperCase();
    const datasetIdUpper = datasetIdLower.toUpperCase();

    const config = await datasetSynonymService.createConfig({
      data: { teamId: teamIdLower, datasetId: datasetIdLower, version: 1, enabled: true }
    });
    await datasetSynonymService.createMappings({
      items: [
        {
          teamId: teamIdLower,
          datasetId: datasetIdLower,
          synonymFileId: config._id,
          fileVersion: 1,
          standardizedTerm: '退款',
          normalizedStandardizedTerm: '退款',
          synonymTerms: ['退钱'],
          normalizedSynonymTerms: ['退钱'],
          allTerms: '退款 退钱',
          fingerprint: 'case-norm'
        }
      ]
    });

    const getMappingsSpy = vi.spyOn(datasetSynonymService, 'getMappings');
    const getConfigSpy = vi.spyOn(datasetSynonymService, 'getConfig');
    try {
      const mUpper = await getDatasetSynonymMatcher({
        teamId: teamIdUpper,
        datasetId: datasetIdUpper,
        fileVersion: 1
      });
      const mLower = await getDatasetSynonymMatcher({
        teamId: teamIdLower,
        datasetId: datasetIdLower,
        fileVersion: 1
      });
      expect(mLower).toBe(mUpper);
      expect(getMappingsSpy).toHaveBeenCalledTimes(1);

      await getCachedDatasetSynonymConfig({ teamId: teamIdUpper, datasetId: datasetIdUpper });
      await getCachedDatasetSynonymConfig({ teamId: teamIdLower, datasetId: datasetIdLower });
      expect(getConfigSpy).toHaveBeenCalledTimes(1);

      // 用小写失效，必须同时清掉以大写写入的缓存项。
      invalidateDatasetSynonymMatcherCache({ teamId: teamIdLower, datasetId: datasetIdLower });
      await getDatasetSynonymMatcher({
        teamId: teamIdUpper,
        datasetId: datasetIdUpper,
        fileVersion: 1
      });
      await getCachedDatasetSynonymConfig({ teamId: teamIdUpper, datasetId: datasetIdUpper });
      expect(getMappingsSpy).toHaveBeenCalledTimes(2);
      expect(getConfigSpy).toHaveBeenCalledTimes(2);
    } finally {
      getMappingsSpy.mockRestore();
      getConfigSpy.mockRestore();
    }
  });
});
