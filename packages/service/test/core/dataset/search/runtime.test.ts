import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelHandle } from '../../../../core/ai/model/catalog/handle';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { createModelHandle } from '../../../../core/ai/model/catalog/handle';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  getTmbInfo: vi.fn(),
  indexModels: vi.fn(),
  readable: vi.fn(),
  authorized: vi.fn(),
  assertModels: vi.fn(),
  getHandle: vi.fn(),
  getModel: vi.fn(),
  findModel: vi.fn(),
  sign: vi.fn(),
  recall: vi.fn()
}));
vi.mock('@fastgpt/service/core/dataset/entity', () => ({
  findDatasetIndexModelReferences: mocks.indexModels
}));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetByTmbId: mocks.auth
}));
vi.mock('@fastgpt/service/support/user/team/controller', () => ({
  getTmbInfoByTmbId: mocks.getTmbInfo
}));
vi.mock('@fastgpt/service/support/permission/collection/auth', () => ({
  resolveReadableCollectionIds: mocks.readable
}));
vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  getAuthorizedModelIds: mocks.authorized,
  assertAuthModels: mocks.assertModels
}));
vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getTeamModelHandle: mocks.getHandle
}));
vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({ createExternalUrl: mocks.sign })
}));
vi.mock('@fastgpt/service/core/dataset/search', () => ({ defaultSearchDatasetData: mocks.recall }));

import { createDatasetSearchRuntime } from '../../../../core/dataset/search/runtime';

const actor = { teamId: 'team', tmbId: 'member', isRoot: false };
const tmbInfo = { teamId: actor.teamId, permission: new TeamPermission({ role: 0 }) };
const dataset = {
  _id: 'dataset',
  teamId: 'team',
  name: 'Knowledge',
  type: DatasetTypeEnum.dataset,
  vectorModelId: 'embedding',
  vlmModelId: 'vision'
};
const handle: ModelHandle = {
  ...createModelHandle({
    models: [],
    configuredDefaultModelIds: {},
    revision: 0,
    version: 'test'
  }),
  getModelData: mocks.getModel,
  findModelData: mocks.findModel
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getTmbInfo.mockReset().mockResolvedValue(tmbInfo);
  mocks.auth.mockImplementation(async ({ tmbInfo }) => {
    await tmbInfo;
    return { dataset };
  });
  mocks.indexModels.mockResolvedValue([dataset]);
  mocks.readable.mockResolvedValue(['readable']);
  mocks.authorized.mockResolvedValue(new Set(['rerank', 'llm']));
  mocks.assertModels.mockResolvedValue(undefined);
  mocks.getHandle.mockResolvedValue(handle);
  mocks.getModel.mockImplementation((ref, options) => ({
    modelId: ref.modelId ?? options.type,
    type: options.type
  }));
  mocks.findModel.mockReturnValue({ modelId: 'vision', isActive: true });
  mocks.sign.mockResolvedValue({ url: 'https://files.test/image' });
});

describe('createDatasetSearchRuntime', () => {
  it('binds dataset and collection read permissions without weakening the actor scope', async () => {
    const runtime = createDatasetSearchRuntime();
    expect(await runtime.permissions.loadReadableDataset({ actor, datasetId: 'dataset' })).toEqual(
      dataset
    );
    expect(mocks.auth).toHaveBeenCalledExactlyOnceWith({
      ...actor,
      datasetId: 'dataset',
      per: ReadPermissionVal,
      tmbInfo: expect.any(Promise)
    });
    expect(
      await runtime.permissions.resolveReadableCollectionIds({ actor, datasetIds: ['dataset'] })
    ).toEqual(['readable']);
    expect(mocks.readable).toHaveBeenCalledExactlyOnceWith({
      ...actor,
      datasetIds: ['dataset'],
      tmbInfo
    });
    expect(mocks.getTmbInfo).toHaveBeenCalledExactlyOnceWith({
      tmbId: actor.tmbId,
      allowPendingLeave: true
    });
  });

  it('uses one supplied catalog snapshot for model resolution and authorization', async () => {
    const runtime = createDatasetSearchRuntime({ modelHandle: handle });
    const result = await runtime.resolveModels({
      actor,
      datasets: [dataset],
      rerank: { enabled: true, modelId: 'rerank', weight: 0 },
      queryExtension: { enabled: true, modelId: 'llm', background: '' }
    });
    expect(mocks.getHandle).not.toHaveBeenCalled();
    expect(result.embeddings).toEqual([{ modelId: 'embedding', type: 'embedding' }]);
    expect(mocks.indexModels).toHaveBeenCalledExactlyOnceWith({
      datasetIds: ['dataset'],
      teamId: actor.teamId,
      session: undefined
    });
    expect(mocks.getModel).toHaveBeenCalledWith(
      { modelId: 'embedding', model: undefined },
      { type: 'embedding', authorizedIds: new Set(['rerank', 'llm']) }
    );
    expect(result.imageCaption?.modelId).toBe('vision');
    expect(mocks.assertModels).toHaveBeenCalledExactlyOnceWith({
      actor: { ...actor, teamPermission: tmbInfo.permission },
      handle,
      modelIds: ['rerank', 'llm'],
      action: 'use'
    });
    expect(mocks.getModel).toHaveBeenCalledWith(
      { modelId: 'rerank' },
      expect.objectContaining({
        authorizedIds: new Set(['rerank', 'llm']),
        fallbackToDefault: false
      })
    );
  });

  it('loads the team catalog and preserves optional model defaults and disabled enhancements', async () => {
    const runtime = createDatasetSearchRuntime();
    const input = {
      actor,
      datasets: [dataset],
      rerank: { enabled: false as const },
      queryExtension: { enabled: false as const }
    };
    expect(await runtime.resolveModels(input)).toMatchObject({
      rerank: undefined,
      queryExtension: undefined
    });
    expect(mocks.getHandle).toHaveBeenCalledExactlyOnceWith({ teamId: actor.teamId });
    expect(mocks.assertModels).toHaveBeenLastCalledWith({
      actor: { ...actor, teamPermission: tmbInfo.permission },
      handle,
      modelIds: [],
      action: 'use'
    });
    await runtime.resolveModels({
      ...input,
      rerank: { enabled: true, weight: 0.5 },
      queryExtension: { enabled: true, background: '' }
    });
    expect(mocks.getModel).toHaveBeenCalledWith(
      { modelId: undefined },
      expect.objectContaining({ type: 'rerank', fallbackToDefault: true })
    );
    mocks.assertModels.mockRejectedValueOnce(new Error('unauthorized model'));
    await expect(runtime.resolveModels(input)).rejects.toThrow('unauthorized model');
  });

  it('rejects unavailable index models and datasets removed after resource authorization', async () => {
    const runtime = createDatasetSearchRuntime({ modelHandle: handle });
    const input = {
      actor,
      datasets: [dataset],
      rerank: { enabled: false as const },
      queryExtension: { enabled: false as const }
    };
    mocks.getModel.mockImplementationOnce(() => {
      throw new Error('index model unavailable');
    });
    await expect(runtime.resolveModels(input)).rejects.toThrow('index model unavailable');
    expect(mocks.assertModels).not.toHaveBeenCalled();
    mocks.indexModels.mockResolvedValueOnce([]);
    await expect(runtime.resolveModels(input)).rejects.toBeDefined();
    expect(mocks.assertModels).not.toHaveBeenCalled();
  });

  it.each([
    { isActive: false, authorizedIds: new Set(['embedding']) },
    { isActive: true, authorizedIds: new Set<string>() }
  ])(
    'enforces index model availability and member authorization: %j',
    async ({ isActive, authorizedIds }) => {
      const modelHandle = createModelHandle({
        models: [
          {
            modelId: 'embedding',
            model: 'embedding',
            name: 'Embedding',
            provider: 'test',
            scope: ModelScopeEnum.system,
            type: ModelTypeEnum.embedding,
            isActive,
            config: { defaultToken: 512, maxToken: 8192, weight: 1 }
          }
        ],
        defaultModels: {},
        configuredDefaultModelIds: {},
        revision: 0,
        version: 'test'
      });
      mocks.authorized.mockResolvedValueOnce(authorizedIds);
      await expect(
        createDatasetSearchRuntime({ modelHandle }).resolveModels({
          actor,
          datasets: [dataset],
          rerank: { enabled: false },
          queryExtension: { enabled: false }
        })
      ).rejects.toBeDefined();
      expect(mocks.assertModels).not.toHaveBeenCalled();
    }
  );

  it('validates temporary image ownership and binds storage and recall without business callbacks', async () => {
    const runtime = createDatasetSearchRuntime();
    expect(runtime.images.isAuthorizedKey({ key: 'temp/team/image.png', teamId: 'team' })).toBe(
      true
    );
    expect(runtime.images.isAuthorizedKey({ key: 'temp/other/image.png', teamId: 'team' })).toBe(
      false
    );
    expect(await runtime.images.createQueryUrl({ key: 'temp/team/image.png' })).toBe(
      'https://files.test/image'
    );
    expect(mocks.sign).toHaveBeenCalledExactlyOnceWith({
      key: 'temp/team/image.png',
      expiredHours: 1
    });
    expect(runtime.recall).toBe(mocks.recall);
    expect(mocks.getTmbInfo).not.toHaveBeenCalled();
  });

  it('shares one pending member read across 100 concurrent datasets, collections and model authorization', async () => {
    let complete!: (value: typeof tmbInfo) => void;
    const pending = new Promise<typeof tmbInfo>((resolve) => {
      complete = resolve;
    });
    mocks.getTmbInfo.mockReturnValue(pending);
    const runtime = createDatasetSearchRuntime({ modelHandle: handle });
    const datasetIds = Array.from({ length: 100 }, (_, i) => `dataset-${i}`);
    const requests = datasetIds.map((datasetId) =>
      runtime.permissions.loadReadableDataset({ actor, datasetId })
    );
    expect(mocks.getTmbInfo).toHaveBeenCalledOnce();
    expect(mocks.auth.mock.calls.map(([props]) => props.datasetId)).toEqual(datasetIds);
    expect(
      mocks.auth.mock.calls.every(
        ([props]) => props.tmbInfo === pending && props.per === ReadPermissionVal
      )
    ).toBe(true);
    complete(tmbInfo);
    await Promise.all(requests);
    await runtime.permissions.resolveReadableCollectionIds({ actor, datasetIds });
    await runtime.resolveModels({
      actor,
      datasets: [dataset],
      rerank: { enabled: true, weight: 0.5 },
      queryExtension: { enabled: false }
    });
    expect(mocks.getTmbInfo).toHaveBeenCalledOnce();
    expect(mocks.readable).toHaveBeenLastCalledWith({ ...actor, datasetIds, tmbInfo });
    const modelActor = { ...actor, teamPermission: tmbInfo.permission };
    expect(mocks.authorized).toHaveBeenLastCalledWith({ actor: modelActor, handle });
    expect(mocks.assertModels).toHaveBeenLastCalledWith(
      expect.objectContaining({ actor: modelActor })
    );
  });

  it('isolates different members, teams and runtime instances', async () => {
    const runtime = createDatasetSearchRuntime();
    for (const identity of [
      actor,
      { ...actor, tmbId: 'other-member' },
      { ...actor, teamId: 'other-team' }
    ]) {
      await runtime.permissions.loadReadableDataset({ actor: identity, datasetId: 'dataset' });
    }
    expect(mocks.getTmbInfo).toHaveBeenCalledTimes(3);
    const nextInfo = { ...tmbInfo, permission: new TeamPermission({ isOwner: true }) };
    mocks.getTmbInfo.mockResolvedValueOnce(nextInfo);
    await createDatasetSearchRuntime().permissions.loadReadableDataset({
      actor,
      datasetId: 'dataset'
    });
    expect(mocks.getTmbInfo).toHaveBeenCalledTimes(4);
    await expect(mocks.auth.mock.calls.at(-1)![0].tmbInfo).resolves.toBe(nextInfo);
  });

  it('retains member failures within a request and still propagates individual dataset refusals', async () => {
    const runtime = createDatasetSearchRuntime();
    const unavailable = new Error('Member unavailable');
    mocks.getTmbInfo.mockRejectedValueOnce(unavailable);
    const results = await Promise.allSettled(
      ['first', 'second'].map((datasetId) =>
        runtime.permissions.loadReadableDataset({ actor, datasetId })
      )
    );
    expect(results).toEqual([
      { status: 'rejected', reason: unavailable },
      { status: 'rejected', reason: unavailable }
    ]);
    await expect(
      runtime.permissions.resolveReadableCollectionIds({ actor, datasetIds: ['dataset'] })
    ).rejects.toBe(unavailable);
    expect(mocks.getTmbInfo).toHaveBeenCalledOnce();
    expect(mocks.readable).not.toHaveBeenCalled();
    const denied = new Error('Dataset forbidden');
    mocks.auth.mockRejectedValueOnce(denied);
    await expect(
      createDatasetSearchRuntime().permissions.loadReadableDataset({ actor, datasetId: 'denied' })
    ).rejects.toBe(denied);
  });

  it('keeps empty collection scopes and root model authorization lazy', async () => {
    const runtime = createDatasetSearchRuntime({ modelHandle: handle });
    await runtime.permissions.resolveReadableCollectionIds({ actor, datasetIds: [] });
    expect(mocks.readable).toHaveBeenCalledExactlyOnceWith({ ...actor, datasetIds: [] });
    const root = { ...actor, isRoot: true };
    await runtime.resolveModels({
      actor: root,
      datasets: [dataset],
      rerank: { enabled: false },
      queryExtension: { enabled: false }
    });
    expect(mocks.authorized).toHaveBeenCalledExactlyOnceWith({ actor: root, handle });
    expect(mocks.getTmbInfo).not.toHaveBeenCalled();
  });

  it('strictly resolves default rerank for multi-embedding search and throws distinct errors when unconfigured or unauthorized', async () => {
    const dataset2 = { ...dataset, _id: 'dataset-2', vectorModelId: 'embedding-2' };
    const embeddingModels = [
      {
        modelId: 'embedding',
        model: 'embedding',
        name: 'Embedding 1',
        provider: 'test',
        scope: ModelScopeEnum.system,
        type: ModelTypeEnum.embedding,
        isActive: true,
        config: { defaultToken: 512, maxToken: 8192, weight: 1 }
      },
      {
        modelId: 'embedding-2',
        model: 'embedding-2',
        name: 'Embedding 2',
        provider: 'test',
        scope: ModelScopeEnum.system,
        type: ModelTypeEnum.embedding,
        isActive: true,
        config: { defaultToken: 512, maxToken: 8192, weight: 1 }
      }
    ] as const;
    const modelHandle = createModelHandle({
      models: [
        ...embeddingModels,
        {
          modelId: 'default-rerank',
          model: 'default-rerank',
          name: 'Default Rerank',
          provider: 'test',
          scope: ModelScopeEnum.system,
          type: ModelTypeEnum.rerank,
          isActive: true,
          config: {}
        }
      ],
      configuredDefaultModelIds: { rerank: 'default-rerank' },
      revision: 0,
      version: 'test'
    });
    const noRerankHandle = createModelHandle({
      models: [...embeddingModels],
      configuredDefaultModelIds: {},
      revision: 0,
      version: 'test-no-rerank'
    });
    mocks.indexModels.mockResolvedValue([dataset, dataset2]);

    // 1. 成员有权使用默认重排 → 自动返回默认重排模型
    mocks.authorized.mockResolvedValueOnce(new Set(['embedding', 'embedding-2', 'default-rerank']));
    const withDefault = await createDatasetSearchRuntime({ modelHandle }).resolveModels({
      actor,
      datasets: [dataset, dataset2],
      rerank: { enabled: false },
      queryExtension: { enabled: false },
      allowAutoRerank: true
    });
    expect(withDefault.rerank?.modelId).toBe('default-rerank');

    // 2. 系统未配置默认重排 → 直接抛 UserConfigError(search_default_rerank_not_configured)
    mocks.authorized.mockResolvedValueOnce(new Set(['embedding', 'embedding-2']));
    await expect(
      createDatasetSearchRuntime({ modelHandle: noRerankHandle }).resolveModels({
        actor,
        datasets: [dataset, dataset2],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_default_rerank_not_configured'
    });

    // 3. 成员无权使用默认重排 → 直接抛 UserError(unAuthModel, search_default_rerank_unauthorized)
    mocks.authorized.mockResolvedValueOnce(new Set(['embedding', 'embedding-2']));
    await expect(
      createDatasetSearchRuntime({ modelHandle }).resolveModels({
        actor,
        datasets: [dataset, dataset2],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: ModelErrEnum.unAuthModel,
      displayMessage: 'dataset:search_default_rerank_unauthorized'
    });

    // 4. assertAuthModels 抛出 { statusText } 权限错误对象 → 统一转为无权限错误
    mocks.authorized.mockResolvedValueOnce(new Set(['embedding', 'embedding-2', 'default-rerank']));
    mocks.assertModels
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ statusText: ModelErrEnum.unAuthModel });
    await expect(
      createDatasetSearchRuntime({ modelHandle }).resolveModels({
        actor,
        datasets: [dataset, dataset2],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: ModelErrEnum.unAuthModel,
      displayMessage: 'dataset:search_default_rerank_unauthorized'
    });

    mocks.authorized.mockResolvedValueOnce(new Set(['embedding', 'embedding-2', 'default-rerank']));
    mocks.assertModels
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ statusText: TeamErrEnum.unAuthTeam });
    await expect(
      createDatasetSearchRuntime({ modelHandle }).resolveModels({
        actor,
        datasets: [dataset, dataset2],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: ModelErrEnum.unAuthModel,
      displayMessage: 'dataset:search_default_rerank_unauthorized'
    });

    // 5. 基础设施异常继续上抛
    const infraErr = new Error('redis timeout');
    mocks.authorized.mockResolvedValueOnce(new Set(['embedding', 'embedding-2', 'default-rerank']));
    mocks.assertModels.mockResolvedValueOnce(undefined).mockRejectedValueOnce(infraErr);
    await expect(
      createDatasetSearchRuntime({ modelHandle }).resolveModels({
        actor,
        datasets: [dataset, dataset2],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toBe(infraErr);
  });

  it('does not fall back to a secondary rerank model when the member lacks permission for the global system default', async () => {
    const dataset2 = { ...dataset, _id: 'dataset-2', vectorModelId: 'embedding-2' };
    const modelHandle = createModelHandle({
      models: [
        {
          modelId: 'embedding',
          model: 'embedding',
          name: 'Embedding 1',
          provider: 'test',
          scope: ModelScopeEnum.system,
          type: ModelTypeEnum.embedding,
          isActive: true,
          config: { defaultToken: 512, maxToken: 8192, weight: 1 }
        },
        {
          modelId: 'embedding-2',
          model: 'embedding-2',
          name: 'Embedding 2',
          provider: 'test',
          scope: ModelScopeEnum.system,
          type: ModelTypeEnum.embedding,
          isActive: true,
          config: { defaultToken: 512, maxToken: 8192, weight: 1 }
        },
        {
          modelId: 'rerank-default-a',
          model: 'rerank-default-a',
          name: 'Global Default Rerank A',
          provider: 'test',
          scope: ModelScopeEnum.system,
          type: ModelTypeEnum.rerank,
          isActive: true,
          config: {}
        },
        {
          modelId: 'rerank-secondary-b',
          model: 'rerank-secondary-b',
          name: 'Secondary Rerank B',
          provider: 'test',
          scope: ModelScopeEnum.system,
          type: ModelTypeEnum.rerank,
          isActive: true,
          config: {}
        }
      ],
      configuredDefaultModelIds: { rerank: 'rerank-default-a' },
      revision: 1,
      version: 'test-multi-rerank'
    });
    mocks.indexModels.mockResolvedValue([dataset, dataset2]);
    // 成员仅有次选模型 B 权限，无全局系统默认 A 权限 -> 必须拒绝，绝不选中 B。
    mocks.authorized.mockResolvedValueOnce(
      new Set(['embedding', 'embedding-2', 'rerank-secondary-b'])
    );

    await expect(
      createDatasetSearchRuntime({ modelHandle }).resolveModels({
        actor,
        datasets: [dataset, dataset2],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: ModelErrEnum.unAuthModel,
      displayMessage: 'dataset:search_default_rerank_unauthorized'
    });
    expect(mocks.assertModels).toHaveBeenCalledExactlyOnceWith({
      actor: { ...actor, teamPermission: tmbInfo.permission },
      handle: modelHandle,
      modelIds: [],
      action: 'use'
    });
  });
});
