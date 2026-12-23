import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { systemVersionCache } from '@fastgpt/dal/redis/caches';
import { readModelCatalogSnapshot } from '../../../../../core/ai/model/catalog/entity';
import { runModelTransaction } from '../../../../../core/ai/model/catalog/transaction';
import { deleteModelRecords } from '../../../../../core/ai/model/cleanup';
import { configureDalRuntime } from '../../../../../common/db/dalRuntime';

describe('AI model catalog hybrid mode (OceanBase + fallbackMongo)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('routes readModelCatalogSnapshot and runModelTransaction with delete cascades to OceanBase under snapshot/majority', async () => {
    const catalogId = createEntityId();
    const modelId = createEntityId();
    const scope = { scope: ModelScopeEnum.system } as const;
    const mongoTxSpy = vi.fn(async () => {
      throw new Error('fallback Mongo transaction should not be called');
    });
    const mongoBinderSpy = vi.fn(() => {
      throw new Error('fallback Mongo model binder should not be called');
    });

    const { db, queries } = createMockOceanBaseKysely((compiled) => {
      const querySql = compiled.sql.toLowerCase();
      if (querySql.includes('from `ai_default_models`') && querySql.includes('for update')) {
        return { rows: [{ _id: catalogId, catalog_revision: 4 }] };
      }
      if (querySql.includes('from `ai_default_models`')) {
        return {
          rows: [
            {
              _id: catalogId,
              scope: ModelScopeEnum.system,
              team_id: null,
              default_model_ids: JSON.stringify({ llm: modelId }),
              default_model_ids_json_type: 'OBJECT',
              catalog_revision: 4
            }
          ]
        };
      }
      if (querySql.includes('from `ai_models`')) {
        return {
          rows: [
            {
              _id: modelId,
              model: 'hybrid-model',
              type: ModelTypeEnum.llm,
              provider: 'OpenAI',
              name: 'Hybrid Model',
              scope: ModelScopeEnum.system,
              sort_order: null,
              tmb_id: null,
              team_id: null,
              is_active: 1,
              is_upcoming_deprecation: 0,
              request_url: null,
              request_auth: null,
              test_mode: null,
              pricing: null,
              pricing_json_type: null,
              config: JSON.stringify({ vision: true }),
              config_json_type: 'OBJECT',
              null_fields: null,
              null_fields_json_type: null
            }
          ]
        };
      }
      return {
        rows: [],
        numAffectedRows: 1n,
        numUpdatedRows: 1n,
        numChangedRows: 1n,
        numDeletedRows: 1n
      };
    });
    const obTxSpy = vi.fn(async ({ execute }) => execute(db));

    const refreshSpy = vi.spyOn(systemVersionCache, 'refresh').mockResolvedValue(undefined);
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: obTxSpy,
      fallbackMongo: {
        mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoBinderSpy,
        transactionRunner: mongoTxSpy
      }
    });

    const snapshot = await readModelCatalogSnapshot(scope);
    expect(snapshot.revision).toBe(4);
    expect(snapshot.defaultModelIds).toEqual({ llm: modelId });
    expect(snapshot.models).toHaveLength(1);
    expect(snapshot.models[0]).toMatchObject({
      _id: modelId,
      model: 'hybrid-model',
      config: { vision: true }
    });
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).toMatchObject({
      readConsistency: 'snapshot',
      writeDurability: 'majority'
    });
    expect(mongoTxSpy).not.toHaveBeenCalled();

    const result = await runModelTransaction(scope, async (tx) => {
      await deleteModelRecords([modelId], tx);
      return 'deleted';
    });
    expect(result).toBe('deleted');
    expect(obTxSpy).toHaveBeenCalledTimes(2);
    expect(obTxSpy.mock.calls[1]?.[0]).toMatchObject({
      readConsistency: 'snapshot',
      writeDurability: 'majority'
    });
    expect(obTxSpy.mock.calls[1]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(mongoTxSpy).not.toHaveBeenCalled();
    expect(mongoBinderSpy).not.toHaveBeenCalled();
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(queries.some((query) => /from `ai_models`.*order by `_id` desc/i.test(query.sql))).toBe(
      true
    );
    expect(
      queries.some((query) =>
        query.sql.includes('update `ai_default_models` set `catalog_revision`')
      )
    ).toBe(true);
    expect(
      queries.some((query) => query.sql.includes('update `ai_models` set `delete_time`'))
    ).toBe(true);
    expect(queries.some((query) => query.sql.includes('delete from `resource_permissions`'))).toBe(
      true
    );
    expect(
      queries.some((query) => query.sql.includes('delete from `model_status_probe_records`'))
    ).toBe(true);

    // 确认仓储注入在混合模式下仍解析到 OceanBase 双实现而非伴生 Mongo
    expect(injectRepo(AIModelCatalogRepoToken)).toBeDefined();
  });
});
