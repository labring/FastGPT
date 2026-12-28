import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { ModelStatusProbeRecordRepoToken } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { LeaseCache, RedisLeaseLostError } from '@fastgpt/dal/redis/caches';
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
  deleteMemberTeamModelsInTx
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
import {
  countResourcePermissionDocs,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createFakeChannel = (id: number, groupId: string): AiproxyGroupChannel => ({
  id,
  group_id: groupId,
  type: 1,
  name: `ch-${id}`,
  status: 1,
  key: 'sk-test',
  models: ['gpt-4o-mini'],
  priority: 1,
  created_at: 1_700_000_000_000
});

describe('team model & AI Proxy synchronous lifecycle cleanup', () => {
  beforeEach(() => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
    vi.spyOn(aiConfig, 'getAiProxyBaseUrl').mockReturnValue('https://aiproxy.test/v1');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('batches deleteAiproxyGroupChannels in chunks of 100, tolerates 404, skips when AI Proxy unset, and rejects non-converging groups', async () => {
    const groupId = getMemberGroupId(createEntityId());
    const channels = Array.from({ length: 120 }, (_, i) => createFakeChannel(i + 1, groupId));
    const batchSizes: number[] = [];
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);

    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () => [...channels]),
          batchDelete: vi.fn(async (ids: number[]) => {
            batchSizes.push(ids.length);
            const idSet = new Set(ids);
            for (let i = channels.length - 1; i >= 0; i -= 1) {
              if (idSet.has(channels[i]!.id)) channels.splice(i, 1);
            }
          })
        }
      };
    });

    await expect(deleteAiproxyGroupChannels(groupId)).resolves.toBe(120);
    expect(batchSizes).toEqual([100, 20]);
    expect(channels).toEqual([]);

    // 404 分组经真实 client.listAll 视为已清空返回 0；HTTP 500 含 record not found 绝不误判为空分组
    const getSpy = vi.spyOn(aiProxyClient, 'get');
    vi.restoreAllMocks();
    vi.spyOn(aiConfig, 'getAiProxyBaseUrl').mockReturnValue('https://aiproxy.test/v1');
    vi.spyOn(aiProxyClient, 'get').mockRejectedValueOnce({ response: { status: 404 } });
    await expect(deleteAiproxyGroupChannels(groupId)).resolves.toBe(0);

    const err500RecordNotFound = {
      message: 'Request failed with status code 500',
      response: { status: 500, data: { message: 'group_channel record not found' } }
    };
    vi.spyOn(aiProxyClient, 'get').mockRejectedValueOnce(err500RecordNotFound);
    await expect(deleteAiproxyGroupChannels(groupId)).rejects.toBe(err500RecordNotFound);
    getSpy.mockRestore();

    // 持续不收敛（20 轮仍有残留）抛错
    const stuckGroupId = getMemberGroupId(createEntityId());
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
    await expect(deleteAiproxyGroupChannels(stuckGroupId)).rejects.toThrow(
      `AI Proxy channel cleanup for group ${stuckGroupId} did not converge after 20 rounds`
    );

    // 未配置 AIPROXY_API_ENDPOINT 返回 0 且不访问上游
    const groupSpy = vi.spyOn(aiProxyClient, 'group');
    groupSpy.mockClear();
    vi.spyOn(aiConfig, 'getAiProxyBaseUrl').mockReturnValueOnce(undefined);
    await expect(deleteAiproxyGroupChannels(stuckGroupId)).resolves.toBe(0);
    expect(groupSpy).not.toHaveBeenCalled();
  });

  it('registers pendingIssueScans when deleting member models in tx, and rolls back cleanly on tx abort', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const probeRepo = injectRepo(ModelStatusProbeRecordRepoToken);

    const model = await aiModelRepo.create({
      data: {
        model: `member-private-${Date.now()}`,
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        name: 'Member Private Model',
        scope: ModelScopeEnum.team,
        teamId,
        tmbId,
        isActive: true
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
    await insertResourcePermissionDocs([
      {
        teamId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: model._id,
        tmbId,
        permission: ReadPermissionVal
      }
    ]);

    const deliverSpy = vi
      .spyOn(modelIssueScanMQService, 'deliverPending')
      .mockResolvedValue(undefined);

    // 1. 事务中途抛错回滚：模型、探测、ACL 与 pendingIssueScans 全部回滚，不触发投递
    await expect(
      runInTransaction(
        async (tx) => {
          await deleteMemberTeamModelsInTx({ teamId, tmbId, tx });
          throw new Error('simulated leave tx rollback');
        },
        { repos: TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS }
      )
    ).rejects.toThrow('simulated leave tx rollback');

    expect(
      await aiModelRepo.findByIdInScope({
        modelId: model._id,
        scope: { scope: ModelScopeEnum.team, teamId, tmbId }
      })
    ).not.toBeNull();
    expect(await catalogRepo.listPendingIssueScans(teamScope)).toEqual([]);
    expect(deliverSpy).not.toHaveBeenCalled();

    // 2. 事务提交：软删模型、清理 ACL/探测、递增目录修订号并登记 pendingIssueScans 触发投递
    const { deletedModelIds } = await runInTransaction(
      (tx) => deleteMemberTeamModelsInTx({ teamId, tmbId, tx }),
      { repos: TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS }
    );
    expect(deletedModelIds).toEqual([model._id]);
    expect(await aiModelRepo.findByIdInScope({ modelId: model._id, scope: teamScope })).toBeNull();
    expect(
      await probeRepo.findLatestStatusByModelId({
        modelId: model._id,
        minRequestEndedAt: new Date(now.getTime() - 60_000)
      })
    ).toBeNull();
    expect(
      await countResourcePermissionDocs({
        teamId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: model._id
      })
    ).toBe(0);
    const pendingScans = await catalogRepo.listPendingIssueScans(teamScope);
    expect(pendingScans).toHaveLength(1);
    expect(pendingScans[0]?.changes).toEqual([
      expect.objectContaining({
        modelId: model._id,
        modelScope: ModelScopeEnum.team,
        initialStatus: 'active',
        nextStatus: 'invalid'
      })
    ]);
    expect(deliverSpy).toHaveBeenCalledTimes(1);
  });

  it('clears 0-model member AI Proxy channels synchronously on transfer, blocks on 503, and skips AI Proxy on invalid recipient precheck', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const leavingGroupId = getMemberGroupId(leaving.tmbId);
    const targetGroupId = getMemberGroupId(target.tmbId);
    const store = new Map<string, AiproxyGroupChannel[]>([
      [
        leavingGroupId,
        [createFakeChannel(301, leavingGroupId), createFakeChannel(302, leavingGroupId)]
      ],
      [targetGroupId, [createFakeChannel(401, targetGroupId)]]
    ]);
    let failLeavingOnce = false;
    const batchDeleteSpy = vi.fn(async (gid: string, ids: number[]) => {
      if (gid === leavingGroupId && failLeavingOnce) {
        failLeavingOnce = false;
        throw new Error('aiproxy 503 unavailable');
      }
      const idSet = new Set(ids);
      const list = store.get(gid) ?? [];
      store.set(
        gid,
        list.filter((ch) => !idSet.has(ch.id))
      );
    });
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () => [...(store.get(gid) ?? [])]),
          batchDelete: vi.fn((ids: number[]) => batchDeleteSpy(gid, ids))
        }
      };
    });

    // 1. 非法接收人 / 自己转自己 / owner / 跨团队 / 已离职来源成员均在前置校验阶段拦截，绝不误删 AI Proxy 渠道
    const otherTeamMember = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: createEntityId(),
        userId: createEntityId(),
        status: TeamMemberStatusEnum.active
      }
    });
    const alreadyLeftMember = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId,
        userId: createEntityId(),
        status: TeamMemberStatusEnum.leave
      }
    });
    store.set(getMemberGroupId(owner.tmbId), [
      createFakeChannel(311, getMemberGroupId(owner.tmbId))
    ]);
    store.set(getMemberGroupId(otherTeamMember._id), [
      createFakeChannel(312, getMemberGroupId(otherTeamMember._id))
    ]);
    store.set(getMemberGroupId(alreadyLeftMember._id), [
      createFakeChannel(313, getMemberGroupId(alreadyLeftMember._id))
    ]);

    await expect(
      transferTeamMemberResources({
        teamId,
        fromTmbId: leaving.tmbId,
        toTmbId: createEntityId()
      })
    ).rejects.toBe(TeamErrEnum.userNotActive);
    await expect(
      transferTeamMemberResources({
        teamId,
        fromTmbId: leaving.tmbId,
        toTmbId: leaving.tmbId
      })
    ).rejects.toThrow('Cannot transfer resources to the leaving member');
    await expect(
      transferTeamMemberResources({
        teamId,
        fromTmbId: owner.tmbId,
        toTmbId: target.tmbId
      })
    ).rejects.toBe('owner can not be deleted');
    await expect(
      transferTeamMemberResources({
        teamId,
        fromTmbId: otherTeamMember._id,
        toTmbId: target.tmbId
      })
    ).rejects.toBe('member not exist');
    await expect(
      transferTeamMemberResources({
        teamId,
        fromTmbId: alreadyLeftMember._id,
        toTmbId: target.tmbId
      })
    ).rejects.toThrow('Member has already left the team');
    expect(batchDeleteSpy).not.toHaveBeenCalled();
    expect(store.get(leavingGroupId)?.map((c) => c.id)).toEqual([301, 302]);
    expect(store.get(getMemberGroupId(owner.tmbId))?.map((c) => c.id)).toEqual([311]);
    expect(store.get(getMemberGroupId(otherTeamMember._id))?.map((c) => c.id)).toEqual([312]);
    expect(store.get(getMemberGroupId(alreadyLeftMember._id))?.map((c) => c.id)).toEqual([313]);

    // 1b. 外传 tx 且已配置 AI Proxy 但未提供 assertChannelCleanupLocksValid 时 fail-closed 拒绝绕过清渠
    await expect(
      runInTransaction(
        (outerTx) =>
          transferTeamMemberResources({
            teamId,
            fromTmbId: leaving.tmbId,
            toTmbId: target.tmbId,
            tx: outerTx
          }),
        { repos: TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS }
      )
    ).rejects.toThrow('assertChannelCleanupLocksValid');
    expect(store.get(leavingGroupId)?.map((c) => c.id)).toEqual([301, 302]);

    // 2. AI Proxy 503 阻断离职交接，且清渠在 withTeamLock 外执行（503 时根本不会抢占团队锁）
    const teamLeaseSpy = vi.spyOn(LeaseCache.prototype, 'withLease');
    failLeavingOnce = true;
    await expect(
      transferTeamMemberResources({
        teamId,
        fromTmbId: leaving.tmbId,
        toTmbId: target.tmbId
      })
    ).rejects.toThrow('aiproxy 503 unavailable');
    expect(teamLeaseSpy).not.toHaveBeenCalled();
    expect(store.get(leavingGroupId)?.map((c) => c.id)).toEqual([301, 302]);

    // 2b. 团队锁在提交前失租时中止交接事务（抛 RedisLeaseLostError，不误改写为 channelWriteBusy，DB 变更完整回滚）
    teamLeaseSpy.mockImplementationOnce(async ({ key, label, fn }) => {
      const controller = new AbortController();
      const lostError = new RedisLeaseLostError({ key: `lock:${key}`, label });
      return fn({
        signal: controller.signal,
        assertValid: () => {
          if (!controller.signal.aborted) {
            controller.abort(lostError);
          }
          throw lostError;
        }
      });
    });
    try {
      await expect(
        transferTeamMemberResources({
          teamId,
          fromTmbId: leaving.tmbId,
          toTmbId: target.tmbId
        })
      ).rejects.toBeInstanceOf(RedisLeaseLostError);
    } finally {
      teamLeaseSpy.mockRestore();
    }

    // 3. 恢复后重试：清渠（在 withTeamLock 前完成）+ 交接提交成功，他人分组完好
    const callOrder: string[] = [];
    const orderLeaseSpy = vi
      .spyOn(LeaseCache.prototype, 'withLease')
      .mockImplementationOnce(async ({ fn }) => {
        callOrder.push('teamLock');
        return fn({ signal: new AbortController().signal, assertValid: () => undefined });
      });
    store.set(leavingGroupId, [createFakeChannel(303, leavingGroupId)]);
    batchDeleteSpy.mockImplementationOnce(async (gid, ids) => {
      callOrder.push('aiproxyDelete');
      const idSet = new Set(ids);
      store.set(
        gid,
        (store.get(gid) ?? []).filter((ch) => !idSet.has(ch.id))
      );
    });
    try {
      await transferTeamMemberResources({
        teamId,
        fromTmbId: leaving.tmbId,
        toTmbId: target.tmbId
      });
    } finally {
      orderLeaseSpy.mockRestore();
    }
    expect(callOrder).toEqual(['aiproxyDelete', 'teamLock']);
    expect(store.get(leavingGroupId)).toEqual([]);
    expect(store.get(targetGroupId)?.map((c) => c.id)).toEqual([401]);
  });

  it('serializes self-managed transfer with in-flight createChannel via member channel lock so in-flight channel is wiped', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const groupId = getMemberGroupId(member.tmbId);
    const channels: AiproxyGroupChannel[] = [];
    const enteredCreate = Promise.withResolvers<void>();
    const releaseCreate = Promise.withResolvers<void>();
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);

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
            channels.push(createFakeChannel(902, groupId));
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

    const createPromise = createChannel({
      channelType: 'team',
      teamId,
      tmbId: member.tmbId,
      channelData: { name: 'in-flight-902', type: 1, key: 'sk-902', models: [] }
    });
    await enteredCreate.promise;

    let transferResolved = false;
    const transferPromise = transferTeamMemberResources({
      teamId,
      fromTmbId: member.tmbId,
      toTmbId: owner.tmbId
    }).then(() => {
      transferResolved = true;
    });

    // 成员锁未释放前离职不能提前执行渠道清理与提交
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(transferResolved).toBe(false);

    releaseCreate.resolve();
    await expect(createPromise).resolves.toEqual({ id: 902 });
    await transferPromise;

    // 在途新建的 902 在获取锁后的同步清理中被彻底删除
    expect(channels).toEqual([]);
  });

  it('paginates 401 models in 200+200+1+0 bounded batches and streams 205 members with concurrency <= 5, and retries cleanly after 503', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);

    const members = await teamMemberRepo.createMany({
      items: Array.from({ length: 205 }, () => ({
        teamId,
        userId: createEntityId(),
        status: TeamMemberStatusEnum.active
      }))
    });
    const otherMember = await teamMemberRepo.create({
      data: {
        teamId: otherTeamId,
        userId: createEntityId(),
        status: TeamMemberStatusEnum.active
      }
    });
    await aiModelRepo.createMany({
      items: Array.from({ length: 401 }, (_, index) => ({
        model: `bulk-model-${index}`,
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        name: `Bulk Model ${index}`,
        scope: ModelScopeEnum.team,
        teamId,
        tmbId: members[0]!._id
      }))
    });

    const firstGroupId = getMemberGroupId(members[0]!._id);
    const otherGroupId = getMemberGroupId(otherMember._id);
    const store = new Map<string, AiproxyGroupChannel[]>();
    for (const [idx, m] of members.entries()) {
      const gid = getMemberGroupId(m._id);
      store.set(gid, [createFakeChannel(idx + 1, gid)]);
    }
    store.set(otherGroupId, [createFakeChannel(9999, otherGroupId)]);

    let failFirstGroupOnce = true;
    let inFlight = 0;
    let maxInFlight = 0;
    const heldMemberLocks = new Set<string>();
    const aiproxyRanWhileOwnMemberLockHeld: string[] = [];
    const origWithConcurrency = LeaseCache.prototype.withConcurrency;
    vi.spyOn(LeaseCache.prototype, 'withConcurrency').mockImplementation(async function (
      this: LeaseCache,
      params
    ) {
      heldMemberLocks.add(params.key);
      try {
        return await origWithConcurrency.call(this, params);
      } finally {
        heldMemberLocks.delete(params.key);
      }
    });
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      const tmbIdFromGid = gid.replace(/^fastgpt:tmb:/, '');
      const lockKey = `channel:member-create:${tmbIdFromGid}`;
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () => {
            if (heldMemberLocks.has(lockKey)) {
              aiproxyRanWhileOwnMemberLockHeld.push(gid);
            }
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            try {
              await new Promise((resolve) => setTimeout(resolve, 1));
              return [...(store.get(gid) ?? [])];
            } finally {
              inFlight -= 1;
            }
          }),
          batchDelete: vi.fn(async (ids: number[]) => {
            if (heldMemberLocks.has(lockKey)) {
              aiproxyRanWhileOwnMemberLockHeld.push(gid);
            }
            if (gid === firstGroupId && failFirstGroupOnce) {
              failFirstGroupOnce = false;
              throw new Error('503 service unavailable');
            }
            const idSet = new Set(ids);
            store.set(
              gid,
              (store.get(gid) ?? []).filter((ch) => !idSet.has(ch.id))
            );
          })
        }
      };
    });

    const aiModelInstance = resolveRepoInstance(AIModelRepoToken);
    const teamMemberInstance = resolveRepoInstance(TeamMemberRepoToken);
    const origSoftDelete = aiModelInstance.softDeleteByIds.bind(aiModelInstance);
    const listBatchSpy = vi.spyOn(aiModelInstance, 'listIdsBatchInScope');
    const unboundedModelListSpy = vi.spyOn(aiModelInstance, 'listSortOrdersInScope');
    const listMemberPageSpy = vi.spyOn(teamMemberInstance, 'listIdPageByTeam');
    const unboundedMemberListSpy = vi.spyOn(teamMemberInstance, 'listIdsByTeam');
    const softDeleteSpy = vi.spyOn(aiModelInstance, 'softDeleteByIds');
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);

    // 1. 第二批模型事务写入失败回滚：第 1 批（200 条）已提交、剩余 201 条模型、目录版本=1、尚未触及任何 AI Proxy 渠道
    softDeleteSpy
      .mockImplementationOnce((params) => origSoftDelete(params))
      .mockImplementationOnce(async () => {
        throw new Error('batch-2 softDelete transient error');
      });
    await expect(cleanupTeamModelsForDeletedTeam({ teamId })).rejects.toThrow(
      'batch-2 softDelete transient error'
    );
    expect(await catalogRepo.readRevision({ scope: teamScope })).toBe(1);
    expect(store.get(firstGroupId)).toHaveLength(1);
    expect(listMemberPageSpy).not.toHaveBeenCalled();
    // 单次模型查询返回量严格有界（<= 200），绝不走无界 listSortOrdersInScope
    const firstPassReadSizes = await Promise.all(listBatchSpy.mock.results.map((r) => r.value));
    expect(firstPassReadSizes.map((ids) => ids.length)).toEqual([200, 200]);
    expect(unboundedModelListSpy).not.toHaveBeenCalled();

    // 2. 重跑恢复模型清理（200 + 1 + 0 空确认轮），首个成员分组命中 503 中止抛错
    softDeleteSpy.mockRestore();
    const softDeleteRetrySpy = vi.spyOn(aiModelInstance, 'softDeleteByIds');
    listBatchSpy.mockClear();
    await expect(cleanupTeamModelsForDeletedTeam({ teamId })).rejects.toThrow(
      '503 service unavailable'
    );
    expect(softDeleteRetrySpy.mock.calls.map(([params]) => params.modelIds.length)).toEqual([
      200, 1
    ]);
    const retryReadSizes = await Promise.all(listBatchSpy.mock.results.map((r) => r.value));
    expect(retryReadSizes.map((ids) => ids.length)).toEqual([200, 1, 0]);
    expect(await catalogRepo.readRevision({ scope: teamScope })).toBe(4);
    expect(store.get(firstGroupId)).toHaveLength(1);
    expect(unboundedModelListSpy).not.toHaveBeenCalled();
    expect(unboundedMemberListSpy).not.toHaveBeenCalled();

    // 3. 再次重跑完成全员清理：205 个成员按单页 <= 200（200 + 5）且并发 <= 5 全部清空，成员锁仅作短屏障（AI Proxy HTTP 均在成员锁释放后执行）
    listMemberPageSpy.mockClear();
    await cleanupTeamModelsForDeletedTeam({ teamId });
    expect(aiproxyRanWhileOwnMemberLockHeld).toEqual([]);
    expect(maxInFlight).toBeLessThanOrEqual(5);
    const memberPageSizes = await Promise.all(listMemberPageSpy.mock.results.map((r) => r.value));
    expect(memberPageSizes.map((page) => page.items.length)).toEqual([200, 5]);
    expect(unboundedMemberListSpy).not.toHaveBeenCalled();
    for (const m of members) {
      expect(store.get(getMemberGroupId(m._id))).toEqual([]);
    }
    expect(store.get(otherGroupId)?.map((c) => c.id)).toEqual([9999]);
    expect(await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).toEqual([]);
  });

  it('rolls back batched team model cleanup tx when probe deletion fails and recovers completely on rerun', async () => {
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
    const model = await aiModelRepo.create({
      data: {
        model: `tx-rollback-probe-${Date.now()}`,
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        name: 'Probe Rollback Model',
        scope: ModelScopeEnum.team,
        teamId,
        tmbId: member._id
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

    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () => [])
        }
      };
    });

    const probeInstance = resolveRepoInstance(ModelStatusProbeRecordRepoToken);
    const deleteProbeSpy = vi
      .spyOn(probeInstance, 'deleteByModelIds')
      .mockRejectedValueOnce(new Error('probe delete transient failure'));

    await expect(cleanupTeamModelsForDeletedTeam({ teamId })).rejects.toThrow(
      'probe delete transient failure'
    );
    expect(await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).toHaveLength(1);
    expect(await catalogRepo.readRevision({ scope: teamScope })).toBe(0);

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
      await countResourcePermissionDocs({
        teamId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: model._id
      })
    ).toBe(0);
  });

  it('rejects private model, template, and channel creation when team is marked deleting or member has left, and serializes 0-model cleanup through catalog tx', async () => {
    const {
      owner,
      members: [activeMember, leavingMember]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const teamRepo = injectRepo(TeamRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);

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

    const draftModel = {
      scope: ModelScopeEnum.team,
      type: ModelTypeEnum.llm as const,
      provider: 'OpenAI',
      model: 'late-private-model',
      name: 'Late Private Model',
      isActive: true,
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
    };
    vi.spyOn(templateModule, 'refreshModelTemplates').mockResolvedValue([draftModel]);

    // 1. 离职成员被拒绝创建渠道、模型与模板
    await teamMemberRepo.updateStatusByTeamAndId({
      teamId,
      id: leavingMember.tmbId,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });
    const revisionBefore = await catalogRepo.readRevision({ scope: teamScope });
    await expect(
      createChannel({
        channelType: 'team',
        teamId,
        tmbId: leavingMember.tmbId,
        channelData: { name: 'late-ch', type: 1, key: 'sk-late', models: [] }
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    await expect(
      createModel({
        channelType: 'team',
        teamId,
        tmbId: leavingMember.tmbId,
        modelData: draftModel
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    await expect(
      createModelsFromTemplates({
        channelType: 'team',
        teamId,
        tmbId: leavingMember.tmbId,
        templates: [{ type: draftModel.type, model: draftModel.model }]
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    expect(await catalogRepo.readRevision({ scope: teamScope })).toBe(revisionBefore);

    // 2. 团队已标记 deleteTime 但成员仍为 active 时同样拒绝创建渠道、模型与模板（含已安装模板追加绑定）
    const preInstalledModel = await aiModelRepo.create({
      data: {
        ...draftModel,
        model: 'already-installed-template-model',
        name: 'Already Installed Template Model',
        scope: ModelScopeEnum.team,
        teamId,
        tmbId: activeMember.tmbId
      }
    });
    const installedDraft = { ...draftModel, model: preInstalledModel.model };
    vi.spyOn(templateModule, 'refreshModelTemplates').mockResolvedValue([
      draftModel,
      installedDraft
    ]);
    const revisionBeforeDelete = await catalogRepo.readRevision({ scope: teamScope });
    await teamRepo.markDeletedById({ id: teamId, deleteTime: new Date() });
    await expect(
      createChannel({
        channelType: 'team',
        teamId,
        tmbId: activeMember.tmbId,
        channelData: { name: 'deleting-team-ch', type: 1, key: 'sk-del', models: [] }
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    await expect(
      createModel({
        channelType: 'team',
        teamId,
        tmbId: activeMember.tmbId,
        modelData: draftModel
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    await expect(
      createModelsFromTemplates({
        channelType: 'team',
        teamId,
        tmbId: activeMember.tmbId,
        templates: [{ type: draftModel.type, model: draftModel.model }]
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    // 已安装模板仅追加渠道绑定（candidateMissing.length === 0）同样拦截
    await expect(
      createModelsFromTemplates({
        channelType: 'team',
        teamId,
        tmbId: activeMember.tmbId,
        templates: [{ type: installedDraft.type, model: installedDraft.model }],
        channelIds: [101]
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    expect(createChannelSpy).not.toHaveBeenCalled();
    expect(
      (await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).map((item) => item._id)
    ).toEqual([preInstalledModel._id]);
    expect(await catalogRepo.readRevision({ scope: teamScope })).toBe(revisionBeforeDelete);

    // 2b. 建渠在配额查询后、client.create 前团队被标记 deleteTime 时，写前二次复核仍拦截不建渠
    const racingTeam = await getFakeUsers(1);
    const racingTeamId = racingTeam.owner.teamId;
    const racingMember = racingTeam.members[0]!;
    const racingCreateSpy = vi.fn();
    vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          list: vi.fn(async () => {
            await teamRepo.markDeletedById({ id: racingTeamId, deleteTime: new Date() });
            return { channels: [], total: 0 };
          }),
          listAll: vi.fn(async () => []),
          create: racingCreateSpy
        }
      };
    });
    await expect(
      createChannel({
        channelType: 'team',
        teamId: racingTeamId,
        tmbId: racingMember.tmbId,
        channelData: { name: 'race-during-quota', type: 1, key: 'sk-race', models: [] }
      })
    ).rejects.toThrow(TeamErrEnum.userNotActive);
    expect(racingCreateSpy).not.toHaveBeenCalled();

    // 3. 初始 0 模型的团队注销仍须走 runModelTransaction 串行化确认空轮（递增目录修订号）
    const emptyTeamId = createEntityId();
    const emptyScope = { scope: ModelScopeEnum.team, teamId: emptyTeamId } as const;
    await expect(cleanupTeamModelsForDeletedTeam({ teamId: emptyTeamId })).resolves.toBeUndefined();
    expect(await catalogRepo.readRevision({ scope: emptyScope })).toBe(1);
  });

  it('serializes 0-model member leave against concurrent first createModel via catalogRevision write conflict so no active private model survives', async () => {
    const {
      owner,
      members: [leavingMember]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);

    let snapshotReadyResolve!: () => void;
    const snapshotReady = new Promise<void>((resolve) => {
      snapshotReadyResolve = resolve;
    });
    let resumeLeaveResolve!: () => void;
    const resumeLeave = new Promise<void>((resolve) => {
      resumeLeaveResolve = resolve;
    });

    let leaveAttempts = 0;
    const leavePromise = runInTransaction(
      async (tx) => {
        leaveAttempts += 1;
        // 在首次尝试建立事务快照（读成员仍 active，模型数为 0）后暂停，让并发 createModel 先建出第 1 个私有模型并提交。
        const current = await teamMemberRepo.findByTeamAndId({
          teamId,
          id: leavingMember.tmbId,
          tx
        });
        expect(current?.status).toBe(TeamMemberStatusEnum.active);
        if (leaveAttempts === 1) {
          snapshotReadyResolve();
          await resumeLeave;
        }
        await deleteMemberTeamModelsInTx({
          teamId,
          tmbId: leavingMember.tmbId,
          tx
        });
        await teamMemberRepo.updateStatusByTeamAndId({
          teamId,
          id: leavingMember.tmbId,
          status: TeamMemberStatusEnum.leave,
          updateTime: new Date(),
          tx
        });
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

    await snapshotReady;
    await createModel({
      channelType: 'team',
      teamId,
      tmbId: leavingMember.tmbId,
      modelData: {
        scope: ModelScopeEnum.team,
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        model: 'concurrent-first-private-model',
        name: 'Concurrent First Private Model',
        isActive: true,
        config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
      }
    });
    resumeLeaveResolve();

    await leavePromise;

    // 首次离职事务因 ai_default_models 写冲突重跑，新快照查到刚建的模型并一并软删
    expect(leaveAttempts).toBeGreaterThanOrEqual(2);
    expect(
      (await teamMemberRepo.findStatusByTeamAndId({ teamId, id: leavingMember.tmbId }))?.status
    ).toBe(TeamMemberStatusEnum.leave);
    expect(
      await aiModelRepo.listSortOrdersInScope({
        scope: { scope: ModelScopeEnum.team, teamId, tmbId: leavingMember.tmbId }
      })
    ).toEqual([]);
    expect(await aiModelRepo.listSortOrdersInScope({ scope: teamScope })).toEqual([]);
  });

  it('skips bounded team cleanup cleanly without calling unbounded list methods when bounded repo methods are unavailable on active dialect', async () => {
    const teamId = createEntityId();
    const aiModelInstance = resolveRepoInstance(AIModelRepoToken);
    const teamMemberInstance = resolveRepoInstance(TeamMemberRepoToken);
    const unboundedModelSpy = vi.spyOn(aiModelInstance, 'listSortOrdersInScope');
    const unboundedMemberSpy = vi.spyOn(teamMemberInstance, 'listIdsByTeam');

    const origModelBatch = aiModelInstance.listIdsBatchInScope;
    const origMemberPage = teamMemberInstance.listIdPageByTeam;
    try {
      Object.defineProperty(aiModelInstance, 'listIdsBatchInScope', {
        value: undefined,
        configurable: true,
        writable: true
      });
      await expect(cleanupTeamModelsForDeletedTeam({ teamId })).resolves.toBeUndefined();
      expect(unboundedModelSpy).not.toHaveBeenCalled();

      Object.defineProperty(aiModelInstance, 'listIdsBatchInScope', {
        value: origModelBatch,
        configurable: true,
        writable: true
      });
      Object.defineProperty(teamMemberInstance, 'listIdPageByTeam', {
        value: undefined,
        configurable: true,
        writable: true
      });
      await expect(cleanupTeamModelsForDeletedTeam({ teamId })).resolves.toBeUndefined();
      expect(unboundedMemberSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(aiModelInstance, 'listIdsBatchInScope', {
        value: origModelBatch,
        configurable: true,
        writable: true
      });
      Object.defineProperty(teamMemberInstance, 'listIdPageByTeam', {
        value: origMemberPage,
        configurable: true,
        writable: true
      });
    }
  });
});
