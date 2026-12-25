import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { ModelStatusProbeRecordRepoToken } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  aiproxyChannelCleanupMQService,
  type AiproxyChannelCleanupJobData
} from '@fastgpt/dal/redis/bullmq/services/aiproxyChannelCleanup';
import { modelIssueScanMQService } from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelStatusProbeStatusEnum } from '@fastgpt/global/core/ai/model/status';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import * as aiConfig from '@fastgpt/service/core/ai/config';
import { createChannel } from '@fastgpt/service/core/ai/model/channel/service';
import {
  cleanupTeamModelsForDeletedTeam,
  deleteAiproxyGroupChannels,
  deleteMemberTeamModelsInTx,
  executeAiproxyChannelCleanupJob,
  recoverAiproxyChannelCleanups
} from '@fastgpt/service/core/ai/model/cleanup';
import { createModel, createModelsFromTemplates } from '@fastgpt/service/core/ai/model/service';
import * as templateModule from '@fastgpt/service/core/ai/model/template';
import { aiProxyClient } from '@fastgpt/service/thirdProvider/aiproxy/client';
import { getMemberGroupId } from '@fastgpt/service/thirdProvider/aiproxy/group';
import type { AiproxyGroupChannel } from '@fastgpt/service/thirdProvider/aiproxy/type';
import { getFakeUsers } from '@test/datas/users';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createFakeChannel = (
  id: number,
  groupId: string,
  createdAt?: number
): AiproxyGroupChannel => ({
  id,
  group_id: groupId,
  type: 1,
  name: `ch-${id}`,
  status: 1,
  key: 'sk-test',
  models: ['gpt-4o-mini'],
  priority: 1,
  ...(createdAt !== undefined ? { created_at: createdAt } : {})
});

describe('team model & AI Proxy channel cleanup outbox', () => {
  beforeEach(() => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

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

    // outbox 已包含全部成员分组
    const pendingAfterDelete = await catalogRepo.listPendingChannelCleanups!(teamScope);
    expect(pendingAfterDelete).toEqual(expect.arrayContaining([groupA, groupB]));

    // 1) Worker 执行除 groupA 外的全部成员分组（含 groupB）成功结案；执行 groupA 首次命中 503 抛错且绝不结案
    for (const gid of cleanupResult.groupIds) {
      if (gid === groupA) continue;
      const expectedDeleted = gid === groupB ? 2 : 0;
      await expect(
        executeAiproxyChannelCleanupJob({ scope: teamScope, groupId: gid })
      ).resolves.toBe(expectedDeleted);
    }
    await expect(
      executeAiproxyChannelCleanupJob({ scope: teamScope, groupId: groupA })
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
    expect(enqueuedJobs).toEqual([{ scope: teamScope, groupId: groupA }]);

    // 3) 远端恢复后重试执行 groupA：按 100 + 20 分批清空、二次复查确认为空并结案 outbox
    await expect(executeAiproxyChannelCleanupJob(enqueuedJobs[0]!)).resolves.toBe(120);
    expect(batchDeleteSizesByGroup.get(groupA)).toEqual([100, 20]);
    expect(channelsByGroup.get(groupA)).toEqual([]);
    expect(channelsByGroup.get(otherGroup)).toHaveLength(2);
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toEqual([]);

    // 4) 已结案任务再次重复投递应为幂等空操作，不触发任何上游调用
    await expect(executeAiproxyChannelCleanupJob(enqueuedJobs[0]!)).resolves.toBe(0);

    const scopesRemaining = await Array.fromAsync(
      catalogRepo.iterateScopesWithPendingChannelCleanups!()
    );
    expect(
      scopesRemaining.some((s) => s.scope === ModelScopeEnum.team && s.teamId === teamId)
    ).toBe(false);
  });

  it('rolls back model deletion, issue scan, and outbox without enqueueing or touching AI Proxy when leave transaction aborts', async () => {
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
        tmbId: leaving.tmbId,
        isActive: true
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
    expect(await catalogRepo.listPendingIssueScans(teamScope)).toEqual([]);
    expect(addJobSpy).not.toHaveBeenCalled();
    expect(groupSpy).not.toHaveBeenCalled();
  });

  it('persists outbox for a leaving member with 0 models, does not block subsequent afterCommit callbacks (T11), and recovers when enqueue fails', async () => {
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

    // T11：挂起中的 BullMQ 入队绝不阻塞后续 afterCommit（如 removeUserFromTeam 的 delUserAllSession）
    const originalAddJob = aiproxyChannelCleanupMQService.addJob.bind(
      aiproxyChannelCleanupMQService
    );
    const enqueueDeferred = Promise.withResolvers<Awaited<ReturnType<typeof originalAddJob>>>();
    const addJobSpy = vi
      .spyOn(aiproxyChannelCleanupMQService, 'addJob')
      .mockImplementationOnce(() => enqueueDeferred.promise);
    const nextAfterCommitSpy = vi.fn();

    const txResult = await runInTransaction(
      async (tx) => {
        await injectRepo(TeamMemberRepoToken).updateStatusByTeamAndId({
          teamId,
          id: leaving.tmbId,
          status: TeamMemberStatusEnum.leave,
          updateTime: new Date(),
          tx
        });
        const result = await deleteMemberTeamModelsInTx({
          teamId,
          tmbId: leaving.tmbId,
          tx
        });
        tx.afterCommit(nextAfterCommitSpy);
        return result;
      },
      {
        repos: [
          TeamMemberRepoToken,
          AIModelRepoToken,
          AIModelCatalogRepoToken,
          ResourcePermissionRepoToken,
          ModelStatusProbeRecordRepoToken
        ]
      }
    );

    // 即使 addJob 尚未 resolve，事务与后续 afterCommit 回调均已立即完成
    expect(txResult).toEqual({ deletedModelIds: [], groupId });
    expect(nextAfterCommitSpy).toHaveBeenCalledTimes(1);
    expect(addJobSpy).toHaveBeenCalledTimes(1);
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toEqual([groupId]);

    // 让首次入队以失败结束（模拟 Redis 抖动），再由定时恢复任务补建并结案
    enqueueDeferred.reject(new Error('redis temporarily down'));
    await new Promise((resolve) => setImmediate(resolve));

    const recoveredJobs: AiproxyChannelCleanupJobData[] = [];
    addJobSpy.mockImplementation(async (data) => {
      recoveredJobs.push(data);
      return originalAddJob(data);
    });

    await recoverAiproxyChannelCleanups(vi.fn());
    expect(recoveredJobs).toEqual([{ scope: teamScope, groupId }]);

    await expect(executeAiproxyChannelCleanupJob(recoveredJobs[0]!)).resolves.toBe(2);
    expect(remainingChannels).toEqual([]);
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toEqual([]);
  });

  it('registers pendingIssueScans and triggers scan delivery when leaving member deletes active private models (T9)', async () => {
    const {
      owner,
      members: [leaving]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);

    const activePrivateModel = await aiModelRepo.create({
      data: {
        model: `leave-issue-scan-${Date.now()}`,
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        name: 'Active Private Model',
        scope: ModelScopeEnum.team,
        teamId,
        tmbId: leaving.tmbId,
        isActive: true
      }
    });
    const inactivePrivateModel = await aiModelRepo.create({
      data: {
        model: `leave-inactive-${Date.now()}`,
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        name: 'Inactive Private Model',
        scope: ModelScopeEnum.team,
        teamId,
        tmbId: leaving.tmbId,
        isActive: false
      }
    });

    const deliverSpy = vi
      .spyOn(modelIssueScanMQService, 'deliverPending')
      .mockResolvedValue(undefined);

    await runInTransaction(
      async (tx) => {
        await deleteMemberTeamModelsInTx({
          teamId,
          tmbId: leaving.tmbId,
          tx
        });
      },
      {
        repos: [
          AIModelRepoToken,
          AIModelCatalogRepoToken,
          ResourcePermissionRepoToken,
          ModelStatusProbeRecordRepoToken
        ]
      }
    );

    const revision = await catalogRepo.readRevision({ scope: teamScope });
    const pendingScans = await catalogRepo.listPendingIssueScans(teamScope);
    expect(pendingScans).toHaveLength(1);
    expect(pendingScans[0]?.revision).toBe(revision);
    expect(pendingScans[0]?.changes).toEqual(
      expect.arrayContaining([
        {
          modelId: activePrivateModel._id,
          modelScope: ModelScopeEnum.team,
          revision,
          initialStatus: 'active',
          nextStatus: 'invalid'
        },
        {
          modelId: inactivePrivateModel._id,
          modelScope: ModelScopeEnum.team,
          revision,
          initialStatus: 'disabled',
          nextStatus: 'invalid'
        }
      ])
    );
    expect(deliverSpy).toHaveBeenCalledWith(teamScope, expect.anything());
  });

  it('drains stale pending cleanup before creating new channel for rejoined member reusing tmbId so delayed old job never deletes new channel (T5)', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const groupId = getMemberGroupId(member.tmbId);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);

    // 1. 成员历史离职留下了渠道 901（创建时间早于重入时间）和尚未执行的 outbox 待办，随后成员重新加入复用同一 tmbId（当前为 active）
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const rejoinTime = new Date(Date.now() + 10_000);
    await teamMemberRepo.updateStatusByTeamAndId({
      teamId,
      id: member.tmbId,
      status: TeamMemberStatusEnum.active,
      updateTime: rejoinTime
    });
    await catalogRepo.appendPendingChannelCleanups!({
      scope: teamScope,
      groupIds: [groupId]
    });

    const beforeRejoinSec = Math.floor((rejoinTime.getTime() - 60_000) / 1000);
    const afterRejoinMs = rejoinTime.getTime() + 5_000;
    const channels: AiproxyGroupChannel[] = [createFakeChannel(901, groupId, beforeRejoinSec)];
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    const listAllMock = vi.fn(async () => [...channels]);
    const listMock = vi.fn(async () => ({
      channels: channels.slice(0, 1),
      total: channels.length
    }));
    const batchDeleteMock = vi.fn(async (ids: number[]) => {
      const idSet = new Set(ids);
      for (let i = channels.length - 1; i >= 0; i -= 1) {
        if (idSet.has(channels[i]!.id)) channels.splice(i, 1);
      }
    });
    const createMock = vi.fn(async (data: { name: string }) => {
      const created = createFakeChannel(902, groupId, afterRejoinMs);
      created.name = data.name;
      channels.push(created);
      return { id: 902 };
    });
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          list: listMock,
          listAll: listAllMock,
          batchDelete: batchDeleteMock,
          create: createMock
        }
      };
    });

    // 2. 重新加入的成员创建新渠道 902：锁内必须先排空旧渠道 901 并结案 outbox，再创建 902
    const created = await createChannel({
      channelType: 'team',
      teamId,
      tmbId: member.tmbId,
      channelData: {
        name: 'rejoined-channel',
        type: 1,
        key: 'sk-rejoined',
        models: ['gpt-4o-mini']
      }
    });
    expect(created).toEqual({ id: 902 });
    expect(channels.map((ch) => ch.id)).toEqual([902]);
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toEqual([]);

    // 3. 延迟到达的旧离职清理任务执行时，查见 outbox 已空直接幂等退出，绝不误删新渠道 902
    batchDeleteMock.mockClear();
    await expect(executeAiproxyChannelCleanupJob({ scope: teamScope, groupId })).resolves.toBe(0);
    expect(batchDeleteMock).not.toHaveBeenCalled();
    expect(channels.map((ch) => ch.id)).toEqual([902]);
  });

  it('re-checks active member and team state after draining pending cleanup so interleaved leave rejects channel creation without leaving 902 (T6)', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const groupId = getMemberGroupId(member.tmbId);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const catalogInstance = resolveRepoInstance(AIModelCatalogRepoToken);

    const channels: AiproxyGroupChannel[] = [
      createFakeChannel(901, groupId, Math.floor((Date.now() - 60_000) / 1000))
    ];
    const createMock = vi.fn(async () => ({ id: 902 }));
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          list: vi.fn(async () => ({ channels: [], total: 0 })),
          listAll: vi.fn(async () => [...channels]),
          batchDelete: vi.fn(async (ids: number[]) => {
            const idSet = new Set(ids);
            for (let i = channels.length - 1; i >= 0; i -= 1) {
              if (idSet.has(channels[i]!.id)) channels.splice(i, 1);
            }
          }),
          create: createMock
        }
      };
    });

    // 模拟在步骤 1（读取成员 active）之后、步骤 2（排空查询 hasPendingChannelCleanup）期间，
    // 另一请求提交了真实的离职事务（置 leave + 写 outbox）。
    const originalHasPending = catalogInstance.hasPendingChannelCleanup!.bind(catalogInstance);
    let interleaved = false;
    vi.spyOn(catalogInstance, 'hasPendingChannelCleanup').mockImplementation(async (params) => {
      if (!interleaved) {
        interleaved = true;
        await runInTransaction(
          async (tx) => {
            await teamMemberRepo.updateStatusByTeamAndId({
              teamId,
              id: member.tmbId,
              status: TeamMemberStatusEnum.leave,
              updateTime: new Date(),
              tx
            });
            await deleteMemberTeamModelsInTx({ teamId, tmbId: member.tmbId, tx });
          },
          {
            repos: [
              TeamMemberRepoToken,
              AIModelRepoToken,
              AIModelCatalogRepoToken,
              ResourcePermissionRepoToken,
              ModelStatusProbeRecordRepoToken
            ]
          }
        );
      }
      return originalHasPending(params);
    });

    await expect(
      createChannel({
        channelType: 'team',
        teamId,
        tmbId: member.tmbId,
        channelData: {
          name: 'interleaved-channel',
          type: 1,
          key: 'sk-interleaved',
          models: ['gpt-4o-mini']
        }
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);

    // 排空后主库复核阻断建渠：旧渠道 901 已被清空、绝不调用 client.create 留下孤儿 902
    expect(createMock).not.toHaveBeenCalled();
    expect(channels).toEqual([]);
  });

  it('preserves post-rejoin channels created by old rolling-upgrade instances while deleting pre-rejoin channels (T9)', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const groupId = getMemberGroupId(member.tmbId);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);

    const rejoinTime = new Date(Date.now() + 10_000);
    await teamMemberRepo.updateStatusByTeamAndId({
      teamId,
      id: member.tmbId,
      status: TeamMemberStatusEnum.active,
      updateTime: rejoinTime
    });
    await catalogRepo.appendPendingChannelCleanups!({
      scope: teamScope,
      groupIds: [groupId]
    });

    // 901 使用 10 位秒级时间戳（早于重入时间），902 使用 13 位毫秒级时间戳（晚于重入时间，模拟滚动升级旧版本实例新建）
    const channels: AiproxyGroupChannel[] = [
      createFakeChannel(901, groupId, Math.floor((rejoinTime.getTime() - 120_000) / 1000)),
      createFakeChannel(902, groupId, rejoinTime.getTime() + 1_000)
    ];
    const deletedIdsLog: number[][] = [];
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () => [...channels]),
          batchDelete: vi.fn(async (ids: number[]) => {
            deletedIdsLog.push(ids);
            const idSet = new Set(ids);
            for (let i = channels.length - 1; i >= 0; i -= 1) {
              if (idSet.has(channels[i]!.id)) channels.splice(i, 1);
            }
          })
        }
      };
    });

    await expect(executeAiproxyChannelCleanupJob({ scope: teamScope, groupId })).resolves.toBe(1);
    expect(deletedIdsLog).toEqual([[901]]);
    expect(channels.map((ch) => ch.id)).toEqual([902]);
    expect(await catalogRepo.hasPendingChannelCleanup!({ scope: teamScope, groupId })).toBe(false);
  });

  it('rejects private model, template, and channel creation when team is marked deleting while member is still active, and serializes 0-model cleanup through catalog tx (T7)', async () => {
    const {
      owner,
      members: [activeMember]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const teamRepo = injectRepo(TeamRepoToken);
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);

    // 标记团队 deleteTime（注销进行中），此时成员仍为 active
    await teamRepo.markDeletedById({ id: teamId, deleteTime: new Date() });

    const createChannelSpy = vi.fn();
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          create: createChannelSpy
        }
      };
    });

    await expect(
      createChannel({
        channelType: 'team',
        teamId,
        tmbId: activeMember.tmbId,
        channelData: { name: 'deleting-team-ch', type: 1, key: 'sk-del', models: [] }
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    expect(createChannelSpy).not.toHaveBeenCalled();

    const draftModel = {
      scope: ModelScopeEnum.team,
      type: ModelTypeEnum.llm as const,
      provider: 'OpenAI',
      model: 'deleting-team-model',
      name: 'Deleting Team Model',
      isActive: true,
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
    };
    const revisionBefore = await catalogRepo.readRevision({ scope: teamScope });
    await expect(
      createModel({
        channelType: 'team',
        teamId,
        tmbId: activeMember.tmbId,
        modelData: draftModel
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);

    vi.spyOn(templateModule, 'refreshModelTemplates').mockResolvedValue([draftModel]);
    await expect(
      createModelsFromTemplates({
        channelType: 'team',
        teamId,
        tmbId: activeMember.tmbId,
        templates: [{ type: draftModel.type, model: draftModel.model }]
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    expect(await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).toEqual([]);
    expect(await catalogRepo.readRevision({ scope: teamScope })).toBe(revisionBefore);

    // 即使初始 0 模型，cleanupTeamModelsForDeletedTeam 仍须走 runModelTransaction 串行化确认空轮（递增修订号）
    const emptyTeamId = createEntityId();
    const emptyScope = { scope: ModelScopeEnum.team, teamId: emptyTeamId } as const;
    const emptyCleanup = await cleanupTeamModelsForDeletedTeam({ teamId: emptyTeamId });
    expect(emptyCleanup).toEqual({ deletedModelIds: [], groupIds: [] });
    expect(await catalogRepo.readRevision({ scope: emptyScope })).toBe(1);
  });

  it('paginates 401 models in 200+200+1+0 bounded batches without re-scanning and streams 205 members by cursor (T8)', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);

    await aiModelRepo.createMany({
      items: Array.from({ length: 401 }, (_, index) => ({
        model: `bulk-model-${index}`,
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        name: `Bulk Model ${index}`,
        scope: ModelScopeEnum.team,
        teamId,
        tmbId
      }))
    });
    await teamMemberRepo.createMany({
      items: Array.from({ length: 205 }, () => ({
        teamId,
        userId: createEntityId(),
        status: TeamMemberStatusEnum.active
      }))
    });

    const aiModelInstance = resolveRepoInstance(AIModelRepoToken);
    const listBatchSpy = vi.spyOn(aiModelInstance, 'listIdsBatchInScope');
    const teamMemberInstance = resolveRepoInstance(TeamMemberRepoToken);
    const listMemberPageSpy = vi.spyOn(teamMemberInstance, 'listIdPageByTeam');

    const result = await cleanupTeamModelsForDeletedTeam({ teamId });
    expect(result.deletedModelIds).toHaveLength(401);
    expect(result.groupIds).toHaveLength(205);

    // 401 条模型精确分 200 + 200 + 1 + 0 读取，累计读取条数等于 401（绝不重复全拉剩余模型）
    const readBatchLengths = await Promise.all(listBatchSpy.mock.results.map((r) => r.value));
    expect(readBatchLengths.map((batch) => batch.length)).toEqual([200, 200, 1, 0]);
    expect(readBatchLengths.reduce((sum, batch) => sum + batch.length, 0)).toBe(401);

    // 205 个成员通过游标分页 200 + 5 流式落库
    expect(listMemberPageSpy).toHaveBeenCalledTimes(2);
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toHaveLength(205);
  });

  it('rejects in-flight team channel and model creation after member leaves or is deleted (T7 & T10)', async () => {
    const {
      owner,
      members: [leaving]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);

    // 将成员置为离职状态
    await teamMemberRepo.updateStatusByTeamAndId({
      teamId,
      id: leaving.tmbId,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });

    const createChannelSpy = vi.fn();
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          create: createChannelSpy
        }
      };
    });

    // T7：离职成员在途创建渠道被锁内拦截，绝不触发上游 create
    await expect(
      createChannel({
        channelType: 'team',
        teamId,
        tmbId: leaving.tmbId,
        channelData: {
          name: 'late-channel',
          type: 1,
          key: 'sk-late',
          models: []
        }
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    expect(createChannelSpy).not.toHaveBeenCalled();

    // T10：离职成员在途创建模型与模板安装均在事务内中止，0 模型落库且目录修订号不变
    const draftModel = {
      scope: ModelScopeEnum.team,
      type: ModelTypeEnum.llm as const,
      provider: 'OpenAI',
      model: 'late-private-model',
      name: 'Late Private Model',
      isActive: true,
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
    };
    const revisionBefore = await catalogRepo.readRevision({ scope: teamScope });
    await expect(
      createModel({
        channelType: 'team',
        teamId,
        tmbId: leaving.tmbId,
        modelData: draftModel
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);

    vi.spyOn(templateModule, 'refreshModelTemplates').mockResolvedValue([draftModel]);
    await expect(
      createModelsFromTemplates({
        channelType: 'team',
        teamId,
        tmbId: leaving.tmbId,
        templates: [{ type: draftModel.type, model: draftModel.model }]
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);

    expect(await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).toEqual([]);
    expect(await catalogRepo.readRevision({ scope: teamScope })).toBe(revisionBefore);
  });

  it('rolls back batched team model cleanup transaction when probe deletion fails and recovers completely on rerun (T6)', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const probeRepo = injectRepo(ModelStatusProbeRecordRepoToken);

    const model = await aiModelRepo.create({
      data: {
        model: `tx-rollback-probe-${Date.now()}`,
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        name: 'Probe Rollback Model',
        scope: ModelScopeEnum.team,
        teamId,
        tmbId
      }
    });
    const now = new Date();
    await probeRepo.create({
      data: {
        modelId: model._id,
        name: model.name,
        model: model.model,
        provider: model.provider,
        type: ModelTypeEnum.llm,
        status: ModelStatusProbeStatusEnum.green,
        latencyMs: 50,
        attempts: 1,
        startedAt: now,
        requestStartedAt: now,
        requestEndedAt: now
      }
    });

    const probeInstance = resolveRepoInstance(ModelStatusProbeRecordRepoToken);
    const deleteProbeSpy = vi
      .spyOn(probeInstance, 'deleteByModelIds')
      .mockRejectedValueOnce(new Error('probe delete transient failure'));

    // 首次执行探测记录删除失败：整批事务回滚，模型仍为活跃状态、探测记录仍在、修订号未递增
    await expect(
      cleanupTeamModelsForDeletedTeam({ teamId, memberTmbIds: [tmbId] })
    ).rejects.toThrow('probe delete transient failure');
    expect(await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).toHaveLength(1);
    expect(await catalogRepo.readRevision({ scope: teamScope })).toBe(0);
    expect(
      await probeRepo.findLatestStatusByModelId({
        modelId: model._id,
        minRequestEndedAt: new Date(now.getTime() - 60_000)
      })
    ).not.toBeNull();

    // 重跑恢复：模型、探测记录原子清空，修订号递增（首批清理 + 终态确认空轮 = 2），outbox 持久化
    deleteProbeSpy.mockRestore();
    const rerun = await cleanupTeamModelsForDeletedTeam({ teamId, memberTmbIds: [tmbId] });
    expect(rerun.deletedModelIds).toEqual([model._id]);
    expect(await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).toEqual([]);
    expect(await catalogRepo.readRevision({ scope: teamScope })).toBe(2);
    expect(
      await probeRepo.findLatestStatusByModelId({
        modelId: model._id,
        minRequestEndedAt: new Date(now.getTime() - 60_000)
      })
    ).toBeNull();
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toEqual([
      getMemberGroupId(tmbId)
    ]);
  });

  it('bounds enqueue concurrency (T8), chunks >200 outbox groups, stops recovery on lease expiry, rejects non-converging cleanup, and returns 0 without AI Proxy', async () => {
    const teamId = createEntityId();
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const stuckGroupId = getMemberGroupId(createEntityId());

    // 1. T8：205 个成员分组按 200+5 分批持久化；fire-and-forget 唤醒受 pLimit(5) 并发限制且不阻塞返回
    const manyTmbIds = Array.from({ length: 205 }, () => createEntityId());
    const catalogInstance = resolveRepoInstance(AIModelCatalogRepoToken);
    const appendSpy = vi.spyOn(catalogInstance, 'appendPendingChannelCleanups');
    const originalAddJob = aiproxyChannelCleanupMQService.addJob.bind(
      aiproxyChannelCleanupMQService
    );
    let inFlight = 0;
    let maxInFlight = 0;
    let completedEnqueues = 0;
    const allEnqueuesSettled = Promise.withResolvers<void>();
    const addJobSpy = vi
      .spyOn(aiproxyChannelCleanupMQService, 'addJob')
      .mockImplementation(async (data) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 1));
          if (completedEnqueues === 0) {
            throw new Error('enqueue failed once');
          }
          return await originalAddJob(data);
        } finally {
          inFlight -= 1;
          completedEnqueues += 1;
          if (completedEnqueues >= 205) {
            allEnqueuesSettled.resolve();
          }
        }
      });

    const bulkResult = await cleanupTeamModelsForDeletedTeam({
      teamId,
      memberTmbIds: manyTmbIds
    });
    // fire-and-forget：返回时 outbox 已落库，但后台入队仍在有界并发推进中
    expect(bulkResult.groupIds).toHaveLength(205);
    expect(appendSpy).toHaveBeenCalledTimes(2);
    expect(appendSpy.mock.calls[0]?.[0].groupIds).toHaveLength(200);
    expect(appendSpy.mock.calls[1]?.[0].groupIds).toHaveLength(5);
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toHaveLength(205);
    expect(completedEnqueues).toBeLessThan(205);

    await allEnqueuesSettled.promise;
    expect(addJobSpy).toHaveBeenCalledTimes(205);
    expect(maxInFlight).toBeLessThanOrEqual(5);

    // 2. recoverAiproxyChannelCleanups 遇到租约失效（assertValid 抛错）立即中止
    addJobSpy.mockReset().mockImplementation((data) => originalAddJob(data));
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
        scope: teamScope,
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
