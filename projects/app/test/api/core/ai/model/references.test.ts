import exists from '@/pages/api/core/ai/model/references/impact/exists';
import resources from '@/pages/api/core/ai/model/references/impact/resources';
import summary from '@/pages/api/core/ai/model/references/impact/summary';
import replace from '@/pages/api/core/ai/model/references/replace';
import sources from '@/pages/api/core/ai/model/references/sources';
import catalog from '@/pages/api/core/ai/model/catalog';
import * as impactService from '@/service/core/ai/model/references/impact';
import { replaceTeamModelReferences } from '@/service/core/ai/model/references/replace';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { STTModelDataSchema } from '@fastgpt/global/core/ai/model/schema';
import { AIModelPath } from '@fastgpt/global/openapi/core/ai/model';
import { ReplacePersonalModelReferencesBodySchema } from '@fastgpt/global/openapi/core/ai/model/references';
import { DevApiTagsMap } from '@fastgpt/global/openapi/tag';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { insertAIModelRawDoc } from '@test/utils/aiModelFixture';
import { getZodParseErrorInputSource } from '@fastgpt/service/common/zod/requestParseError';
import { getRootUser, getUser } from '@test/datas/users';
import { addModelTestModel, getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/service/core/ai/model/references/impact', () => ({
  getTeamModelImpactResources: vi.fn(),
  getTeamModelImpactSummary: vi.fn(),
  hasTeamModelImpact: vi.fn()
}));
vi.mock('@/service/core/ai/model/references/replace', () => ({
  replaceTeamModelReferences: vi.fn()
}));

const replaceBody = {
  mode: 'disabled',
  replacements: [{ sourceModelId: 'old-llm', targetModelId: 'new-llm' }]
};
const getRequest = { method: 'GET', query: { modelIds: 'model-a' } };
const resourcesRequest = { method: 'GET', query: { modelId: 'model-a', resourceType: 'app' } };
const emptySummary = { items: [], appCount: 0, datasetCount: 0, embeddingDatasetCount: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  global.ModelProviderRawCache = [];
  vi.mocked(impactService.getTeamModelImpactSummary).mockResolvedValue(emptySummary);
  vi.mocked(impactService.getTeamModelImpactResources).mockResolvedValue({ total: 0, list: [] });
  vi.mocked(impactService.hasTeamModelImpact).mockResolvedValue({ exists: false });
  vi.mocked(replaceTeamModelReferences).mockResolvedValue({ completed: true });
});

describe('team model reference routes', () => {
  it('registers seven reference operations and removes the invalid impact routes', () => {
    const paths = Object.keys(AIModelPath).filter((path) =>
      path.startsWith('/core/ai/model/references/')
    );
    expect(paths).toHaveLength(7);
    for (const path of paths) {
      const operation = path.includes('/replace') ? AIModelPath[path].post : AIModelPath[path].get;
      expect(operation?.tags).toEqual([DevApiTagsMap.model]);
      expect(operation).not.toHaveProperty('x-fastgpt-sdk');
    }
    expect(paths).not.toContain('/core/ai/model/references/impact/summary/invalid');
    expect(paths).not.toContain('/core/ai/model/references/impact/exists/invalid');
    expect(AIModelPath['/core/ai/model/references/sources'].get).not.toHaveProperty(
      'requestParams'
    );
    expect(AIModelPath['/core/ai/model/invalidReferences/replace']).toBeUndefined();
  });

  it('validates precise resource mappings after normalizing stable IDs', () => {
    const id = '68ee0bd23d17260b7829b137';
    const from = 'abcdef0123456789abcdef01';
    const replacements = [{ from, to: 'target-llm' }];
    const parse = ReplacePersonalModelReferencesBodySchema.safeParse;
    expect(parse({ resourceType: 'app', items: [{ appId: id, replacements }] }).success).toBe(true);
    expect(
      parse({
        resourceType: 'app',
        items: [
          { appId: id, replacements },
          { appId: id.toUpperCase(), replacements }
        ]
      }).error?.issues[0].message
    ).toBe('App IDs must be unique');
    expect(
      parse({
        resourceType: 'app',
        items: [
          {
            appId: id,
            replacements: [...replacements, { from: 'another-llm', to: from.toUpperCase() }]
          }
        ]
      }).error?.issues[0].message
    ).toBe('A model cannot be both a source and a target in the same resource');
    expect(
      parse({
        resourceType: 'dataset',
        items: [
          {
            datasetId: id,
            replacements: [
              { ...replacements[0], slot: 'agent' },
              { ...replacements[0], slot: 'vlm' }
            ]
          }
        ]
      }).success
    ).toBe(true);
    expect(
      parse({
        resourceType: 'dataset',
        items: [{ datasetId: id, replacements: [{ ...replacements[0], slot: 'future-slot' }] }]
      }).error?.issues[0].path
    ).toEqual(['items', 0, 'replacements', 0, 'slot']);
    expect(
      parse({
        resourceType: 'dataset',
        items: [
          {
            datasetId: id,
            replacements: [
              { ...replacements[0], slot: 'agent' },
              { ...replacements[0], slot: 'agent' }
            ]
          }
        ]
      }).error?.issues[0].message
    ).toBe('Source model IDs must be unique within each slot');
  });

  it.each([
    { route: 'sources', handler: sources, request: { method: 'GET' } },
    { route: 'specific summary', handler: summary, request: getRequest },
    { route: 'affected resources', handler: resources, request: resourcesRequest },
    { route: 'specific exists', handler: exists, request: getRequest },
    { route: 'replace', handler: replace, request: { method: 'POST', body: replaceBody } }
  ])('limits $route to active owners and root', async ({ handler, request }) => {
    const owner = await getUser('reference-owner');
    const member = await getUser('reference-member', owner.teamId);
    const root = await getRootUser();

    const call = (auth: typeof owner) =>
      Call<unknown, Record<string, unknown>>(handler, { ...request, auth });
    expect((await call(member)).error).toBe(TeamErrEnum.unAuthTeam);
    expect((await call(owner)).code).toBe(200);
    expect((await call(root)).code).toBe(200);

    for (const status of [TeamMemberStatusEnum.forbidden, TeamMemberStatusEnum.leave]) {
      await injectRepo(TeamMemberRepoToken).updateStatusByIdAndUser({
        id: root.tmbId,
        userId: root.userId,
        status,
        updateTime: new Date()
      });
      expect((await call(root)).error).toBe(TeamErrEnum.unAuthTeam);
    }
  });

  it.each([
    { route: 'summary', handler: summary, service: impactService.getTeamModelImpactSummary },
    { route: 'exists', handler: exists, service: impactService.hasTeamModelImpact }
  ])(
    'parses modelIds in $route and rejects empty IDs at the request boundary',
    async ({ handler, service }) => {
      const auth = await getRootUser();
      for (const [modelIds, expected] of [
        [' model-a ', ['model-a']],
        ['model-a, model-b', ['model-a', 'model-b']],
        [
          [' model-a', 'model-b'],
          ['model-a', 'model-b']
        ]
      ] as const) {
        const res = await Call(handler, { auth, method: 'GET', query: { modelIds } });
        expect(res.code).toBe(200);
        expect(service).toHaveBeenLastCalledWith({ teamId: auth.teamId, modelIds: expected });
      }
      const result = await Call(handler, { auth, method: 'GET', query: { modelIds: [' '] } });
      expect(getZodParseErrorInputSource(result.error)).toEqual({ inputSource: 'query' });
      expect(service).toHaveBeenCalledTimes(3);
    }
  );

  it('scopes the impact summary to the session team', async () => {
    const auth = await getRootUser();
    const specific = await Call(summary, {
      ...getRequest,
      auth,
      query: { ...getRequest.query, teamId: 'other' }
    });
    expect(specific.data).toEqual(emptySummary);
    expect(impactService.getTeamModelImpactSummary).toHaveBeenNthCalledWith(1, {
      teamId: auth.teamId,
      modelIds: ['model-a']
    });
  });

  it('returns affected app versions for the session team and validates the resource filter', async () => {
    const auth = await getRootUser();
    const page = {
      total: 11,
      list: [{ id: '68ad85a7463006c963799a05', name: 'Assistant', publishedVersionName: 'v3' }]
    };
    vi.mocked(impactService.getTeamModelImpactResources).mockResolvedValue(page);
    const response = await Call(resources, {
      auth,
      ...resourcesRequest,
      query: { ...resourcesRequest.query, pageNum: '2', pageSize: '10', teamId: 'other' }
    });
    expect(response.data).toEqual(page);
    expect(impactService.getTeamModelImpactResources).toHaveBeenCalledWith({
      teamId: auth.teamId,
      modelId: 'model-a',
      resourceType: 'app',
      offset: 10,
      pageSize: 10
    });
    const invalid = await Call(resources, {
      auth,
      ...resourcesRequest,
      query: { ...resourcesRequest.query, resourceType: 'tool' }
    });
    expect(getZodParseErrorInputSource(invalid.error)).toEqual({ inputSource: 'query' });
  });

  it.each([
    { ...replaceBody, mode: 'invalid' },
    { ...replaceBody, mode: 'future-mode' },
    { mode: 'specific', replacements: [] },
    { mode: 'specific', replacements: [{ sourceModelId: 'model-a', targetModelId: ' model-a ' }] },
    {
      mode: 'specific',
      replacements: [
        { sourceModelId: 'model-a', targetModelId: 'model-b' },
        { sourceModelId: ' model-a ', targetModelId: 'model-c' }
      ]
    },
    {
      mode: 'specific',
      replacements: [
        { sourceModelId: 'model-a', targetModelId: 'abcdef0123456789abcdef01' },
        { sourceModelId: 'ABCDEF0123456789ABCDEF01', targetModelId: 'model-c' }
      ]
    },
    {
      mode: 'specific',
      replacements: [
        { sourceModelId: 'model-a', targetModelId: 'model-b' },
        { sourceModelId: 'model-b', targetModelId: 'model-a' }
      ]
    }
  ])('rejects an invalid replacement body %#', async (body) => {
    const result = await Call(replace, { auth: await getRootUser(), method: 'POST', body });
    expect(getZodParseErrorInputSource(result.error)).toEqual({ inputSource: 'body' });
    expect(replaceTeamModelReferences).not.toHaveBeenCalled();
  });

  it.each(['specific', 'disabled', 'upcoming'] as const)(
    'accepts a %s mapping, returning only the completion status and summary',
    async (mode) => {
      const auth = await getRootUser();
      const body = {
        mode,
        replacements: [{ sourceModelId: 'model-a', targetModelId: 'model-b' }]
      };
      const result = { completed: false, error: 'config_model:replace_references_failed' };
      vi.mocked(replaceTeamModelReferences).mockResolvedValue({
        ...result,
        ...{ failedSamples: ['internal'] }
      });
      expect((await Call(replace, { auth, method: 'POST', body })).data).toEqual(result);
      expect(replaceTeamModelReferences).toHaveBeenCalledWith(
        { teamId: auth.teamId, tmbId: auth.tmbId, isRoot: true },
        body
      );
      const wrongMethod = await Call(replace, { auth, method: 'GET', body });
      expect(wrongMethod.error).toHaveProperty('message', 'Method not allowed');
    }
  );

  it('exposes disabled and scoped soft-deleted models only in the owner replacement sources', async () => {
    const owner = await getUser('reference-catalog-owner');
    const member = await getUser('reference-catalog-member', owner.teamId);
    const { llm } = getModelTestDefaults();
    if (!llm) throw new Error('Expected the default LLM test fixture');
    const disabled = {
      ...llm,
      modelId: 'disabled-source',
      model: 'disabled-source',
      isActive: false,
      scope: ModelScopeEnum.system
    };
    const stt = STTModelDataSchema.parse({
      ...llm,
      type: ModelTypeEnum.stt,
      modelId: 'stt-source',
      model: 'stt-source',
      isActive: true,
      scope: ModelScopeEnum.system,
      config: {}
    });
    addModelTestModel(disabled);
    const upcoming = {
      ...llm,
      model: 'upcoming-source',
      modelId: 'upcoming-source',
      isActive: true,
      isUpcomingDeprecation: true,
      plannedDeprecationAt: new Date('2027-03-31T00:00:00+08:00')
    };
    addModelTestModel(upcoming);
    addModelTestModel(stt);
    const other = await getUser('other-team-owner');
    const [deleted, external] = await Promise.all([
      insertAIModelRawDoc({
        ...llm,
        scope: ModelScopeEnum.system,
        model: 'deleted-system',
        deleteTime: new Date()
      }),
      insertAIModelRawDoc({
        ...llm,
        scope: ModelScopeEnum.team,
        teamId: other.teamId,
        tmbId: other.tmbId,
        model: 'deleted-other-team',
        deleteTime: new Date()
      })
    ]);
    const allowed = await Call(sources, { method: 'GET', auth: owner });
    expect(allowed.code, JSON.stringify(allowed)).toBe(200);
    expect(allowed.data?.models).toContainEqual(
      expect.objectContaining({
        modelId: upcoming.modelId,
        plannedDeprecationAt: upcoming.plannedDeprecationAt
      })
    );
    expect(allowed.data?.models).toContainEqual(
      expect.objectContaining({ modelId: disabled.modelId, isActive: false })
    );
    expect(allowed.data?.models).toContainEqual(
      expect.objectContaining({ modelId: String(deleted._id), isActive: false })
    );
    expect(allowed.data?.models).not.toContainEqual(
      expect.objectContaining({ modelId: String(external._id) })
    );
    expect(allowed.data?.models).not.toContainEqual(
      expect.objectContaining({ modelId: stt.modelId })
    );
    expect((await Call(sources, { method: 'GET', auth: member })).error).toBe(
      TeamErrEnum.unAuthTeam
    );
    const normal = await Call(catalog, { method: 'GET', auth: owner });
    expect(normal.data?.data?.models).not.toContainEqual(
      expect.objectContaining({ modelId: disabled.modelId })
    );
    expect(normal.data?.data?.models).not.toContainEqual(
      expect.objectContaining({ modelId: String(deleted._id) })
    );
  });
});
