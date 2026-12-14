import { systemVersionCache } from '@fastgpt/dal/redis/caches';
import { SystemCacheKeyEnum } from '@fastgpt/service/common/cache/type';
import { beforeEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { readModelCatalogSnapshot } from '@fastgpt/service/core/ai/model/catalog/entity';
import { runModelTransaction } from '@fastgpt/service/core/ai/model/catalog/transaction';
import {
  clearAIModelCollections,
  countAIModelCatalogDocs,
  createAIModel,
  findOneAIModelDoc,
  getAIModelCatalogCollection,
  insertAIModelCatalogRawDoc
} from '@test/utils/aiModelFixture';

const modelData = {
  scope: ModelScopeEnum.system,
  type: ModelTypeEnum.llm,
  provider: 'OpenAI',
  model: 'transaction-model',
  name: 'Transaction model',
  isActive: true,
  config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
};

beforeEach(async () => {
  await clearAIModelCollections();
});

describe('AIModelCatalogRepoToken readRevision', () => {
  it('uses revision zero for an empty catalog and historical records without a revision', async () => {
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    await expect(
      catalogRepo.readRevision({ scope: { scope: ModelScopeEnum.system } })
    ).resolves.toBe(0);
    await insertAIModelCatalogRawDoc({
      scope: ModelScopeEnum.system,
      defaultModelIds: {}
    });

    await expect(
      catalogRepo.readRevision({ scope: { scope: ModelScopeEnum.system } })
    ).resolves.toBe(0);
    const initialVersion = await systemVersionCache.getOrInitialize({
      key: SystemCacheKeyEnum.aiModelCatalog
    });
    await runModelTransaction({ scope: ModelScopeEnum.system }, async () => 'migrated');
    await expect(
      catalogRepo.readRevision({ scope: { scope: ModelScopeEnum.system } })
    ).resolves.toBe(1);
    const updatedVersion = await systemVersionCache.getOrInitialize({
      key: SystemCacheKeyEnum.aiModelCatalog
    });
    expect(updatedVersion).not.toBe(initialVersion);
  });

  it('does not refresh Redis version when transaction rolls back', async () => {
    const beforeVersion = await systemVersionCache.getOrInitialize({
      key: SystemCacheKeyEnum.aiModelCatalog
    });

    await expect(
      runModelTransaction({ scope: ModelScopeEnum.system }, async () => {
        throw new Error('Abort transaction');
      })
    ).rejects.toThrow('Abort transaction');

    const afterVersion = await systemVersionCache.getOrInitialize({
      key: SystemCacheKeyEnum.aiModelCatalog
    });
    expect(afterVersion).toBe(beforeVersion);
  });
});

describe('readModelCatalogSnapshot', () => {
  it('returns empty defaults and revision zero when no catalog exists', async () => {
    await expect(readModelCatalogSnapshot({ scope: ModelScopeEnum.system })).resolves.toEqual({
      models: [],
      defaultModelIds: {},
      revision: 0
    });
  });

  it('orders models newest first and strictly excludes team models from system snapshot', async () => {
    const sampleTmbId = '68ad85a7463006c963799a05';
    await injectRepo(AIModelRepoToken).createMany({
      items: [
        { ...modelData, model: 'first' },
        { ...modelData, model: 'second' },
        { ...modelData, scope: ModelScopeEnum.team, tmbId: sampleTmbId, model: 'team-only' }
      ]
    });

    const found = await findOneAIModelDoc({ scope: ModelScopeEnum.team, tmbId: sampleTmbId });
    expect(found).toBeDefined();

    const snapshot = await readModelCatalogSnapshot({ scope: ModelScopeEnum.system });

    expect(snapshot.models.map(({ model }) => model)).toEqual(['second', 'first']);
    expect(snapshot.models.some(({ model }) => model === 'team-only')).toBe(false);
    expect(snapshot.defaultModelIds).toEqual({});
    expect(snapshot.revision).toBe(0);
  });

  it('does not expose in-flight data with the uncommitted revision', async () => {
    const model = await createAIModel(modelData);
    await insertAIModelCatalogRawDoc({ scope: ModelScopeEnum.system, catalogRevision: 4 });

    await runModelTransaction({ scope: ModelScopeEnum.system }, async (tx) => {
      await injectRepo(AIModelRepoToken).updateConfigInScope({
        modelId: model._id,
        scope: { scope: ModelScopeEnum.system },
        patch: { set: { name: 'Committed name' } },
        tx
      });
      await injectRepo(AIModelCatalogRepoToken).upsertSystemDefaultModelIds({
        defaultModelIds: { llm: model._id },
        tx
      });

      // 独立读事务在写事务提交前只能看到完整的旧目录。
      await expect(
        readModelCatalogSnapshot({ scope: ModelScopeEnum.system })
      ).resolves.toMatchObject({
        models: [{ name: modelData.name }],
        defaultModelIds: {},
        revision: 4
      });
    });

    await expect(readModelCatalogSnapshot({ scope: ModelScopeEnum.system })).resolves.toMatchObject(
      {
        models: [{ name: 'Committed name' }],
        defaultModelIds: { llm: model._id },
        revision: 5
      }
    );
  });

  it('rejects invalid persisted default identifiers instead of publishing a partial snapshot', async () => {
    await getAIModelCatalogCollection().insertOne({
      scope: ModelScopeEnum.system,
      catalogRevision: 1,
      defaultModelIds: { llm: 123 }
    } as any);

    await expect(readModelCatalogSnapshot({ scope: ModelScopeEnum.system })).rejects.toThrow();
  });

  it('serializes concurrent commits without losing revisions or model updates', async () => {
    // 预建单例，将用例聚焦在目录写冲突重试，而非集合/索引初始化竞态。
    await insertAIModelCatalogRawDoc({ scope: ModelScopeEnum.system, catalogRevision: 0 });

    await Promise.all(
      ['model-a', 'model-b', 'model-c'].map((model) =>
        runModelTransaction({ scope: ModelScopeEnum.system }, async (tx) => {
          await createAIModel({ ...modelData, model }, tx);
        })
      )
    );

    await expect(
      injectRepo(AIModelCatalogRepoToken).readRevision({ scope: { scope: ModelScopeEnum.system } })
    ).resolves.toBe(3);
    const snapshot = await readModelCatalogSnapshot({ scope: ModelScopeEnum.system });
    expect(snapshot.revision).toBe(3);
    expect(snapshot.models.map(({ model }) => model).sort()).toEqual([
      'model-a',
      'model-b',
      'model-c'
    ]);
  });
});

describe('system default slots in catalog', () => {
  it('returns an empty configuration before system defaults are configured', async () => {
    await expect(injectRepo(AIModelCatalogRepoToken).findSystemDefaultModelIds()).resolves.toEqual(
      {}
    );
  });

  it('upserts the only system-scoped default record', async () => {
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    await catalogRepo.upsertSystemDefaultModelIds({
      defaultModelIds: { llm: 'llm-1', datasetImageLLM: 'vision-1' }
    });
    await catalogRepo.upsertSystemDefaultModelIds({
      defaultModelIds: {
        llm: 'llm-2',
        embedding: 'embedding-1',
        datasetImageLLM: undefined
      }
    });

    await expect(countAIModelCatalogDocs({ scope: ModelScopeEnum.system })).resolves.toBe(1);
    await expect(catalogRepo.findSystemDefaultModelIds()).resolves.toEqual({
      llm: 'llm-2',
      embedding: 'embedding-1'
    });
  });

  it('enforces one physical document for the system scope', async () => {
    await insertAIModelCatalogRawDoc({ scope: ModelScopeEnum.system, defaultModelIds: {} });

    await expect(
      insertAIModelCatalogRawDoc({ scope: ModelScopeEnum.system, defaultModelIds: {} })
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('requires an owner team for a team-scoped catalog record', async () => {
    await expect(
      injectRepo(AIModelCatalogRepoToken).readRevision({
        scope: { scope: ModelScopeEnum.team, teamId: '' }
      })
    ).rejects.toThrow();
  });
});
