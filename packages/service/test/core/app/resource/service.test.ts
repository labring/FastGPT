import { assertAppDatasetIndexModelsAvailable } from '@fastgpt/service/core/dataset/model';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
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

  describe('A1: multi-embedding auto rerank resource snapshot', () => {
    const defaultRerankId = '507f1f77bcf86cd7994390d1';
    const altRerankId = '507f1f77bcf86cd7994390d2';
    const embedAId = '507f1f77bcf86cd7994390a1';
    const embedBId = '507f1f77bcf86cd7994390a2';

    const baseEmbeddingModels = [
      AIModelDataSchema.parse({
        scope: 'system',
        isActive: true,
        modelId: embedAId,
        model: 'bge-m3',
        name: 'BGE-M3',
        provider: 'OpenAI',
        type: 'embedding',
        config: { defaultToken: 512, maxToken: 8192, weight: 1 }
      }),
      AIModelDataSchema.parse({
        scope: 'system',
        isActive: true,
        modelId: embedBId,
        model: 'text-embedding-3',
        name: 'Text Embedding 3',
        provider: 'OpenAI',
        type: 'embedding',
        config: { defaultToken: 512, maxToken: 8192, weight: 1 }
      })
    ];

    const createHandle = (withDefaultRerank: boolean) =>
      createModelHandle({
        models: [
          ...baseEmbeddingModels,
          ...(withDefaultRerank
            ? [
                AIModelDataSchema.parse({
                  scope: 'system',
                  isActive: true,
                  modelId: defaultRerankId,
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
              ]
            : [])
        ],
        configuredDefaultModelIds: withDefaultRerank ? { rerank: defaultRerankId } : {},
        revision: 1,
        version: withDefaultRerank ? 'multi-rerank-v1' : 'no-rerank-v1'
      });

    const dsToolDetail = SystemToolDetailSchema.parse({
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

    const buildAgentDsToolNode = (
      config: Record<string, unknown>,
      { nodeId = 'agent-ds-tool', name = 'Agent' } = {}
    ) => ({
      nodeId,
      name,
      flowNodeType: FlowNodeTypeEnum.agent,
      inputs: [
        {
          key: NodeInputKeyEnum.selectedTools,
          label: 'Tools',
          renderTypeList: [FlowNodeInputTypeEnum.selectTool],
          value: [{ id: 'systemTool-dsTool', source: 'system', version: '1.0.0', config }]
        }
      ],
      outputs: []
    });

    const createFixtures = async () => {
      const teamId = new Types.ObjectId().toHexString();
      const tmbId = new Types.ObjectId().toHexString();
      const datasetRepo = injectRepo(DatasetRepoToken);
      const [dsA, dsB, dsSameA] = await Promise.all([
        datasetRepo.create({
          data: {
            teamId,
            tmbId,
            name: 'Embed A KB',
            vectorModelId: embedAId,
            vectorModel: 'bge-m3'
          }
        }),
        datasetRepo.create({
          data: {
            teamId,
            tmbId,
            name: 'Embed B KB',
            vectorModelId: embedBId,
            vectorModel: 'text-embedding-3'
          }
        }),
        datasetRepo.create({
          data: {
            teamId,
            tmbId,
            name: 'Embed A2 KB',
            vectorModelId: embedAId,
            vectorModel: 'bge-m3'
          }
        })
      ]);
      return { teamId, tmbId, datasetRepo, dsA, dsB, dsSameA };
    };

    it('extracts global default rerank across static multi-embedding nodes/tools and enforces strict unconfigured check', async () => {
      const { teamId, tmbId, datasetRepo, dsA, dsB, dsSameA } = await createFixtures();
      const handle = createHandle(true);
      const idA = String(dsA._id);
      const idB = String(dsB._id);

      // 1. datasetSearchNode / Agent datasetParams / 独立插件节点 / Agent selectedTools 均提取全局默认 R1（不选次选 R2）
      const searchRes = await inspectAppResourcesWithToolModels({
        nodes: buildDatasetSearchNode({ datasets: [idA, idB] }),
        teamId,
        tmbId,
        modelHandle: handle
      });
      expect(searchRes.autoRerankModelId).toBe(defaultRerankId);
      expect(searchRes.resources).toEqual(
        expect.arrayContaining([
          { type: 'dataset', id: idA },
          { type: 'dataset', id: idB },
          { type: 'model', id: defaultRerankId }
        ])
      );
      expect(searchRes.resources.some((r) => r.id === altRerankId)).toBe(false);

      const agentParamsRes = await inspectAppResourcesWithToolModels({
        nodes: [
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
                  datasets: [{ datasetId: idA }, { datasetId: idB }],
                  searchMode: 'mixedRecall',
                  usingReRank: false
                }
              }
            ],
            outputs: []
          }
        ],
        teamId,
        tmbId,
        modelHandle: handle
      });
      expect(agentParamsRes.resources).toEqual(
        expect.arrayContaining([{ type: 'model', id: defaultRerankId }])
      );

      const standalonePluginRes = await inspectAppResourcesWithToolModels({
        nodes: [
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
                value: [{ datasetId: idA }, { datasetId: idB }]
              }
            ],
            outputs: []
          }
        ],
        teamId,
        tmbId,
        modelHandle: handle
      });
      expect(standalonePluginRes.resources).toEqual(
        expect.arrayContaining([{ type: 'model', id: defaultRerankId }])
      );

      const toolDetailSpy = vi
        .spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail')
        .mockResolvedValueOnce(dsToolDetail);
      try {
        const agentToolRes = await inspectAppResourcesWithToolModels({
          nodes: [buildAgentDsToolNode({ datasets: [{ datasetId: idA }, { datasetId: idB }] })],
          teamId,
          tmbId,
          modelHandle: handle,
          onToolDetailError: 'throw'
        });
        expect(agentToolRes.resources).toEqual(
          expect.arrayContaining([{ type: 'model', id: defaultRerankId }])
        );
      } finally {
        toolDetailSpy.mockRestore();
      }

      // 2. 同模型 / fullTextRecall / 历史无效 selectedType（首渲染类型为 reference）不追加默认重排
      for (const skippedNodes of [
        buildDatasetSearchNode({ datasets: [idA, String(dsSameA._id)] }),
        buildDatasetSearchNode({ datasets: [idA, idB], searchMode: 'fullTextRecall' }),
        [
          {
            nodeId: 'dataset-search-ref',
            name: 'Ref',
            flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
            inputs: [
              {
                key: NodeInputKeyEnum.datasetSelectList,
                label: 'Datasets',
                renderTypeList: [
                  FlowNodeInputTypeEnum.reference,
                  FlowNodeInputTypeEnum.selectDataset
                ],
                selectedType: 'legacyInvalidType',
                value: [{ datasetId: idA }, { datasetId: idB }]
              }
            ],
            outputs: []
          }
        ]
      ]) {
        const res = await inspectAppResourcesWithToolModels({
          nodes: skippedNodes,
          teamId,
          tmbId,
          modelHandle: handle
        });
        expect(res.resources.some((r) => r.type === 'model')).toBe(false);
      }

      // 3. 正式发布（requireAutoRerank=true）未配置全局默认重排时直接阻断
      await expect(
        inspectAppResourcesWithToolModels({
          nodes: buildDatasetSearchNode({ datasets: [idA, idB] }),
          teamId,
          tmbId,
          modelHandle: createHandle(false),
          requireAutoRerank: true
        })
      ).rejects.toMatchObject({
        name: 'UserConfigError',
        displayMessage: 'dataset:search_default_rerank_not_configured'
      });

      // 4. BUG-04: fullTextRecall + usingReRank=false 且静态节点省略可选 type 字段时，
      // 须查库按真实 dataset.type 判定：原生+外部混选必须记录默认重排快照，纯原生多库全文仍不要求重排。
      const dsExt = await datasetRepo.create({
        data: {
          teamId,
          tmbId,
          name: 'External KB',
          type: DatasetTypeEnum.externalDataset,
          externalDatasetConfig: {
            pluginId: 'dify-dataset',
            source: 'system',
            remoteDatasetId: 'remote-1'
          }
        }
      });
      const idExt = String(dsExt._id);

      const fullTextHybridRes = await inspectAppResourcesWithToolModels({
        nodes: buildDatasetSearchNode({
          datasets: [idA, idExt],
          searchMode: 'fullTextRecall',
          usingReRank: false
        }),
        teamId,
        tmbId,
        modelHandle: handle,
        requireAutoRerank: true
      });
      expect(fullTextHybridRes.autoRerankModelId).toBe(defaultRerankId);
      expect(fullTextHybridRes.resources).toEqual(
        expect.arrayContaining([
          { type: 'dataset', id: idA },
          { type: 'dataset', id: idExt },
          { type: 'model', id: defaultRerankId }
        ])
      );

      const agentFullTextHybridRes = await inspectAppResourcesWithToolModels({
        nodes: [
          {
            nodeId: 'agent-fulltext-hybrid',
            name: 'Agent',
            flowNodeType: FlowNodeTypeEnum.agent,
            inputs: [
              {
                key: NodeInputKeyEnum.datasetParams,
                label: 'Dataset Params',
                renderTypeList: [FlowNodeInputTypeEnum.hidden],
                value: {
                  datasets: [{ datasetId: idA }, { datasetId: idExt }],
                  searchMode: 'fullTextRecall',
                  usingReRank: false
                }
              }
            ],
            outputs: []
          }
        ],
        teamId,
        tmbId,
        modelHandle: handle,
        requireAutoRerank: true
      });
      expect(agentFullTextHybridRes.autoRerankModelId).toBe(defaultRerankId);
      expect(agentFullTextHybridRes.resources).toEqual(
        expect.arrayContaining([{ type: 'model', id: defaultRerankId }])
      );

      const fullTextNativeOnlyRes = await inspectAppResourcesWithToolModels({
        nodes: buildDatasetSearchNode({
          datasets: [idA, idB],
          searchMode: 'fullTextRecall',
          usingReRank: false
        }),
        teamId,
        tmbId,
        modelHandle: handle,
        requireAutoRerank: true
      });
      expect(fullTextNativeOnlyRes.autoRerankModelId).toBeUndefined();
      expect(fullTextNativeOnlyRes.resources.some((r) => r.type === 'model')).toBe(false);
    });

    it('rejects first unauthorized publish while preserving inherited R1 across collaborator draft save and publish', async () => {
      const { teamId, tmbId, dsA, dsB } = await createFixtures();
      const handle = createHandle(true);
      const idA = String(dsA._id);
      const idB = String(dsB._id);

      const extracted = await inspectAppResourcesWithToolModels({
        nodes: buildDatasetSearchNode({ datasets: [idA, idB] }),
        teamId,
        tmbId,
        modelHandle: handle,
        requireAutoRerank: true
      });

      const getUnauthorizedSpy = vi
        .spyOn(appResourcePerm, 'getUnauthorizedAppResources')
        .mockResolvedValueOnce([
          { resource: { type: 'model', id: defaultRerankId }, error: ModelErrEnum.unAuthModel }
        ]);
      const filterAuthorizedSpy = vi
        .spyOn(appResourcePerm, 'filterAuthorizedAppResources')
        .mockImplementation(async ({ resources }) =>
          resources.filter((r) => !(r.type === 'model' && r.id === defaultRerankId))
        );
      try {
        // 首次无权发布阻断并映射为默认重排无权错误；首次无权草稿过滤掉未授权 R1
        await expect(
          resolveAppResourcesByPermission({
            appId: 'app-unauth-first',
            extracted: extracted.resources,
            autoRerankModelId: extracted.autoRerankModelId,
            tmbId,
            teamId,
            isRoot: false,
            blockOnUnauthorized: true,
            modelHandle: handle,
            draftVersion: null
          })
        ).rejects.toMatchObject({
          name: 'UserError',
          message: ModelErrEnum.unAuthModel,
          displayMessage: 'dataset:search_default_rerank_unauthorized'
        });

        const firstDraft = await resolveAppResourcesByPermission({
          appId: 'app-unauth-first',
          extracted: extracted.resources,
          autoRerankModelId: extracted.autoRerankModelId,
          tmbId,
          teamId,
          isRoot: false,
          blockOnUnauthorized: false,
          modelHandle: handle,
          draftVersion: null
        });
        expect(firstDraft.some((r) => r.type === 'model')).toBe(false);

        // 协作者基于已有 R1 基线先自动保存再发布：保留 R1 且不触发重新鉴权；删减为单库后清除 R1
        getUnauthorizedSpy.mockClear();
        const baseline = [
          { type: 'dataset' as const, id: idA },
          { type: 'dataset' as const, id: idB },
          { type: 'model' as const, id: defaultRerankId }
        ];
        const autoSaved = await resolveAppResourcesByPermission({
          appId: 'app-inherited',
          extracted: extracted.resources,
          autoRerankModelId: extracted.autoRerankModelId,
          tmbId,
          teamId,
          isRoot: false,
          blockOnUnauthorized: false,
          modelHandle: handle,
          draftVersion: { appId: 'app-inherited', nodes: [], resources: baseline }
        });
        expect(autoSaved).toEqual(expect.arrayContaining([{ type: 'model', id: defaultRerankId }]));

        const published = await resolveAppResourcesByPermission({
          appId: 'app-inherited',
          extracted: extracted.resources,
          autoRerankModelId: extracted.autoRerankModelId,
          tmbId,
          teamId,
          isRoot: false,
          blockOnUnauthorized: true,
          modelHandle: handle,
          draftVersion: { appId: 'app-inherited', nodes: [], resources: autoSaved }
        });
        expect(published).toEqual(expect.arrayContaining([{ type: 'model', id: defaultRerankId }]));
        expect(getUnauthorizedSpy).not.toHaveBeenCalled();

        const singleExtracted = await inspectAppResourcesWithToolModels({
          nodes: buildDatasetSearchNode({ datasets: [idA] }),
          teamId,
          tmbId,
          modelHandle: handle
        });
        const narrowedDraft = await resolveAppResourcesByPermission({
          appId: 'app-inherited',
          extracted: singleExtracted.resources,
          autoRerankModelId: singleExtracted.autoRerankModelId,
          tmbId,
          teamId,
          isRoot: false,
          blockOnUnauthorized: false,
          modelHandle: handle,
          draftVersion: { appId: 'app-inherited', nodes: [], resources: autoSaved }
        });
        expect(narrowedDraft.some((r) => r.type === 'model')).toBe(false);
      } finally {
        getUnauthorizedSpy.mockRestore();
        filterAuthorizedSpy.mockRestore();
      }
    });

    it.each(['sameFirst', 'heteroFirst'] as const)(
      'preserves R1 across degraded tool autosave and recovery publish regardless of shared-tool node order (%s)',
      async (order) => {
        const { teamId, tmbId, dsA, dsB, dsSameA } = await createFixtures();
        const handle = createHandle(true);
        const idA = String(dsA._id);
        const idSameA = String(dsSameA._id);
        const idB = String(dsB._id);

        const sameNode = buildAgentDsToolNode(
          { datasets: [{ datasetId: idA }, { datasetId: idSameA }] },
          { nodeId: 'agent-same', name: 'Agent Same' }
        );
        const heteroNode = buildAgentDsToolNode(
          { datasets: [{ datasetId: idA }, { datasetId: idSameA }, { datasetId: idB }] },
          { nodeId: 'agent-hetero', name: 'Agent Hetero' }
        );
        const orderedNodes =
          order === 'sameFirst' ? [sameNode, heteroNode] : [heteroNode, sameNode];
        const baseline = [
          { type: 'dataset' as const, id: idA },
          { type: 'dataset' as const, id: idSameA },
          { type: 'dataset' as const, id: idB },
          { type: 'model' as const, id: defaultRerankId }
        ];

        const getUnauthorizedSpy = vi.spyOn(appResourcePerm, 'getUnauthorizedAppResources');
        const filterAuthorizedSpy = vi
          .spyOn(appResourcePerm, 'filterAuthorizedAppResources')
          .mockImplementation(async ({ resources }) =>
            resources.filter((r) => !(r.type === 'model' && r.id === defaultRerankId))
          );
        const toolDetailSpy = vi
          .spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail')
          .mockRejectedValue(new Error('temporary tool service outage'));
        const outOfTeamSpy = vi
          .spyOn(appResourcePerm, 'getAppResourcesOutsideTeam')
          .mockResolvedValueOnce([]);
        try {
          const degradedExtract = await inspectAppResourcesWithToolModels({
            nodes: orderedNodes,
            teamId,
            tmbId,
            modelHandle: handle,
            onToolDetailError: 'ignore',
            requireAutoRerank: false
          });
          let capturedTx: Parameters<typeof resolveAppResourcesByPermission>[0]['tx'];
          const savedInTx = await runInTransaction(
            async (tx) => {
              capturedTx = tx;
              return resolveAppResourcesByPermission({
                appId: `app-reused-${order}`,
                extracted: degradedExtract.resources,
                unresolvedToolCandidates: degradedExtract.unresolvedToolCandidates,
                tmbId,
                teamId,
                isRoot: false,
                blockOnUnauthorized: false,
                modelHandle: handle,
                tx,
                draftVersion: {
                  appId: `app-reused-${order}`,
                  nodes: orderedNodes,
                  resources: baseline
                }
              });
            },
            { repos: [DatasetRepoToken] }
          );
          expect(savedInTx).toEqual(expect.arrayContaining(baseline));
          expect(outOfTeamSpy).toHaveBeenCalledWith(expect.objectContaining({ tx: capturedTx }));

          // 详情恢复后，无 R1 个人权限协作者基于自动保存草稿发布成功
          toolDetailSpy.mockResolvedValueOnce(dsToolDetail);
          const recoveredExtract = await inspectAppResourcesWithToolModels({
            nodes: orderedNodes,
            teamId,
            tmbId,
            modelHandle: handle,
            onToolDetailError: 'throw',
            requireAutoRerank: true
          });
          getUnauthorizedSpy.mockClear();
          const published = await resolveAppResourcesByPermission({
            appId: `app-reused-${order}`,
            extracted: recoveredExtract.resources,
            autoRerankModelId: recoveredExtract.autoRerankModelId,
            tmbId,
            teamId,
            isRoot: false,
            blockOnUnauthorized: true,
            modelHandle: handle,
            draftVersion: {
              appId: `app-reused-${order}`,
              nodes: orderedNodes,
              resources: savedInTx
            }
          });
          expect(published).toEqual(
            expect.arrayContaining([{ type: 'model', id: defaultRerankId }])
          );
          expect(getUnauthorizedSpy).not.toHaveBeenCalled();

          // 仅验证一次边界：删减为单库、改绑非基线库或拆到两个单库字段均不误留 R1
          if (order === 'sameFirst') {
            for (const negativeNodes of [
              [buildAgentDsToolNode({ datasets: [{ datasetId: idA }] })],
              [
                buildAgentDsToolNode({
                  datasets: [{ datasetId: idA }, { datasetId: new Types.ObjectId().toHexString() }]
                })
              ],
              [
                buildAgentDsToolNode({
                  primary: [{ datasetId: idA }],
                  secondary: [{ datasetId: idB }]
                })
              ]
            ]) {
              const negExtract = await inspectAppResourcesWithToolModels({
                nodes: negativeNodes,
                teamId,
                tmbId,
                modelHandle: handle,
                onToolDetailError: 'ignore'
              });
              const negSaved = await resolveAppResourcesByPermission({
                appId: 'app-degraded-neg',
                extracted: negExtract.resources,
                unresolvedToolCandidates: negExtract.unresolvedToolCandidates,
                tmbId,
                teamId,
                isRoot: false,
                blockOnUnauthorized: false,
                modelHandle: handle,
                draftVersion: {
                  appId: 'app-degraded-neg',
                  nodes: negativeNodes,
                  resources: baseline
                }
              });
              expect(negSaved.some((r) => r.type === 'model')).toBe(false);
            }
          }
        } finally {
          outOfTeamSpy.mockRestore();
          toolDetailSpy.mockRestore();
          getUnauthorizedSpy.mockRestore();
          filterAuthorizedSpy.mockRestore();
        }
      }
    );

    it('reads dataset index models inside the save transaction tx (DAL I2) during degraded tool autosave', async () => {
      const { teamId, tmbId, datasetRepo, dsA, dsB, dsSameA } = await createFixtures();
      const handle = createHandle(true);
      const idA = String(dsA._id);
      const idSameA = String(dsSameA._id);
      const idB = String(dsB._id);
      const nodes = [
        buildAgentDsToolNode({
          datasets: [{ datasetId: idA }, { datasetId: idSameA }, { datasetId: idB }]
        })
      ];
      const baseline = [
        { type: 'dataset' as const, id: idA },
        { type: 'dataset' as const, id: idSameA },
        { type: 'dataset' as const, id: idB },
        { type: 'model' as const, id: defaultRerankId }
      ];
      const toolDetailSpy = vi
        .spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail')
        .mockRejectedValue(new Error('temporary tool service outage'));
      const filterAuthorizedSpy = vi
        .spyOn(appResourcePerm, 'filterAuthorizedAppResources')
        .mockImplementation(async ({ resources }) =>
          resources.filter((r) => !(r.type === 'model' && r.id === defaultRerankId))
        );
      try {
        const extracted = await inspectAppResourcesWithToolModels({
          nodes,
          teamId,
          tmbId,
          modelHandle: handle,
          onToolDetailError: 'ignore'
        });
        const rollbackSentinel = new Error('rollback-dal-i2-check');
        await expect(
          runInTransaction(
            async (tx) => {
              const updated = await datasetRepo.updateEmbeddingModel({
                teamId,
                datasetId: idB,
                vectorModelId: embedAId,
                tx
              });
              expect(updated).toBe(true);
              const saved = await resolveAppResourcesByPermission({
                appId: 'app-tx-isolation',
                extracted: extracted.resources,
                unresolvedToolCandidates: extracted.unresolvedToolCandidates,
                tmbId,
                teamId,
                isRoot: false,
                blockOnUnauthorized: false,
                modelHandle: handle,
                tx,
                draftVersion: { appId: 'app-tx-isolation', nodes, resources: baseline }
              });
              expect(saved.some((r) => r.type === 'model')).toBe(false);
              throw rollbackSentinel;
            },
            { repos: [DatasetRepoToken] }
          )
        ).rejects.toThrow(rollbackSentinel);
      } finally {
        toolDetailSpy.mockRestore();
        filterAuthorizedSpy.mockRestore();
      }
    });
  });
});
