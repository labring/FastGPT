import pLimit from 'p-limit';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import {
  AIModelCatalogScopeSchema,
  type AIModelCatalogScope
} from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  aiproxyChannelCleanupMQService,
  type AiproxyChannelCleanupJobData
} from '@fastgpt/dal/redis/bullmq/services/aiproxyChannelCleanup';
import { getModelIssueScanTiming } from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { getLogger, LogCategories } from '../../../common/logger';
import { aiProxyClient } from '../../../thirdProvider/aiproxy/client';
import { tolerateNotFound } from '../../../thirdProvider/aiproxy/error';
import { getMemberGroupId, parseTmbIdFromGroupId } from '../../../thirdProvider/aiproxy/group';
import { getAiProxyBaseUrl } from '../config';
import { modelStatusProbeRecordService } from '../modelStatus/recordService';
import { invalidateTeamModelCatalog } from './catalog/cache';
import { incrementModelCatalogRevision, runModelTransaction } from './catalog/transaction';
import { withMemberChannelCreateLock } from './channel/lock';
import { collectModelStatusChange, deliverModelIssueScans } from './issueScan';

const AIPROXY_CHANNEL_DELETE_BATCH_SIZE = 100;
const MAX_AIPROXY_CLEANUP_ROUNDS = 20;
const TEAM_MODEL_CLEANUP_BATCH_SIZE = 200;
const CHANNEL_CLEANUP_OUTBOX_BATCH_SIZE = 200;
const CHANNEL_CLEANUP_ENQUEUE_CONCURRENCY = 5;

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
 * 普通删除、JSON 替换与生命周期清理均保留已删除模型的历史元数据，并在同一事务内原子清理 ACL 和探测历史。
 * 系统模型的 ACL 可分布于多个团队，按全局唯一 modelId 清理，不能只删除操作者所在团队。
 */
export const deleteModelRecords = async (modelIds: string[], tx: DbSession) => {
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
export const deleteAiproxyGroupChannels = async (
  groupId: string,
  assertValid?: () => void
): Promise<number> => {
  if (!getAiProxyBaseUrl()) return 0;
  const normalizedGroupId = groupId.trim();
  if (!normalizedGroupId) return 0;

  const client = aiProxyClient.group(normalizedGroupId).channels;
  let deletedCount = 0;

  for (let round = 0; round < MAX_AIPROXY_CLEANUP_ROUNDS; round += 1) {
    assertValid?.();
    const channels = (await tolerateNotFound(() => client.listAll(), [])) ?? [];
    if (channels.length === 0) {
      return deletedCount;
    }

    const channelIds = Array.from(new Set(channels.map((channel) => channel.id)));
    for (let offset = 0; offset < channelIds.length; offset += AIPROXY_CHANNEL_DELETE_BATCH_SIZE) {
      assertValid?.();
      const batchIds = channelIds.slice(offset, offset + AIPROXY_CHANNEL_DELETE_BATCH_SIZE);
      await client.batchDelete(batchIds);
      deletedCount += batchIds.length;
    }
  }

  throw new Error(
    `AI Proxy channel cleanup for group ${normalizedGroupId} did not converge after ${MAX_AIPROXY_CLEANUP_ROUNDS} rounds`
  );
};

/**
 * 在成员渠道创建锁保护内核验 outbox 并排空指定分组：
 * - 若 outbox 中已无该分组（例如已由先前任务或成员重新加入前的就地排空结案），直接幂等返回 0，绝不误删新渠道；
 * - 确认仍在待办后删除远端渠道并结案 outbox。
 */
const drainPendingChannelCleanupLocked = async ({
  scope,
  groupId,
  assertValid
}: {
  scope: AIModelCatalogScope;
  groupId: string;
  assertValid?: () => void;
}): Promise<number> => {
  const normalizedGroupId = groupId.trim();
  if (!normalizedGroupId) return 0;

  const parsedScope = AIModelCatalogScopeSchema.parse(scope);
  const catalogRepo = injectRepo(AIModelCatalogRepoToken);
  const pending = (await catalogRepo.listPendingChannelCleanups?.(parsedScope)) ?? [];
  if (!pending.includes(normalizedGroupId)) {
    return 0;
  }

  assertValid?.();
  const deletedCount = await deleteAiproxyGroupChannels(normalizedGroupId, assertValid);
  assertValid?.();
  await catalogRepo.acknowledgeChannelCleanups?.({
    scope: parsedScope,
    groupIds: [normalizedGroupId]
  });
  return deletedCount;
};

/**
 * 供团队成员新建渠道在 `withMemberChannelCreateLock` 锁内调用：
 * 若重新加入复用 `tmbId` 的成员仍存在历史未结案的离职清理待办，先就地清空旧渠道并结案 outbox，
 * 避免新渠道创建后被延迟到达的旧清理任务误删。
 */
export const drainPendingMemberChannelCleanup = async ({
  teamId,
  tmbId,
  assertValid
}: {
  teamId: string;
  tmbId: string;
  assertValid?: () => void;
}): Promise<number> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const groupId = getMemberGroupId(tmbId);
  return drainPendingChannelCleanupLocked({
    scope: { scope: ModelScopeEnum.team, teamId: normalizedTeamId },
    groupId,
    assertValid
  });
};

/** 执行单条 AI Proxy 分组清理任务：成员分组复用 `withMemberChannelCreateLock` 与新建渠道串行化，确认待办且清空后再结案。 */
export const executeAiproxyChannelCleanupJob = async ({
  scope,
  groupId
}: AiproxyChannelCleanupJobData): Promise<number> => {
  const normalizedGroupId = groupId.trim();
  if (!normalizedGroupId) return 0;

  const parsedScope = AIModelCatalogScopeSchema.parse(scope);
  const memberTmbId = parseTmbIdFromGroupId(normalizedGroupId);
  if (memberTmbId) {
    return withMemberChannelCreateLock({
      tmbId: memberTmbId,
      fn: ({ assertValid }) =>
        drainPendingChannelCleanupLocked({
          scope: parsedScope,
          groupId: normalizedGroupId,
          assertValid
        })
    });
  }

  return drainPendingChannelCleanupLocked({
    scope: parsedScope,
    groupId: normalizedGroupId
  });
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
    for (const groupId of pendingGroupIds) {
      assertValid();
      await enqueueAiproxyChannelCleanup({
        scope,
        groupId
      });
    }
  }
};

/**
 * 成员离职事务内清理其个人私有团队模型，同步登记模型失效扫描与 AI Proxy 分组清理意图：
 * - 即使该成员在数据库中仅有 0 个模型，仍登记其 AI Proxy 分组，防止孤立渠道残留；
 * - 事务回滚时模型软删、失效扫描与渠道清理 outbox 一起回滚，不触发 `afterCommit`；
 * - 提交后 `afterCommit` 回调同步返回 `void`（fire-and-forget），绝不阻塞后续登出等回调。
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
  const memberScope = {
    scope: ModelScopeEnum.team,
    teamId: normalizedTeamId,
    tmbId: normalizedTmbId
  } as const;

  const aiModelRepo = injectRepo(AIModelRepoToken);
  const catalogRepo = injectRepo(AIModelCatalogRepoToken);
  const memberModels = await aiModelRepo.listSortOrdersInScope({
    scope: memberScope,
    tx
  });
  const deletedModelIds = memberModels.map((item) => item._id);
  if (deletedModelIds.length > 0) {
    const statusSummaries = await aiModelRepo.listStatusSummariesByIdsInScope({
      modelIds: deletedModelIds,
      scope: memberScope,
      tx
    });
    await deleteModelRecords(deletedModelIds, tx);
    const revision = await incrementModelCatalogRevision({ scope: teamScope, tx });
    const issueChanges = statusSummaries.flatMap((record) =>
      collectModelStatusChange({
        modelId: record._id,
        modelScope: teamScope.scope,
        revision,
        before: record,
        after: null
      })
    );
    if (issueChanges.length > 0) {
      await catalogRepo.appendPendingIssueScan({
        scope: teamScope,
        batch: { revision, ...getModelIssueScanTiming(), changes: issueChanges },
        tx
      });
      tx.afterCommit(() => {
        void deliverModelIssueScans(teamScope);
      });
    }
    tx.afterCommit(() => invalidateTeamModelCatalog(normalizedTeamId));
  }

  const groupId = getMemberGroupId(normalizedTmbId);
  await catalogRepo.appendPendingChannelCleanups?.({
    scope: teamScope,
    groupIds: [groupId],
    tx
  });
  tx.afterCommit(() => {
    void enqueueAiproxyChannelCleanup({
      scope: teamScope,
      groupId
    });
  });

  return { deletedModelIds, groupId };
};

/**
 * 团队注销前按有界分批事务清理全部团队模型，并在删除 `team_members` 之前持久化全部成员 AI Proxy 分组清理意图：
 * - 模型每批 200 条复用 `runModelTransaction` 原子提交（软删 + ACL + 探测记录 + 修订号），失败批次完整回滚可重试；
 * - 成员分组按 200 条分批持久化 outbox，随后以 `pLimit(5)` fire-and-forget 异步唤醒队列，不阻塞删队团队锁。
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
  const aiModelRepo = injectRepo(AIModelRepoToken);
  const deletedModelIds: string[] = [];

  while (true) {
    // 预检仍有活跃模型后再开启目录事务，避免 0 模型团队或末批收尾空增修订号。
    const remaining = await aiModelRepo.listSortOrdersInScope({ scope: teamScope });
    if (remaining.length === 0) {
      break;
    }

    const batchIds = await runModelTransaction(teamScope, async (tx) => {
      const txModels = await aiModelRepo.listSortOrdersInScope({ scope: teamScope, tx });
      const ids = txModels.slice(0, TEAM_MODEL_CLEANUP_BATCH_SIZE).map((item) => item._id);
      if (ids.length === 0) {
        return [];
      }
      await deleteModelRecords(ids, tx);
      return ids;
    });
    if (batchIds.length === 0) {
      break;
    }
    deletedModelIds.push(...batchIds);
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
    const limit = pLimit(CHANNEL_CLEANUP_ENQUEUE_CONCURRENCY);
    void Promise.allSettled(
      groupIds.map((groupId) =>
        limit(() =>
          enqueueAiproxyChannelCleanup({
            scope: teamScope,
            groupId
          })
        )
      )
    );
  }

  return { deletedModelIds, groupIds };
};
