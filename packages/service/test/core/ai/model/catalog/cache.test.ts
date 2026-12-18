import { systemVersionCache } from '@fastgpt/dal/redis/caches';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { SystemCacheKeyEnum } from '@fastgpt/service/common/cache/type';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { Types } from '@fastgpt/service/common/mongo';
import {
  clearTeamModelCatalogCache,
  getScopedTeamModelHandle,
  invalidateTeamModelCatalog
} from '@fastgpt/service/core/ai/model/catalog/cache';
import * as modelEntity from '@fastgpt/service/core/ai/model/catalog/entity';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { runModelTransaction } from '@fastgpt/service/core/ai/model/catalog/transaction';
import { CATALOG_CACHE_MAX_AGE_MS } from '@fastgpt/service/core/ai/model/catalog/version';
import { clearAIModelCollections, createAIModel } from '@test/utils/aiModelFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const teamId = new Types.ObjectId().toString();
const context = { scope: ModelScopeEnum.team, teamId } as const;
const modelData = {
  scope: ModelScopeEnum.team,
  teamId,
  tmbId: new Types.ObjectId().toString(),
  type: ModelTypeEnum.llm as const,
  provider: 'OpenAI',
  model: 'team-model',
  name: 'Initial',
  isActive: true,
  config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
};
const systemHandle = createModelHandle({
  models: [],
  defaultModels: {},
  configuredDefaultModelIds: {},
  version: 'system',
  revision: 0
});

beforeEach(async () => {
  await clearAIModelCollections();
  clearTeamModelCatalogCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('scoped team catalog cache', () => {
  it('hits in-memory cache without querying DB when Redis version is unchanged, and reloads when Redis version refreshes', async () => {
    const model = await runModelTransaction(context, (tx) => createAIModel(modelData, tx));
    const snapshotSpy = vi.spyOn(modelEntity, 'readModelCatalogSnapshot');
    const first = await getScopedTeamModelHandle({ teamId, systemHandle });
    expect(snapshotSpy).toHaveBeenCalledOnce();

    expect(await getScopedTeamModelHandle({ teamId, systemHandle })).toBe(first);
    expect(snapshotSpy).toHaveBeenCalledOnce();

    // 模拟另一节点直接写入 DB 并刷新该团队 Redis 版本（不走本进程 local invalidation）
    await injectRepo(AIModelRepoToken).updateConfigInScope({
      modelId: model._id,
      scope: context,
      patch: { set: { name: 'Remote change' } }
    });
    await systemVersionCache.refresh({ key: SystemCacheKeyEnum.aiModelCatalog, id: teamId });

    const second = await getScopedTeamModelHandle({ teamId, systemHandle });
    expect(snapshotSpy).toHaveBeenCalledTimes(2);
    expect(second).not.toBe(first);
    expect(second.getTeamModels()[0].name).toBe('Remote change');
  });

  it('falls back to cached team catalog when Redis version check fails', async () => {
    await runModelTransaction(context, (tx) => createAIModel(modelData, tx));
    const first = await getScopedTeamModelHandle({ teamId, systemHandle });
    const snapshotSpy = vi.spyOn(modelEntity, 'readModelCatalogSnapshot');
    vi.spyOn(systemVersionCache, 'getOrInitialize').mockRejectedValueOnce(
      new Error('Redis unavailable')
    );

    expect(await getScopedTeamModelHandle({ teamId, systemHandle })).toBe(first);
    expect(snapshotSpy).not.toHaveBeenCalled();
  });

  it('falls back to expired team cache when TTL refresh fails and shares rejection across concurrent waiters', async () => {
    await runModelTransaction(context, (tx) => createAIModel(modelData, tx));
    const first = await getScopedTeamModelHandle({ teamId, systemHandle });

    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + CATALOG_CACHE_MAX_AGE_MS + 1000);
    let rejectSnapshot: (error: Error) => void = () => {};
    const snapshotSpy = vi.spyOn(modelEntity, 'readModelCatalogSnapshot').mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSnapshot = reject;
        })
    );

    const pending = Promise.all([
      getScopedTeamModelHandle({ teamId, systemHandle }),
      getScopedTeamModelHandle({ teamId, systemHandle })
    ]);
    await vi.waitFor(() => expect(snapshotSpy).toHaveBeenCalledOnce());
    rejectSnapshot(new Error('DB temporarily unavailable'));

    const [firstResult, secondResult] = await pending;
    expect(firstResult).toBe(first);
    expect(secondResult).toBe(first);
    expect(snapshotSpy).toHaveBeenCalledOnce();
    nowSpy.mockRestore();
  });

  it('decouples slow pending Redis refresh from cold team DB reads while keeping dedup and retry', async () => {
    const refreshSpy = vi
      .spyOn(systemVersionCache, 'refresh')
      .mockRejectedValueOnce(new Error('Redis write failed'));
    await runModelTransaction(context, (tx) => createAIModel(modelData, tx));
    invalidateTeamModelCatalog(teamId);
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    let rejectRetry: (error: Error) => void = () => {};
    refreshSpy.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRetry = reject;
        })
    );

    // 即使挂起的 Redis 补发永不返回，冷读也应立即回源健康 DB 且并发只触发一次补发。
    const [first, second] = await Promise.all([
      getScopedTeamModelHandle({ teamId, systemHandle }),
      getScopedTeamModelHandle({ teamId, systemHandle })
    ]);
    expect(first.getTeamModels()).toHaveLength(1);
    expect(second).toBe(first);
    expect(refreshSpy).toHaveBeenCalledTimes(2);

    // 后台补发失败后仍保留待补发标记，下一次读取继续触发重试直至成功清空。
    rejectRetry(new Error('Redis retry still failing'));
    await Promise.resolve();
    await Promise.resolve();

    let resolveRecovery = () => {};
    refreshSpy.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRecovery = resolve;
        })
    );
    await getScopedTeamModelHandle({ teamId, systemHandle });
    expect(refreshSpy).toHaveBeenCalledTimes(3);

    resolveRecovery();
    await Promise.resolve();
    await Promise.resolve();

    // 恢复成功后不再重复补发。
    await getScopedTeamModelHandle({ teamId, systemHandle });
    expect(refreshSpy).toHaveBeenCalledTimes(3);
  });

  it('keeps unrelated teams cached and never exposes their models', async () => {
    const first = await getScopedTeamModelHandle({ teamId, systemHandle });
    const otherTeamId = new Types.ObjectId().toString();
    await runModelTransaction({ scope: ModelScopeEnum.team, teamId: otherTeamId }, (tx) =>
      createAIModel({ ...modelData, teamId: otherTeamId }, tx)
    );
    expect(await getScopedTeamModelHandle({ teamId, systemHandle })).toBe(first);
    expect(first.getTeamModels()).toEqual([]);
  });

  it('refreshes disabled system records even when public content version is unchanged', async () => {
    const first = await getScopedTeamModelHandle({ teamId, systemHandle });
    const newerSystem = createModelHandle({
      models: [
        {
          ...modelData,
          modelId: new Types.ObjectId().toString(),
          scope: ModelScopeEnum.system,
          isActive: false
        }
      ],
      defaultModels: {},
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'system'
    });
    const next = await getScopedTeamModelHandle({ teamId, systemHandle: newerSystem });
    expect(next).not.toBe(first);
    expect(next.getSystemModels()).toHaveLength(1);
  });

  it('reuses and invalidates team catalog cache consistently across upper/lower teamId casing', async () => {
    await runModelTransaction(context, (tx) => createAIModel(modelData, tx));
    const snapshotSpy = vi.spyOn(modelEntity, 'readModelCatalogSnapshot');

    const first = await getScopedTeamModelHandle({ teamId, systemHandle });
    expect(snapshotSpy).toHaveBeenCalledTimes(1);

    const upperHit = await getScopedTeamModelHandle({
      teamId: teamId.toUpperCase(),
      systemHandle
    });
    expect(upperHit).toBe(first);
    expect(snapshotSpy).toHaveBeenCalledTimes(1);

    invalidateTeamModelCatalog(teamId.toUpperCase());
    const reloaded = await getScopedTeamModelHandle({ teamId, systemHandle });
    expect(reloaded).not.toBe(first);
    expect(snapshotSpy).toHaveBeenCalledTimes(2);
  });
});
