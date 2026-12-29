import type { AppModelIssue } from '@fastgpt/global/core/ai/model/issue';
import { getDatasetRawCollection } from '@test/utils/datasetModelIssueFixture';
import type { DatasetModelIssueWriteInput } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { Types } from '@fastgpt/service/common/mongo';
import {
  getZodError,
  getZodParseErrorInputSource
} from '@fastgpt/service/common/zod/requestParseError';
import { selectPersonalReplacement } from '@/pageComponents/model/personalReplacement';
import issues from '@/pages/api/core/ai/model/references/issues';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import type { ResourcePermissionRepository } from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { GetModelIssuesResponse } from '@fastgpt/global/openapi/core/ai/model/references';
import {
  ManageRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { insertAIModelRawDoc } from '@test/utils/aiModelFixture';
import * as catalog from '@fastgpt/service/core/ai/model/catalog/service';
import { insertAppDocs, updateOneAppDoc, updateManyAppDocs } from '@test/utils/appFixture';
import { createAppVersionDoc } from '@test/utils/appVersionFixture';
import { insertDatasetDataDocs } from '@test/utils/datasetDataFixture';
import { getTeamDefaultGroup } from '@fastgpt/service/support/permission/memberGroup/controllers';
import { getUser } from '@test/datas/users';
import type { MockReqType } from '@test/mocks/request';
import { addModelTestModel, getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { insertResourcePermissionDocs } from '@test/utils/resourcePermissionFixture';
import { setDisableApiDatasetSuperAdmin } from '@test/utils/serviceEnv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { personalAcl, inheritedAcl } = vi.hoisted(() => ({
  personalAcl: vi.fn<ResourcePermissionRepository['findByResourceIdsAndCollaborators']>(),
  inheritedAcl:
    vi.fn<ResourcePermissionRepository['findDistinctResourceIdsWithAnyPermissionBits']>()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createDalRepoContainerMock } = await import('@fastgpt/service/test/utils/dalRepoMock');
  return createDalRepoContainerMock({
    actual,
    tokenName: 'ResourcePermissionRepository',
    overrides: {
      findByResourceIdsAndCollaborators: personalAcl,
      findDistinctResourceIdsWithAnyPermissionBits: inheritedAcl
    }
  });
});

const callIssues = (req: MockReqType<unknown, Record<string, unknown>>) =>
  Call<unknown, Record<string, unknown>, GetModelIssuesResponse>(issues, { method: 'GET', ...req });

beforeEach(async () => {
  const { injectRepo } = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
    '@fastgpt/dal/db/container'
  );
  const repo = injectRepo(ResourcePermissionRepoToken);
  personalAcl.mockImplementation((query) => repo.findByResourceIdsAndCollaborators(query));
  inheritedAcl.mockImplementation((query) =>
    repo.findDistinctResourceIdsWithAnyPermissionBits(query)
  );
});

afterEach(() => {
  setDisableApiDatasetSuperAdmin(false);
  personalAcl.mockClear();
  inheritedAcl.mockClear();
  vi.restoreAllMocks();
});

describe('GET /api/core/ai/model/references/issues', () => {
  it('adds the current deprecation date to personal replacement issues and their summary', async () => {
    const owner = await getUser('model-issues-upcoming-owner');
    const { llm } = getModelTestDefaults();
    if (!llm) throw new Error('Expected the default language model');
    const modelId = createEntityId();
    const plannedDeprecationAt = new Date('2027-03-31T00:00:00+08:00');
    addModelTestModel({ ...llm, modelId, isUpcomingDeprecation: true, plannedDeprecationAt });
    await insertAppDocs([
      {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'Upcoming',
        type: AppTypeEnum.workflow,
        modelIssues: [{ modelId, status: 'upcoming_deprecation' }]
      }
    ]);
    const { data } = await callIssues({
      auth: owner,
      query: { category: 'agent', pageSize: '10' }
    });
    expect(data.list[0].issues[0]).toMatchObject({ modelId, plannedDeprecationAt });
    expect(data.models[0]).toMatchObject({ modelId, plannedDeprecationAt });
  });

  it('short-circuits without resource ACL or model catalog reads and rejects an inactive member', async () => {
    const owner = await getUser('model-issues-empty-owner');
    const member = await getUser('model-issues-empty-member', owner.teamId);
    const handle = vi.spyOn(catalog, 'getTeamModelHandle');
    const request = { auth: member, method: 'GET', query: { category: 'agent' } };
    const response = await callIssues(request);
    expect(response.code).toBe(200);
    expect(response.data).toEqual({
      total: 0,
      list: [],
      models: [],
      embeddingDatasetCount: 0
    });
    expect(personalAcl).not.toHaveBeenCalled();
    expect(inheritedAcl).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
    await injectRepo(TeamMemberRepoToken).updateStatusByIdAndUser({
      id: member.tmbId,
      userId: member.userId,
      status: TeamMemberStatusEnum.forbidden,
      updateTime: new Date()
    });
    expect((await callIssues(request)).error).toBe(TeamErrEnum.unAuthTeam);
  });

  it('combines candidate-only individual, group and organization grants before sorting and enriching App issues', async () => {
    const owner = await getUser('model-issues-app-owner');
    const member = await getUser('model-issues-app-member', owner.teamId);
    const { teamId } = owner;
    const group = await getTeamDefaultGroup({ teamId });
    const [parentOrg, org] = await injectRepo(OrgRepoToken).createMany({
      items: [
        { teamId, name: 'Engineering', pathId: 'engineering', path: '' },
        { teamId, name: 'Platform', pathId: 'platform', path: '/engineering' }
      ]
    });
    await injectRepo(OrgMemberRepoToken).createMany({
      items: [{ teamId, orgId: org._id, tmbId: member.tmbId }]
    });
    const { llm } = getModelTestDefaults();
    if (!llm) throw new Error('Expected the default language model');
    const retiredId = createEntityId();
    const cachedModel = {
      ...llm,
      modelId: createEntityId(),
      name: 'Recovered model',
      isActive: true
    };
    addModelTestModel(cachedModel);
    await insertAIModelRawDoc({
      ...llm,
      _id: retiredId,
      name: 'Retired model',
      model: 'retired-model',
      scope: ModelScopeEnum.system,
      isActive: false,
      deleteTime: new Date()
    });
    const modelIssues: AppModelIssue[] = [
      { modelId: cachedModel.modelId, status: 'disabled' },
      { modelId: retiredId, status: 'invalid', modelType: ModelTypeEnum.llm }
    ];
    const fields = { teamId, tmbId: owner.tmbId, type: AppTypeEnum.workflow, modelIssues };
    const [self, groupAllowed, orgAllowed, denied, plugin] = await insertAppDocs([
      { ...fields, tmbId: member.tmbId, name: 'self', type: AppTypeEnum.simple },
      { ...fields, name: 'group' },
      { ...fields, name: 'org', type: AppTypeEnum.chatAgent },
      { ...fields, name: 'read only' },
      { ...fields, tmbId: member.tmbId, type: AppTypeEnum.workflowTool, name: 'plugin' },
      { ...fields, tmbId: member.tmbId, name: 'deleted', deleteTime: new Date() },
      { ...fields, teamId: createEntityId(), tmbId: member.tmbId, name: 'outside team' },
      { ...fields, tmbId: member.tmbId, name: 'healthy', modelIssues: undefined }
    ]);
    const version = await createAppVersionDoc({
      appId: plugin._id,
      tmbId: member.tmbId,
      versionName: 'Stable tool release',
      nodes: [],
      edges: [],
      isPublish: true
    });
    await updateOneAppDoc({
      filter: { _id: plugin._id },
      update: { publishedVersionId: version._id }
    });
    // 相同时间戳的一页按唯一 ID 降序，权限裁剪后再计数分页。
    await updateManyAppDocs({ filter: { teamId }, update: { updateTime: new Date('2026-01-01') } });
    await insertResourcePermissionDocs([
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        groupId: group._id,
        resourceId: groupAllowed._id,
        permission: WriteRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        orgId: parentOrg._id,
        resourceId: orgAllowed._id,
        permission: ManageRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        groupId: group._id,
        resourceId: denied._id,
        permission: ManageRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        tmbId: member.tmbId,
        resourceId: denied._id,
        permission: ReadRoleVal
      }
    ]);

    const result = await callIssues({
      auth: member,
      method: 'GET',
      query: { category: 'agent', statuses: ['invalid'], modelId: retiredId, pageSize: '2' }
    });
    expect(result.code).toBe(200);
    expect(result.data.total).toBe(3);
    const expected = [self, groupAllowed, orgAllowed]
      .map(({ _id }) => String(_id))
      .sort()
      .reverse();
    expect(result.data.list.map(({ id }) => id)).toEqual(expected.slice(0, 2));
    expect(result.data.list[0].issues).toEqual([
      {
        modelId: retiredId,
        status: 'invalid',
        type: ModelTypeEnum.llm,
        name: 'Retired model',
        source: 'system'
      }
    ]);
    expect(result.data.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ modelId: retiredId, appCount: 3, datasetCount: 0 }),
        expect.objectContaining({
          modelId: cachedModel.modelId,
          status: 'disabled',
          name: cachedModel.name,
          appCount: 3
        })
      ])
    );
    const scope = {
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceIds: expect.arrayContaining([
        String(groupAllowed._id),
        String(orgAllowed._id),
        String(denied._id)
      ])
    };
    expect(personalAcl).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      collaborators: [{ tmbId: member.tmbId }]
    });
    expect(personalAcl.mock.calls[0]?.[0].resourceIds).toHaveLength(3);
    expect(inheritedAcl).toHaveBeenCalledTimes(2);
    expect(inheritedAcl).toHaveBeenCalledWith({
      ...scope,
      permissionMask: ManageRoleVal | WriteRoleVal,
      groupIds: expect.arrayContaining([String(group._id)]),
      orgIds: []
    });
    expect(inheritedAcl).toHaveBeenCalledWith({
      ...scope,
      permissionMask: ManageRoleVal | WriteRoleVal,
      groupIds: [],
      orgIds: expect.arrayContaining([String(parentOrg._id)])
    });

    const next = await callIssues({
      auth: member,
      query: {
        category: 'agent',
        statuses: ['invalid'],
        modelId: retiredId,
        pageSize: '2',
        offset: '1'
      }
    });
    expect(next.data.list.map(({ id }) => id)).toEqual(expected.slice(1));
    expect(next.data.models).toEqual(result.data.models);
    expect(next.data.total).toBe(3);

    const toolResult = await callIssues({
      auth: member,
      query: { category: 'tool', withResourceDetails: 'true' }
    });
    expect(toolResult.data.list.map(({ id }) => id)).toEqual([String(plugin._id)]);
    expect(toolResult.data.list[0].publishedVersionName).toBe('Stable tool release');
    personalAcl.mockClear();
    inheritedAcl.mockClear();
    const ownerResult = await callIssues({ auth: owner, query: { category: 'agent' } });
    expect(ownerResult.data.total).toBe(4);
    expect(personalAcl).not.toHaveBeenCalled();
    expect(inheritedAcl).not.toHaveBeenCalled();
  });

  it('keeps historical dataset issue rows visible without offering an unsafe replacement', async () => {
    const auth = await getUser('model-issues-legacy-slot-owner');
    const legacySlotId = createEntityId();
    const legacyStatusId = createEntityId();
    const knownId = createEntityId();
    const { llm } = getModelTestDefaults();
    if (!llm) throw new Error('Expected the default language model');
    addModelTestModel({ ...llm, modelId: legacySlotId, name: 'Historical LLM', isActive: false });
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: auth.teamId,
        tmbId: auth.tmbId,
        name: 'Historical models'
      }
    });
    // 模拟更早或更新版本已写入的枚举值，绕过当前写入校验。
    await getDatasetRawCollection().updateOne(
      { _id: new Types.ObjectId(dataset._id) },
      {
        $set: {
          modelIssues: [
            { modelId: legacySlotId, status: 'disabled', slot: 'legacy-slot' },
            { modelId: legacyStatusId, status: 'legacy-status', slot: 'agent' },
            { modelId: knownId, status: 'invalid', slot: 'vlm' }
          ]
        }
      }
    );

    const query = { category: 'dataset' };
    const result = await callIssues({ auth, query });
    expect(result.code).toBe(200);
    expect(result.data).toMatchObject({
      total: 1,
      embeddingDatasetCount: 0,
      list: [
        {
          id: String(dataset._id),
          name: 'Historical models',
          issues: [
            {
              modelId: legacySlotId,
              status: 'disabled',
              type: ModelTypeEnum.llm,
              name: 'Historical LLM'
            },
            { modelId: legacyStatusId, status: 'unknown', slot: 'agent' },
            { modelId: knownId, status: 'invalid', slot: 'vlm', type: ModelTypeEnum.llm }
          ]
        }
      ],
      models: [
        { modelId: legacySlotId, status: 'disabled', datasetCount: 1 },
        { modelId: legacyStatusId, status: 'unknown', datasetCount: 1 },
        { modelId: knownId, status: 'invalid', datasetCount: 1 }
      ]
    });

    const [resource] = result.data.list;
    expect(resource.issues[0].slot).toBeUndefined();
    const select = (issue: (typeof resource.issues)[number]) =>
      selectPersonalReplacement({
        category: 'dataset',
        selection: new Map(),
        resourceId: resource.id,
        issue,
        to: 'new-llm'
      });
    expect(select(resource.issues[0]).size).toBe(0);
    expect(select(resource.issues[1]).size).toBe(0);
    expect(
      [...select(resource.issues[2]).values()].flatMap((items) => [...items.values()])
    ).toEqual([{ from: knownId, to: 'new-llm', slot: 'vlm' }]);

    const filtered = await callIssues({
      auth,
      query: { ...query, statuses: 'disabled,invalid' }
    });
    expect(filtered.data.list[0].issues.map(({ modelId }) => modelId)).toEqual([
      legacySlotId,
      knownId
    ]);
    for (const statuses of ['disabled,legacy-status', 'legacy-status']) {
      const invalid = await callIssues({ auth, query: { ...query, statuses } });
      expect(getZodParseErrorInputSource(invalid.error)).toEqual({ inputSource: 'query' });
      expect(getZodError(invalid.error)?.issues[0]?.path[0]).toBe('statuses');
    }
  });

  it('keeps all slots for the dataset creator and crops the vector slot for a manager without owner bypass', async () => {
    setDisableApiDatasetSuperAdmin(true);
    const owner = await getUser('model-issues-dataset-owner');
    const member = await getUser('model-issues-dataset-member', owner.teamId);
    const { teamId } = owner;
    const modelId = createEntityId();
    const modelIssues = [
      { modelId, status: 'invalid', slot: 'agent' },
      { modelId, status: 'invalid', slot: 'vlm' },
      { modelId: createEntityId(), status: 'invalid', slot: 'embedding' }
    ] satisfies DatasetModelIssueWriteInput[];
    const [ordinary, apiDataset, privateApi, vectorOnly] = await Promise.all(
      [
        { teamId, tmbId: member.tmbId, name: 'ordinary', modelIssues },
        {
          teamId,
          tmbId: member.tmbId,
          name: 'with manage ACL',
          modelIssues,
          apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
        },
        {
          teamId,
          tmbId: member.tmbId,
          name: 'with write ACL',
          modelIssues,
          apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
        },
        {
          teamId,
          tmbId: member.tmbId,
          name: 'index only',
          modelIssues: [modelIssues[2]],
          apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
        },
        { teamId, tmbId: owner.tmbId, name: 'folder', type: DatasetTypeEnum.folder, modelIssues }
      ].map((data) => injectRepo(DatasetRepoToken).create({ data }))
    );
    await insertResourcePermissionDocs([
      {
        teamId,
        resourceType: PerResourceTypeEnum.dataset,
        tmbId: owner.tmbId,
        resourceId: apiDataset._id,
        permission: ManageRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.dataset,
        tmbId: owner.tmbId,
        resourceId: privateApi._id,
        permission: WriteRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.dataset,
        tmbId: owner.tmbId,
        resourceId: vectorOnly._id,
        permission: ManageRoleVal
      }
    ]);
    const chunk = {
      teamId,
      tmbId: member.tmbId,
      datasetId: ordinary._id,
      collectionId: createEntityId()
    };
    await insertDatasetDataDocs([
      { ...chunk, q: 'First' },
      { ...chunk, chunkIndex: 1, q: 'Second' }
    ]);
    const query = { category: 'dataset', withResourceDetails: 'true' };
    const { data } = await callIssues({ auth: owner, query });
    expect(data.total).toBe(2);
    expect(data.list).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: String(ordinary._id), datasetDataCount: 2 }),
        expect.objectContaining({ id: String(apiDataset._id), datasetDataCount: 0 })
      ])
    );
    expect(data.list.find(({ id }) => id === String(ordinary._id))?.issues).toHaveLength(3);
    expect(
      data.list.find(({ id }) => id === String(apiDataset._id))?.issues.map(({ slot }) => slot)
    ).toEqual(['agent', 'vlm']);
    expect(data.embeddingDatasetCount).toBe(1);
    expect(data.models.find((model) => model.modelId === modelId)?.datasetCount).toBe(2);

    // 横幅只取一条，统计仍覆盖全部可操作的知识库。
    const notice = await callIssues({
      auth: owner,
      query: { category: 'dataset', offset: '0', pageSize: '1' }
    });
    expect(notice.data.list).toHaveLength(1);
    expect(notice.data.total).toBe(data.total);
    expect(notice.data.embeddingDatasetCount).toBe(data.embeddingDatasetCount);
    expect(notice.data.models).toEqual(data.models);

    const creator = await callIssues({ auth: member, query });
    expect(creator.data.total).toBe(4);
    expect(creator.data.embeddingDatasetCount).toBe(4);
  });
});
