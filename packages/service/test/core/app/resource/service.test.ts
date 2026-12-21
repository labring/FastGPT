import { assertAppDatasetIndexModelsAvailable } from '@fastgpt/service/core/dataset/model';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  createSystemToolResourceKeyCache,
  extractAppResourcesWithToolModels,
  extractSelectedToolResources,
  getAppDraftResourceBaseline,
  inspectAppResourcesWithToolModels,
  prepareAppWorkflowResources,
  authTargetModelResource,
  resolveAppResourcesByPermission,
  resolveSelectedToolModelKeysResolver
} from '@fastgpt/service/core/app/resource/service';
import { SystemToolRepo } from '@fastgpt/service/core/app/tool/systemTool/systemTool.repo';
import { AgentToolInputModeEnum } from '@fastgpt/global/core/app/tool/constants';
import { SystemToolSystemSecretStatusEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { SystemToolDetailSchema } from '@fastgpt/global/core/app/tool/systemTool/type/base';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeTypeEnum,
  FlowNodeInputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { injectRepo } from '@fastgpt/dal/db/container';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { insertAppDoc } from '@test/utils/appFixture';

import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import * as appResourcePerm from '@fastgpt/service/support/permission/app/resource';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { AIModelDataSchema } from '@fastgpt/global/core/ai/model/schema';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { createModelHandle, type ModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const appRepoOverrides = vi.hoisted(() => ({}) as Partial<AppRepository>);

const mocks = vi.hoisted(() => ({
  getAppLatestVersion: vi.fn(),
  getAppDraftVersion: vi.fn(),
  getTeamModelHandle: vi.fn(),
  authAppByTmbId: vi.fn(),
  authDatasetByTmbId: vi.fn(),
  authSkillByTmbId: vi.fn(),
  getTmbInfoByTmbId: vi.fn(),
  findAppTmbIdById: vi.fn<AppRepository['findTmbIdById']>()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: appRepoOverrides
  });
});

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getTeamModelHandle: mocks.getTeamModelHandle
}));

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: mocks.getAppLatestVersion,
  getAppDraftVersion: mocks.getAppDraftVersion
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: mocks.authAppByTmbId
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetByTmbId: mocks.authDatasetByTmbId
}));

vi.mock('@fastgpt/service/support/permission/skill/auth', () => ({
  authSkillByTmbId: mocks.authSkillByTmbId
}));

vi.mock('@fastgpt/service/support/user/team/controller', () => ({
  getTmbInfoByTmbId: mocks.getTmbInfoByTmbId
}));

import {
  checkAppResourceReadPermissions,
  getUnauthorizedAppResources,
  getAppResourcesOutsideTeam
} from '@fastgpt/service/support/permission/app/resource';

describe('resource snapshots stay within their team', () => {
  const teamId = '65f000000000000000000002';
  const otherTeamId = '65f000000000000000000003';
  const tmbId = '65f000000000000000000001';

  it('validates all resource types while preserving global models and system Skills', async () => {
    const app = await insertAppDoc({
      name: 'Foreign app',
      type: AppTypeEnum.workflow,
      teamId: otherTeamId,
      tmbId
    });
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Foreign dataset',
        teamId: otherTeamId,
        tmbId
      }
    });
    const skill = await insertAgentSkillDoc({
      name: 'Foreign Skill',
      source: AgentSkillSourceEnum.personal,
      teamId: otherTeamId,
      tmbId
    });
    const systemSkill = await insertAgentSkillDoc({
      name: 'System Skill',
      source: AgentSkillSourceEnum.system,
      tmbId
    });
    const models = ['system', 'team'].map((scope) =>
      AIModelDataSchema.parse({
        scope,
        teamId: scope === 'team' ? otherTeamId : undefined,
        tmbId: scope === 'team' ? tmbId : undefined,
        modelId: `${scope}-model`,
        model: scope,
        name: scope,
        provider: 'OpenAI',
        type: 'llm',
        config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
      })
    );
    const handle = createModelHandle({
      models,
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'scope-test'
    });
    const foreign = [
      { type: 'agent' as const, id: String(app._id) },
      { type: 'tool' as const, id: String(app._id) },
      { type: 'dataset' as const, id: String(dataset._id) },
      { type: 'skill' as const, id: String(skill._id) },
      { type: 'model' as const, id: 'team-model' }
    ];
    const global = [
      { type: 'model' as const, id: 'system-model' },
      { type: 'skill' as const, id: String(systemSkill._id) }
    ];
    const denied = await getAppResourcesOutsideTeam({
      resources: [...foreign, ...global],
      teamId,
      modelHandle: handle
    });
    expect(denied).toHaveLength(foreign.length);
    expect(denied).toEqual(
      expect.arrayContaining(
        foreign.map((resource, index) => ({
          resource,
          error: [
            AppErrEnum.unAuthApp,
            AppErrEnum.unAuthApp,
            DatasetErrEnum.unAuthDataset,
            SkillErrEnum.unAuthSkill,
            ERROR_ENUM.unAuthModel
          ][index]
        }))
      )
    );
    await expect(
      getAppResourcesOutsideTeam({
        resources: [...foreign, ...global],
        teamId: otherTeamId,
        modelHandle: handle
      })
    ).resolves.toEqual([]);
  });

  it('blocks root debug on a foreign dataset already present in the draft and strips it on save', async () => {
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Old foreign reference',
        teamId: otherTeamId,
        tmbId
      }
    });
    const resources = [{ type: 'dataset' as const, id: String(dataset._id) }];
    mocks.getAppDraftVersion.mockResolvedValue({ resources });
    const args = { appId: 'app', teamId, tmbId, isRoot: true, extracted: resources };
    await expect(
      resolveAppResourcesByPermission({ ...args, blockOnUnauthorized: true })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
    await expect(
      resolveAppResourcesByPermission({ ...args, blockOnUnauthorized: false })
    ).resolves.toEqual([]);
    await expect(
      resolveAppResourcesByPermission({ ...args, teamId: otherTeamId, blockOnUnauthorized: true })
    ).resolves.toEqual(resources);
  });

  it('preserves existing skill snapshots during publish and draft save even when unrelated skill fields are corrupted', async () => {
    const teamSkillId = new Types.ObjectId();
    const systemSkillId = new Types.ObjectId();
    const foreignSkillId = new Types.ObjectId();

    await connectionMongo.connection.db!.collection('agent_skills').insertMany([
      {
        _id: teamSkillId,
        source: AgentSkillSourceEnum.personal,
        name: 12345,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        deleteTime: null
      },
      {
        _id: systemSkillId,
        source: AgentSkillSourceEnum.system,
        name: 67890,
        deleteTime: null
      },
      {
        _id: foreignSkillId,
        source: AgentSkillSourceEnum.personal,
        name: 11111,
        teamId: new Types.ObjectId(otherTeamId),
        tmbId: new Types.ObjectId(tmbId),
        deleteTime: null
      }
    ]);

    const allowedSnapshot = [
      { type: 'skill' as const, id: teamSkillId.toHexString() },
      { type: 'skill' as const, id: systemSkillId.toHexString() }
    ];
    const foreignSnapshot = [{ type: 'skill' as const, id: foreignSkillId.toHexString() }];

    await expect(
      getAppResourcesOutsideTeam({
        resources: allowedSnapshot,
        teamId
      })
    ).resolves.toEqual([]);

    await expect(
      getAppResourcesOutsideTeam({
        resources: [...allowedSnapshot, ...foreignSnapshot],
        teamId
      })
    ).resolves.toEqual([
      {
        resource: foreignSnapshot[0],
        error: SkillErrEnum.unAuthSkill
      }
    ]);

    // 发布（blockOnUnauthorized: true）与保存草稿（blockOnUnauthorized: false）均保留已有权限快照中的有效归属技能，不被异常 name 剔除或误报 unAuthSkill。
    mocks.getAppDraftVersion.mockResolvedValue({ resources: allowedSnapshot });
    const baseArgs = { appId: 'app-skill-snapshot', teamId, tmbId, extracted: allowedSnapshot };
    await expect(
      resolveAppResourcesByPermission({ ...baseArgs, blockOnUnauthorized: true })
    ).resolves.toEqual(allowedSnapshot);
    await expect(
      resolveAppResourcesByPermission({ ...baseArgs, blockOnUnauthorized: false })
    ).resolves.toEqual(allowedSnapshot);
    expect(mocks.authSkillByTmbId).not.toHaveBeenCalled();
  });
});

describe('App dataset references require an available index model', () => {
  const teamId = '65f000000000000000000022';
  const tmbId = '65f000000000000000000021';

  it('rejects a knowledge base whose embedding model is unavailable', async () => {
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Dataset without an available index model',
        teamId,
        tmbId,
        vectorModelId: 'missing-embedding-model'
      }
    });
    const handle = createModelHandle({
      models: [],
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'missing-dataset-index-model'
    });

    await expect(
      assertAppDatasetIndexModelsAvailable({
        resources: [{ type: 'dataset', id: String(dataset._id) }],
        teamId,
        modelHandle: handle,
        authorizedIds: new Set<string>()
      })
    ).rejects.toMatchObject({ message: ModelErrEnum.unExist });
  });

  it('rejects an active embedding model outside the actor authorized set', async () => {
    const modelId = 'unauthorized-embedding-model';
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Dataset with an unauthorized index model',
        teamId,
        tmbId,
        vectorModelId: modelId
      }
    });
    const handle = createModelHandle({
      models: [
        AIModelDataSchema.parse({
          scope: 'system',
          modelId,
          model: 'text-embedding-3-small',
          name: 'Text embedding 3 small',
          provider: 'openai',
          type: 'embedding',
          isActive: true,
          config: { defaultToken: 100, maxToken: 100, weight: 0 }
        })
      ],
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'unauthorized-dataset-index-model'
    });

    await expect(
      assertAppDatasetIndexModelsAvailable({
        resources: [{ type: 'dataset', id: String(dataset._id) }],
        teamId,
        modelHandle: handle,
        authorizedIds: new Set<string>()
      })
    ).rejects.toMatchObject({ message: ModelErrEnum.unAuthModel });
  });

  it('rejects a disabled embedding model', async () => {
    const modelId = 'disabled-embedding-model';
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Dataset with an unauthorized index model',
        teamId,
        tmbId,
        vectorModelId: modelId
      }
    });
    const handle = createModelHandle({
      models: [
        AIModelDataSchema.parse({
          scope: 'system',
          modelId,
          model: 'text-embedding-3-small',
          name: 'Text embedding 3 small',
          provider: 'openai',
          type: 'embedding',
          isActive: false,
          config: { defaultToken: 100, maxToken: 100, weight: 0 }
        })
      ],
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'unauthorized-dataset-index-model'
    });

    await expect(
      assertAppDatasetIndexModelsAvailable({
        resources: [{ type: 'dataset', id: String(dataset._id) }],
        teamId,
        modelHandle: handle,
        authorizedIds: new Set([modelId])
      })
    ).rejects.toMatchObject({ message: ModelErrEnum.unExist });
  });

  it('skips model lookup when no knowledge base is referenced', async () => {
    const getModelData = vi.fn();
    const modelHandle: Partial<ModelHandle> = { getModelData };

    await expect(
      assertAppDatasetIndexModelsAvailable({
        resources: [],
        teamId,
        modelHandle: modelHandle as ModelHandle,
        authorizedIds: new Set<string>()
      })
    ).resolves.toEqual(new Map());
    expect(getModelData).not.toHaveBeenCalled();
  });
});

describe('authTargetModelResource', () => {
  // App 分支只看版本快照，不读取 handle。
  const memberArgs = {
    teamId: 'team-1',
    tmbId: 'tmb-1',
    isRoot: false,
    handle: {} as ModelHandle
  };
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows a model that is declared in the published App version snapshot', async () => {
    mocks.getAppLatestVersion.mockResolvedValue({
      resources: [{ type: 'model', id: 'declared-model' }]
    });

    await expect(
      authTargetModelResource({
        targetType: ChatSourceTypeEnum.app,
        targetId: 'app-1',
        modelId: 'declared-model',
        ...memberArgs
      })
    ).resolves.toBeUndefined();
  });

  it('rejects a model that is missing from the published App version snapshot', async () => {
    mocks.getAppLatestVersion.mockResolvedValue({
      resources: [{ type: 'model', id: 'other-model' }]
    });

    await expect(
      authTargetModelResource({
        targetType: ChatSourceTypeEnum.app,
        targetId: 'app-1',
        modelId: 'undeclared-model',
        ...memberArgs
      })
    ).rejects.toMatchObject({ message: ModelErrEnum.unAuthModel });
  });

  it('uses explicitly passed snapshot resources when available', async () => {
    await expect(
      authTargetModelResource({
        targetType: ChatSourceTypeEnum.app,
        targetId: 'app-1',
        modelId: 'declared-model',
        ...memberArgs,
        resources: [{ type: 'model', id: 'declared-model' }]
      })
    ).resolves.toBeUndefined();

    expect(mocks.getAppLatestVersion).not.toHaveBeenCalled();
  });
});

describe('team models in App resource permissions', () => {
  const teamId = '65f000000000000000000002';
  const tmbId = '65f000000000000000000001';
  const ownId = '65f000000000000000000011';
  const disabledId = '65f000000000000000000012';
  const privateId = '65f000000000000000000013';
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(appRepoOverrides);
    appRepoOverrides.findTmbIdById = mocks.findAppTmbIdById;
    mocks.getTmbInfoByTmbId.mockResolvedValue({ teamId, permission: { hasManagePer: false } });
    const models = [
      { modelId: ownId, tmbId, isActive: true },
      { modelId: disabledId, tmbId, isActive: false },
      { modelId: privateId, tmbId: '65f000000000000000000099', isActive: true }
    ].map((model) =>
      AIModelDataSchema.parse({
        ...model,
        model: model.modelId,
        name: 'Private model',
        provider: 'OpenAI',
        type: 'llm',
        scope: 'team',
        teamId,
        config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
      })
    );
    mocks.getTeamModelHandle.mockResolvedValue(
      createModelHandle({
        models,
        defaultModels: {},
        configuredDefaultModelIds: {},
        revision: 1,
        version: 'app-resource-team-catalog'
      })
    );
  });

  it('allows an owned team model through ID authorization', async () => {
    await expect(
      checkAppResourceReadPermissions({ resources: [{ type: 'model', id: ownId }], tmbId })
    ).resolves.toBeUndefined();
  });
  it('distinguishes a disabled model from another member private model in the same snapshot', async () => {
    const disabled = { type: 'model' as const, id: disabledId };
    const privateModel = { type: 'model' as const, id: privateId };
    expect(
      await getUnauthorizedAppResources({ resources: [disabled, privateModel], tmbId })
    ).toEqual([
      { resource: disabled, error: ModelErrEnum.unExist },
      { resource: privateModel, error: ERROR_ENUM.unAuthModel }
    ]);
  });

  it('authorizes non-App targets with the caller handle instead of the App resource pipeline', async () => {
    const handle = await mocks.getTeamModelHandle();
    mocks.getTeamModelHandle.mockClear();
    const args = {
      targetType: ChatSourceTypeEnum.skillEdit,
      targetId: 'skill-1',
      teamId,
      tmbId,
      isRoot: false,
      handle
    };

    await expect(authTargetModelResource({ ...args, modelId: ownId })).resolves.toBeUndefined();
    await expect(authTargetModelResource({ ...args, modelId: privateId })).rejects.toMatchObject({
      message: ModelErrEnum.unAuthModel
    });
    // root 也不能使用其他成员的团队模型。
    await expect(
      authTargetModelResource({ ...args, isRoot: true, modelId: privateId })
    ).rejects.toMatchObject({ message: ModelErrEnum.unAuthModel });
    expect(mocks.getTeamModelHandle).not.toHaveBeenCalled();
    expect(mocks.getAppLatestVersion).not.toHaveBeenCalled();
  });

  describe('App target follows the debug resource chain', () => {
    const appId = '65f000000000000000000071';
    const getArgs = async (authType?: 'token' | 'outLink') => {
      const handle = await mocks.getTeamModelHandle();
      mocks.getTeamModelHandle.mockClear();
      return {
        targetType: ChatSourceTypeEnum.app,
        targetId: appId,
        teamId,
        tmbId,
        isRoot: false,
        authType,
        handle,
        resources: []
      };
    };

    it('allows a token member to use a model declared by the draft snapshot baseline', async () => {
      mocks.getAppDraftVersion.mockResolvedValue({ resources: [{ type: 'model', id: privateId }] });

      await expect(
        authTargetModelResource({ ...(await getArgs('token')), modelId: privateId })
      ).resolves.toBeUndefined();
      expect(mocks.getAppDraftVersion).toHaveBeenCalledWith(appId, undefined);
    });

    it('authorizes models added relative to the draft with the member use permission', async () => {
      mocks.getAppDraftVersion.mockResolvedValue({ resources: [] });
      const args = await getArgs('token');

      await expect(authTargetModelResource({ ...args, modelId: ownId })).resolves.toBeUndefined();
      await expect(authTargetModelResource({ ...args, modelId: privateId })).rejects.toBe(
        ERROR_ENUM.unAuthModel
      );
      // 复用调用方 handle，不重复读取模型目录。
      expect(mocks.getTeamModelHandle).not.toHaveBeenCalled();
    });

    it('rejects non-token identities without falling back to the draft snapshot', async () => {
      await expect(
        authTargetModelResource({ ...(await getArgs('outLink')), modelId: ownId })
      ).rejects.toMatchObject({ message: ModelErrEnum.unAuthModel });
      expect(mocks.getAppDraftVersion).not.toHaveBeenCalled();
    });
  });
});

describe('getAppDraftResourceBaseline', () => {
  const appId = '65f000000000000000000071';
  const ownerId = '65f000000000000000000072';
  const datasetId = '65f000000000000000000073';
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(appRepoOverrides);
    appRepoOverrides.findTmbIdById = mocks.findAppTmbIdById;
    mocks.getAppDraftVersion.mockReset();
    mocks.findAppTmbIdById.mockResolvedValue(ownerId);
    mocks.getTmbInfoByTmbId.mockResolvedValue({ teamId: 'team', permission: {} });
    mocks.authDatasetByTmbId.mockReset().mockResolvedValue({ dataset: { teamId: 'team' } });
  });
  afterEach(() => {
    resetDalRepoOverrides(appRepoOverrides);
  });
  const legacyDraft = () => ({
    nodes: [
      {
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetSelectList,
            value: [{ datasetId }],
            renderTypeList: [FlowNodeInputTypeEnum.selectDataset]
          }
        ]
      }
    ]
  });

  it('uses empty or valid stored snapshots without reading the App owner', async () => {
    for (const resources of [[], [{ type: 'dataset', id: datasetId }]]) {
      mocks.getAppDraftVersion.mockResolvedValue({ resources });
      await expect(getAppDraftResourceBaseline({ appId })).resolves.toEqual(resources);
    }
    expect(mocks.findAppTmbIdById).not.toHaveBeenCalled();
  });
  it('uses an already-read draft or confirmed absence without querying it again', async () => {
    const draftId = '65f00000000000000000007a';
    const resources = [{ type: 'dataset' as const, id: datasetId }];
    const draftVersion = { appId: draftId, nodes: [], chatConfig: {}, resources };

    await expect(
      getAppDraftResourceBaseline({ appId: draftId.toUpperCase(), draftVersion })
    ).resolves.toEqual(resources);
    await expect(getAppDraftResourceBaseline({ appId, draftVersion: null })).resolves.toEqual([]);
    await expect(getAppDraftResourceBaseline({ appId, draftVersion })).rejects.toThrow(
      'Draft version belongs to another app'
    );
    expect(mocks.getAppDraftVersion).not.toHaveBeenCalled();
  });
  it('keeps an invalid stored array empty even if nodes contain resources', async () => {
    mocks.getAppDraftVersion.mockResolvedValue({
      ...legacyDraft(),
      resources: [{ type: 'invalid', id: datasetId }]
    });
    await expect(getAppDraftResourceBaseline({ appId })).resolves.toEqual([]);
    expect(mocks.findAppTmbIdById).not.toHaveBeenCalled();
  });
  it('filters a missing snapshot by the App owner before using it as a baseline', async () => {
    mocks.getAppDraftVersion.mockResolvedValue(legacyDraft());
    await expect(getAppDraftResourceBaseline({ appId })).resolves.toEqual([
      { type: 'dataset', id: datasetId }
    ]);
    expect(mocks.authDatasetByTmbId).toHaveBeenCalledWith(
      expect.objectContaining({ tmbId: ownerId, datasetId })
    );
    mocks.authDatasetByTmbId.mockRejectedValueOnce(DatasetErrEnum.unAuthDataset);
    await expect(getAppDraftResourceBaseline({ appId })).resolves.toEqual([]);
  });
  it('returns no baseline when draft or owner is missing and propagates storage errors', async () => {
    mocks.getAppDraftVersion.mockResolvedValue(null);
    await expect(getAppDraftResourceBaseline({ appId })).resolves.toEqual([]);
    mocks.getAppDraftVersion.mockResolvedValue(legacyDraft());
    mocks.findAppTmbIdById.mockResolvedValue(null);
    await expect(getAppDraftResourceBaseline({ appId })).resolves.toEqual([]);
    const error = new Error('database unavailable');
    mocks.getAppDraftVersion.mockRejectedValue(error);
    await expect(getAppDraftResourceBaseline({ appId })).rejects.toBe(error);
  });
});

describe('prepareAppWorkflowResources', () => {
  const teamId = '65f000000000000000000002';
  const tmbId = '65f000000000000000000001';
  const model = { modelId: 'resolved-model-id', model: 'legacy-llm', type: ModelTypeEnum.llm };
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(appRepoOverrides);
    appRepoOverrides.findTmbIdById = mocks.findAppTmbIdById;
    mocks.getTmbInfoByTmbId.mockResolvedValue({ teamId, permission: { hasManagePer: false } });
    mocks.getAppDraftVersion.mockResolvedValue({
      resources: [{ type: 'model', id: model.modelId }]
    });
    mocks.getTeamModelHandle.mockResolvedValue({
      version: 'prepare-catalog',
      getActiveModels: () => [model],
      getAllModels: () => [model],
      getSystemModels: () => [model],
      getTeamModels: () => [],
      getDefaultModelIds: () => ({})
    });
  });
  it.each([true, false])(
    'keeps root debug resource references in the target team: sameTeam=%s',
    async (sameTeam) => {
      const datasetId = '65f000000000000000000073';
      mocks.getAppDraftVersion.mockResolvedValue({ resources: [] });
      mocks.authDatasetByTmbId.mockResolvedValue({
        dataset: { teamId: sameTeam ? teamId : 'other-team' }
      });
      const prepared = prepareAppWorkflowResources({
        appId: 'app',
        teamId,
        tmbId,
        isRoot: true,
        nodes: [
          {
            nodeId: 'search',
            name: 'Search',
            flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
            outputs: [],
            inputs: [
              {
                key: NodeInputKeyEnum.datasetSelectList,
                value: [{ datasetId }],
                renderTypeList: [FlowNodeInputTypeEnum.selectDataset]
              }
            ]
          }
        ] as any
      });
      if (sameTeam) {
        await expect(prepared).resolves.toEqual([{ type: 'dataset', id: datasetId }]);
      } else {
        await expect(prepared).rejects.toBe(DatasetErrEnum.unAuthDataset);
      }
    }
  );
  it.each([NodeInputKeyEnum.aiModel, NodeInputKeyEnum.aiModelId])(
    'prepares a dynamic %s without authorizing the expression as a model ID',
    async (key) => {
      await expect(
        prepareAppWorkflowResources({
          appId: 'app',
          teamId,
          tmbId,
          nodes: [
            {
              nodeId: 'chat',
              name: 'Chat',
              flowNodeType: FlowNodeTypeEnum.chatNode,
              inputs: [
                {
                  key,
                  label: 'Model',
                  value: '{{selectedModel}}',
                  renderTypeList: [FlowNodeInputTypeEnum.hidden]
                }
              ],
              outputs: []
            }
          ]
        })
      ).resolves.toEqual([]);
    }
  );

  it('normalizes a legacy model and returns authorized resources without creating Workflow context', async () => {
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [
          {
            key: NodeInputKeyEnum.aiModel,
            value: model.model,
            renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
          }
        ]
      }
    ];
    const resources = await prepareAppWorkflowResources({
      appId: 'app',
      nodes: nodes as any,
      teamId,
      tmbId
    });
    expect(resources).toEqual([{ type: 'model', id: model.modelId }]);
    expect(nodes[0].inputs[0]).toMatchObject({
      key: NodeInputKeyEnum.aiModelId,
      value: model.modelId
    });
    expect(mocks.findAppTmbIdById).not.toHaveBeenCalled();
  });

  it('extracts selectLLMModel config values from Agent selectedTools and enforces permission checks', async () => {
    const getSystemToolDetailSpy = vi
      .spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail')
      .mockResolvedValue({
        id: 'systemTool-modelInvokeTest',
        version: '1.0.0',
        status: 1,
        source: 'system',
        isToolSet: false,
        avatar: '',
        name: { en: 'Model Invoke Test' },
        intro: { en: 'Test tool' },
        author: 'FastGPT',
        tags: [],
        currentCost: 0,
        systemKeyCost: 0,
        hasTokenFee: false,
        hasSystemSecret: false,
        systemSecretStatus: 'none',
        inputSchema: {
          type: 'object',
          properties: {
            summaryModel: {
              type: 'string',
              format: 'modelId',
              description: 'Summary LLM model'
            },
            ignoredModelField: {
              type: 'string',
              description: 'Plain string field that should not be treated as a model selector'
            },
            agentGeneratedModel: {
              type: 'string',
              format: 'modelId',
              description: 'Explicitly marked agentGenerated'
            },
            defaultOnlyModel: {
              type: 'string',
              format: 'modelId',
              default: 'schema-default-model-id',
              description: 'Static schema default without explicit config should be ignored'
            }
          }
        }
      } as any);

    try {
      const agentNodes = [
        {
          nodeId: 'agent-1',
          name: 'Agent',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'systemTool-modelInvokeTest',
                  source: 'system',
                  inputs: [
                    { key: 'summaryModel', mode: AgentToolInputModeEnum.manual },
                    { key: 'ignoredModelField', mode: AgentToolInputModeEnum.manual },
                    { key: 'agentGeneratedModel', mode: AgentToolInputModeEnum.agentGenerated }
                  ],
                  config: {
                    summaryModel: model.modelId,
                    ignoredModelField: 'not-a-model-selector',
                    agentGeneratedModel: '65f000000000000000000999'
                  }
                }
              ]
            }
          ],
          outputs: []
        }
      ];

      const modelHandle = (await mocks.getTeamModelHandle()) as ModelHandle;

      const extractedOnlyToolModels = await extractSelectedToolResources({
        nodes: agentNodes as any,
        teamId,
        modelHandle
      });
      expect(extractedOnlyToolModels).toEqual([{ type: 'model', id: model.modelId }]);

      const combined = await extractAppResourcesWithToolModels({
        nodes: agentNodes as any,
        teamId,
        modelHandle
      });
      expect(combined).toEqual([{ type: 'model', id: model.modelId }]);

      const prepared = await prepareAppWorkflowResources({
        appId: 'app-with-agent-tool',
        nodes: agentNodes as any,
        teamId,
        tmbId
      });
      expect(prepared).toEqual([{ type: 'model', id: model.modelId }]);

      // Without the draft snapshot baseline, a private model in selectedTools[*].config is rejected
      const privateModel = AIModelDataSchema.parse({
        scope: 'team',
        teamId,
        tmbId: '65f000000000000000000099',
        isActive: true,
        modelId: 'private-tool-model-id',
        model: 'private-tool-llm',
        name: 'Private Tool LLM',
        provider: 'OpenAI',
        type: 'llm',
        config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
      });
      const restrictedHandle = createModelHandle({
        models: [privateModel],
        defaultModels: {},
        configuredDefaultModelIds: {},
        revision: 1,
        version: 'restricted-tool-model-catalog'
      });
      mocks.getAppDraftVersion.mockResolvedValueOnce({ resources: [] });
      mocks.getTeamModelHandle.mockResolvedValueOnce(restrictedHandle);

      const unauthorizedAgentNodes = [
        {
          ...agentNodes[0],
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'systemTool-modelInvokeTest',
                  source: 'system',
                  inputs: [{ key: 'summaryModel', mode: AgentToolInputModeEnum.manual }],
                  config: {
                    summaryModel: privateModel.modelId
                  }
                }
              ]
            }
          ]
        }
      ];

      await expect(
        prepareAppWorkflowResources({
          appId: 'app-with-agent-tool',
          nodes: unauthorizedAgentNodes as any,
          teamId,
          tmbId
        })
      ).rejects.toBe(ERROR_ENUM.unAuthModel);
    } finally {
      getSystemToolDetailSpy.mockRestore();
    }
  });

  it('normalizes uppercase hex entity modelId equivalently for publish auth and draft snapshots while preserving legacy model name matching', async () => {
    const lowerModelId = '68ad85a7463006c963799a05';
    const upperModelId = lowerModelId.toUpperCase();
    const hexModel = AIModelDataSchema.parse({
      scope: 'system',
      isActive: true,
      modelId: lowerModelId,
      model: 'Legacy-Case-Model',
      name: 'Hex Entity LLM',
      provider: 'OpenAI',
      type: 'llm',
      config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
    });
    const hexModelHandle = createModelHandle({
      models: [hexModel],
      defaultModels: {},
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'v1'
    });
    mocks.getTeamModelHandle.mockResolvedValue(hexModelHandle);

    const getSystemToolDetailSpy = vi
      .spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail')
      .mockResolvedValue(
        SystemToolDetailSchema.parse({
          id: 'systemTool-modelInvokeTest',
          version: '1.0.0',
          status: PluginStatusEnum.Normal,
          source: 'system',
          isToolSet: false,
          avatar: '',
          name: { en: 'Model Invoke Test' },
          intro: { en: 'Test tool' },
          author: 'FastGPT',
          tags: [],
          currentCost: 0,
          systemKeyCost: 0,
          hasTokenFee: false,
          hasSystemSecret: false,
          systemSecretStatus: SystemToolSystemSecretStatusEnum.none,
          inputSchema: {
            type: 'object',
            properties: {
              summaryModel: {
                type: 'string',
                format: 'modelId'
              }
            }
          }
        })
      );

    const buildNodes = (summaryModel: string): StoreNodeItemType[] => [
      {
        nodeId: 'agent-hex',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Selected Tools',
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [
              {
                id: 'systemTool-modelInvokeTest',
                source: 'system',
                inputs: [{ key: 'summaryModel', mode: AgentToolInputModeEnum.manual }],
                config: { summaryModel }
              }
            ]
          }
        ],
        outputs: []
      }
    ];

    try {
      for (const candidate of [lowerModelId, upperModelId, 'Legacy-Case-Model']) {
        const nodes = buildNodes(candidate);
        const published = await prepareAppWorkflowResources({
          appId: 'app-hex-model',
          nodes,
          teamId,
          tmbId
        });
        expect(published).toEqual([{ type: 'model', id: lowerModelId }]);
        const normalizedTools = nodes[0].inputs[0].value as Array<{
          config: Record<string, unknown>;
        }>;
        expect(normalizedTools[0].config.summaryModel).toBe(lowerModelId);

        const extracted = await extractAppResourcesWithToolModels({
          nodes: buildNodes(candidate),
          teamId,
          modelHandle: hexModelHandle
        });
        expect(extracted).toEqual([{ type: 'model', id: lowerModelId }]);

        const draftSnapshot = await resolveAppResourcesByPermission({
          appId: 'app-hex-model',
          extracted,
          teamId,
          tmbId,
          blockOnUnauthorized: false,
          draftVersion: null,
          modelHandle: hexModelHandle
        });
        expect(draftSnapshot).toEqual([{ type: 'model', id: lowerModelId }]);
      }
    } finally {
      getSystemToolDetailSpy.mockRestore();
    }
  });

  it('handles plugin tool detail lookup errors by entry policy, skips non-model configs, and queries exact version', async () => {
    const getSystemToolDetailSpy = vi
      .spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail')
      .mockRejectedValue(new Error('Plugin service temporarily unavailable'));

    try {
      const staticModelId = '65f000000000000000000777';
      const nodesWithUnavailableTools = [
        {
          nodeId: 'chat-node',
          name: 'AI Chat',
          flowNodeType: FlowNodeTypeEnum.chatNode,
          inputs: [
            {
              key: NodeInputKeyEnum.aiModelId,
              renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
              value: staticModelId
            }
          ],
          outputs: []
        },
        {
          nodeId: 'agent-fail',
          name: 'Agent',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'systemTool-modelInvokeTest',
                  source: 'system',
                  version: '1.2.3',
                  config: {
                    summaryModel: '65f000000000000000000888'
                  }
                }
              ]
            }
          ],
          outputs: []
        }
      ];

      // 1) Draft auto-save / create-copy (default / onToolDetailError='ignore') keeps static resources and does not block.
      const draftExtracted = await extractAppResourcesWithToolModels({
        nodes: nodesWithUnavailableTools as any,
        teamId
      });
      expect(draftExtracted).toEqual([{ type: 'model', id: staticModelId }]);
      expect(getSystemToolDetailSpy).toHaveBeenCalledWith({
        pluginId: 'systemTool-modelInvokeTest',
        source: 'system',
        version: '1.2.3'
      });

      // 2) Publish / debug strict mode (onToolDetailError='throw') rejects so publish keeps the previous valid version.
      await expect(
        extractSelectedToolResources({
          nodes: nodesWithUnavailableTools as any,
          teamId,
          onToolDetailError: 'throw'
        })
      ).rejects.toThrow('Plugin service temporarily unavailable');

      await expect(
        extractAppResourcesWithToolModels({
          nodes: nodesWithUnavailableTools as any,
          teamId,
          onToolDetailError: 'throw'
        })
      ).rejects.toThrow('Plugin service temporarily unavailable');

      // 3) Ordinary tools that only hold secrets (systemInputConfig) or non-model values skip plugin detail lookup entirely.
      getSystemToolDetailSpy.mockClear();
      const ordinaryToolNodes = [
        {
          nodeId: 'agent-ordinary',
          name: 'Agent',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'systemTool-removedOrdinaryTool',
                  source: 'system',
                  config: {
                    [NodeInputKeyEnum.systemInputConfig]: { apiKey: 'secret' },
                    limit: 10,
                    enabled: true,
                    dynamicRef: '{{start.query}}'
                  }
                }
              ]
            }
          ],
          outputs: []
        }
      ];
      await expect(
        extractSelectedToolResources({
          nodes: ordinaryToolNodes as any,
          teamId,
          onToolDetailError: 'throw'
        })
      ).resolves.toEqual([]);
      expect(getSystemToolDetailSpy).not.toHaveBeenCalled();
    } finally {
      getSystemToolDetailSpy.mockRestore();
    }
  });

  it('preserves unchanged verified tool model bindings across degraded draft saves and allows publish after recovery', async () => {
    const privateModel = AIModelDataSchema.parse({
      scope: 'team',
      teamId,
      tmbId: '65f000000000000000000099',
      isActive: true,
      modelId: 'private-tool-model-baseline-id',
      model: 'private-tool-baseline-llm',
      name: 'Private Tool Baseline LLM',
      provider: 'OpenAI',
      type: 'llm',
      config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
    });
    const anotherPrivateModel = AIModelDataSchema.parse({
      scope: 'team',
      teamId,
      tmbId: '65f000000000000000000099',
      isActive: true,
      modelId: 'private-tool-model-other-id',
      model: 'private-tool-other-llm',
      name: 'Private Tool Other LLM',
      provider: 'OpenAI',
      type: 'llm',
      config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
    });
    const systemModel = AIModelDataSchema.parse({
      scope: 'system',
      isActive: true,
      name: 'Resolved Model',
      provider: 'OpenAI',
      config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 },
      ...model
    });
    const restrictedHandle = createModelHandle({
      models: [systemModel, privateModel, anotherPrivateModel],
      defaultModels: {},
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'degraded-draft-recovery-catalog'
    });
    mocks.getTeamModelHandle.mockResolvedValue(restrictedHandle);

    const buildAgentNodes = ({
      toolVersion = '1.2.3',
      modelId = privateModel.modelId,
      mode = AgentToolInputModeEnum.manual,
      includeTool = true
    }: {
      toolVersion?: string;
      modelId?: string;
      mode?: AgentToolInputModeEnum;
      includeTool?: boolean;
    } = {}) => [
      {
        nodeId: 'agent-1',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: includeTool
              ? [
                  {
                    id: 'systemTool-modelInvokeTest',
                    source: 'system',
                    version: toolVersion,
                    inputs: [{ key: 'summaryModel', mode }],
                    config: {
                      summaryModel: modelId
                    }
                  }
                ]
              : []
          }
        ],
        outputs: []
      }
    ];

    const toolDetailPayload = {
      id: 'systemTool-modelInvokeTest',
      version: '1.2.3',
      status: 1,
      source: 'system',
      isToolSet: false,
      avatar: '',
      name: { en: 'Model Invoke Test' },
      intro: { en: 'Test tool' },
      author: 'FastGPT',
      tags: [],
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none',
      inputSchema: {
        type: 'object',
        properties: {
          summaryModel: {
            type: 'string',
            format: 'modelId',
            description: 'Summary LLM model'
          }
        }
      }
    } as any;

    const appId = 'app-degraded-draft-recovery';
    const initialNodes = buildAgentNodes();
    const initialDraftVersion = {
      appId,
      nodes: initialNodes as any,
      resources: [{ type: 'model' as const, id: privateModel.modelId }]
    };

    const getSystemToolDetailSpy = vi.spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail');

    try {
      // 1) Tool detail temporarily fails during draft auto-save for a collaborator without model permission.
      getSystemToolDetailSpy.mockRejectedValue(new Error('Plugin service temporarily unavailable'));

      const degradedExtraction = await inspectAppResourcesWithToolModels({
        nodes: initialNodes as any,
        teamId,
        modelHandle: restrictedHandle,
        onToolDetailError: 'ignore'
      });
      expect(degradedExtraction.resources).toEqual([]);
      expect(degradedExtraction.unresolvedToolCandidates).toHaveLength(1);

      const savedDraftResources = await resolveAppResourcesByPermission({
        appId,
        extracted: degradedExtraction.resources,
        unresolvedToolCandidates: degradedExtraction.unresolvedToolCandidates,
        tmbId,
        teamId,
        blockOnUnauthorized: false,
        modelHandle: restrictedHandle,
        draftVersion: initialDraftVersion
      });
      expect(savedDraftResources).toEqual([{ type: 'model', id: privateModel.modelId }]);

      // 2) Once tool detail recovers, publishing from the saved degraded draft still inherits the verified binding.
      getSystemToolDetailSpy.mockResolvedValue(toolDetailPayload);

      const savedDraftVersion = {
        appId,
        nodes: initialNodes as any,
        resources: savedDraftResources
      };
      const recoveredExtraction = await inspectAppResourcesWithToolModels({
        nodes: initialNodes as any,
        teamId,
        modelHandle: restrictedHandle,
        onToolDetailError: 'throw'
      });
      expect(recoveredExtraction.unresolvedToolCandidates).toEqual([]);
      const publishedResources = await resolveAppResourcesByPermission({
        appId,
        extracted: recoveredExtraction.resources,
        unresolvedToolCandidates: recoveredExtraction.unresolvedToolCandidates,
        tmbId,
        teamId,
        blockOnUnauthorized: true,
        modelHandle: restrictedHandle,
        draftVersion: savedDraftVersion
      });
      expect(publishedResources).toEqual([{ type: 'model', id: privateModel.modelId }]);

      // 3) Removing the tool, changing its model/mode/version during outage must NOT preserve the old baseline.
      getSystemToolDetailSpy.mockRejectedValue(new Error('Plugin service temporarily unavailable'));

      // 3a) Tool removed
      const removedNodes = buildAgentNodes({ includeTool: false });
      const removedExtraction = await inspectAppResourcesWithToolModels({
        nodes: removedNodes as any,
        teamId,
        modelHandle: restrictedHandle,
        onToolDetailError: 'ignore'
      });
      expect(removedExtraction.unresolvedToolCandidates).toEqual([]);
      const removedDraftResources = await resolveAppResourcesByPermission({
        appId,
        extracted: removedExtraction.resources,
        unresolvedToolCandidates: removedExtraction.unresolvedToolCandidates,
        tmbId,
        teamId,
        blockOnUnauthorized: false,
        modelHandle: restrictedHandle,
        draftVersion: initialDraftVersion
      });
      expect(removedDraftResources).toEqual([]);

      // 3b) Model changed (even to another model in baseline)
      const draftWithTwoModels = {
        appId,
        nodes: initialNodes as any,
        resources: [
          { type: 'model' as const, id: privateModel.modelId },
          { type: 'model' as const, id: anotherPrivateModel.modelId }
        ]
      };
      const changedModelNodes = buildAgentNodes({ modelId: anotherPrivateModel.modelId });
      const changedModelExtraction = await inspectAppResourcesWithToolModels({
        nodes: changedModelNodes as any,
        teamId,
        modelHandle: restrictedHandle,
        onToolDetailError: 'ignore'
      });
      const changedModelDraftResources = await resolveAppResourcesByPermission({
        appId,
        extracted: changedModelExtraction.resources,
        unresolvedToolCandidates: changedModelExtraction.unresolvedToolCandidates,
        tmbId,
        teamId,
        blockOnUnauthorized: false,
        modelHandle: restrictedHandle,
        draftVersion: draftWithTwoModels
      });
      expect(changedModelDraftResources).toEqual([]);

      // 3c) Input mode switched to agentGenerated
      const agentGeneratedNodes = buildAgentNodes({ mode: AgentToolInputModeEnum.agentGenerated });
      const agentGeneratedExtraction = await inspectAppResourcesWithToolModels({
        nodes: agentGeneratedNodes as any,
        teamId,
        modelHandle: restrictedHandle,
        onToolDetailError: 'ignore'
      });
      const agentGeneratedDraftResources = await resolveAppResourcesByPermission({
        appId,
        extracted: agentGeneratedExtraction.resources,
        unresolvedToolCandidates: agentGeneratedExtraction.unresolvedToolCandidates,
        tmbId,
        teamId,
        blockOnUnauthorized: false,
        modelHandle: restrictedHandle,
        draftVersion: initialDraftVersion
      });
      expect(agentGeneratedDraftResources).toEqual([]);

      // 3d) Tool version changed
      const changedVersionNodes = buildAgentNodes({ toolVersion: '2.0.0' });
      const changedVersionExtraction = await inspectAppResourcesWithToolModels({
        nodes: changedVersionNodes as any,
        teamId,
        modelHandle: restrictedHandle,
        onToolDetailError: 'ignore'
      });
      const changedVersionDraftResources = await resolveAppResourcesByPermission({
        appId,
        extracted: changedVersionExtraction.resources,
        unresolvedToolCandidates: changedVersionExtraction.unresolvedToolCandidates,
        tmbId,
        teamId,
        blockOnUnauthorized: false,
        modelHandle: restrictedHandle,
        draftVersion: initialDraftVersion
      });
      expect(changedVersionDraftResources).toEqual([]);

      // 3e) Re-adding the removed tool after recovery is rejected as unauthorized
      getSystemToolDetailSpy.mockResolvedValue(toolDetailPayload);
      const readdedExtraction = await inspectAppResourcesWithToolModels({
        nodes: initialNodes as any,
        teamId,
        modelHandle: restrictedHandle,
        onToolDetailError: 'throw'
      });
      await expect(
        resolveAppResourcesByPermission({
          appId,
          extracted: readdedExtraction.resources,
          unresolvedToolCandidates: readdedExtraction.unresolvedToolCandidates,
          tmbId,
          teamId,
          blockOnUnauthorized: true,
          modelHandle: restrictedHandle,
          draftVersion: {
            appId,
            nodes: removedNodes as any,
            resources: removedDraftResources
          }
        })
      ).rejects.toBe(ERROR_ENUM.unAuthModel);
    } finally {
      getSystemToolDetailSpy.mockRestore();
    }
  });

  it('preserves unchanged verified tool dataset bindings across degraded draft saves', async () => {
    const verifiedDataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: '65f000000000000000000099',
        name: 'Verified Tool Dataset'
      }
    });
    const unverifiedDataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: '65f000000000000000000099',
        name: 'Unverified Tool Dataset'
      }
    });

    const buildDatasetToolNodes = (datasetIds: string[]) => [
      {
        nodeId: 'agent-ds-1',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            renderTypeList: [FlowNodeInputTypeEnum.selectTool],
            value: [
              {
                id: 'systemTool-datasetInvokeTest',
                source: 'system',
                version: '1.0.0',
                inputs: [{ key: 'datasets', mode: AgentToolInputModeEnum.manual }],
                config: {
                  datasets: datasetIds.map((datasetId) => ({ datasetId }))
                }
              }
            ]
          }
        ],
        outputs: []
      }
    ];

    const appId = 'app-degraded-dataset-recovery';
    const initialNodes = buildDatasetToolNodes([String(verifiedDataset._id)]);
    const initialDraftVersion = {
      appId,
      nodes: initialNodes as any,
      resources: [{ type: 'dataset' as const, id: String(verifiedDataset._id) }]
    };

    const getSystemToolDetailSpy = vi
      .spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail')
      .mockRejectedValue(new Error('Plugin service temporarily unavailable'));

    try {
      // Unchanged verified dataset binding is preserved on degraded draft save.
      const degradedExtraction = await inspectAppResourcesWithToolModels({
        nodes: initialNodes as any,
        teamId,
        onToolDetailError: 'ignore'
      });
      expect(degradedExtraction.resources).toEqual([]);
      expect(degradedExtraction.unresolvedToolCandidates).toHaveLength(1);

      const savedDraftResources = await resolveAppResourcesByPermission({
        appId,
        extracted: degradedExtraction.resources,
        unresolvedToolCandidates: degradedExtraction.unresolvedToolCandidates,
        tmbId,
        teamId,
        blockOnUnauthorized: false,
        draftVersion: initialDraftVersion
      });
      expect(savedDraftResources).toEqual([{ type: 'dataset', id: String(verifiedDataset._id) }]);

      // Adding a new dataset ID (even if in baseline) is not preserved unless it was already bound on the same key.
      const addedNodes = buildDatasetToolNodes([
        String(verifiedDataset._id),
        String(unverifiedDataset._id)
      ]);
      const addedExtraction = await inspectAppResourcesWithToolModels({
        nodes: addedNodes as any,
        teamId,
        onToolDetailError: 'ignore'
      });
      const addedDraftResources = await resolveAppResourcesByPermission({
        appId,
        extracted: addedExtraction.resources,
        unresolvedToolCandidates: addedExtraction.unresolvedToolCandidates,
        tmbId,
        teamId,
        blockOnUnauthorized: false,
        draftVersion: {
          ...initialDraftVersion,
          resources: [
            { type: 'dataset' as const, id: String(verifiedDataset._id) },
            { type: 'dataset' as const, id: String(unverifiedDataset._id) }
          ]
        }
      });
      expect(addedDraftResources).toEqual([{ type: 'dataset', id: String(verifiedDataset._id) }]);

      // Uppercase hex dataset IDs still match lowercase baseline while workflow expressions are ignored.
      const mixedNodes = buildDatasetToolNodes([
        String(verifiedDataset._id).toUpperCase(),
        '{{$node.out$}}'
      ]);
      const mixedExtraction = await inspectAppResourcesWithToolModels({
        nodes: mixedNodes as any,
        teamId,
        onToolDetailError: 'ignore'
      });
      const mixedDraftResources = await resolveAppResourcesByPermission({
        appId,
        extracted: mixedExtraction.resources,
        unresolvedToolCandidates: mixedExtraction.unresolvedToolCandidates,
        tmbId,
        teamId,
        blockOnUnauthorized: false,
        draftVersion: initialDraftVersion
      });
      expect(mixedDraftResources).toEqual([{ type: 'dataset', id: String(verifiedDataset._id) }]);
    } finally {
      getSystemToolDetailSpy.mockRestore();
    }

    // Normal schema-based extraction also filters workflow expressions and normalizes hex case.
    const schemaDetailSpy = vi
      .spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail')
      .mockResolvedValue({
        inputSchema: {
          type: 'object',
          properties: {
            datasets: {
              type: 'array',
              items: { type: 'string' },
              format: 'datasetIds'
            }
          }
        }
      } as any);
    try {
      const extracted = await extractSelectedToolResources({
        nodes: buildDatasetToolNodes([
          String(verifiedDataset._id).toUpperCase(),
          '{{$node.out$}}'
        ]) as any,
        teamId
      });
      expect(extracted).toEqual([{ type: 'dataset', id: String(verifiedDataset._id) }]);

      // Single-string dataset binding in Agent tool config must also be extracted.
      const singleStringNodes = [
        {
          nodeId: 'agent-ds-single',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              value: [
                {
                  id: 'systemTool-kbSearch',
                  name: 'KB Search',
                  config: {
                    datasets: String(verifiedDataset._id).toUpperCase()
                  }
                }
              ]
            }
          ]
        }
      ];
      const extractedSingle = await extractSelectedToolResources({
        nodes: singleStringNodes as any,
        teamId
      });
      expect(extractedSingle).toEqual([{ type: 'dataset', id: String(verifiedDataset._id) }]);

      // Debug tools from another member (or without tmbId) must not be queried, but must stay unresolved
      // so degraded draft saves preserve existing bindings and strict/batch paths reject or fail cleanly.
      schemaDetailSpy.mockClear();
      const buildDebugDatasetNodes = (datasets: unknown): StoreNodeItemType[] => [
        {
          nodeId: 'agent-debug-tool',
          name: 'Agent',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'systemTool-kbSearch',
                  name: 'KB Search',
                  source: 'debug:tmbId:tmb-owner',
                  config: {
                    datasets
                  }
                }
              ]
            }
          ],
          outputs: []
        }
      ];
      const debugNodes = buildDebugDatasetNodes(String(verifiedDataset._id));

      const foreignExtraction = await inspectAppResourcesWithToolModels({
        nodes: debugNodes,
        teamId,
        tmbId: 'tmb-attacker'
      });
      expect(foreignExtraction.resources).toEqual([]);
      expect(foreignExtraction.unresolvedToolCandidates).toHaveLength(1);
      expect(foreignExtraction.unresolvedToolCandidates[0]).toMatchObject({
        toolId: 'systemTool-kbSearch',
        detailSource: 'debug:tmbId:tmb-owner'
      });
      expect(schemaDetailSpy).not.toHaveBeenCalled();

      const missingMemberExtraction = await inspectAppResourcesWithToolModels({
        nodes: debugNodes,
        teamId
      });
      expect(missingMemberExtraction.resources).toEqual([]);
      expect(missingMemberExtraction.unresolvedToolCandidates).toHaveLength(1);
      expect(schemaDetailSpy).not.toHaveBeenCalled();

      await expect(
        inspectAppResourcesWithToolModels({
          nodes: debugNodes,
          teamId,
          tmbId: 'tmb-attacker',
          onToolDetailError: 'throw'
        })
      ).rejects.toBe('plugin.debug_source_forbidden');
      await expect(
        inspectAppResourcesWithToolModels({
          nodes: debugNodes,
          teamId,
          onToolDetailError: 'throw'
        })
      ).rejects.toBe('plugin.debug_tmb_id_required');
      expect(schemaDetailSpy).not.toHaveBeenCalled();

      // Collaborator draft save preserves unchanged verified baseline bindings without querying the debug tool.
      const debugDraftBaseline = {
        appId: 'app-degraded-debug-ds',
        nodes: debugNodes,
        resources: [{ type: 'dataset' as const, id: String(verifiedDataset._id) }]
      };
      const preservedDebugDraft = await resolveAppResourcesByPermission({
        appId: 'app-degraded-debug-ds',
        extracted: foreignExtraction.resources,
        unresolvedToolCandidates: foreignExtraction.unresolvedToolCandidates,
        tmbId,
        teamId,
        blockOnUnauthorized: false,
        draftVersion: debugDraftBaseline
      });
      expect(preservedDebugDraft).toEqual([{ type: 'dataset', id: String(verifiedDataset._id) }]);

      const addedDebugNodes = buildDebugDatasetNodes([
        String(verifiedDataset._id),
        String(unverifiedDataset._id)
      ]);
      const addedDebugExtraction = await inspectAppResourcesWithToolModels({
        nodes: addedDebugNodes,
        teamId,
        tmbId: 'tmb-attacker'
      });
      const addedDebugDraft = await resolveAppResourcesByPermission({
        appId: 'app-degraded-debug-ds',
        extracted: addedDebugExtraction.resources,
        unresolvedToolCandidates: addedDebugExtraction.unresolvedToolCandidates,
        tmbId,
        teamId,
        blockOnUnauthorized: false,
        draftVersion: {
          ...debugDraftBaseline,
          resources: [
            { type: 'dataset' as const, id: String(verifiedDataset._id) },
            { type: 'dataset' as const, id: String(unverifiedDataset._id) }
          ]
        }
      });
      expect(addedDebugDraft).toEqual([{ type: 'dataset', id: String(verifiedDataset._id) }]);
      expect(schemaDetailSpy).not.toHaveBeenCalled();

      const ownerExtraction = await inspectAppResourcesWithToolModels({
        nodes: debugNodes,
        teamId,
        tmbId: 'tmb-owner'
      });
      expect(ownerExtraction.resources).toEqual([
        { type: 'dataset', id: String(verifiedDataset._id) }
      ]);
      expect(schemaDetailSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginId: 'systemTool-kbSearch',
          source: 'debug:tmbId:tmb-owner'
        })
      );

      // Model key resolution: unverified debug tools populate unresolvedToolIds / throw, and shared cache never leaks across members.
      schemaDetailSpy.mockClear();
      schemaDetailSpy.mockResolvedValue(
        SystemToolDetailSchema.parse({
          id: 'systemTool-kbSearch',
          version: '1.0.0',
          status: PluginStatusEnum.Normal,
          source: 'debug:tmbId:tmb-owner',
          isToolSet: false,
          avatar: '',
          name: { en: 'KB Search' },
          intro: { en: 'KB Search' },
          author: 'Test',
          tags: [],
          currentCost: 0,
          systemKeyCost: 0,
          hasTokenFee: false,
          hasSystemSecret: false,
          systemSecretStatus: SystemToolSystemSecretStatusEnum.none,
          inputSchema: {
            type: 'object',
            properties: {
              summaryModel: { type: 'string', format: 'modelId' }
            }
          }
        })
      );
      const debugModelTool = {
        id: 'systemTool-kbSearch',
        name: 'KB Search',
        source: 'debug:tmbId:tmb-owner',
        config: {
          summaryModel: '507f1f77bcf86cd799439011'
        }
      };
      const debugModelNodes: StoreNodeItemType[] = [
        {
          nodeId: 'agent-debug-model',
          name: 'Agent',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [debugModelTool]
            }
          ],
          outputs: []
        }
      ];

      const missingMemberResolver = await resolveSelectedToolModelKeysResolver({
        nodes: debugModelNodes,
        teamId
      });
      expect(missingMemberResolver.unresolvedToolIds).toEqual([]);
      expect(missingMemberResolver.unverifiedDebugToolIds).toEqual(['systemTool-kbSearch']);
      expect(missingMemberResolver.getSelectedToolModelKeys(debugModelTool)).toEqual([]);
      expect(schemaDetailSpy).not.toHaveBeenCalled();

      await expect(
        resolveSelectedToolModelKeysResolver({
          nodes: debugModelNodes,
          teamId,
          tmbId: 'tmb-attacker',
          onToolDetailError: 'throw'
        })
      ).rejects.toBe('plugin.debug_source_forbidden');
      expect(schemaDetailSpy).not.toHaveBeenCalled();

      const sharedCache = createSystemToolResourceKeyCache();
      const ownerResolver = await resolveSelectedToolModelKeysResolver({
        nodes: debugModelNodes,
        teamId,
        tmbId: 'tmb-owner',
        cache: sharedCache
      });
      expect(ownerResolver.unresolvedToolIds).toEqual([]);
      expect(ownerResolver.getSelectedToolModelKeys(debugModelTool)).toEqual(['summaryModel']);
      expect(schemaDetailSpy).toHaveBeenCalledTimes(1);

      const foreignWithWarmCache = await resolveSelectedToolModelKeysResolver({
        nodes: debugModelNodes,
        teamId,
        tmbId: 'tmb-attacker',
        cache: sharedCache
      });
      expect(foreignWithWarmCache.unresolvedToolIds).toEqual([]);
      expect(foreignWithWarmCache.unverifiedDebugToolIds).toEqual(['systemTool-kbSearch']);
      expect(foreignWithWarmCache.getSelectedToolModelKeys(debugModelTool)).toEqual([]);
      await expect(
        resolveSelectedToolModelKeysResolver({
          nodes: debugModelNodes,
          teamId,
          tmbId: 'tmb-attacker',
          cache: sharedCache,
          onToolDetailError: 'throw'
        })
      ).rejects.toBe('plugin.debug_source_forbidden');
      expect(schemaDetailSpy).toHaveBeenCalledTimes(1);
    } finally {
      schemaDetailSpy.mockRestore();
    }
  });

  it('A1: extracts default rerank dependency for static multi-embedding datasets and enforces baseline inheritance vs unauthorized rejection', async () => {
    const teamId = new Types.ObjectId().toHexString();
    const tmbId = new Types.ObjectId().toHexString();
    const datasetRepo = injectRepo(DatasetRepoToken);
    const dsA = await datasetRepo.create({
      data: {
        teamId,
        tmbId,
        name: 'Embed A KB',
        vectorModelId: '507f1f77bcf86cd7994390a1',
        vectorModel: 'bge-m3'
      }
    });
    const dsB = await datasetRepo.create({
      data: {
        teamId,
        tmbId,
        name: 'Embed B KB',
        vectorModelId: '507f1f77bcf86cd7994390a2',
        vectorModel: 'text-embedding-3'
      }
    });
    const dsSameA = await datasetRepo.create({
      data: {
        teamId,
        tmbId,
        name: 'Embed A2 KB',
        vectorModelId: '507f1f77bcf86cd7994390a1',
        vectorModel: 'bge-m3'
      }
    });
    const defaultRerankId = '507f1f77bcf86cd7994390ff';

    const baseEmbeddingModels = [
      AIModelDataSchema.parse({
        scope: 'system',
        isActive: true,
        modelId: '507f1f77bcf86cd7994390a1',
        model: 'bge-m3',
        name: 'BGE-M3',
        provider: 'OpenAI',
        type: 'embedding',
        config: { defaultToken: 512, maxToken: 8192, weight: 1 }
      }),
      AIModelDataSchema.parse({
        scope: 'system',
        isActive: true,
        modelId: '507f1f77bcf86cd7994390a2',
        model: 'text-embedding-3',
        name: 'Text Embedding 3',
        provider: 'OpenAI',
        type: 'embedding',
        config: { defaultToken: 512, maxToken: 8192, weight: 1 }
      })
    ];
    const createHandle = (allowDefaultRerank: boolean) =>
      createModelHandle({
        models: [
          ...baseEmbeddingModels,
          ...(allowDefaultRerank
            ? [
                AIModelDataSchema.parse({
                  scope: 'system',
                  isActive: true,
                  modelId: defaultRerankId,
                  model: 'bge-reranker',
                  name: 'Default Rerank',
                  provider: 'OpenAI',
                  type: 'rerank',
                  config: {}
                })
              ]
            : [])
        ],
        configuredDefaultModelIds: allowDefaultRerank ? { rerank: defaultRerankId } : {},
        revision: 1,
        version: allowDefaultRerank ? 'auto-rerank-v1' : 'no-rerank-v1'
      });

    const buildDatasetSearchNode = ({
      datasets,
      searchMode = 'embedding',
      usingReRank = false
    }: {
      datasets: string[];
      searchMode?: string;
      usingReRank?: boolean;
    }): StoreNodeItemType[] => [
      {
        nodeId: 'dataset-search-1',
        name: 'Dataset Search',
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetSelectList,
            label: 'Datasets',
            renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
            value: datasets.map((datasetId) => ({ datasetId }))
          },
          {
            key: NodeInputKeyEnum.datasetSearchMode,
            label: 'Mode',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: searchMode
          },
          {
            key: NodeInputKeyEnum.datasetSearchUsingReRank,
            label: 'Rerank',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: usingReRank
          }
        ],
        outputs: []
      }
    ];

    // 1. 跨模型 datasetSearchNode + 发布者有默认 Rerank 权限 -> 快照收录默认 Rerank
    const authorizedResult = await inspectAppResourcesWithToolModels({
      nodes: buildDatasetSearchNode({ datasets: [String(dsA._id), String(dsB._id)] }),
      teamId,
      tmbId,
      isRoot: true,
      modelHandle: createHandle(true),
      authorizedIds: new Set([defaultRerankId])
    });
    expect(authorizedResult.resources).toEqual(
      expect.arrayContaining([
        { type: 'dataset', id: String(dsA._id) },
        { type: 'dataset', id: String(dsB._id) },
        { type: 'model', id: defaultRerankId }
      ])
    );

    // 2. 草稿与发布均先提取真实全局默认 Rerank 依赖（不按个人权限提前剥离），由 resolveAppResourcesByPermission 统一处理基线继承或过滤
    const unauthorizedResult = await inspectAppResourcesWithToolModels({
      nodes: buildDatasetSearchNode({ datasets: [String(dsA._id), String(dsB._id)] }),
      teamId,
      tmbId,
      modelHandle: createHandle(true),
      authorizedIds: new Set()
    });
    expect(unauthorizedResult.resources).toEqual(
      expect.arrayContaining([{ type: 'model', id: defaultRerankId }])
    );
    expect(unauthorizedResult.autoRerankModelId).toBe(defaultRerankId);

    // 3. 同模型多库 / fullTextRecall / 显式开启 usingReRank -> 不追加自动默认 Rerank
    const sameModelResult = await inspectAppResourcesWithToolModels({
      nodes: buildDatasetSearchNode({ datasets: [String(dsA._id), String(dsSameA._id)] }),
      teamId,
      tmbId,
      isRoot: true,
      modelHandle: createHandle(true),
      authorizedIds: new Set([defaultRerankId])
    });
    expect(sameModelResult.resources.some((r) => r.type === 'model')).toBe(false);

    const fullTextResult = await inspectAppResourcesWithToolModels({
      nodes: buildDatasetSearchNode({
        datasets: [String(dsA._id), String(dsB._id)],
        searchMode: 'fullTextRecall'
      }),
      teamId,
      tmbId,
      isRoot: true,
      modelHandle: createHandle(true),
      authorizedIds: new Set([defaultRerankId])
    });
    expect(fullTextResult.resources.some((r) => r.type === 'model')).toBe(false);

    // 4. Agent datasetParams 跨模型同样补录默认 Rerank
    const agentDatasetParamsNodes: StoreNodeItemType[] = [
      {
        nodeId: 'agent-legacy',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetParams,
            label: 'Dataset Params',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: {
              datasets: [{ datasetId: String(dsA._id) }, { datasetId: String(dsB._id) }],
              searchMode: 'mixedRecall',
              usingReRank: false
            }
          }
        ],
        outputs: []
      }
    ];
    const agentResult = await inspectAppResourcesWithToolModels({
      nodes: agentDatasetParamsNodes,
      teamId,
      tmbId,
      isRoot: true,
      modelHandle: createHandle(true),
      authorizedIds: new Set([defaultRerankId])
    });
    expect(agentResult.resources).toEqual(
      expect.arrayContaining([{ type: 'model', id: defaultRerankId }])
    );

    // 5. 多 Rerank 模型场景（QA P1-4 + Review #1）：系统存在默认 rerank-default 与次选 rerank-alt，
    // 发布者仅对 rerank-alt 有权 → 发布不被阻断，且快照不包含 rerank-alt（杜绝幽灵依赖）；
    // 发布者对 rerank-default 有权（或 isRoot）→ 快照包含 rerank-default。
    const systemDefaultRerankId = '507f1f77bcf86cd7994390d1';
    const altRerankId = '507f1f77bcf86cd7994390d2';
    const multiRerankHandle = createModelHandle({
      models: [
        AIModelDataSchema.parse({
          scope: 'system',
          isActive: true,
          modelId: '507f1f77bcf86cd7994390a1',
          model: 'bge-m3',
          name: 'BGE-M3',
          provider: 'OpenAI',
          type: 'embedding',
          config: { defaultToken: 512, maxToken: 8192, weight: 1 }
        }),
        AIModelDataSchema.parse({
          scope: 'system',
          isActive: true,
          modelId: '507f1f77bcf86cd7994390a2',
          model: 'text-embedding-3',
          name: 'Text Embedding 3',
          provider: 'OpenAI',
          type: 'embedding',
          config: { defaultToken: 512, maxToken: 8192, weight: 1 }
        }),
        AIModelDataSchema.parse({
          scope: 'system',
          isActive: true,
          modelId: systemDefaultRerankId,
          model: 'rerank-default',
          name: 'Default Rerank',
          provider: 'OpenAI',
          type: 'rerank',
          config: {}
        }),
        AIModelDataSchema.parse({
          scope: 'system',
          isActive: true,
          modelId: altRerankId,
          model: 'rerank-alt',
          name: 'Alt Rerank',
          provider: 'OpenAI',
          type: 'rerank',
          config: {}
        })
      ],
      configuredDefaultModelIds: { rerank: systemDefaultRerankId },
      revision: 1,
      version: 'multi-rerank-v1'
    });

    // 仅有次选重排权限时，提取层仍只声明全局默认 Rerank（绝不改选次选模型 altRerankId），后续权限判定交由 resolveAppResourcesByPermission。
    const onlyAltAuthorized = await inspectAppResourcesWithToolModels({
      nodes: buildDatasetSearchNode({ datasets: [String(dsA._id), String(dsB._id)] }),
      teamId,
      tmbId,
      isRoot: false,
      modelHandle: multiRerankHandle,
      authorizedIds: new Set([altRerankId])
    });
    expect(onlyAltAuthorized.resources).toEqual(
      expect.arrayContaining([{ type: 'model', id: systemDefaultRerankId }])
    );
    expect(onlyAltAuthorized.resources.some((r) => r.id === altRerankId)).toBe(false);

    const memberDefaultAuthorized = await inspectAppResourcesWithToolModels({
      nodes: buildDatasetSearchNode({ datasets: [String(dsA._id), String(dsB._id)] }),
      teamId,
      tmbId,
      isRoot: false,
      modelHandle: multiRerankHandle,
      authorizedIds: new Set([systemDefaultRerankId.toUpperCase()])
    });
    expect(memberDefaultAuthorized.resources).toEqual(
      expect.arrayContaining([{ type: 'model', id: systemDefaultRerankId }])
    );

    const rootMultiRerank = await inspectAppResourcesWithToolModels({
      nodes: buildDatasetSearchNode({ datasets: [String(dsA._id), String(dsB._id)] }),
      teamId,
      tmbId,
      isRoot: true,
      modelHandle: multiRerankHandle
    });
    expect(rootMultiRerank.resources).toEqual(
      expect.arrayContaining([{ type: 'model', id: systemDefaultRerankId }])
    );

    // 6. 历史节点输入 selectedType 无效但 renderTypeList[0] 为 reference 时，复用 toExtractableInput 正确识别为引用并跳过。
    const legacyInvalidSelectedTypeNodes = [
      {
        nodeId: 'dataset-search-ref',
        name: 'Dataset Search Ref',
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetSelectList,
            label: 'Datasets',
            renderTypeList: [FlowNodeInputTypeEnum.reference, FlowNodeInputTypeEnum.selectDataset],
            selectedType: 'legacyInvalidType',
            value: [{ datasetId: String(dsA._id) }, { datasetId: String(dsB._id) }]
          },
          {
            key: NodeInputKeyEnum.datasetSearchMode,
            label: 'Mode',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: 'embedding'
          },
          {
            key: NodeInputKeyEnum.datasetSearchUsingReRank,
            label: 'Rerank',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: false
          }
        ],
        outputs: []
      },
      {
        nodeId: 'agent-dataset-params-ref',
        name: 'Agent Ref',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetParams,
            label: 'Dataset Params',
            renderTypeList: [FlowNodeInputTypeEnum.reference, FlowNodeInputTypeEnum.hidden],
            selectedType: 'legacyInvalidType',
            value: {
              datasets: [{ datasetId: String(dsA._id) }, { datasetId: String(dsB._id) }],
              searchMode: 'mixedRecall',
              usingReRank: false
            }
          }
        ],
        outputs: []
      }
    ];
    const invalidSelectedTypeResult = await inspectAppResourcesWithToolModels({
      nodes: legacyInvalidSelectedTypeNodes,
      teamId,
      tmbId,
      isRoot: true,
      modelHandle: multiRerankHandle
    });
    expect(invalidSelectedTypeResult.resources.some((r) => r.type === 'model')).toBe(false);

    // 7. QA2 回归：独立工作流插件节点 selectDataset 输入绑定异构知识库 -> 快照补录全局默认重排模型
    const standalonePluginNodes = [
      {
        nodeId: 'plugin-ds-tool',
        name: 'Dataset Tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        pluginId: 'systemTool-dsTool',
        inputs: [
          {
            key: 'datasets',
            label: 'Datasets',
            renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
            value: [{ datasetId: String(dsA._id) }, { datasetId: String(dsB._id) }]
          }
        ],
        outputs: []
      }
    ];
    const standalonePluginResult = await inspectAppResourcesWithToolModels({
      nodes: standalonePluginNodes,
      teamId,
      tmbId,
      isRoot: true,
      modelHandle: multiRerankHandle
    });
    expect(standalonePluginResult.resources).toEqual(
      expect.arrayContaining([
        { type: 'dataset', id: String(dsA._id) },
        { type: 'dataset', id: String(dsB._id) },
        { type: 'model', id: systemDefaultRerankId }
      ])
    );

    // 8. QA2 回归：Agent selectedTools[*].config 绑定 selectDataset 异构知识库 -> 快照补录全局默认重排模型
    const getSystemToolDetailSpy = vi.spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail');
    try {
      getSystemToolDetailSpy.mockResolvedValue(
        SystemToolDetailSchema.parse({
          id: 'systemTool-dsTool',
          version: '1.0.0',
          status: PluginStatusEnum.Normal,
          source: 'system',
          isToolSet: false,
          avatar: '',
          name: { en: 'Dataset Tool' },
          intro: { en: 'Search datasets' },
          author: 'FastGPT',
          tags: [],
          currentCost: 0,
          systemKeyCost: 0,
          hasTokenFee: false,
          hasSystemSecret: false,
          systemSecretStatus: SystemToolSystemSecretStatusEnum.none,
          inputSchema: {
            type: 'object',
            properties: {
              datasets: {
                type: 'array',
                format: 'datasetIds',
                items: { type: 'string' }
              }
            }
          }
        })
      );
      const agentToolNodes = [
        {
          nodeId: 'agent-with-ds-tool',
          name: 'Agent',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'systemTool-dsTool',
                  source: 'system',
                  version: '1.0.0',
                  config: {
                    datasets: [{ datasetId: String(dsA._id) }, { datasetId: String(dsB._id) }]
                  }
                }
              ]
            }
          ],
          outputs: []
        }
      ];
      const agentToolResult = await inspectAppResourcesWithToolModels({
        nodes: agentToolNodes,
        teamId,
        tmbId,
        isRoot: true,
        modelHandle: multiRerankHandle,
        onToolDetailError: 'throw'
      });
      expect(agentToolResult.resources).toEqual(
        expect.arrayContaining([
          { type: 'dataset', id: String(dsA._id) },
          { type: 'dataset', id: String(dsB._id) },
          { type: 'model', id: systemDefaultRerankId }
        ])
      );
    } finally {
      getSystemToolDetailSpy.mockRestore();
    }

    // 9. 正式发布严格校验（requireAutoRerank=true）：系统未配置默认重排模型时直接阻断发布
    await expect(
      inspectAppResourcesWithToolModels({
        nodes: buildDatasetSearchNode({ datasets: [String(dsA._id), String(dsB._id)] }),
        teamId,
        tmbId,
        isRoot: true,
        modelHandle: createHandle(false),
        requireAutoRerank: true
      })
    ).rejects.toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_default_rerank_not_configured'
    });

    // 10. 正式发布与草稿自动保存对称校验：
    //     - 新发布者无 R1 权限首次发布 -> 直接通过 getUnauthorizedAppResources 抛出默认重排无权错误；
    //     - 协作者仅改节点名先自动保存（blockOnUnauthorized=false）再发布 -> 草稿保留已继承的 R1，不误清基线；
    //     - 移除双库绑定后 -> 自动保存与发布均清除 R1。
    const strictExtracted = await inspectAppResourcesWithToolModels({
      nodes: buildDatasetSearchNode({ datasets: [String(dsA._id), String(dsB._id)] }),
      teamId,
      tmbId,
      isRoot: false,
      modelHandle: multiRerankHandle,
      authorizedIds: new Set([altRerankId]),
      requireAutoRerank: true
    });
    expect(strictExtracted.autoRerankModelId).toBe(systemDefaultRerankId);

    const draftExtracted = await inspectAppResourcesWithToolModels({
      nodes: buildDatasetSearchNode({ datasets: [String(dsA._id), String(dsB._id)] }),
      teamId,
      tmbId,
      isRoot: false,
      modelHandle: multiRerankHandle,
      authorizedIds: new Set([altRerankId]),
      requireAutoRerank: false
    });
    expect(draftExtracted.autoRerankModelId).toBe(systemDefaultRerankId);

    const getUnauthorizedSpy = vi
      .spyOn(appResourcePerm, 'getUnauthorizedAppResources')
      .mockResolvedValueOnce([
        {
          resource: { type: 'model', id: systemDefaultRerankId },
          error: ModelErrEnum.unAuthModel
        }
      ]);
    const filterAuthorizedSpy = vi
      .spyOn(appResourcePerm, 'filterAuthorizedAppResources')
      .mockImplementation(async ({ resources }) =>
        resources.filter(
          (resource) => !(resource.type === 'model' && resource.id === systemDefaultRerankId)
        )
      );
    try {
      await expect(
        resolveAppResourcesByPermission({
          appId: 'app-strict-rerank-unauth',
          extracted: strictExtracted.resources,
          autoRerankModelId: strictExtracted.autoRerankModelId,
          tmbId,
          teamId,
          isRoot: false,
          blockOnUnauthorized: true,
          modelHandle: multiRerankHandle,
          draftVersion: null
        })
      ).rejects.toMatchObject({
        name: 'UserError',
        message: ModelErrEnum.unAuthModel,
        displayMessage: 'dataset:search_default_rerank_unauthorized'
      });

      // 首次新增双库但无 R1 权限时，草稿自动保存应过滤掉未授权 R1（不产生幽灵快照）
      const firstDraftResources = await resolveAppResourcesByPermission({
        appId: 'app-first-draft-unauth',
        extracted: draftExtracted.resources,
        autoRerankModelId: draftExtracted.autoRerankModelId,
        tmbId,
        teamId,
        isRoot: false,
        blockOnUnauthorized: false,
        modelHandle: multiRerankHandle,
        draftVersion: null
      });
      expect(firstDraftResources.some((r) => r.type === 'model')).toBe(false);

      // 协作者基于已有含 R1 的发布/草稿基线仅改节点名：先自动保存再发布，均保留 R1 且无需重新鉴权
      getUnauthorizedSpy.mockClear();
      const autoSavedDraftResources = await resolveAppResourcesByPermission({
        appId: 'app-strict-rerank-inherited',
        extracted: draftExtracted.resources,
        autoRerankModelId: draftExtracted.autoRerankModelId,
        tmbId,
        teamId,
        isRoot: false,
        blockOnUnauthorized: false,
        modelHandle: multiRerankHandle,
        draftVersion: {
          appId: 'app-strict-rerank-inherited',
          nodes: [],
          resources: [
            { type: 'dataset', id: String(dsA._id) },
            { type: 'dataset', id: String(dsB._id) },
            { type: 'model', id: systemDefaultRerankId }
          ]
        }
      });
      expect(autoSavedDraftResources).toEqual(
        expect.arrayContaining([
          { type: 'dataset', id: String(dsA._id) },
          { type: 'dataset', id: String(dsB._id) },
          { type: 'model', id: systemDefaultRerankId }
        ])
      );

      const publishedAfterAutoSave = await resolveAppResourcesByPermission({
        appId: 'app-strict-rerank-inherited',
        extracted: strictExtracted.resources,
        autoRerankModelId: strictExtracted.autoRerankModelId,
        tmbId,
        teamId,
        isRoot: false,
        blockOnUnauthorized: true,
        modelHandle: multiRerankHandle,
        draftVersion: {
          appId: 'app-strict-rerank-inherited',
          nodes: [],
          resources: autoSavedDraftResources
        }
      });
      expect(publishedAfterAutoSave).toEqual(
        expect.arrayContaining([{ type: 'model', id: systemDefaultRerankId }])
      );
      expect(getUnauthorizedSpy).not.toHaveBeenCalled();

      // 移除双库绑定改为单库后，自动保存清除 R1
      const singleDatasetExtracted = await inspectAppResourcesWithToolModels({
        nodes: buildDatasetSearchNode({ datasets: [String(dsA._id)] }),
        teamId,
        tmbId,
        isRoot: false,
        modelHandle: multiRerankHandle,
        authorizedIds: new Set([altRerankId]),
        requireAutoRerank: false
      });
      const removedBindingDraft = await resolveAppResourcesByPermission({
        appId: 'app-strict-rerank-inherited',
        extracted: singleDatasetExtracted.resources,
        autoRerankModelId: singleDatasetExtracted.autoRerankModelId,
        tmbId,
        teamId,
        isRoot: false,
        blockOnUnauthorized: false,
        modelHandle: multiRerankHandle,
        draftVersion: {
          appId: 'app-strict-rerank-inherited',
          nodes: [],
          resources: autoSavedDraftResources
        }
      });
      expect(removedBindingDraft.some((r) => r.type === 'model')).toBe(false);

      // 11. 降级继承回归（P1）：Agent 工具详情短暂失败时，协作者改名自动保存必须保留基线中已授权且仍依赖的 R1，
      //     恢复后再次发布成功；若删减为单库、改绑非基线库或拆成两个单库键，则不保留 R1。
      const buildAgentDsToolNodes = (config: Record<string, unknown>, nodeName = 'Agent') => [
        {
          nodeId: 'agent-degraded-ds-tool',
          name: nodeName,
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'systemTool-dsTool',
                  source: 'system',
                  version: '1.0.0',
                  config
                }
              ]
            }
          ],
          outputs: []
        }
      ];
      const ownerToolNodes = buildAgentDsToolNodes({
        datasets: [{ datasetId: String(dsA._id) }, { datasetId: String(dsB._id) }]
      });
      const publishedToolBaseline = [
        { type: 'dataset' as const, id: String(dsA._id) },
        { type: 'dataset' as const, id: String(dsB._id) },
        { type: 'model' as const, id: systemDefaultRerankId }
      ];
      const publishedToolDraft = {
        appId: 'app-degraded-tool-rerank',
        nodes: ownerToolNodes,
        resources: publishedToolBaseline
      };

      const degradedToolDetailSpy = vi
        .spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail')
        .mockRejectedValue(new Error('temporary tool service outage'));
      try {
        // 11a. 详情失败期间协作者仅改节点名自动保存 -> R1 被保守继承，不丢失基线
        const renamedNodes = buildAgentDsToolNodes(
          { datasets: [{ datasetId: String(dsA._id) }, { datasetId: String(dsB._id) }] },
          'Agent Renamed'
        );
        const degradedExtract = await inspectAppResourcesWithToolModels({
          nodes: renamedNodes,
          teamId,
          tmbId,
          isRoot: false,
          modelHandle: multiRerankHandle,
          onToolDetailError: 'ignore',
          requireAutoRerank: false
        });
        expect(degradedExtract.unresolvedToolCandidates).toHaveLength(1);
        expect(degradedExtract.resources.some((r) => r.type === 'model')).toBe(false);

        const degradedAutoSavedResources = await resolveAppResourcesByPermission({
          appId: 'app-degraded-tool-rerank',
          extracted: degradedExtract.resources,
          unresolvedToolCandidates: degradedExtract.unresolvedToolCandidates,
          autoRerankModelId: degradedExtract.autoRerankModelId,
          tmbId,
          teamId,
          isRoot: false,
          blockOnUnauthorized: false,
          modelHandle: multiRerankHandle,
          draftVersion: publishedToolDraft
        });
        expect(degradedAutoSavedResources).toEqual(
          expect.arrayContaining([
            { type: 'dataset', id: String(dsA._id) },
            { type: 'dataset', id: String(dsB._id) },
            { type: 'model', id: systemDefaultRerankId }
          ])
        );

        // 11b. 详情恢复后，无 R1 个人权限的协作者基于该自动保存草稿发布 -> R1 在基线中，直接通过
        degradedToolDetailSpy.mockResolvedValueOnce(
          SystemToolDetailSchema.parse({
            id: 'systemTool-dsTool',
            version: '1.0.0',
            status: PluginStatusEnum.Normal,
            source: 'system',
            isToolSet: false,
            avatar: '',
            name: { en: 'Dataset Tool' },
            intro: { en: 'Search datasets' },
            author: 'FastGPT',
            tags: [],
            currentCost: 0,
            systemKeyCost: 0,
            hasTokenFee: false,
            hasSystemSecret: false,
            systemSecretStatus: SystemToolSystemSecretStatusEnum.none,
            inputSchema: {
              type: 'object',
              properties: {
                datasets: {
                  type: 'array',
                  format: 'datasetIds',
                  items: { type: 'string' }
                }
              }
            }
          })
        );
        const recoveredExtract = await inspectAppResourcesWithToolModels({
          nodes: renamedNodes,
          teamId,
          tmbId,
          isRoot: false,
          modelHandle: multiRerankHandle,
          onToolDetailError: 'throw',
          requireAutoRerank: true
        });
        getUnauthorizedSpy.mockClear();
        const publishedAfterRecovery = await resolveAppResourcesByPermission({
          appId: 'app-degraded-tool-rerank',
          extracted: recoveredExtract.resources,
          autoRerankModelId: recoveredExtract.autoRerankModelId,
          tmbId,
          teamId,
          isRoot: false,
          blockOnUnauthorized: true,
          modelHandle: multiRerankHandle,
          draftVersion: {
            appId: 'app-degraded-tool-rerank',
            nodes: renamedNodes,
            resources: degradedAutoSavedResources
          }
        });
        expect(publishedAfterRecovery).toEqual(
          expect.arrayContaining([{ type: 'model', id: systemDefaultRerankId }])
        );
        expect(getUnauthorizedSpy).not.toHaveBeenCalled();

        // 11c. 详情失败期间删除第 2 个库（只剩单库）-> 不再满足异构多库，R1 被清除
        const singleBindingNodes = buildAgentDsToolNodes({
          datasets: [{ datasetId: String(dsA._id) }]
        });
        const singleDegradedExtract = await inspectAppResourcesWithToolModels({
          nodes: singleBindingNodes,
          teamId,
          tmbId,
          isRoot: false,
          modelHandle: multiRerankHandle,
          onToolDetailError: 'ignore',
          requireAutoRerank: false
        });
        const singleDegradedSaved = await resolveAppResourcesByPermission({
          appId: 'app-degraded-tool-rerank',
          extracted: singleDegradedExtract.resources,
          unresolvedToolCandidates: singleDegradedExtract.unresolvedToolCandidates,
          tmbId,
          teamId,
          isRoot: false,
          blockOnUnauthorized: false,
          modelHandle: multiRerankHandle,
          draftVersion: publishedToolDraft
        });
        expect(singleDegradedSaved).toEqual([{ type: 'dataset', id: String(dsA._id) }]);

        // 11d. 详情失败期间改绑为非基线新库 dsSameA（仅 dsA 命中基线）-> 不保留 R1
        const reboundNodes = buildAgentDsToolNodes({
          datasets: [{ datasetId: String(dsA._id) }, { datasetId: String(dsSameA._id) }]
        });
        const reboundDegradedExtract = await inspectAppResourcesWithToolModels({
          nodes: reboundNodes,
          teamId,
          tmbId,
          isRoot: false,
          modelHandle: multiRerankHandle,
          onToolDetailError: 'ignore',
          requireAutoRerank: false
        });
        const reboundDegradedSaved = await resolveAppResourcesByPermission({
          appId: 'app-degraded-tool-rerank',
          extracted: reboundDegradedExtract.resources,
          unresolvedToolCandidates: reboundDegradedExtract.unresolvedToolCandidates,
          tmbId,
          teamId,
          isRoot: false,
          blockOnUnauthorized: false,
          modelHandle: multiRerankHandle,
          draftVersion: publishedToolDraft
        });
        expect(reboundDegradedSaved.some((r) => r.type === 'model')).toBe(false);

        // 11e. 两个不同字段各自绑定 1 个库（dsA 在 primaryDatasets，dsB 在 secondaryDatasets）-> 绝不跨键拼组继承 R1
        const splitKeysDraft = {
          appId: 'app-degraded-split-keys',
          nodes: buildAgentDsToolNodes({
            primaryDatasets: [{ datasetId: String(dsA._id) }],
            secondaryDatasets: [{ datasetId: String(dsB._id) }]
          }),
          resources: publishedToolBaseline
        };
        const splitKeysExtract = await inspectAppResourcesWithToolModels({
          nodes: splitKeysDraft.nodes,
          teamId,
          tmbId,
          isRoot: false,
          modelHandle: multiRerankHandle,
          onToolDetailError: 'ignore',
          requireAutoRerank: false
        });
        const splitKeysSaved = await resolveAppResourcesByPermission({
          appId: 'app-degraded-split-keys',
          extracted: splitKeysExtract.resources,
          unresolvedToolCandidates: splitKeysExtract.unresolvedToolCandidates,
          tmbId,
          teamId,
          isRoot: false,
          blockOnUnauthorized: false,
          modelHandle: multiRerankHandle,
          draftVersion: splitKeysDraft
        });
        expect(splitKeysSaved.some((r) => r.type === 'model')).toBe(false);

        // 11f. 两个 Agent 复用同版本 dsTool（一组同模型 [dsA, dsSameA]，另一组异构 [dsA, dsSameA, dsB]），
        //      两种节点顺序下详情失败自动保存均不得漏掉异构组，且索引查询必须透传保存事务 tx。
        const makeSharedToolAgentNodes = (order: 'sameFirst' | 'heteroFirst') => {
          const sameNode = {
            nodeId: 'agent-same-model',
            name: 'Agent Same',
            flowNodeType: FlowNodeTypeEnum.agent,
            inputs: [
              {
                key: NodeInputKeyEnum.selectedTools,
                label: 'Tools',
                renderTypeList: [FlowNodeInputTypeEnum.selectTool],
                value: [
                  {
                    id: 'systemTool-dsTool',
                    source: 'system',
                    version: '1.0.0',
                    config: {
                      datasets: [{ datasetId: String(dsA._id) }, { datasetId: String(dsSameA._id) }]
                    }
                  }
                ]
              }
            ],
            outputs: []
          };
          const heteroNode = {
            nodeId: 'agent-hetero-model',
            name: 'Agent Hetero',
            flowNodeType: FlowNodeTypeEnum.agent,
            inputs: [
              {
                key: NodeInputKeyEnum.selectedTools,
                label: 'Tools',
                renderTypeList: [FlowNodeInputTypeEnum.selectTool],
                value: [
                  {
                    id: 'systemTool-dsTool',
                    source: 'system',
                    version: '1.0.0',
                    config: {
                      datasets: [
                        { datasetId: String(dsA._id) },
                        { datasetId: String(dsSameA._id) },
                        { datasetId: String(dsB._id) }
                      ]
                    }
                  }
                ]
              }
            ],
            outputs: []
          };
          return order === 'sameFirst' ? [sameNode, heteroNode] : [heteroNode, sameNode];
        };

        const threeDatasetBaseline = [
          { type: 'dataset' as const, id: String(dsA._id) },
          { type: 'dataset' as const, id: String(dsSameA._id) },
          { type: 'dataset' as const, id: String(dsB._id) },
          { type: 'model' as const, id: systemDefaultRerankId }
        ];
        const recoveredDsToolDetail = SystemToolDetailSchema.parse({
          id: 'systemTool-dsTool',
          version: '1.0.0',
          status: PluginStatusEnum.Normal,
          source: 'system',
          isToolSet: false,
          avatar: '',
          name: { en: 'Dataset Tool' },
          intro: { en: 'Search datasets' },
          author: 'FastGPT',
          tags: [],
          currentCost: 0,
          systemKeyCost: 0,
          hasTokenFee: false,
          hasSystemSecret: false,
          systemSecretStatus: SystemToolSystemSecretStatusEnum.none,
          inputSchema: {
            type: 'object',
            properties: {
              datasets: {
                type: 'array',
                format: 'datasetIds',
                items: { type: 'string' }
              }
            }
          }
        });

        for (const order of ['sameFirst', 'heteroFirst'] as const) {
          const orderedNodes = makeSharedToolAgentNodes(order);
          const orderedExtract = await inspectAppResourcesWithToolModels({
            nodes: orderedNodes,
            teamId,
            tmbId,
            isRoot: false,
            modelHandle: multiRerankHandle,
            onToolDetailError: 'ignore',
            requireAutoRerank: false
          });
          const outOfTeamSpy = vi
            .spyOn(appResourcePerm, 'getAppResourcesOutsideTeam')
            .mockResolvedValueOnce([]);
          let savedInTx: Awaited<ReturnType<typeof resolveAppResourcesByPermission>>;
          try {
            let capturedTx: Parameters<typeof resolveAppResourcesByPermission>[0]['tx'];
            savedInTx = await runInTransaction(
              async (tx) => {
                capturedTx = tx;
                return resolveAppResourcesByPermission({
                  appId: `app-reused-tool-${order}`,
                  extracted: orderedExtract.resources,
                  unresolvedToolCandidates: orderedExtract.unresolvedToolCandidates,
                  tmbId,
                  teamId,
                  isRoot: false,
                  blockOnUnauthorized: false,
                  modelHandle: multiRerankHandle,
                  tx,
                  draftVersion: {
                    appId: `app-reused-tool-${order}`,
                    nodes: orderedNodes,
                    resources: threeDatasetBaseline
                  }
                });
              },
              { repos: [DatasetRepoToken] }
            );
            expect(savedInTx).toEqual(
              expect.arrayContaining([
                { type: 'dataset', id: String(dsA._id) },
                { type: 'dataset', id: String(dsSameA._id) },
                { type: 'dataset', id: String(dsB._id) },
                { type: 'model', id: systemDefaultRerankId }
              ])
            );
            expect(outOfTeamSpy).toHaveBeenCalledWith(
              expect.objectContaining({
                tx: capturedTx
              })
            );
          } finally {
            outOfTeamSpy.mockRestore();
          }

          // 两种顺序下，详情恢复后无 R1 个人权限的协作者基于该自动保存草稿均可继续发布成功
          degradedToolDetailSpy.mockResolvedValueOnce(recoveredDsToolDetail);
          const recoveredOrderedExtract = await inspectAppResourcesWithToolModels({
            nodes: orderedNodes,
            teamId,
            tmbId,
            isRoot: false,
            modelHandle: multiRerankHandle,
            onToolDetailError: 'throw',
            requireAutoRerank: true
          });
          getUnauthorizedSpy.mockClear();
          const publishedOrdered = await resolveAppResourcesByPermission({
            appId: `app-reused-tool-${order}`,
            extracted: recoveredOrderedExtract.resources,
            autoRerankModelId: recoveredOrderedExtract.autoRerankModelId,
            tmbId,
            teamId,
            isRoot: false,
            blockOnUnauthorized: true,
            modelHandle: multiRerankHandle,
            draftVersion: {
              appId: `app-reused-tool-${order}`,
              nodes: orderedNodes,
              resources: savedInTx
            }
          });
          expect(publishedOrdered).toEqual(
            expect.arrayContaining([{ type: 'model', id: systemDefaultRerankId }])
          );
          expect(getUnauthorizedSpy).not.toHaveBeenCalled();
        }

        // 11g. DAL I2 事务快照一致性验证：在未提交事务内将 dsB 改为与 dsA 同向量模型，
        //      resolveAppResourcesByPermission(..., { tx }) 必须读取事务内快照并判定不再异构（不保留 R1），随后回滚事务保持库状态干净。
        const txCheckNodes = makeSharedToolAgentNodes('sameFirst');
        const txCheckExtract = await inspectAppResourcesWithToolModels({
          nodes: txCheckNodes,
          teamId,
          tmbId,
          isRoot: false,
          modelHandle: multiRerankHandle,
          onToolDetailError: 'ignore',
          requireAutoRerank: false
        });
        const rollbackSentinel = new Error('rollback-dal-i2-check');
        await expect(
          runInTransaction(
            async (tx) => {
              const updated = await datasetRepo.updateEmbeddingModel({
                teamId,
                datasetId: String(dsB._id),
                vectorModelId: '507f1f77bcf86cd7994390a1',
                tx
              });
              expect(updated).toBe(true);
              const savedAfterTxHomogenized = await resolveAppResourcesByPermission({
                appId: 'app-reused-tool-tx-isolation',
                extracted: txCheckExtract.resources,
                unresolvedToolCandidates: txCheckExtract.unresolvedToolCandidates,
                tmbId,
                teamId,
                isRoot: false,
                blockOnUnauthorized: false,
                modelHandle: multiRerankHandle,
                tx,
                draftVersion: {
                  appId: 'app-reused-tool-tx-isolation',
                  nodes: txCheckNodes,
                  resources: threeDatasetBaseline
                }
              });
              expect(savedAfterTxHomogenized.some((r) => r.type === 'model')).toBe(false);
              throw rollbackSentinel;
            },
            { repos: [DatasetRepoToken] }
          )
        ).rejects.toThrow(rollbackSentinel);
      } finally {
        degradedToolDetailSpy.mockRestore();
      }
    } finally {
      getUnauthorizedSpy.mockRestore();
      filterAuthorizedSpy.mockRestore();
    }
  });
});
