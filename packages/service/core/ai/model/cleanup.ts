import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import type { AIModelCatalogScope } from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  aiproxyChannelCleanupMQService,
  type AiproxyChannelCleanupJobData,
  type AiproxyChannelCleanupScope
} from '@fastgpt/dal/redis/bullmq';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { getLogger, LogCategories } from '../../../common/logger';
import { aiProxyClient } from '../../../thirdProvider/aiproxy/client';
import { tolerateNotFound } from '../../../thirdProvider/aiproxy/error';
import { getMemberGroupId } from '../../../thirdProvider/aiproxy/group';
import { getAiProxyBaseUrl } from '../config';
import { modelStatusProbeRecordService } from '../modelStatus/recordService';
import { invalidateTeamModelCatalog } from './catalog/cache';
import { incrementModelCatalogRevision } from './catalog/transaction';
import { refreshModelCatalogVersion } from './catalog/version';

const AIPROXY_CHANNEL_DELETE_BATCH_SIZE = 100;
const MAX_AIPROXY_CLEANUP_ROUNDS = 20;
const CHANNEL_CLEANUP_OUTBOX_BATCH_SIZE = 200;

const toCatalogScope = (scope: AiproxyChannelCleanupScope): AIModelCatalogScope =>
  scope.scope === 'system'
    ? { scope: ModelScopeEnum.system }
    : { scope: ModelScopeEnum.team, teamId: normalizeEntityId(String(scope.teamId)) };

const toJobScope = (scope: AIModelCatalogScope): AiproxyChannelCleanupScope =>
  scope.scope === ModelScopeEnum.system
    ? { scope: 'system' }
    : { scope: 'team', teamId: normalizeEntityId(String(scope.teamId)) };

const enqueueAiproxyChannelCleanup = async (data: AiproxyChannelCleanupJobData): Promise<void> => {
  try {
    await aiproxyChannelCleanupMQService.addJob(data);
  } catch (error) {
    getLogger(LogCategories.INFRA.QUEUE).warn('AI Proxy channel cleanup enqueue pending', {
      error,
      scope: data.scope,
      groupId: data.groupId
    });
  }
};

/**
 * 普通删除与 JSON 替换均保留已删除模型的历史元数据，并在同一事务（或独立写）内清理 ACL 和探测历史。
 * 系统模型的 ACL 可分布于多个团队，按全局唯一 modelId 清理，不能只删除操作者所在团队。
 */
export const deleteModelRecords = async (modelIds: string[], tx?: DbSession) => {
  if (modelIds.length === 0) return;
  await injectRepo(AIModelRepoToken).softDeleteByIds({ modelIds, tx });
  await injectRepo(ResourcePermissionRepoToken).deleteByResourceIdsAcrossTeams({
    resourceType: PerResourceTypeEnum.model,
    resourceIds: modelIds.map(String),
    tx
  });
  await modelStatusProbeRecordService.deleteByModelIds({
    modelIds,
    tx
  });
};

/**
 * 幂等清空指定 AI Proxy 分组下的全部渠道，直至重查确认为空：
 * - 未配置 AI Proxy 时直接返回 0；
 * - 有界循环（最多 20 轮）：每轮先 `tolerateNotFound(() => listAll(), [])`，空则确认清空退出；
 * - 非空则按每批 100 条调用 `batchDelete`，并在下一轮重查确认；
 * - 任一 AI Proxy 错误或达最大轮次仍有残留均抛出异常，绝不误结案。
 */
export const deleteAiproxyGroupChannels = async (groupId: string): Promise<number> => {
  if (!getAiProxyBaseUrl()) return 0;
  const normalizedGroupId = groupId.trim();
  if (!normalizedGroupId) return 0;

  const client = aiProxyClient.group(normalizedGroupId).channels;
  let deletedCount = 0;

  for (let round = 0; round < MAX_AIPROXY_CLEANUP_ROUNDS; round += 1) {
    const channels = (await tolerateNotFound(() => client.listAll(), [])) ?? [];
    if (channels.length === 0) {
      return deletedCount;
    }

    const channelIds = Array.from(new Set(channels.map((channel) => channel.id)));
    for (let offset = 0; offset < channelIds.length; offset += AIPROXY_CHANNEL_DELETE_BATCH_SIZE) {
      const batchIds = channelIds.slice(offset, offset + AIPROXY_CHANNEL_DELETE_BATCH_SIZE);
      await client.batchDelete(batchIds);
      deletedCount += batchIds.length;
    }
  }

  throw new Error(
    `AI Proxy channel cleanup for group ${normalizedGroupId} did not converge after ${MAX_AIPROXY_CLEANUP_ROUNDS} rounds`
  );
};

/** 执行单条 AI Proxy 分组清理任务：确认远端分组已清空后再结案 outbox 记录。 */
export const executeAiproxyChannelCleanupJob = async ({
  scope,
  groupId
}: AiproxyChannelCleanupJobData): Promise<number> => {
  const normalizedGroupId = groupId.trim();
  const catalogScope = toCatalogScope(scope);
  const deletedCount = await deleteAiproxyGroupChannels(normalizedGroupId);
  if (normalizedGroupId) {
    await injectRepo(AIModelCatalogRepoToken).acknowledgeChannelCleanups?.({
      scope: catalogScope,
      groupIds: [normalizedGroupId]
    });
  }
  return deletedCount;
};

/** 启动 AI Proxy 渠道清理 BullMQ Worker。 */
export const initAiproxyChannelCleanupWorker = () =>
  aiproxyChannelCleanupMQService.getWorker(async (job) => {
    await executeAiproxyChannelCleanupJob(job.data);
  });

/** 仅遍历有待清理分组的目录作用域并补建清理任务，租约失效时立即中止本轮恢复。 */
export const recoverAiproxyChannelCleanups = async (assertValid: () => void) => {
  const catalogRepo = injectRepo(AIModelCatalogRepoToken);
  if (
    !catalogRepo.iterateScopesWithPendingChannelCleanups ||
    !catalogRepo.listPendingChannelCleanups
  ) {
    return;
  }

  for await (const scope of catalogRepo.iterateScopesWithPendingChannelCleanups()) {
    assertValid();
    const pendingGroupIds = await catalogRepo.listPendingChannelCleanups(scope);
    const jobScope = toJobScope(scope);
    for (const groupId of pendingGroupIds) {
      assertValid();
      await enqueueAiproxyChannelCleanup({
        scope: jobScope,
        groupId
      });
    }
  }
};

/**
 * 成员离职事务内清理其个人私有团队模型，并持久化 AI Proxy 分组清理意图：
 * - 即使该成员在数据库中仅有 0 个模型，仍登记其 AI Proxy 分组，防止孤立渠道残留；
 * - 事务回滚时 outbox 自动回滚且不触发 `afterCommit` 投递；
 * - 提交后非阻塞投递 BullMQ（失败仅记录告警，由 `recoverAiproxyChannelCleanups` 兜底）。
 */
export const deleteMemberTeamModelsInTx = async ({
  teamId,
  tmbId,
  tx
}: {
  teamId: string;
  tmbId: string;
  tx: DbSession;
}): Promise<{ deletedModelIds: string[]; groupId: string }> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const normalizedTmbId = normalizeEntityId(String(tmbId));
  const teamScope = { scope: ModelScopeEnum.team, teamId: normalizedTeamId } as const;

  const memberModels = await injectRepo(AIModelRepoToken).listSortOrdersInScope({
    scope: {
      scope: ModelScopeEnum.team,
      teamId: normalizedTeamId,
      tmbId: normalizedTmbId
    },
    tx
  });
  const deletedModelIds = memberModels.map((item) => item._id);
  if (deletedModelIds.length > 0) {
    await deleteModelRecords(deletedModelIds, tx);
    await incrementModelCatalogRevision({ scope: teamScope, tx });
    tx.afterCommit(() => invalidateTeamModelCatalog(normalizedTeamId));
  }

  const groupId = getMemberGroupId(normalizedTmbId);
  await injectRepo(AIModelCatalogRepoToken).appendPendingChannelCleanups?.({
    scope: teamScope,
    groupIds: [groupId],
    tx
  });
  tx.afterCommit(() =>
    enqueueAiproxyChannelCleanup({
      scope: toJobScope(teamScope),
      groupId
    })
  );

  return { deletedModelIds, groupId };
};

/**
 * 团队注销前清理全部团队模型与本地缓存，并在删除 `team_members` 之前持久化全部成员 AI Proxy 分组清理意图：
 * - 按 200 条分批写入 outbox，确保成员表删除后仍可独立重试与恢复；
 * - 随后非阻塞 `Promise.allSettled` 入队 BullMQ，入队失败仅记录告警不阻断删队主流程。
 */
export const cleanupTeamModelsForDeletedTeam = async ({
  teamId,
  memberTmbIds
}: {
  teamId: string;
  memberTmbIds: readonly string[];
}): Promise<{ deletedModelIds: string[]; groupIds: string[] }> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const teamScope = { scope: ModelScopeEnum.team, teamId: normalizedTeamId } as const;

  const teamModels = await injectRepo(AIModelRepoToken).listSortOrdersInScope({
    scope: teamScope
  });
  const deletedModelIds = teamModels.map((item) => item._id);
  if (deletedModelIds.length > 0) {
    await deleteModelRecords(deletedModelIds);
    await injectRepo(AIModelCatalogRepoToken).incrementRevision({ scope: teamScope });
    await refreshModelCatalogVersion(teamScope);
  }
  invalidateTeamModelCatalog(normalizedTeamId);

  const groupIds = Array.from(
    new Set(
      memberTmbIds
        .map((id) => String(id).trim())
        .filter((id) => id.length > 0)
        .map((id) => getMemberGroupId(id))
    )
  );

  const catalogRepo = injectRepo(AIModelCatalogRepoToken);
  if (catalogRepo.appendPendingChannelCleanups && groupIds.length > 0) {
    for (let offset = 0; offset < groupIds.length; offset += CHANNEL_CLEANUP_OUTBOX_BATCH_SIZE) {
      const batchGroupIds = groupIds.slice(offset, offset + CHANNEL_CLEANUP_OUTBOX_BATCH_SIZE);
      await catalogRepo.appendPendingChannelCleanups({
        scope: teamScope,
        groupIds: batchGroupIds
      });
    }
  }

  if (groupIds.length > 0) {
    const jobScope = toJobScope(teamScope);
    await Promise.allSettled(
      groupIds.map((groupId) =>
        enqueueAiproxyChannelCleanup({
          scope: jobScope,
          groupId
        })
      )
    );
  }

  return { deletedModelIds, groupIds };
};
