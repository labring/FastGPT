import pLimit from 'p-limit';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import {
  AIModelCatalogScopeSchema,
  type AIModelCatalogScope
} from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  aiproxyChannelCleanupMQService,
  type AiproxyChannelCleanupJobData
} from '@fastgpt/dal/redis/bullmq/services/aiproxyChannelCleanup';
import { getModelIssueScanTiming } from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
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

/** 判断 AI Proxy 渠道 `created_at` 是否确认早于截断点（兼容 10 位秒级与 13 位毫秒级，秒级对齐整秒保守处理）。 */
const isChannelCreatedBeforeCutoff = (
  rawCreatedAt: number | undefined,
  cutoffMs: number
): boolean => {
  if (typeof rawCreatedAt !== 'number' || !Number.isFinite(rawCreatedAt) || rawCreatedAt <= 0) {
    return false;
  }
  if (rawCreatedAt < 1e12) {
    return rawCreatedAt * 1000 < Math.floor(cutoffMs / 1000) * 1000;
  }
  return rawCreatedAt < cutoffMs;
};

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

const isPendingChannelCleanup = async ({
  scope,
  groupId
}: {
  scope: AIModelCatalogScope;
  groupId: string;
}): Promise<boolean> => {
  const catalogRepo = injectRepo(AIModelCatalogRepoToken);
  if (catalogRepo.hasPendingChannelCleanup) {
    return catalogRepo.hasPendingChannelCleanup({ scope, groupId });
  }
  const pending = (await catalogRepo.listPendingChannelCleanups?.(scope)) ?? [];
  return pending.includes(groupId);
};

/**
 * 解析成员分组清理的时间截断点（仅在滚动升级混跑或重入场景生效）：
 * - 若成员已离职/不存在或团队已删/标记删除，返回 `undefined`（清空该分组下全部渠道）；
 * - 若成员已重入恢复 `active` 且所属团队活跃，返回成员 `updateTime`（回落 `createTime`）作为截断点，
 *   仅删除确认早于该时间点的历史旧渠道，保留重入后（含滚动升级旧实例）新建渠道。
 */
const resolveMemberRejoinCutoffMs = async ({
  scope,
  groupId
}: {
  scope: AIModelCatalogScope;
  groupId: string;
}): Promise<number | undefined> => {
  if (scope.scope !== ModelScopeEnum.team) return undefined;
  const memberTmbId = parseTmbIdFromGroupId(groupId);
  if (!memberTmbId) return undefined;

  const [member, teamActive] = await Promise.all([
    injectRepo(TeamMemberRepoToken).findByTeamAndId({
      teamId: scope.teamId,
      id: memberTmbId
    }),
    injectRepo(TeamRepoToken).existsActiveById({ id: scope.teamId })
  ]);
  if (!teamActive || member?.status !== TeamMemberStatusEnum.active) {
    return undefined;
  }
  const updateMs = member.updateTime?.getTime();
  if (updateMs !== undefined && Number.isFinite(updateMs) && updateMs > 0) {
    return updateMs;
  }
  const createMs = member.createTime.getTime();
  return Number.isFinite(createMs) && createMs > 0 ? createMs : 0;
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
 * 幂等清空指定 AI Proxy 分组下的目标渠道，直至重查确认无残留：
 * - 未配置 AI Proxy 时直接返回 0；
 * - 有界循环（最多 20 轮）：每轮先 `tolerateNotFound(() => listAll(), [])`，无待删渠道则确认退出；
 * - 提供 `createdBeforeMs` 时仅删除 `created_at < createdBeforeMs` 的历史旧渠道，保守保留重入后新建渠道；
 * - 按每批 100 条调用 `batchDelete`，并在下一轮重查确认；任一错误或达最大轮次仍有残留均抛错，绝不误结案。
 */
export const deleteAiproxyGroupChannels = async (
  groupId: string,
  options?: {
    assertValid?: () => void;
    createdBeforeMs?: number;
  }
): Promise<number> => {
  if (!getAiProxyBaseUrl()) return 0;
  const normalizedGroupId = groupId.trim();
  if (!normalizedGroupId) return 0;

  const { assertValid, createdBeforeMs } = options ?? {};
  const client = aiProxyClient.group(normalizedGroupId).channels;
  let deletedCount = 0;

  for (let round = 0; round < MAX_AIPROXY_CLEANUP_ROUNDS; round += 1) {
    assertValid?.();
    const channels = (await tolerateNotFound(() => client.listAll(), [])) ?? [];
    const targetChannels =
      createdBeforeMs === undefined
        ? channels
        : channels.filter((channel) =>
            isChannelCreatedBeforeCutoff(channel.created_at, createdBeforeMs)
          );
    if (targetChannels.length === 0) {
      return deletedCount;
    }

    const channelIds = Array.from(new Set(targetChannels.map((channel) => channel.id)));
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
 * 在成员渠道创建锁保护下按单分组存在性核验 outbox 并排空目标渠道：
 * - 使用 `hasPendingChannelCleanup` 仅查目标分组，不反序列化整队 outbox 数组；
 * - 若该成员已重入且团队活跃，仅清早于重入时间的旧渠道并结案，保留重入后新建渠道（含滚动升级场景）；
 * - 若成员仍离职/已删或团队已注销，清空分组全部渠道并结案。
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
  if (!(await isPendingChannelCleanup({ scope: parsedScope, groupId: normalizedGroupId }))) {
    return 0;
  }

  assertValid?.();
  const createdBeforeMs = await resolveMemberRejoinCutoffMs({
    scope: parsedScope,
    groupId: normalizedGroupId
  });
  const deletedCount = await deleteAiproxyGroupChannels(normalizedGroupId, {
    assertValid,
    createdBeforeMs
  });
  assertValid?.();
  await injectRepo(AIModelCatalogRepoToken).acknowledgeChannelCleanups?.({
    scope: parsedScope,
    groupIds: [normalizedGroupId]
  });
  return deletedCount;
};

/**
 * 供团队成员新建渠道在 `withMemberChannelCreateLock` 锁内调用：
 * 若重入复用 `tmbId` 的成员存在未结案的离职清理待办，先就地清空历史旧渠道并结案 outbox，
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
 * 团队注销前按有界分批事务清理全部团队模型，并在删除 `team_members` 之前按游标逐页持久化全部成员 AI Proxy 分组：
 * - 每轮（含最终确认空轮）均经 `runModelTransaction` 与 `createModel`/`createModelsFromTemplates` 共用目录串行化，
 *   并按 `listIdsBatchInScope(limit: 200)` 真分页读取，绝不重复全拉剩余模型；
 * - 成员按 `listIdPageByTeam(limit: 200)` 游标逐页读取，每页立即落 outbox 并以 `pLimit(5)` fire-and-forget 异步唤醒队列。
 */
export const cleanupTeamModelsForDeletedTeam = async ({
  teamId,
  memberTmbIds
}: {
  teamId: string;
  /** 可选显式成员 ID 列表；缺省时通过 `TeamMemberRepoToken.listIdPageByTeam` 按 200 条游标分页流式读取。 */
  memberTmbIds?: readonly string[];
}): Promise<{ deletedModelIds: string[]; groupIds: string[] }> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const teamScope = { scope: ModelScopeEnum.team, teamId: normalizedTeamId } as const;
  const aiModelRepo = injectRepo(AIModelRepoToken);
  const deletedModelIds: string[] = [];

  while (true) {
    const batchIds = await runModelTransaction(teamScope, async (tx) => {
      const ids = aiModelRepo.listIdsBatchInScope
        ? await aiModelRepo.listIdsBatchInScope({
            scope: teamScope,
            limit: TEAM_MODEL_CLEANUP_BATCH_SIZE,
            tx
          })
        : (await aiModelRepo.listSortOrdersInScope({ scope: teamScope, tx }))
            .slice(0, TEAM_MODEL_CLEANUP_BATCH_SIZE)
            .map((item) => item._id);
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

  const catalogRepo = injectRepo(AIModelCatalogRepoToken);
  const limit = pLimit(CHANNEL_CLEANUP_ENQUEUE_CONCURRENCY);
  const seenGroupIds = new Set<string>();
  const groupIds: string[] = [];

  const persistAndScheduleGroupBatch = async (rawTmbIds: readonly string[]) => {
    const batchGroupIds: string[] = [];
    for (const rawId of rawTmbIds) {
      const trimmed = String(rawId).trim();
      if (!trimmed) continue;
      const groupId = getMemberGroupId(trimmed);
      if (seenGroupIds.has(groupId)) continue;
      seenGroupIds.add(groupId);
      batchGroupIds.push(groupId);
    }
    if (batchGroupIds.length === 0) return;

    groupIds.push(...batchGroupIds);
    if (catalogRepo.appendPendingChannelCleanups) {
      await catalogRepo.appendPendingChannelCleanups({
        scope: teamScope,
        groupIds: batchGroupIds
      });
    }
    void Promise.allSettled(
      batchGroupIds.map((groupId) =>
        limit(() =>
          enqueueAiproxyChannelCleanup({
            scope: teamScope,
            groupId
          })
        )
      )
    );
  };

  if (memberTmbIds !== undefined) {
    for (
      let offset = 0;
      offset < memberTmbIds.length;
      offset += CHANNEL_CLEANUP_OUTBOX_BATCH_SIZE
    ) {
      await persistAndScheduleGroupBatch(
        memberTmbIds.slice(offset, offset + CHANNEL_CLEANUP_OUTBOX_BATCH_SIZE)
      );
    }
  } else {
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    if (teamMemberRepo.listIdPageByTeam) {
      let afterId: string | undefined;
      while (true) {
        const page = await teamMemberRepo.listIdPageByTeam({
          teamId: normalizedTeamId,
          afterId,
          limit: CHANNEL_CLEANUP_OUTBOX_BATCH_SIZE
        });
        if (page.items.length > 0) {
          await persistAndScheduleGroupBatch(page.items);
        }
        if (!page.nextCursor) {
          break;
        }
        afterId = page.nextCursor;
      }
    } else {
      const allMemberIds = await teamMemberRepo.listIdsByTeam({ teamId: normalizedTeamId });
      for (
        let offset = 0;
        offset < allMemberIds.length;
        offset += CHANNEL_CLEANUP_OUTBOX_BATCH_SIZE
      ) {
        await persistAndScheduleGroupBatch(
          allMemberIds.slice(offset, offset + CHANNEL_CLEANUP_OUTBOX_BATCH_SIZE)
        );
      }
    }
  }

  return { deletedModelIds, groupIds };
};
