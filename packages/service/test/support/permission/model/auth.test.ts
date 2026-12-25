import { injectRepo } from '@fastgpt/dal/db/container';
import { DbError, DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { createEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { PerResourceTypeEnum, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { TmpDataEnum } from '@fastgpt/global/support/tmpData/constants';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import {
  clearTeamModelCatalogCache,
  publishSystemModelHandle
} from '@fastgpt/service/core/ai/model/catalog/cache';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { createModel, updateModelStatus } from '@fastgpt/service/core/ai/model/service';
import {
  assertAuthModels,
  authModels,
  getAuthorizedModelIds
} from '@fastgpt/service/support/permission/model/auth';
import {
  clearMemberModelsCache,
  MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS,
  MemberModelsCacheDeleteBudgetError,
  runWithMemberModelsCacheBudgetRecovery
} from '@fastgpt/service/support/permission/model/cache';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { clearAIModelCollections } from '@test/utils/aiModelFixture';
import {
  clearResourcePermissionCollection,
  insertResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import {
  clearTmpDataCollection,
  getTmpDataCollection,
  withTmpDataRepoOverride
} from '@test/utils/tmpDataFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const { createTmpDataContainerMock } = await import('@test/utils/tmpDataFixture');
  return createTmpDataContainerMock(
    await importOriginal<typeof import('@fastgpt/dal/db/container')>()
  );
});

const teamId = createEntityId();
const tmbId = createEntityId();
const otherTmbId = createEntityId();
const actor = {
  teamId,
  tmbId,
  isRoot: false,
  teamPermission: { hasManagePer: false, hasModelCreatePer: true }
};
const admin = {
  ...actor,
  teamPermission: { hasManagePer: true, hasModelCreatePer: true }
};
const rootActor = { ...actor, isRoot: true };
const outLinkActor = { source: 'outLink' as const, teamId, tmbId };
const owner = { channelType: 'team' as const, teamId, tmbId };
const draft = {
  scope: ModelScopeEnum.team,
  type: ModelTypeEnum.llm as const,
  provider: 'OpenAI',
  model: 'custom',
  name: 'Custom',
  isActive: true,
  config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
};
const grant = (modelId: string, memberId: string) =>
  insertResourcePermissionDoc({
    resourceType: PerResourceTypeEnum.model,
    resourceId: modelId,
    teamId,
    tmbId: memberId,
    permission: ReadRoleVal
  });
const getModelIds = async (targetTeamId = teamId) =>
  (await getTeamModelHandle({ teamId: targetTeamId })).getAllModels().map((model) => model.modelId);
const getMemberCacheDataId = (targetTeamId = teamId, targetTmbId = tmbId) =>
  `${TmpDataEnum.MemberModels}--${normalizeEntityId(targetTeamId)}--${normalizeEntityId(targetTmbId)}`;
const findMemberCacheDoc = (targetTeamId = teamId, targetTmbId = tmbId) =>
  getTmpDataCollection().findOne({ dataId: getMemberCacheDataId(targetTeamId, targetTmbId) });

beforeEach(async () => {
  const teamRepo = injectRepo(TeamRepoToken);
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  await Promise.all([
    clearAIModelCollections(),
    clearResourcePermissionCollection(),
    clearTmpDataCollection(),
    teamRepo.deleteById({ id: teamId }),
    teamMemberRepo.deleteByTeam({ teamId })
  ]);
  await teamRepo.create({ data: { _id: teamId, name: 'Auth Test Team' } });
  await teamMemberRepo.createMany({
    items: [
      { _id: tmbId, teamId, userId: createEntityId(), status: TeamMemberStatusEnum.active },
      { _id: otherTmbId, teamId, userId: createEntityId(), status: TeamMemberStatusEnum.active }
    ]
  });
  publishSystemModelHandle(undefined);
  clearTeamModelCatalogCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('authModels', () => {
  it('returns only denied IDs in input order, deduplicated', async () => {
    await createModel({ channelType: 'system', modelData: draft });
    await createModel({ ...owner, modelData: draft });
    const foreign = await createModel({ ...owner, tmbId: otherTmbId, modelData: draft });
    const modelIds = await getModelIds();

    expect(
      await getAuthorizedModelIds({
        actor,
        handle: await getTeamModelHandle({ teamId }),
        includeInactive: true
      })
    ).toEqual(new Set(modelIds.filter((modelId) => modelId !== foreign.modelId)));
    expect(await getTmpDataCollection().countDocuments({})).toBe(0);
    expect(
      await authModels({
        actor,
        modelIds: [...modelIds, foreign.modelId],
        action: 'use'
      })
    ).toEqual([foreign.modelId]);
    expect(
      await authModels({
        actor,
        modelIds: modelIds.filter((modelId) => modelId !== foreign.modelId),
        action: 'use'
      })
    ).toEqual([]);
  });
  it('does not read identity or permissions for an empty batch', async () => {
    expect(
      await authModels({
        actor: { teamId, tmbId: 'missing', isRoot: false },
        modelIds: [],
        action: 'use'
      })
    ).toEqual([]);
    expect(await getTmpDataCollection().countDocuments({})).toBe(0);
  });
  it('rebuilds the full member cache even when checking one model', async () => {
    await createModel({ ...owner, modelData: draft });
    await createModel({ ...owner, modelData: { ...draft, model: 'second' } });
    const modelIds = await getModelIds();
    expect(await authModels({ actor, modelIds: [modelIds[0]], action: 'use' })).toEqual([]);
    const cached = await getTmpDataCollection().findOne({ 'data.teamId': teamId });
    expect(new Set((cached?.data as { modelIds: string[] }).modelIds)).toEqual(new Set(modelIds));
    expect(cached?.data).not.toHaveProperty('version');
    expect(await authModels({ actor, modelIds: [modelIds[1]], action: 'use' })).toEqual([]);
  });
  it('keeps admin, ordinary member and root identities distinct on warm caches', async () => {
    const created = await createModel({ channelType: 'system', modelData: draft });
    await grant(created.modelId, otherTmbId);
    const modelIds = await getModelIds();
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual(modelIds);
    expect(await authModels({ actor: admin, modelIds, action: 'use' })).toEqual([]);
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual(modelIds);
    expect(await authModels({ actor: rootActor, modelIds, action: 'use' })).toEqual([]);
  });
  it('evaluates outLink identities as non-admin without reading or writing member cache', async () => {
    const created = await createModel({ channelType: 'system', modelData: draft });
    await grant(created.modelId, otherTmbId);
    const modelIds = await getModelIds();

    // 先写入管理员缓存，外链请求不能命中，也不能覆盖它。
    expect(await authModels({ actor: admin, modelIds, action: 'use' })).toEqual([]);
    const adminCache = await getTmpDataCollection().findOne({ 'data.teamId': teamId });
    expect(await authModels({ actor: outLinkActor, modelIds, action: 'use' })).toEqual(modelIds);
    expect(await getTmpDataCollection().findOne({ 'data.teamId': teamId })).toEqual(adminCache);

    await getTmpDataCollection().deleteMany({});
    expect(await authModels({ actor: outLinkActor, modelIds, action: 'use' })).toEqual(modelIds);
    expect(await getTmpDataCollection().countDocuments({})).toBe(0);
  });
  it('never grants config or grant actions to outLink identities', async () => {
    const { modelId } = await createModel({ ...owner, modelData: draft });
    expect(await authModels({ actor: outLinkActor, modelIds: [modelId], action: 'use' })).toEqual(
      []
    );
    expect(
      await authModels({ actor: outLinkActor, modelIds: [modelId], action: 'config' })
    ).toEqual([modelId]);
    expect(await authModels({ actor: outLinkActor, modelIds: [modelId], action: 'grant' })).toEqual(
      [modelId]
    );
  });
  it('recomputes after ACL cache invalidation', async () => {
    const created = await createModel({ ...owner, tmbId: otherTmbId, modelData: draft });
    const modelIds = await getModelIds();
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual(modelIds);
    await grant(created.modelId, tmbId);
    await clearMemberModelsCache({ teamId });
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual([]);
  });
  it('uses collaborator grants from groups and direct organizations, including when personal ACL is zero', async () => {
    const group = await injectRepo(MemberGroupRepoToken).create({
      data: { teamId, name: 'Group' }
    });
    await injectRepo(GroupMemberRepoToken).create({
      data: { tmbId, groupId: group._id, role: 'member' }
    });
    const orgId = createEntityId();
    await injectRepo(OrgMemberRepoToken).createMany({
      items: [{ teamId, tmbId, orgId }]
    });
    const first = await createModel({ ...owner, tmbId: otherTmbId, modelData: draft });
    const second = await createModel({
      ...owner,
      tmbId: otherTmbId,
      modelData: { ...draft, model: 'second' }
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.model,
        resourceId: first.modelId,
        teamId,
        groupId: group._id,
        permission: ReadRoleVal
      },
      {
        resourceType: PerResourceTypeEnum.model,
        resourceId: first.modelId,
        teamId,
        tmbId,
        permission: 0
      },
      {
        resourceType: PerResourceTypeEnum.model,
        resourceId: second.modelId,
        teamId,
        orgId,
        permission: ReadRoleVal
      }
    ]);
    expect(await authModels({ actor, modelIds: await getModelIds(), action: 'use' })).toEqual([]);
  });
  it('includes inactive permissions only when explicitly requested', async () => {
    const created = await createModel({ ...owner, modelData: draft });
    await updateModelStatus({
      modelIds: [created.modelId],
      isActive: false,
      channelType: 'team',
      teamId,
      tmbId
    });
    const models = (await getTeamModelHandle({ teamId })).getAllModels();
    expect(models[0].isActive).toBe(false);
    expect(
      await authModels({ actor, modelIds: models.map((model) => model.modelId), action: 'use' })
    ).toEqual([created.modelId]);
    expect(
      await getAuthorizedModelIds({
        actor,
        handle: await getTeamModelHandle({ teamId }),
        includeInactive: true
      })
    ).toEqual(new Set([created.modelId]));
  });
  it.each(['use', 'config', 'grant'] as const)('denies unknown model IDs (%s)', async (action) => {
    const missingId = createEntityId();
    expect(await authModels({ actor: rootActor, modelIds: [missingId], action })).toEqual([
      missingId
    ]);
  });
  it('rejects foreign team models even for root or a misplaced ACL', async () => {
    const foreignTeamId = createEntityId();
    const foreignTmbId = createEntityId();
    await injectRepo(TeamRepoToken).create({ data: { _id: foreignTeamId, name: 'Foreign Team' } });
    await injectRepo(TeamMemberRepoToken).create({
      data: {
        _id: foreignTmbId,
        teamId: foreignTeamId,
        userId: createEntityId(),
        status: TeamMemberStatusEnum.active
      }
    });
    const created = await createModel({
      ...owner,
      teamId: foreignTeamId,
      tmbId: foreignTmbId,
      modelData: draft
    });
    await grant(created.modelId, tmbId);
    const modelIds = await getModelIds(foreignTeamId);
    expect(await authModels({ actor: rootActor, modelIds, action: 'use' })).toEqual(modelIds);
    expect(await authModels({ actor: rootActor, modelIds, action: 'grant' })).toEqual(modelIds);
  });
  it('separates system configuration from team authorization management', async () => {
    await createModel({ channelType: 'system', modelData: draft });
    const modelIds = await getModelIds();
    expect(await authModels({ actor, modelIds, action: 'grant' })).toEqual(modelIds);
    expect(await authModels({ actor: admin, modelIds, action: 'grant' })).toEqual([]);
    expect(await authModels({ actor: admin, modelIds, action: 'config' })).toEqual(modelIds);
    expect(await authModels({ actor: rootActor, modelIds, action: 'config' })).toEqual([]);
  });
  it('requires installation capability to configure an owned private model, without removing its use or collaborator management', async () => {
    const { modelId } = await createModel({ ...owner, modelData: draft });
    const ordinaryOwner = {
      ...actor,
      teamPermission: { hasManagePer: false, hasModelCreatePer: false }
    };
    expect(await authModels({ actor, modelIds: [modelId], action: 'config' })).toEqual([]);
    expect(
      await authModels({ actor: ordinaryOwner, modelIds: [modelId], action: 'config' })
    ).toEqual([modelId]);
    expect(await authModels({ actor: ordinaryOwner, modelIds: [modelId], action: 'use' })).toEqual(
      []
    );
    expect(
      await authModels({ actor: ordinaryOwner, modelIds: [modelId], action: 'grant' })
    ).toEqual([]);
  });
  it('never grants management of another member private model through collaborator ACL or team administration', async () => {
    const created = await createModel({ ...owner, tmbId: otherTmbId, modelData: draft });
    await grant(created.modelId, tmbId);
    const modelIds = await getModelIds();
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual([]);
    expect(await authModels({ actor: rootActor, modelIds, action: 'grant' })).toEqual(modelIds);
    expect(await authModels({ actor: admin, modelIds, action: 'config' })).toEqual(modelIds);
    expect(
      await authModels({ actor: { ...actor, tmbId: otherTmbId }, modelIds, action: 'grant' })
    ).toEqual([]);
  });
  it('propagates permission storage failures rather than turning them into denial', async () => {
    await createModel({ ...owner, modelData: draft });
    const modelIds = await getModelIds();
    const failure = new Error('permission storage unavailable');
    await withTmpDataRepoOverride({
      method: 'findActiveByDataId',
      override: async () => {
        throw failure;
      },
      run: () => expect(authModels({ actor, modelIds, action: 'use' })).rejects.toBe(failure)
    });
  });

  it('supports transaction rollback when clearing member model caches', async () => {
    await createModel({ ...owner, modelData: draft });
    const modelIds = await getModelIds();
    await authModels({ actor, modelIds, action: 'use' });
    expect(await findMemberCacheDoc()).toMatchObject({
      dataId: getMemberCacheDataId(),
      data: {
        teamId,
        tmbId,
        modelIds
      }
    });

    await expect(
      runInTransaction(async (tx) => {
        await clearMemberModelsCache({ teamId, tx });
        throw new Error('rollback cache delete');
      })
    ).rejects.toThrow('rollback cache delete');
    expect(await findMemberCacheDoc()).toMatchObject({
      dataId: getMemberCacheDataId(),
      data: {
        modelIds
      }
    });

    await runInTransaction((tx) => clearMemberModelsCache({ teamId, tx }));
    expect(await findMemberCacheDoc()).toBeNull();
  });

  it('immediately revokes cached model access on scoped, combined-filter, and case-insensitive ACL deletion', async () => {
    const created = await createModel({ ...owner, tmbId: otherTmbId, modelData: draft });
    const modelIds = await getModelIds();
    await grant(created.modelId, tmbId);

    // 预热成员缓存（精确按目标成员 dataId 断言）
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual([]);
    expect(await findMemberCacheDoc()).toMatchObject({
      dataId: getMemberCacheDataId(),
      data: {
        teamId,
        tmbId,
        modelIds
      }
    });

    // 团队范围删除协作者 ACL 后，无需手动清缓存即可立即失效
    expect(
      await resourcePermissionService.deleteCollaboratorPermissions({
        teamId,
        collaborator: { tmbId },
        resourceType: PerResourceTypeEnum.model
      })
    ).toBe(1);
    expect(await findMemberCacheDoc()).toBeNull();
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual(modelIds);

    // 组合参数：同时传 resourceType: model 与 excludeResourceType: model 时与仓储一致按包含优先触发失效
    await grant(created.modelId, tmbId);
    await clearMemberModelsCache({ teamId });
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual([]);
    expect(await findMemberCacheDoc()).toMatchObject({
      dataId: getMemberCacheDataId(),
      data: { modelIds }
    });
    expect(
      await resourcePermissionService.deleteCollaboratorPermissions({
        teamId,
        collaborator: { tmbId },
        resourceType: PerResourceTypeEnum.model,
        excludeResourceType: PerResourceTypeEnum.model
      })
    ).toBe(1);
    expect(await findMemberCacheDoc()).toBeNull();
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual(modelIds);

    // 大小写实体 ID 一致性：小写预热 + 大写 teamId 撤权，原缓存准确失效
    await grant(created.modelId, tmbId);
    await clearMemberModelsCache({ teamId });
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual([]);
    expect(await findMemberCacheDoc()).toMatchObject({
      dataId: getMemberCacheDataId(),
      data: { modelIds }
    });
    expect(
      await resourcePermissionService.deleteCollaboratorPermissions({
        teamId: teamId.toUpperCase(),
        collaborator: { tmbId: tmbId.toUpperCase() },
        resourceType: PerResourceTypeEnum.model
      })
    ).toBe(1);
    expect(await findMemberCacheDoc()).toBeNull();
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual(modelIds);

    // 大写预热也必须归一为小写 dataId，并能被小写 teamId 清理
    await grant(created.modelId, tmbId);
    await clearMemberModelsCache({ teamId });
    expect(
      await authModels({
        actor: { ...actor, teamId: teamId.toUpperCase(), tmbId: tmbId.toUpperCase() },
        modelIds,
        action: 'use'
      })
    ).toEqual([]);
    expect(await findMemberCacheDoc()).toMatchObject({
      dataId: getMemberCacheDataId(),
      data: { teamId, tmbId, modelIds }
    });
    expect(
      await resourcePermissionService.deleteCollaboratorPermissions({
        teamId,
        collaborator: { tmbId },
        resourceType: PerResourceTypeEnum.model
      })
    ).toBe(1);
    expect(await findMemberCacheDoc()).toBeNull();
    expect(await authModels({ actor, modelIds, action: 'use' })).toEqual(modelIds);
  });

  it('scopes cache invalidation to affected teams only when deleteCollaboratorPermissions omits teamId', async () => {
    const teamBId = createEntityId();
    const tmbBId = createEntityId();
    const otherTmbBId = createEntityId();
    const actorB = { ...actor, teamId: teamBId, tmbId: tmbBId };
    await injectRepo(TeamRepoToken).create({ data: { _id: teamBId, name: 'Team B' } });
    await injectRepo(TeamMemberRepoToken).create({
      data: {
        _id: otherTmbBId,
        teamId: teamBId,
        userId: createEntityId(),
        status: TeamMemberStatusEnum.active
      }
    });

    const modelA = await createModel({ ...owner, tmbId: otherTmbId, modelData: draft });
    const modelB = await createModel({
      channelType: 'team',
      teamId: teamBId,
      tmbId: otherTmbBId,
      modelData: { ...draft, model: 'team-b-model' }
    });
    const appResourceId = createEntityId();
    const groupA = await injectRepo(MemberGroupRepoToken).create({
      data: { teamId, name: 'Team A Group' }
    });
    await injectRepo(GroupMemberRepoToken).create({
      data: { groupId: groupA._id, tmbId, role: 'member' }
    });

    // 为团队 B 授予模型权限并预热缓存
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.model,
      resourceId: modelB.modelId,
      teamId: teamBId,
      tmbId: tmbBId,
      permission: ReadRoleVal
    });
    expect(await authModels({ actor: actorB, modelIds: [modelB.modelId], action: 'use' })).toEqual(
      []
    );
    expect(await findMemberCacheDoc(teamBId, tmbBId)).toMatchObject({
      dataId: getMemberCacheDataId(teamBId, tmbBId),
      data: {
        teamId: teamBId,
        tmbId: tmbBId,
        modelIds: [modelB.modelId]
      }
    });

    // 1. A 组仅有 app ACL，省略 teamId 删除协作者时不得清理 B 团队缓存
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.app,
      resourceId: appResourceId,
      teamId,
      groupId: groupA._id,
      permission: ReadRoleVal
    });
    expect(
      await resourcePermissionService.deleteCollaboratorPermissions({
        collaborator: { groupId: groupA._id }
      })
    ).toBe(1);
    expect(await findMemberCacheDoc(teamBId, tmbBId)).toMatchObject({
      dataId: getMemberCacheDataId(teamBId, tmbBId),
      data: {
        modelIds: [modelB.modelId]
      }
    });

    // 2. A 组拥有团队 A 的 model ACL，省略 teamId 删除时仅失效团队 A，团队 B 缓存不受影响
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.model,
      resourceId: modelA.modelId,
      teamId,
      groupId: groupA._id,
      permission: ReadRoleVal
    });
    await clearMemberModelsCache({ teamId });
    expect(await authModels({ actor, modelIds: [modelA.modelId], action: 'use' })).toEqual([]);
    expect(await findMemberCacheDoc(teamId, tmbId)).toMatchObject({
      dataId: getMemberCacheDataId(teamId, tmbId),
      data: { modelIds: [modelA.modelId] }
    });

    expect(
      await resourcePermissionService.deleteCollaboratorPermissions({
        collaborator: { groupId: groupA._id }
      })
    ).toBe(1);
    expect(await findMemberCacheDoc(teamId, tmbId)).toBeNull();
    expect(await authModels({ actor, modelIds: [modelA.modelId], action: 'use' })).toEqual([
      modelA.modelId
    ]);
    expect(await findMemberCacheDoc(teamBId, tmbBId)).toMatchObject({
      dataId: getMemberCacheDataId(teamBId, tmbBId),
      data: {
        modelIds: [modelB.modelId]
      }
    });
  });

  it('immediately invalidates cached model access on transferTmbPermissions and migrateOrgPermissions', async () => {
    const recipientTmbId = createEntityId();
    const recipientActor = { ...actor, tmbId: recipientTmbId };
    const first = await createModel({ ...owner, tmbId: otherTmbId, modelData: draft });
    const second = await createModel({
      ...owner,
      tmbId: otherTmbId,
      modelData: { ...draft, model: 'org-model' }
    });
    await grant(first.modelId, tmbId);

    // 预热旧成员与接收人缓存
    expect(await authModels({ actor, modelIds: [first.modelId], action: 'use' })).toEqual([]);
    expect(
      await authModels({ actor: recipientActor, modelIds: [first.modelId], action: 'use' })
    ).toEqual([first.modelId]);

    await resourcePermissionService.transferTmbPermissions({
      teamId,
      oldTmbId: tmbId,
      newTmbId: recipientTmbId
    });
    expect(await authModels({ actor, modelIds: [first.modelId], action: 'use' })).toEqual([
      first.modelId
    ]);
    expect(
      await authModels({ actor: recipientActor, modelIds: [first.modelId], action: 'use' })
    ).toEqual([]);

    // 组织同步移除旧 org ACL 时立即失效
    const oldOrgId = createEntityId();
    await injectRepo(OrgMemberRepoToken).createMany({
      items: [{ teamId, tmbId, orgId: oldOrgId }]
    });
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.model,
      resourceId: second.modelId,
      teamId,
      orgId: oldOrgId,
      permission: ReadRoleVal
    });
    await clearMemberModelsCache({ teamId });
    expect(await authModels({ actor, modelIds: [second.modelId], action: 'use' })).toEqual([]);

    await resourcePermissionService.migrateOrgPermissions({
      teamId,
      orgIdMap: new Map([[oldOrgId, undefined]])
    });
    expect(await authModels({ actor, modelIds: [second.modelId], action: 'use' })).toEqual([
      second.modelId
    ]);
  });
});

describe('assertAuthModels', () => {
  it('returns the same snapshot handle and deduplicated models in input order', async () => {
    const first = await createModel({ ...owner, modelData: draft });
    const second = await createModel({ ...owner, modelData: { ...draft, model: 'second' } });
    const handle = await getTeamModelHandle({ teamId });

    const result = await assertAuthModels({
      actor,
      modelIds: [second.modelId, first.modelId, second.modelId],
      action: 'config',
      handle
    });
    expect(result.handle).toBe(handle);
    expect(result.models.map((model) => model.modelId)).toEqual([second.modelId, first.modelId]);
  });
  it('hides model existence on config denial and reports unAuthModel otherwise', async () => {
    const created = await createModel({ ...owner, tmbId: otherTmbId, modelData: draft });
    await expect(
      assertAuthModels({ actor, modelIds: [created.modelId], action: 'config' })
    ).rejects.toMatchObject({ message: ModelErrEnum.unExist });
    await expect(
      assertAuthModels({ actor, modelIds: [created.modelId], action: 'use' })
    ).rejects.toMatchObject({ message: ModelErrEnum.unAuthModel });
    await expect(
      assertAuthModels({ actor, modelIds: [created.modelId], action: 'grant' })
    ).rejects.toMatchObject({ message: ModelErrEnum.unAuthModel });
  });
  it('validates and narrows model type when type is specified', async () => {
    const created = await createModel({ ...owner, modelData: draft });
    const {
      models: [llmModel]
    } = await assertAuthModels({
      actor,
      modelIds: [created.modelId],
      type: ModelTypeEnum.llm
    });
    expect(llmModel.modelId).toBe(created.modelId);
    expect(llmModel.type).toBe(ModelTypeEnum.llm);

    await expect(
      assertAuthModels({
        actor,
        modelIds: [created.modelId],
        type: ModelTypeEnum.embedding
      })
    ).rejects.toMatchObject({
      message: ModelErrEnum.unExist,
      displayMessage: 'Model type mismatch: Custom'
    });
  });

  it('deduplicates resolved models across mixed-case 24-hex duplicates in assertAuthModels while preserving raw denied keys in authModels', async () => {
    const first = await createModel({ ...owner, modelData: draft });
    const second = await createModel({
      ...owner,
      modelData: { ...draft, model: 'second-model' }
    });
    const forbidden = await createModel({
      ...owner,
      tmbId: otherTmbId,
      modelData: { ...draft, model: 'forbidden-model' }
    });

    const { models } = await assertAuthModels({
      actor,
      modelIds: [first.modelId, second.modelId, first.modelId.toUpperCase()],
      action: 'grant'
    });
    expect(models.map((item) => item.modelId)).toEqual([first.modelId, second.modelId]);

    const denied = await authModels({
      actor,
      modelIds: [first.modelId, forbidden.modelId.toUpperCase()],
      action: 'grant'
    });
    expect(denied).toEqual([forbidden.modelId.toUpperCase()]);
  });
});

describe('getAuthorizedModelIds', () => {
  it('keeps only active IDs cached and never caches includeInactive results', async () => {
    const active = await createModel({ ...owner, modelData: draft });
    const owned = await createModel({
      ...owner,
      modelData: { ...draft, model: 'owned-inactive', isActive: false }
    });
    const granted = await createModel({
      ...owner,
      tmbId: otherTmbId,
      modelData: { ...draft, model: 'granted-inactive', isActive: false }
    });
    await createModel({
      ...owner,
      tmbId: otherTmbId,
      modelData: { ...draft, model: 'forbidden-inactive', isActive: false }
    });
    await grant(granted.modelId, tmbId);
    const handle = await getTeamModelHandle({ teamId });
    expect(await getAuthorizedModelIds({ actor, handle })).toEqual(new Set([active.modelId]));
    const cached = await getTmpDataCollection().findOne({ 'data.teamId': teamId });
    expect(cached?.data).toMatchObject({ modelIds: [active.modelId] });
    const expected = new Set([active.modelId, owned.modelId, granted.modelId]);
    expect(await getAuthorizedModelIds({ actor, handle, includeInactive: true })).toEqual(expected);
    expect(await getTmpDataCollection().findOne({ 'data.teamId': teamId })).toEqual(cached);

    await getTmpDataCollection().deleteMany({});
    expect(await getAuthorizedModelIds({ actor, handle, includeInactive: true })).toEqual(expected);
    expect(await getTmpDataCollection().countDocuments({})).toBe(0);

    await updateModelStatus({ modelIds: [owned.modelId], isActive: true, ...owner });
    expect(
      await getAuthorizedModelIds({ actor, handle: await getTeamModelHandle({ teamId }) })
    ).toEqual(new Set([active.modelId, owned.modelId]));
  });
  it('does not reuse admin cache or write inactive model IDs for outlinks', async () => {
    const { modelId } = await createModel({
      channelType: 'system',
      modelData: { ...draft, isActive: false }
    });
    await grant(modelId, otherTmbId);
    const handle = await getTeamModelHandle({ teamId });
    expect(await getAuthorizedModelIds({ actor: admin, handle })).toEqual(new Set());
    const cached = await getTmpDataCollection().findOne({ 'data.teamId': teamId });
    expect(await getAuthorizedModelIds({ actor: admin, handle, includeInactive: true })).toEqual(
      new Set([modelId])
    );
    expect(
      await getAuthorizedModelIds({ actor: outLinkActor, handle, includeInactive: true })
    ).toEqual(new Set());
    expect(await getTmpDataCollection().findOne({ 'data.teamId': teamId })).toEqual(cached);
  });

  it('normalizes teamId and tmbId in member model cache across warmup and clearing', async () => {
    const created = await createModel({ ...owner, tmbId: otherTmbId, modelData: draft });
    const handle = await getTeamModelHandle({ teamId });
    const upperActor = {
      ...actor,
      teamId: teamId.toUpperCase(),
      tmbId: tmbId.toUpperCase()
    };

    expect(await authModels({ actor: upperActor, modelIds: [created.modelId], handle })).toEqual([
      created.modelId
    ]);
    expect(await authModels({ actor, modelIds: [created.modelId], handle })).toEqual([
      created.modelId
    ]);
    expect(
      await getTmpDataCollection().countDocuments({
        dataId: new RegExp(`^my_models--${teamId}--${tmbId}$`, 'i')
      })
    ).toBe(1);
    const cached = await getTmpDataCollection().findOne({
      dataId: `my_models--${teamId}--${tmbId}`
    });
    expect(cached?.data).toMatchObject({ teamId, tmbId });

    await grant(created.modelId, tmbId);
    const clearedLower = await clearMemberModelsCache({ teamId });
    expect(clearedLower.deletedCount).toBe(1);

    expect(await authModels({ actor, modelIds: [created.modelId], handle })).toEqual([]);
    expect(await authModels({ actor: upperActor, modelIds: [created.modelId], handle })).toEqual(
      []
    );

    const clearedUpper = await clearMemberModelsCache({ teamId: teamId.toUpperCase() });
    expect(clearedUpper.deletedCount).toBe(1);
  });

  it('normalizes uppercase 24-hex modelIds when reading member model cache', async () => {
    const created = await createModel({ ...owner, tmbId: otherTmbId, modelData: draft });
    const handle = await getTeamModelHandle({ teamId });
    await grant(created.modelId, tmbId);

    // 模拟历史脏缓存中包含大写 24-hex modelId
    await getTmpDataCollection().insertOne({
      dataId: `my_models--${teamId}--${tmbId}`,
      data: {
        teamId,
        tmbId,
        modelIds: [created.modelId.toUpperCase()],
        catalogVersion: handle.version,
        hasManagePer: false
      },
      expireAt: new Date(Date.now() + 60_000)
    });

    const authorizedIds = await getAuthorizedModelIds({ actor, handle });
    expect(authorizedIds.has(created.modelId)).toBe(true);
    expect(await authModels({ actor, modelIds: [created.modelId.toUpperCase()], handle })).toEqual(
      []
    );
  });

  it('rolls back ACL revoke and cached entries when in-tx cache invalidation exceeds budget, then revokes cleanly after out-of-tx cleanup', async () => {
    const created = await createModel({ ...owner, tmbId: otherTmbId, modelData: draft });
    const handle = await getTeamModelHandle({ teamId });
    await grant(created.modelId, tmbId);

    // 预热目标成员缓存，并灌入超过单事务预算的同队缓存记录
    expect(await authModels({ actor, modelIds: [created.modelId], handle })).toEqual([]);
    const expireAt = new Date(Date.now() + 60_000);
    await getTmpDataCollection().insertMany(
      Array.from({ length: MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS }, (_, i) => ({
        dataId: `my_models--${teamId}--overflow-${i}`,
        data: { teamId, tmbId: `overflow-${i}`, modelIds: [created.modelId] },
        expireAt
      }))
    );

    // 超限后权限撤回与缓存删除共同回滚，旧权限仍命中
    await expect(
      runInTransaction(async (tx) => {
        await resourcePermissionService.deleteCollaboratorPermissions({
          teamId,
          collaborator: { tmbId },
          resourceType: PerResourceTypeEnum.model,
          resourceIds: [created.modelId],
          tx
        });
        await clearMemberModelsCache({ teamId, tx });
      })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DbError &&
        error instanceof MemberModelsCacheDeleteBudgetError &&
        error.code === 'DB_OPERATION_FAILED' &&
        error.teamIds.length === 1 &&
        error.teamIds[0] === normalizeEntityId(teamId)
    );
    expect(await getTmpDataCollection().countDocuments({ dataId: /^my_models--/ })).toBe(
      MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS + 1
    );
    expect(await authModels({ actor, modelIds: [created.modelId], handle })).toEqual([]);

    // 事务外分批清理后再重试撤回，旧权限不再命中
    expect((await clearMemberModelsCache({ teamId })).deletedCount).toBe(
      MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS + 1
    );
    await runInTransaction(async (tx) => {
      await resourcePermissionService.deleteCollaboratorPermissions({
        teamId,
        collaborator: { tmbId },
        resourceType: PerResourceTypeEnum.model,
        resourceIds: [created.modelId],
        tx
      });
      await clearMemberModelsCache({ teamId, tx });
    });
    expect(await authModels({ actor, modelIds: [created.modelId], handle })).toEqual([
      created.modelId
    ]);
  });

  it('never replays DbTransactionOutcomeUnknownError or non-budget DbError in runWithMemberModelsCacheBudgetRecovery', async () => {
    const unknownError = new DbTransactionOutcomeUnknownError(new Error('commit socket lost'));
    const unknownFn = vi.fn().mockRejectedValue(unknownError);
    await expect(runWithMemberModelsCacheBudgetRecovery(unknownFn)).rejects.toBe(unknownError);
    expect(unknownFn).toHaveBeenCalledTimes(1);

    const genericDbError = new DbError({
      code: 'DB_OPERATION_FAILED',
      message: 'other operation failure'
    });
    const genericFn = vi.fn().mockRejectedValue(genericDbError);
    await expect(runWithMemberModelsCacheBudgetRecovery(genericFn)).rejects.toBe(genericDbError);
    expect(genericFn).toHaveBeenCalledTimes(1);
  });
});
