import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { ModelStatusProbeRecordRepoToken } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  aiproxyChannelCleanupMQService,
  type AiproxyChannelCleanupJobData
} from '@fastgpt/dal/redis/bullmq';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelStatusProbeStatusEnum } from '@fastgpt/global/core/ai/model/status';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import * as aiConfig from '@fastgpt/service/core/ai/config';
import {
  cleanupTeamModelsForDeletedTeam,
  deleteAiproxyGroupChannels,
  deleteMemberTeamModelsInTx,
  executeAiproxyChannelCleanupJob,
  recoverAiproxyChannelCleanups
} from '@fastgpt/service/core/ai/model/cleanup';
import { aiProxyClient } from '@fastgpt/service/thirdProvider/aiproxy/client';
import { getMemberGroupId } from '@fastgpt/service/thirdProvider/aiproxy/group';
import type { AiproxyGroupChannel } from '@fastgpt/service/thirdProvider/aiproxy/type';
import { getFakeUsers } from '@test/datas/users';
import { afterEach, describe, expect, it, vi } from 'vitest';

const createFakeChannel = (id: number, groupId: string): AiproxyGroupChannel => ({
  id,
  group_id: groupId,
  type: 1,
  name: `ch-${id}`,
  status: 1,
  key: 'sk-test',
  models: ['gpt-4o-mini'],
  priority: 1
});

describe('team model & AI Proxy channel cleanup outbox', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('persists outbox before deleting team members, survives 503 failure after members are gone, and converges on recovery retry without touching other groups', async () => {
    const teamA = await getFakeUsers(2);
    const [memberA, memberB] = teamA.members;
    const otherTeamId = createEntityId();
    const otherMemberTmbId = createEntityId();
    const teamId = teamA.owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;

    const aiModelRepo = injectRepo(AIModelRepoToken);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const permRepo = injectRepo(ResourcePermissionRepoToken);
    const probeRepo = injectRepo(ModelStatusProbeRecordRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);

    const [modelA, modelB, otherModel] = await Promise.all([
      aiModelRepo.create({
        data: {
          model: `team-a-model-${Date.now()}`,
          type: ModelTypeEnum.llm,
          provider: 'OpenAI',
          name: 'Team A Model',
          scope: ModelScopeEnum.team,
          teamId,
          tmbId: memberA.tmbId
        }
      }),
      aiModelRepo.create({
        data: {
          model: `team-b-model-${Date.now()}`,
          type: ModelTypeEnum.llm,
          provider: 'OpenAI',
          name: 'Team B Model',
          scope: ModelScopeEnum.team,
          teamId,
          tmbId: memberB.tmbId
        }
      }),
      aiModelRepo.create({
        data: {
          model: `other-model-${Date.now()}`,
          type: ModelTypeEnum.llm,
          provider: 'OpenAI',
          name: 'Other Team Model',
          scope: ModelScopeEnum.team,
          teamId: otherTeamId,
          tmbId: otherMemberTmbId
        }
      })
    ]);

    await permRepo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: modelA._id,
      collaborator: { tmbId: memberB.tmbId },
      permission: ReadPermissionVal
    });
    const now = new Date();
    await probeRepo.create({
      data: {
        modelId: modelA._id,
        name: modelA.name,
        model: modelA.model,
        provider: modelA.provider,
        type: ModelTypeEnum.llm,
        status: ModelStatusProbeStatusEnum.green,
        latencyMs: 120,
        attempts: 1,
        startedAt: now,
        requestStartedAt: now,
        requestEndedAt: now
      }
    });

    const groupA = getMemberGroupId(memberA.tmbId);
    const groupB = getMemberGroupId(memberB.tmbId);
    const otherGroup = getMemberGroupId(otherMemberTmbId);

    // groupA 准备 120 条渠道（验证 100 + 20 分批删除），并注入首次 batchDelete 503 故障
    const channelsByGroup = new Map<string, AiproxyGroupChannel[]>([
      [groupA, Array.from({ length: 120 }, (_, i) => createFakeChannel(i + 1, groupA))],
      [groupB, [createFakeChannel(201, groupB), createFakeChannel(202, groupB)]],
      [otherGroup, [createFakeChannel(301, otherGroup), createFakeChannel(302, otherGroup)]]
    ]);
    let groupAFailedOnce = false;
    const batchDeleteSizesByGroup = new Map<string, number[]>();

    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    vi.spyOn(aiProxyClient, 'group').mockImplementation((groupId: string) => {
      const base = originalGroup(groupId);
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () => [...(channelsByGroup.get(groupId) ?? [])]),
          batchDelete: vi.fn(async (ids: number[]) => {
            if (groupId === groupA && !groupAFailedOnce) {
              groupAFailedOnce = true;
              throw Object.assign(new Error('AI Proxy temporarily unavailable (503)'), {
                status: 503
              });
            }
            const sizes = batchDeleteSizesByGroup.get(groupId) ?? [];
            sizes.push(ids.length);
            batchDeleteSizesByGroup.set(groupId, sizes);
            const idSet = new Set(ids);
            channelsByGroup.set(
              groupId,
              (channelsByGroup.get(groupId) ?? []).filter((ch) => !idSet.has(ch.id))
            );
          })
        }
      };
    });

    const enqueuedJobs: AiproxyChannelCleanupJobData[] = [];
    const originalAddJob = aiproxyChannelCleanupMQService.addJob.bind(
      aiproxyChannelCleanupMQService
    );
    vi.spyOn(aiproxyChannelCleanupMQService, 'addJob').mockImplementation(async (data) => {
      enqueuedJobs.push(data);
      return originalAddJob(data);
    });

    const memberIds = await teamMemberRepo.listIdsByTeam({ teamId });
    const cleanupResult = await cleanupTeamModelsForDeletedTeam({
      teamId,
      memberTmbIds: memberIds
    });
    expect(cleanupResult.deletedModelIds.sort()).toEqual([modelA._id, modelB._id].sort());
    expect(cleanupResult.groupIds).toEqual(expect.arrayContaining([groupA, groupB]));

    // 模拟删队主流程删除全部 team_members（成员表已彻底清空）
    await teamMemberRepo.deleteByTeam({ teamId });
    expect(await teamMemberRepo.listIdsByTeam({ teamId })).toEqual([]);

    // 验证团队模型、ACL 和探测记录已删，其他团队模型完好
    expect(await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).toEqual([]);
    expect(
      await permRepo.findByResource({
        teamId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: modelA._id
      })
    ).toEqual([]);
    expect(
      await probeRepo.findLatestStatusByModelId({
        modelId: modelA._id,
        minRequestEndedAt: new Date(now.getTime() - 60_000)
      })
    ).toBeNull();
    expect(
      await aiModelRepo.listSortOrdersInScope({
        scope: { scope: ModelScopeEnum.team, teamId: otherTeamId }
      })
    ).toHaveLength(1);
    expect(otherModel._id).toBeDefined();

    // outbox 已包含全部成员分组，且首次入队已触发
    const pendingAfterDelete = await catalogRepo.listPendingChannelCleanups!(teamScope);
    expect(pendingAfterDelete).toEqual(expect.arrayContaining([groupA, groupB]));

    // 1) Worker 执行除 groupA 外的全部成员分组（含 groupB）成功结案；执行 groupA 首次命中 503 抛错且绝不结案
    for (const gid of cleanupResult.groupIds) {
      if (gid === groupA) continue;
      const expectedDeleted = gid === groupB ? 2 : 0;
      await expect(
        executeAiproxyChannelCleanupJob({ scope: { scope: 'team', teamId }, groupId: gid })
      ).resolves.toBe(expectedDeleted);
    }
    await expect(
      executeAiproxyChannelCleanupJob({ scope: { scope: 'team', teamId }, groupId: groupA })
    ).rejects.toThrow('AI Proxy temporarily unavailable (503)');

    // 失败后 outbox 仅保留未清空的 groupA，已清空的其他分组均已结案
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toEqual([groupA]);
    expect(channelsByGroup.get(groupB)).toEqual([]);
    expect(channelsByGroup.get(groupA)).toHaveLength(120);

    // 2) 模拟进程重启后恢复扫表：即使 team_members 已空，仍可从 outbox 补建 groupA 任务
    enqueuedJobs.length = 0;
    const assertValid = vi.fn();
    await recoverAiproxyChannelCleanups(assertValid);
    expect(assertValid).toHaveBeenCalled();
    expect(enqueuedJobs).toEqual([{ scope: { scope: 'team', teamId }, groupId: groupA }]);

    // 3) 远端恢复后重试执行 groupA：按 100 + 20 分批清空、二次复查确认为空并结案 outbox
    await expect(executeAiproxyChannelCleanupJob(enqueuedJobs[0]!)).resolves.toBe(120);
    expect(batchDeleteSizesByGroup.get(groupA)).toEqual([100, 20]);
    expect(channelsByGroup.get(groupA)).toEqual([]);
    expect(channelsByGroup.get(otherGroup)).toHaveLength(2);
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toEqual([]);

    const scopesRemaining = await Array.fromAsync(
      catalogRepo.iterateScopesWithPendingChannelCleanups!()
    );
    expect(
      scopesRemaining.some((s) => s.scope === ModelScopeEnum.team && s.teamId === teamId)
    ).toBe(false);
  });

  it('rolls back model deletion and outbox without enqueueing or touching AI Proxy when leave transaction aborts', async () => {
    const {
      owner,
      members: [leaving]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);

    const privateModel = await aiModelRepo.create({
      data: {
        model: `rollback-model-${Date.now()}`,
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        name: 'Rollback Private Model',
        scope: ModelScopeEnum.team,
        teamId,
        tmbId: leaving.tmbId
      }
    });

    const addJobSpy = vi.spyOn(aiproxyChannelCleanupMQService, 'addJob');
    const groupSpy = vi.spyOn(aiProxyClient, 'group');

    await expect(
      runInTransaction(
        async (tx) => {
          await deleteMemberTeamModelsInTx({
            teamId,
            tmbId: leaving.tmbId,
            tx
          });
          throw new Error('simulated leave tx rollback');
        },
        {
          repos: [
            AIModelRepoToken,
            AIModelCatalogRepoToken,
            ResourcePermissionRepoToken,
            ModelStatusProbeRecordRepoToken
          ]
        }
      )
    ).rejects.toThrow('simulated leave tx rollback');

    expect(
      await aiModelRepo.findByIdInScope({
        modelId: privateModel._id,
        scope: { scope: ModelScopeEnum.team, teamId, tmbId: leaving.tmbId }
      })
    ).not.toBeNull();
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toEqual([]);
    expect(addJobSpy).not.toHaveBeenCalled();
    expect(groupSpy).not.toHaveBeenCalled();
  });

  it('persists outbox for a leaving member with 0 models and recovers when afterCommit enqueue fails', async () => {
    const {
      owner,
      members: [leaving]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const groupId = getMemberGroupId(leaving.tmbId);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);

    const remainingChannels = [createFakeChannel(401, groupId), createFakeChannel(402, groupId)];
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () => (gid === groupId ? [...remainingChannels] : [])),
          batchDelete: vi.fn(async (ids: number[]) => {
            if (gid !== groupId) return;
            const idSet = new Set(ids);
            for (let i = remainingChannels.length - 1; i >= 0; i -= 1) {
              if (idSet.has(remainingChannels[i]!.id)) {
                remainingChannels.splice(i, 1);
              }
            }
          })
        }
      };
    });

    // afterCommit 首次投递失败（模拟 Redis 抖动），事务仍应提交且 outbox 留档
    const originalAddJob = aiproxyChannelCleanupMQService.addJob.bind(
      aiproxyChannelCleanupMQService
    );
    const addJobSpy = vi
      .spyOn(aiproxyChannelCleanupMQService, 'addJob')
      .mockRejectedValueOnce(new Error('redis temporarily down'));

    const txResult = await runInTransaction(
      async (tx) =>
        deleteMemberTeamModelsInTx({
          teamId,
          tmbId: leaving.tmbId,
          tx
        }),
      {
        repos: [
          AIModelRepoToken,
          AIModelCatalogRepoToken,
          ResourcePermissionRepoToken,
          ModelStatusProbeRecordRepoToken
        ]
      }
    );

    expect(txResult).toEqual({ deletedModelIds: [], groupId });
    expect(addJobSpy).toHaveBeenCalledTimes(1);
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toEqual([groupId]);

    // Redis 恢复后由定时恢复任务补建，Worker 执行后彻底清空并结案
    const recoveredJobs: AiproxyChannelCleanupJobData[] = [];
    addJobSpy.mockImplementation(async (data) => {
      recoveredJobs.push(data);
      return originalAddJob(data);
    });

    await recoverAiproxyChannelCleanups(vi.fn());
    expect(recoveredJobs).toEqual([{ scope: { scope: 'team', teamId }, groupId }]);

    await expect(executeAiproxyChannelCleanupJob(recoveredJobs[0]!)).resolves.toBe(2);
    expect(remainingChannels).toEqual([]);
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toEqual([]);
  });

  it('returns 0 when AI Proxy is unconfigured, throws without acknowledging if cleanup never converges, chunks >200 groups, and stops recovery when lease expires', async () => {
    const teamId = createEntityId();
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const stuckGroupId = getMemberGroupId(createEntityId());

    // 1. 超过 200 个成员分组应按 200 分批持久化，且部分入队失败不阻断整体流程
    const manyTmbIds = Array.from({ length: 205 }, () => createEntityId());
    const catalogInstance = resolveRepoInstance(AIModelCatalogRepoToken);
    const appendSpy = vi.spyOn(catalogInstance, 'appendPendingChannelCleanups');
    const originalAddJob = aiproxyChannelCleanupMQService.addJob.bind(
      aiproxyChannelCleanupMQService
    );
    const addJobSpy = vi
      .spyOn(aiproxyChannelCleanupMQService, 'addJob')
      .mockRejectedValueOnce(new Error('enqueue failed once'))
      .mockImplementation((data) => originalAddJob(data));

    const bulkResult = await cleanupTeamModelsForDeletedTeam({
      teamId,
      memberTmbIds: manyTmbIds
    });
    expect(bulkResult.groupIds).toHaveLength(205);
    expect(appendSpy).toHaveBeenCalledTimes(2);
    expect(appendSpy.mock.calls[0]?.[0].groupIds).toHaveLength(200);
    expect(appendSpy.mock.calls[1]?.[0].groupIds).toHaveLength(5);
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toHaveLength(205);
    expect(addJobSpy).toHaveBeenCalledTimes(205);

    // 2. recoverAiproxyChannelCleanups 遇到租约失效（assertValid 抛错）立即中止
    addJobSpy.mockClear();
    let ticks = 0;
    await expect(
      recoverAiproxyChannelCleanups(() => {
        ticks += 1;
        if (ticks >= 3) {
          throw new Error('recovery lease expired');
        }
      })
    ).rejects.toThrow('recovery lease expired');
    expect(addJobSpy).toHaveBeenCalledTimes(1);

    // 3. 持续不收敛（20 轮仍有残留）必须抛错且不误结案
    await catalogRepo.appendPendingChannelCleanups!({
      scope: teamScope,
      groupIds: [stuckGroupId]
    });
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () => [createFakeChannel(999, gid)]),
          batchDelete: vi.fn(async () => undefined)
        }
      };
    });

    await expect(
      executeAiproxyChannelCleanupJob({
        scope: { scope: 'team', teamId },
        groupId: stuckGroupId
      })
    ).rejects.toThrow(
      `AI Proxy channel cleanup for group ${stuckGroupId} did not converge after 20 rounds`
    );
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toContain(stuckGroupId);

    // 4. 未配置 AIPROXY_API_ENDPOINT 时返回 0，不访问上游
    vi.spyOn(aiConfig, 'getAiProxyBaseUrl').mockReturnValueOnce(undefined);
    await expect(deleteAiproxyGroupChannels(stuckGroupId)).resolves.toBe(0);
  });
});
