import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AIModelDataSchema } from '@fastgpt/global/core/ai/model/schema';
import type { AppResource } from '@fastgpt/global/core/app/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { insertAppDoc } from '@test/utils/appFixture';
import { getUser } from '@test/datas/users';
import { getNanoid } from '@fastgpt/global/common/string/tools';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getTeamModelHandle: vi.fn(),
  authAppByTmbId: vi.fn(),
  authDatasetByTmbId: vi.fn(),
  authSkillByTmbId: vi.fn(),
  getTmbInfoByTmbId: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getTeamModelHandle: mocks.getTeamModelHandle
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
  filterAuthorizedAppResources,
  getAppResourcesOutsideTeam,
  getUnauthorizedAppResources
} from '@fastgpt/service/support/permission/app/resource';
import { resolveAppResourcesByPermission } from '@fastgpt/service/core/app/resource/service';

beforeEach(() => {
  vi.clearAllMocks();
  const teamId = '65f000000000000000000002';
  mocks.getTmbInfoByTmbId.mockReset().mockResolvedValue({ teamId, permission: { isOwner: false } });
  mocks.authAppByTmbId.mockReset().mockResolvedValue({ app: { teamId } });
  mocks.authDatasetByTmbId.mockReset().mockResolvedValue({ dataset: { teamId } });
  mocks.authSkillByTmbId.mockReset().mockResolvedValue({
    skill: { teamId, source: AgentSkillSourceEnum.personal, type: AgentSkillTypeEnum.skill }
  });
});

describe('checkAppResourceReadPermissions', () => {
  const validTmbId = '65f000000000000000000001';

  it('rejects non-ObjectId dataset resource with DatasetErrEnum.unExist in formal permission check', async () => {
    await expect(
      checkAppResourceReadPermissions({
        resources: [{ type: 'dataset', id: 'dbconn' }],
        tmbId: validTmbId
      })
    ).rejects.toBe(DatasetErrEnum.unExist);
    expect(mocks.authDatasetByTmbId).not.toHaveBeenCalled();
  });

  it('rejects non-ObjectId agent/tool resource with AppErrEnum.unExist in formal permission check', async () => {
    await expect(
      checkAppResourceReadPermissions({
        resources: [{ type: 'agent', id: 'chat input' }],
        tmbId: validTmbId
      })
    ).rejects.toBe(AppErrEnum.unExist);
    expect(mocks.authAppByTmbId).not.toHaveBeenCalled();
  });
});

describe('filterAuthorizedAppResources', () => {
  const validTmbId = '65f000000000000000000001';

  it('returns empty array when resources array is empty without checking permissions', async () => {
    const result = await filterAuthorizedAppResources({
      resources: [],
      tmbId: validTmbId
    });
    expect(result).toEqual([]);
    expect(mocks.authAppByTmbId).not.toHaveBeenCalled();
    expect(mocks.authDatasetByTmbId).not.toHaveBeenCalled();
    expect(mocks.authSkillByTmbId).not.toHaveBeenCalled();
  });

  it('returns empty array when tmbId is invalid or missing', async () => {
    const resources = [{ type: 'agent' as const, id: 'app-1' }];

    expect(await filterAuthorizedAppResources({ resources, tmbId: '' })).toEqual([]);
    expect(await filterAuthorizedAppResources({ resources, tmbId: 'invalid-id' })).toEqual([]);
    expect(await filterAuthorizedAppResources({ resources, tmbId: undefined })).toEqual([]);
    expect(mocks.authAppByTmbId).not.toHaveBeenCalled();
  });

  it('returns all resources when member has read permissions for all items', async () => {
    const resources = [
      { type: 'agent' as const, id: '65f000000000000000000010' },
      { type: 'dataset' as const, id: '65f000000000000000000020' }
    ];

    const result = await filterAuthorizedAppResources({
      resources,
      tmbId: validTmbId
    });

    expect(result).toEqual(resources);
    expect(mocks.authAppByTmbId).toHaveBeenCalledWith(
      expect.objectContaining({ appId: '65f000000000000000000010', tmbId: validTmbId })
    );
    expect(mocks.authDatasetByTmbId).toHaveBeenCalledWith(
      expect.objectContaining({ datasetId: '65f000000000000000000020', tmbId: validTmbId })
    );
  });

  it('silently filters out unauthorized resources while retaining authorized ones', async () => {
    mocks.authDatasetByTmbId.mockRejectedValue(new Error('Permission denied'));

    const resources = [
      { type: 'agent' as const, id: '65f000000000000000000010' },
      { type: 'dataset' as const, id: '65f000000000000000000020' }
    ];

    const result = await filterAuthorizedAppResources({
      resources,
      tmbId: validTmbId
    });

    expect(result).toEqual([{ type: 'agent', id: '65f000000000000000000010' }]);
  });

  it('silently filters out non-ObjectId resources in migration filter while retaining valid authorized ones', async () => {
    const resources = [
      { type: 'dataset' as const, id: 'dbconn' },
      { type: 'dataset' as const, id: '65f000000000000000000020' },
      { type: 'agent' as const, id: 'chat input' }
    ];

    const result = await filterAuthorizedAppResources({ resources, tmbId: validTmbId });
    expect(result).toEqual([{ type: 'dataset', id: '65f000000000000000000020' }]);
    expect(mocks.authDatasetByTmbId).toHaveBeenCalledOnce();
  });

  it('drops all resources to empty array when member cannot be found or is inactive', async () => {
    mocks.authAppByTmbId.mockRejectedValue('member not exist');
    mocks.getTmbInfoByTmbId.mockRejectedValue(TeamErrEnum.unAuthTeam);

    const resources = [
      { type: 'agent' as const, id: '65f000000000000000000010' },
      { type: 'skill' as const, id: '65f000000000000000000030' },
      { type: 'model' as const, id: 'model-1' }
    ];

    const result = await filterAuthorizedAppResources({
      resources,
      tmbId: validTmbId
    });

    expect(result).toEqual([]);
  });

  it('throws when getTmbInfoByTmbId encounters an unexpected or database error', async () => {
    mocks.getTmbInfoByTmbId.mockRejectedValue(new Error('MongoNetworkError: connection timed out'));

    const resources = [{ type: 'agent' as const, id: '65f000000000000000000010' }];

    await expect(
      filterAuthorizedAppResources({
        resources,
        tmbId: validTmbId
      })
    ).rejects.toThrow('MongoNetworkError: connection timed out');
  });

  it('throws when resource auth encounters an unexpected or database error', async () => {
    mocks.getTmbInfoByTmbId.mockResolvedValue(undefined);
    mocks.authAppByTmbId.mockRejectedValue(new Error('MongoTimeoutError: query exceeded limit'));

    const resources = [{ type: 'agent' as const, id: '65f000000000000000000010' }];

    await expect(
      filterAuthorizedAppResources({
        resources,
        tmbId: validTmbId
      })
    ).rejects.toThrow('MongoTimeoutError: query exceeded limit');
  });
});

describe('root App resource scope', () => {
  const tmbId = '65f000000000000000000001';
  const teamId = '65f000000000000000000002';
  const resourceId = '65f000000000000000000020';

  it('preserves root access to same-team apps, tools, datasets and skills without cross-team access', async () => {
    const resourceTypes: AppResource['type'][] = ['agent', 'tool', 'dataset', 'skill'];
    const resources = resourceTypes.map((type) => ({
      type,
      id: resourceId
    }));
    await expect(
      checkAppResourceReadPermissions({ resources, tmbId, isRoot: true })
    ).resolves.toBeUndefined();
    for (const auth of [mocks.authAppByTmbId, mocks.authDatasetByTmbId, mocks.authSkillByTmbId]) {
      expect(auth).toHaveBeenCalledWith(expect.objectContaining({ tmbId, isRoot: true }));
    }
    expect(mocks.getTmbInfoByTmbId).toHaveBeenCalledOnce();
  });

  it.each([
    { type: 'agent' as const, error: AppErrEnum.unAuthApp },
    { type: 'tool' as const, error: AppErrEnum.unAuthApp },
    { type: 'dataset' as const, error: DatasetErrEnum.unAuthDataset },
    { type: 'skill' as const, error: SkillErrEnum.unAuthSkill }
  ])('rejects cross-team $type resources even for root', async ({ type, error }) => {
    mocks.authAppByTmbId.mockResolvedValue({ app: { teamId: 'other-team' } });
    mocks.authDatasetByTmbId.mockResolvedValue({ dataset: { teamId: 'other-team' } });
    mocks.authSkillByTmbId.mockResolvedValue({
      skill: {
        teamId: 'other-team',
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill
      }
    });
    const args = { resources: [{ type, id: resourceId }], tmbId, isRoot: true };
    await expect(checkAppResourceReadPermissions(args)).rejects.toBe(error);
  });

  it('uses the authenticated target team instead of deriving the boundary from root membership', async () => {
    const resources = [{ type: 'dataset' as const, id: resourceId }];
    mocks.authDatasetByTmbId.mockResolvedValue({ dataset: { teamId: 'target-team' } });
    await expect(
      checkAppResourceReadPermissions({ resources, tmbId, teamId: 'target-team', isRoot: true })
    ).resolves.toBeUndefined();
    await expect(
      checkAppResourceReadPermissions({ resources, tmbId, teamId, isRoot: true })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
  });

  it('keeps global system skills readable without enabling cross-team access', async () => {
    mocks.authSkillByTmbId.mockResolvedValue({
      skill: { source: AgentSkillSourceEnum.system, type: AgentSkillTypeEnum.skill }
    });
    await expect(
      checkAppResourceReadPermissions({
        resources: [{ type: 'skill', id: resourceId }],
        tmbId,
        isRoot: true
      })
    ).resolves.toBeUndefined();
  });

  it('rejects referencing a skill with unknown node type', async () => {
    mocks.authSkillByTmbId.mockResolvedValueOnce({
      skill: { teamId, source: AgentSkillSourceEnum.personal, type: UNKNOWN_ENUM_VALUE }
    });
    await expect(
      checkAppResourceReadPermissions({
        resources: [{ type: 'skill', id: resourceId }],
        tmbId,
        isRoot: false
      })
    ).rejects.toBe(SkillErrEnum.unAuthSkill);
  });

  it('preserves ordinary member ACL checks', async () => {
    mocks.authDatasetByTmbId.mockRejectedValue(DatasetErrEnum.unAuthDataset);
    await expect(
      checkAppResourceReadPermissions({
        resources: [{ type: 'dataset', id: resourceId }],
        tmbId
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
    expect(mocks.authDatasetByTmbId).toHaveBeenCalledWith(
      expect.objectContaining({ tmbId, isRoot: false })
    );
  });
});

describe('getAppResourcesOutsideTeam entity ID case normalization', () => {
  it('treats uppercase 24-hex same-team app/dataset/skill/model IDs as authorized', async () => {
    const owner = await getUser(`app-res-case-${getNanoid(6)}`);
    const foreignOwner = await getUser(`app-res-foreign-${getNanoid(6)}`);
    const app = await insertAppDoc({
      name: 'Same team app',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Same team dataset',
        teamId: owner.teamId,
        tmbId: owner.tmbId
      }
    });
    const foreignDataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Foreign team dataset',
        teamId: foreignOwner.teamId,
        tmbId: foreignOwner.tmbId
      }
    });
    const skill = await insertAgentSkillDoc({
      name: 'Same team skill',
      source: AgentSkillSourceEnum.personal,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const teamModelId = '65f0000000000000000000aa';
    const handle = createModelHandle({
      models: [
        AIModelDataSchema.parse({
          scope: 'team',
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          modelId: teamModelId,
          model: 'team-custom-llm',
          name: 'Team Custom',
          provider: 'OpenAI',
          type: 'llm',
          isActive: true,
          config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
        })
      ],
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'case-norm-test'
    });

    await expect(
      getAppResourcesOutsideTeam({
        teamId: owner.teamId,
        modelHandle: handle,
        resources: [
          { type: 'agent', id: String(app._id).toUpperCase() },
          { type: 'tool', id: String(app._id).toUpperCase() },
          { type: 'dataset', id: String(dataset._id).toUpperCase() },
          { type: 'skill', id: String(skill._id).toUpperCase() },
          { type: 'model', id: teamModelId.toUpperCase() }
        ]
      })
    ).resolves.toEqual([]);

    const foreignUpper = {
      type: 'dataset' as const,
      id: String(foreignDataset._id).toUpperCase()
    };
    await expect(
      getAppResourcesOutsideTeam({
        teamId: owner.teamId,
        modelHandle: handle,
        resources: [foreignUpper]
      })
    ).resolves.toEqual([{ resource: foreignUpper, error: DatasetErrEnum.unAuthDataset }]);

    // 同域 getUnauthorizedAppResources 与 filterAuthorizedAppResources 也应统一归一化模型 ID，并保留报错中的原请求键
    const deniedTeamModelId = '65f0000000000000000000bb';
    const mixedModelHandle = createModelHandle({
      models: [
        AIModelDataSchema.parse({
          scope: 'team',
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          modelId: teamModelId,
          model: 'team-custom-llm',
          name: 'Team Custom',
          provider: 'OpenAI',
          type: 'llm',
          isActive: true,
          config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
        }),
        AIModelDataSchema.parse({
          scope: 'team',
          teamId: owner.teamId,
          tmbId: foreignOwner.tmbId,
          modelId: deniedTeamModelId,
          model: 'team-denied-llm',
          name: 'Team Denied',
          provider: 'OpenAI',
          type: 'llm',
          isActive: true,
          config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
        })
      ],
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'case-norm-unauth-test'
    });
    mocks.getTmbInfoByTmbId.mockResolvedValue({
      teamId: owner.teamId,
      permission: { isOwner: false }
    });
    const upperAllowedModel = { type: 'model' as const, id: teamModelId.toUpperCase() };
    const upperDeniedModel = { type: 'model' as const, id: deniedTeamModelId.toUpperCase() };
    await expect(
      getUnauthorizedAppResources({
        tmbId: owner.tmbId,
        teamId: owner.teamId.toUpperCase(),
        modelHandle: mixedModelHandle,
        resources: [upperAllowedModel]
      })
    ).resolves.toEqual([]);
    await expect(
      getUnauthorizedAppResources({
        tmbId: owner.tmbId,
        teamId: owner.teamId,
        modelHandle: mixedModelHandle,
        resources: [upperAllowedModel, upperDeniedModel]
      })
    ).resolves.toEqual([{ resource: upperDeniedModel, error: ERROR_ENUM.unAuthModel }]);
    await expect(
      filterAuthorizedAppResources({
        tmbId: owner.tmbId,
        teamId: owner.teamId,
        modelHandle: mixedModelHandle,
        resources: [upperAllowedModel, upperDeniedModel]
      })
    ).resolves.toEqual([upperAllowedModel]);
  });

  it('normalizes uppercase teamId across consecutive resolveAppResourcesByPermission saves and getAppResourcesOutsideTeam', async () => {
    const owner = await getUser(`app-res-team-upper-owner-${getNanoid(6)}`);
    const foreignOwner = await getUser(`app-res-team-upper-foreign-${getNanoid(6)}`);
    const app = await insertAppDoc({
      name: 'App consecutive save case test',
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: AppTypeEnum.simple
    });

    const teamModelId = '65f0000000000000000000cc';
    const systemModelId = '65f0000000000000000000cd';
    const foreignModelId = '65f0000000000000000000ce';
    const handle = createModelHandle({
      models: [
        AIModelDataSchema.parse({
          scope: 'team',
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          modelId: teamModelId,
          model: 'team-consecutive-llm',
          name: 'Team Consecutive LLM',
          provider: 'OpenAI',
          type: 'llm',
          isActive: true,
          config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
        }),
        AIModelDataSchema.parse({
          scope: 'system',
          modelId: systemModelId,
          model: 'system-llm',
          name: 'System LLM',
          provider: 'OpenAI',
          type: 'llm',
          isActive: true,
          config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
        }),
        AIModelDataSchema.parse({
          scope: 'team',
          teamId: foreignOwner.teamId,
          tmbId: foreignOwner.tmbId,
          modelId: foreignModelId,
          model: 'foreign-team-llm',
          name: 'Foreign Team LLM',
          provider: 'OpenAI',
          type: 'llm',
          isActive: true,
          config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
        })
      ],
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'team-upper-case-test'
    });

    mocks.getTmbInfoByTmbId.mockResolvedValue({
      teamId: owner.teamId,
      permission: { isOwner: false }
    });
    mocks.getTeamModelHandle.mockResolvedValue(handle);

    const upperTeamId = owner.teamId.toUpperCase();
    const upperTeamModel = { type: 'model' as const, id: teamModelId.toUpperCase() };
    const upperSystemModel = { type: 'model' as const, id: systemModelId.toUpperCase() };
    const upperForeignModel = { type: 'model' as const, id: foreignModelId.toUpperCase() };

    await expect(
      getAppResourcesOutsideTeam({
        teamId: upperTeamId,
        resources: [upperTeamModel, upperSystemModel]
      })
    ).resolves.toEqual([]);
    expect(mocks.getTeamModelHandle).toHaveBeenCalledWith({ teamId: owner.teamId });

    await expect(
      getAppResourcesOutsideTeam({
        teamId: upperTeamId,
        modelHandle: handle,
        resources: [upperTeamModel, upperSystemModel, upperForeignModel]
      })
    ).resolves.toEqual([{ resource: upperForeignModel, error: ERROR_ENUM.unAuthModel }]);

    // 持久化快照统一输出规范小写 ID，与拒绝项保留调用方原键的契约分离
    const canonicalTeamModel = { type: 'model' as const, id: teamModelId };
    const firstSaved = await resolveAppResourcesByPermission({
      appId: String(app._id),
      extracted: [upperTeamModel],
      tmbId: owner.tmbId,
      teamId: upperTeamId,
      blockOnUnauthorized: false,
      modelHandle: handle,
      draftVersion: null
    });
    expect(firstSaved).toEqual([canonicalTeamModel]);

    // 以首次返回值作为下次草稿基线，连续保存（放行模式与发布阻断模式）都不应被误剔除或误报 unAuthModel
    await expect(
      resolveAppResourcesByPermission({
        appId: String(app._id),
        extracted: [upperTeamModel],
        tmbId: owner.tmbId,
        teamId: upperTeamId,
        blockOnUnauthorized: false,
        modelHandle: handle,
        draftVersion: { appId: String(app._id), nodes: [], resources: firstSaved }
      })
    ).resolves.toEqual([canonicalTeamModel]);

    await expect(
      resolveAppResourcesByPermission({
        appId: String(app._id),
        extracted: [upperTeamModel],
        tmbId: owner.tmbId,
        teamId: upperTeamId,
        blockOnUnauthorized: true,
        modelHandle: handle,
        draftVersion: { appId: String(app._id), nodes: [], resources: firstSaved }
      })
    ).resolves.toEqual([canonicalTeamModel]);

    // 异团队模型即使存在于草稿基线中，也应在放行模式被剔除、阻断模式拒绝并保留原键
    await expect(
      resolveAppResourcesByPermission({
        appId: String(app._id),
        extracted: [upperForeignModel],
        tmbId: owner.tmbId,
        teamId: upperTeamId,
        blockOnUnauthorized: false,
        modelHandle: handle,
        draftVersion: { appId: String(app._id), nodes: [], resources: [upperForeignModel] }
      })
    ).resolves.toEqual([]);

    await expect(
      resolveAppResourcesByPermission({
        appId: String(app._id),
        extracted: [upperForeignModel],
        tmbId: owner.tmbId,
        teamId: upperTeamId,
        blockOnUnauthorized: true,
        modelHandle: handle,
        draftVersion: { appId: String(app._id), nodes: [], resources: [upperForeignModel] }
      })
    ).rejects.toBe(ERROR_ENUM.unAuthModel);
  });
});
