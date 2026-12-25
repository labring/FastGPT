import { connectionMongo } from '@fastgpt/service/common/mongo';
import { Types } from 'mongoose';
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
import {
  TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS,
  transferTeamMemberResources
} from '@fastgpt/service/support/user/team/transfer';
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

    await cleanupTeamModelsForDeletedTeam({ teamId });

    // 模拟删队主流程删除全部 team_members（成员表已彻底清空）
    await teamMemberRepo.deleteByTeam({ teamId });
    expect(await teamMemberRepo.listIdsByTeam({ teamId })).toEqual([]);

    // 验证团队模型、ACL 和探测记录已删，其他团队模型完好
    expect(await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).toEqual([]);
    expect(await aiModelRepo.findByIdInScope({ modelId: modelB._id, scope: teamScope })).toBeNull();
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
    const pendingGroupIds = pendingAfterDelete.map((entry) => entry.groupId);
    expect(pendingGroupIds).toEqual(expect.arrayContaining([groupA, groupB]));

    // 1) Worker 执行除 groupA 外的全部成员分组（含 groupB）成功结案；执行 groupA 首次命中 503 抛错且绝不结案
    for (const gid of pendingGroupIds) {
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
    expect(
      (await catalogRepo.listPendingChannelCleanups!(teamScope)).map((entry) => entry.groupId)
    ).toEqual([groupA]);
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
    expect(
      (await catalogRepo.listPendingChannelCleanups!(teamScope)).map((entry) => entry.groupId)
    ).toEqual([groupId]);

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

    // 1. 成员历史离职留下了渠道 901（创建时间 <= 离职待办 createdAt）和尚未执行的 outbox 待办，随后成员重新加入复用同一 tmbId（当前为 active）
    const leaveCreatedAt = Date.now() - 5_000;
    await catalogRepo.appendPendingChannelCleanups!({
      scope: teamScope,
      entries: [{ groupId, createdAt: leaveCreatedAt }]
    });

    const beforeLeaveSec = Math.floor((leaveCreatedAt - 60_000) / 1000);
    const afterLeaveMs = leaveCreatedAt + 5_000;
    const channels: AiproxyGroupChannel[] = [createFakeChannel(901, groupId, beforeLeaveSec)];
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
      const created = createFakeChannel(902, groupId, afterLeaveMs);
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

    // 模拟在步骤 1（读取成员 active）之后、步骤 2（排空查询 getPendingChannelCleanup）期间，
    // 另一请求提交了真实的离职事务（置 leave + 写 outbox）。
    const originalGetPending = catalogInstance.getPendingChannelCleanup!.bind(catalogInstance);
    let interleaved = false;
    vi.spyOn(catalogInstance, 'getPendingChannelCleanup').mockImplementation(async (params) => {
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
      return originalGetPending(params);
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

  it('uses immutable leave createdAt rather than mutable team_members.updateTime so rename or ownership transfer never mis-deletes post-rejoin channel 902 (T5 / T5b)', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const groupId = getMemberGroupId(member.tmbId);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);

    // 1. 离职时刻登记不可变 createdAt = T_leave
    const leaveCreatedAt = Date.now();
    await catalogRepo.appendPendingChannelCleanups!({
      scope: teamScope,
      entries: [{ groupId, createdAt: leaveCreatedAt }]
    });

    // 2. 成员重入后，旧实例在 T_leave + 1000 创建新渠道 902；随后改名/状态更新将 team_members.updateTime 推进到 T_leave + 5000（晚于 902）
    await teamMemberRepo.updateNameById({
      id: member.tmbId,
      name: 'Renamed Rejoined Member',
      nameSortKey: '0:r:renamed',
      isSetMemberName: true
    });
    await teamMemberRepo.updateStatusByTeamAndId({
      teamId,
      id: member.tmbId,
      status: TeamMemberStatusEnum.active,
      updateTime: new Date(leaveCreatedAt + 5_000)
    });

    // 901 使用 10 位秒级时间戳（<= T_leave），902 使用 13 位毫秒级时间戳（T_leave + 1000，早于 updateTime 但晚于 T_leave）
    const channels: AiproxyGroupChannel[] = [
      createFakeChannel(901, groupId, Math.floor((leaveCreatedAt - 120_000) / 1000)),
      createFakeChannel(902, groupId, leaveCreatedAt + 1_000)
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
    expect(await catalogRepo.getPendingChannelCleanup!({ scope: teamScope, groupId })).toBeNull();
  });

  it('fails closed without deleting or acknowledging when active rejoined member has a channel missing created_at, and preserves newer second-leave entry (T5c)', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const groupId = getMemberGroupId(member.tmbId);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);

    const firstLeaveAt = Date.now() - 10_000;
    await catalogRepo.appendPendingChannelCleanups!({
      scope: teamScope,
      entries: [{ groupId, createdAt: firstLeaveAt }]
    });

    // T5c：成员已重入 active，AI Proxy 返回含缺失 created_at 的渠道 [901(无 created_at), 902(新)]
    const channels: AiproxyGroupChannel[] = [
      createFakeChannel(901, groupId),
      createFakeChannel(902, groupId, firstLeaveAt + 2_000)
    ];
    const batchDeleteMock = vi.fn(async () => undefined);
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () => [...channels]),
          batchDelete: batchDeleteMock
        }
      };
    });

    await expect(executeAiproxyChannelCleanupJob({ scope: teamScope, groupId })).rejects.toThrow(
      'missing a valid created_at timestamp'
    );
    expect(batchDeleteMock).not.toHaveBeenCalled();
    expect(channels.map((ch) => ch.id)).toEqual([901, 902]);
    expect(await catalogRepo.getPendingChannelCleanup!({ scope: teamScope, groupId })).toEqual({
      groupId,
      createdAt: firstLeaveAt
    });

    // 二次离职保护：Worker 在执行旧待办（firstLeaveAt）期间若库中已推进到 secondLeaveAt > firstLeaveAt，结案绝不抹掉新待办
    const secondLeaveAt = firstLeaveAt + 20_000;
    const cleanChannels: AiproxyGroupChannel[] = [
      createFakeChannel(901, groupId, Math.floor((firstLeaveAt - 60_000) / 1000)),
      createFakeChannel(902, groupId, firstLeaveAt + 2_000)
    ];
    let secondLeaveInjected = false;
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () => [...cleanChannels]),
          batchDelete: vi.fn(async (ids: number[]) => {
            if (!secondLeaveInjected) {
              secondLeaveInjected = true;
              await catalogRepo.appendPendingChannelCleanups!({
                scope: teamScope,
                entries: [{ groupId, createdAt: secondLeaveAt }]
              });
            }
            const idSet = new Set(ids);
            for (let i = cleanChannels.length - 1; i >= 0; i -= 1) {
              if (idSet.has(cleanChannels[i]!.id)) cleanChannels.splice(i, 1);
            }
          })
        }
      };
    });

    await expect(executeAiproxyChannelCleanupJob({ scope: teamScope, groupId })).resolves.toBe(1);
    expect(await catalogRepo.getPendingChannelCleanup!({ scope: teamScope, groupId })).toEqual({
      groupId,
      createdAt: secondLeaveAt
    });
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
    await expect(cleanupTeamModelsForDeletedTeam({ teamId: emptyTeamId })).resolves.toBeUndefined();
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

    await cleanupTeamModelsForDeletedTeam({ teamId });

    // 401 条模型全部清空且精确分 200 + 200 + 1 + 0 读取，累计读取条数等于 401（绝不重复全拉剩余模型）
    expect(await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).toEqual([]);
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
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const probeRepo = injectRepo(ModelStatusProbeRecordRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);

    const member = await teamMemberRepo.create({
      data: {
        teamId,
        userId: createEntityId(),
        status: TeamMemberStatusEnum.active
      }
    });
    const tmbId = member._id;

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
    await expect(cleanupTeamModelsForDeletedTeam({ teamId })).rejects.toThrow(
      'probe delete transient failure'
    );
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
    await cleanupTeamModelsForDeletedTeam({ teamId });
    expect(await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).toEqual([]);
    expect(await catalogRepo.readRevision({ scope: teamScope })).toBe(2);
    expect(
      await probeRepo.findLatestStatusByModelId({
        modelId: model._id,
        minRequestEndedAt: new Date(now.getTime() - 60_000)
      })
    ).toBeNull();
    expect(
      (await catalogRepo.listPendingChannelCleanups!(teamScope)).map((entry) => entry.groupId)
    ).toEqual([getMemberGroupId(tmbId)]);
  });

  it('bounds immediate wakeups to 20 with concurrency <= 5 across 805 members (5 pages) while persisting all 805 outbox entries (T6c), stops recovery on lease expiry, rejects non-converging cleanup, and returns 0 without AI Proxy', async () => {
    const teamId = createEntityId();
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const stuckGroupId = getMemberGroupId(createEntityId());

    // 1. T6c：805 名成员经 5 页（200+200+200+200+5）全量落库 outbox；即时唤醒严格受限（总触发 <= 20、并发 <= 5），绝不在内存排队 800 个 Promise
    await teamMemberRepo.createMany({
      items: Array.from({ length: 805 }, () => ({
        teamId,
        userId: createEntityId(),
        status: TeamMemberStatusEnum.active
      }))
    });

    const catalogInstance = resolveRepoInstance(AIModelCatalogRepoToken);
    const appendSpy = vi.spyOn(catalogInstance, 'appendPendingChannelCleanups');
    const teamMemberInstance = resolveRepoInstance(TeamMemberRepoToken);
    const listPageSpy = vi.spyOn(teamMemberInstance, 'listIdPageByTeam');
    const originalAddJob = aiproxyChannelCleanupMQService.addJob.bind(
      aiproxyChannelCleanupMQService
    );
    let inFlight = 0;
    let maxInFlight = 0;
    let completedEnqueues = 0;
    const gate = Promise.withResolvers<void>();
    const allImmediateSettled = Promise.withResolvers<void>();
    const addJobSpy = vi
      .spyOn(aiproxyChannelCleanupMQService, 'addJob')
      .mockImplementation(async (data) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await gate.promise;
          if (completedEnqueues === 0) {
            throw new Error('enqueue failed once');
          }
          return await originalAddJob(data);
        } finally {
          inFlight -= 1;
          completedEnqueues += 1;
          if (completedEnqueues >= 20) {
            allImmediateSettled.resolve();
          }
        }
      });

    await cleanupTeamModelsForDeletedTeam({ teamId });

    // 5 页全部落库 outbox（共 805 条），返回时挂起的 addJob 不阻塞删队主流程
    expect(listPageSpy).toHaveBeenCalledTimes(5);
    expect(appendSpy).toHaveBeenCalledTimes(5);
    expect(appendSpy.mock.calls.map((call) => call[0].entries.length)).toEqual([
      200, 200, 200, 200, 5
    ]);
    expect(await catalogRepo.listPendingChannelCleanups!(teamScope)).toHaveLength(805);
    expect(inFlight).toBeLessThanOrEqual(5);

    // 放行挂起队列：最终仅触发前 20 个即时唤醒，最大并发 <= 5（其余 785 条已持久化的待办交由 recoverAiproxyChannelCleanups 兜底）
    gate.resolve();
    await allImmediateSettled.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(addJobSpy).toHaveBeenCalledTimes(20);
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
      entries: [{ groupId: stuckGroupId, createdAt: Date.now() }]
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
    expect(
      await catalogRepo.getPendingChannelCleanup!({ scope: teamScope, groupId: stuckGroupId })
    ).not.toBeNull();

    // 4. 未配置 AIPROXY_API_ENDPOINT 时返回 0，不访问上游
    vi.spyOn(aiConfig, 'getAiProxyBaseUrl').mockReturnValueOnce(undefined);
    await expect(deleteAiproxyGroupChannels(stuckGroupId)).resolves.toBe(0);
  });

  it('serializes transferTeamMemberResources (both self-managed tx and external tx) with in-flight createChannel so late channel 902 is deleted after rejoin while post-rejoin 903 survives, and rolls back post-create orphan (T6)', async () => {
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);

    // 场景 A（无外部 tx）与场景 B（外传 tx，覆盖 Pro removeUserFromTeam）：
    // 暂停 createChannel 在 AI Proxy create 回调中 -> 并发发起离职 -> 离职等待建渠完成后写入 createdAt -> 重邀恢复 -> Worker 删 902 留 903
    for (const useExternalTx of [false, true] as const) {
      vi.restoreAllMocks();
      const {
        owner,
        members: [member]
      } = await getFakeUsers(1);
      const teamId = owner.teamId;
      const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
      const groupId = getMemberGroupId(member.tmbId);

      const channels: AiproxyGroupChannel[] = [];
      const enteredCreate = Promise.withResolvers<void>();
      const releaseCreate = Promise.withResolvers<void>();
      let channel902CreatedAt = 0;

      vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
        const base = originalGroup(gid);
        return {
          ...base,
          channels: {
            ...base.channels,
            list: vi.fn(async () => ({ channels: [], total: 0 })),
            listAll: vi.fn(async () => [...channels]),
            create: vi.fn(async () => {
              enteredCreate.resolve();
              await releaseCreate.promise;
              channel902CreatedAt = Date.now();
              channels.push(createFakeChannel(902, groupId, channel902CreatedAt));
              return { id: 902 };
            }),
            batchDelete: vi.fn(async (ids: number[]) => {
              const idSet = new Set(ids);
              for (let i = channels.length - 1; i >= 0; i -= 1) {
                if (idSet.has(channels[i]!.id)) channels.splice(i, 1);
              }
            })
          }
        };
      });
      // 模拟首次入队失败，将实际清理延后到重邀后的 Worker 执行
      vi.spyOn(aiproxyChannelCleanupMQService, 'addJob').mockRejectedValue(
        new Error('redis down during leave')
      );

      const createPromise = createChannel({
        channelType: 'team',
        teamId,
        tmbId: member.tmbId,
        channelData: { name: 'in-flight-902', type: 1, key: 'sk-902', models: [] }
      });
      await enteredCreate.promise;

      let leaveResolved = false;
      const leavePromise = (async () => {
        if (useExternalTx) {
          await runInTransaction(
            async (tx) => {
              await transferTeamMemberResources({
                teamId,
                fromTmbId: member.tmbId,
                toTmbId: owner.tmbId,
                tx
              });
              await teamMemberRepo.updateStatusByTeamAndId({
                teamId,
                id: member.tmbId,
                status: TeamMemberStatusEnum.leave,
                updateTime: new Date(),
                tx
              });
            },
            { repos: TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS }
          );
        } else {
          await transferTeamMemberResources({
            teamId,
            fromTmbId: member.tmbId,
            toTmbId: owner.tmbId
          });
          await teamMemberRepo.updateStatusByTeamAndId({
            teamId,
            id: member.tmbId,
            status: TeamMemberStatusEnum.leave,
            updateTime: new Date()
          });
        }
        leaveResolved = true;
      })();

      // 给离职协程若干事件循环让其竞争成员创建锁：锁未释放前离职绝不能提前落库 createdAt
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(leaveResolved).toBe(false);
      expect(await catalogRepo.getPendingChannelCleanup!({ scope: teamScope, groupId })).toBeNull();

      releaseCreate.resolve();
      await expect(createPromise).resolves.toEqual({ id: 902 });
      await leavePromise;

      const entry = await catalogRepo.getPendingChannelCleanup!({ scope: teamScope, groupId });
      expect(entry).not.toBeNull();
      expect(entry!.createdAt).toBeGreaterThanOrEqual(channel902CreatedAt);

      // 重邀复用同一 tmbId 恢复 active，并模拟重邀后新建渠道 903（时间戳严格晚于离职截止时间）
      await teamMemberRepo.upsertActiveMemberOnInvitation({
        teamId,
        userId: member.userId,
        name: 'Rejoined Member',
        nameSortKey: '0:r:rejoined',
        isSetMemberName: true
      });
      channels.push(createFakeChannel(903, groupId, entry!.createdAt + 1_000));

      // 执行延迟到达的清理任务：902 必须被删、903 完好保留、待办结案
      await expect(executeAiproxyChannelCleanupJob({ scope: teamScope, groupId })).resolves.toBe(1);
      expect(channels.map((ch) => ch.id)).toEqual([903]);
      expect(await catalogRepo.getPendingChannelCleanup!({ scope: teamScope, groupId })).toBeNull();
    }

    // 场景 C：外部离职事务在 client.create 期间提交后，createChannel 释放锁前的 post-create 复核拦截并回滚刚创建的孤儿渠道 904
    vi.restoreAllMocks();
    const {
      owner: ownerC,
      members: [memberC]
    } = await getFakeUsers(1);
    const teamIdC = ownerC.teamId;
    const groupIdC = getMemberGroupId(memberC.tmbId);
    const channelsC: AiproxyGroupChannel[] = [];
    const batchDeleteSpyC = vi.fn(async (ids: number[]) => {
      const idSet = new Set(ids);
      for (let i = channelsC.length - 1; i >= 0; i -= 1) {
        if (idSet.has(channelsC[i]!.id)) channelsC.splice(i, 1);
      }
    });
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          list: vi.fn(async () => ({ channels: [], total: 0 })),
          listAll: vi.fn(async () => [...channelsC]),
          create: vi.fn(async () => {
            channelsC.push(createFakeChannel(904, groupIdC, Date.now()));
            // 模拟外部离职事务在 client.create 返回前提交了 leave 状态
            await teamMemberRepo.updateStatusByTeamAndId({
              teamId: teamIdC,
              id: memberC.tmbId,
              status: TeamMemberStatusEnum.leave,
              updateTime: new Date()
            });
            return { id: 904 };
          }),
          batchDelete: batchDeleteSpyC
        }
      };
    });

    await expect(
      createChannel({
        channelType: 'team',
        teamId: teamIdC,
        tmbId: memberC.tmbId,
        channelData: { name: 'orphan-904', type: 1, key: 'sk-904', models: [] }
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    expect(batchDeleteSpyC).toHaveBeenCalledWith([904]);
    expect(channelsC).toEqual([]);
  });

  it('isolates a corrupted catalog doc across recovery rounds so healthy teams keep recovering, and still aborts immediately on lease loss during read failure (T5)', async () => {
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const corruptTeamId = createEntityId();
    const healthyTeamId = createEntityId();
    const corruptScope = { scope: ModelScopeEnum.team, teamId: corruptTeamId } as const;
    const healthyScope = { scope: ModelScopeEnum.team, teamId: healthyTeamId } as const;
    const corruptGroupId = getMemberGroupId(createEntityId());
    const healthyGroupId = getMemberGroupId(createEntityId());
    const nowMs = Date.now();

    await catalogRepo.appendPendingChannelCleanups!({
      scope: corruptScope,
      entries: [{ groupId: corruptGroupId, createdAt: nowMs }]
    });
    await catalogRepo.appendPendingChannelCleanups!({
      scope: healthyScope,
      entries: [{ groupId: healthyGroupId, createdAt: nowMs }]
    });

    // 篡改首项目录文档的 pendingChannelCleanups 为单对象（模拟损坏记录）
    const corruptedSingleObject = { groupId: corruptGroupId, createdAt: nowMs };
    await connectionMongo.connection
      .collection('ai_default_models')
      .updateOne(
        { scope: ModelScopeEnum.team, teamId: new Types.ObjectId(corruptTeamId) },
        { $set: { pendingChannelCleanups: corruptedSingleObject } }
      );

    const enqueued: AiproxyChannelCleanupJobData[] = [];
    const originalAddJob = aiproxyChannelCleanupMQService.addJob.bind(
      aiproxyChannelCleanupMQService
    );
    vi.spyOn(aiproxyChannelCleanupMQService, 'addJob').mockImplementation(async (data) => {
      enqueued.push(data);
      return originalAddJob(data);
    });

    // 连续两轮恢复：损坏目录均被隔离告警而不抛错，正常团队两轮均稳定补投，且损坏原值未被改写
    await expect(recoverAiproxyChannelCleanups(vi.fn())).resolves.toBeUndefined();
    await expect(recoverAiproxyChannelCleanups(vi.fn())).resolves.toBeUndefined();
    expect(enqueued.filter((job) => job.groupId === healthyGroupId)).toHaveLength(2);
    expect(enqueued.filter((job) => job.groupId === corruptGroupId)).toHaveLength(0);

    const rawCorruptDoc = await connectionMongo.connection
      .collection('ai_default_models')
      .findOne({ scope: ModelScopeEnum.team, teamId: new Types.ObjectId(corruptTeamId) });
    expect(rawCorruptDoc?.pendingChannelCleanups).toEqual(corruptedSingleObject);

    // 读库异常期间若租约已失效，catch 内 assertValid() 必须立即向上抛出，绝不继续处理后续正常团队
    enqueued.length = 0;
    const catalogInstance = resolveRepoInstance(AIModelCatalogRepoToken);
    let leaseLost = false;
    vi.spyOn(catalogInstance, 'iterateScopesWithPendingChannelCleanups').mockImplementation(
      async function* () {
        yield corruptScope;
        yield healthyScope;
      }
    );
    const originalList = catalogInstance.listPendingChannelCleanups!.bind(catalogInstance);
    vi.spyOn(catalogInstance, 'listPendingChannelCleanups').mockImplementation(async (scope) => {
      if (scope.scope === ModelScopeEnum.team && scope.teamId === corruptTeamId) {
        leaseLost = true;
      }
      return originalList(scope);
    });

    await expect(
      recoverAiproxyChannelCleanups(() => {
        if (leaseLost) {
          throw new Error('recovery lease lost during corrupted read');
        }
      })
    ).rejects.toThrow('recovery lease lost during corrupted read');
    expect(enqueued).toEqual([]);
  });
});
