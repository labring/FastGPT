import pLimit from 'p-limit';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import {
  AIModelCatalogScopeSchema,
  type AIModelCatalogScope,
  type PendingChannelCleanup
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
const MAX_IMMEDIATE_CLEANUP_WAKEUPS = 20;

/** 将 AI Proxy 渠道 `created_at` 统一归一为毫秒（兼容 10 位秒级与 13 位毫秒级）。 */
const normalizeAiproxyTimestampMs = (raw?: number): number | undefined => {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw < 1e12 ? raw * 1000 : raw;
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

const getPendingChannelCleanupEntry = async ({
  scope,
  groupId
}: {
  scope: AIModelCatalogScope;
  groupId: string;
}): Promise<PendingChannelCleanup | null> => {
  const catalogRepo = injectRepo(AIModelCatalogRepoToken);
  if (catalogRepo.getPendingChannelCleanup) {
    return catalogRepo.getPendingChannelCleanup({ scope, groupId });
  }
  const pending = (await catalogRepo.listPendingChannelCleanups?.(scope)) ?? [];
  return pending.find((entry) => entry.groupId === groupId) ?? null;
};

/**
 * 判断目标成员分组对应的成员与团队当前是否均处于活跃状态：
 * - 活跃（如离职后重新加入复用 `tmbId`）：仅按待办绑定的不可变 `createdAt` 截断清理旧渠道，绝不依赖可变 `updateTime`；
 * - 非活跃（已离职/已删/团队注销中或已删）：清空分组下全部渠道。
 */
const isActiveMemberInActiveTeam = async ({
  scope,
  groupId
}: {
  scope: AIModelCatalogScope;
  groupId: string;
}): Promise<boolean> => {
  if (scope.scope !== ModelScopeEnum.team) return false;
  const memberTmbId = parseTmbIdFromGroupId(groupId);
  if (!memberTmbId) return false;

  const [member, teamActive] = await Promise.all([
    injectRepo(TeamMemberRepoToken).findByTeamAndId({
      teamId: scope.teamId,
      id: memberTmbId
    }),
    injectRepo(TeamRepoToken).existsActiveById({ id: scope.teamId })
  ]);
  return Boolean(teamActive && member?.status === TeamMemberStatusEnum.active);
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
 * - 有界循环（最多 20 轮）：每轮先 `tolerateNotFound(() => listAll(), [])`；
 * - 提供不可变 `createdAtOrBeforeMs`（活跃重入成员场景）时：
 *   - 若存在任一渠道缺少有效 `created_at`，采用 fail-closed 策略立即抛错中止，不误删、不结案；
 *   - 否则仅删除 `channelCreatedAtMs <= createdAtOrBeforeMs` 的离职前旧渠道，保留重入后新建渠道；
 * - 未提供截断时间（成员已离职/已删或团队已注销）时清空分组全部渠道；
 * - 按每批 100 条调用 `batchDelete`，并在下一轮重查确认；任一错误或达最大轮次仍有残留均抛错，绝不误结案。
 */
export const deleteAiproxyGroupChannels = async (
  groupId: string,
  options?: {
    assertValid?: () => void;
    createdAtOrBeforeMs?: number;
  }
): Promise<number> => {
  if (!getAiProxyBaseUrl()) return 0;
  const normalizedGroupId = groupId.trim();
  if (!normalizedGroupId) return 0;

  const { assertValid, createdAtOrBeforeMs } = options ?? {};
  const client = aiProxyClient.group(normalizedGroupId).channels;
  let deletedCount = 0;

  for (let round = 0; round < MAX_AIPROXY_CLEANUP_ROUNDS; round += 1) {
    assertValid?.();
    const channels = (await tolerateNotFound(() => client.listAll(), [])) ?? [];
    let targetChannels = channels;
    if (createdAtOrBeforeMs !== undefined) {
      const missingTimestampChannel = channels.find(
        (channel) => normalizeAiproxyTimestampMs(channel.created_at) === undefined
      );
      if (missingTimestampChannel) {
        throw new Error(
          `AI Proxy channel cleanup for active member group ${normalizedGroupId} aborted: channel ${missingTimestampChannel.id} is missing a valid created_at timestamp`
        );
      }
      targetChannels = channels.filter((channel) => {
        const createdAtMs = normalizeAiproxyTimestampMs(channel.created_at);
        return createdAtMs !== undefined && createdAtMs <= createdAtOrBeforeMs;
      });
    }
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
 * 在成员渠道创建锁保护下按单分组窄投影读取 outbox 并排空目标渠道：
 * - 若成员已重入且团队活跃，按待办绑定的不可变 `entry.createdAt` 仅清旧渠道，缺失 `created_at` 时 fail-closed 保留待办；
 * - 若成员已离职/已删或团队已注销，清空分组全部渠道；
 * - 确认清空后按 `maxCreatedAt: entry.createdAt` 结案，避免误抹并发写入的更新二次离职待办。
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
  const entry = await getPendingChannelCleanupEntry({
    scope: parsedScope,
    groupId: normalizedGroupId
  });
  if (!entry) {
    return 0;
  }

  assertValid?.();
  const activeMember = await isActiveMemberInActiveTeam({
    scope: parsedScope,
    groupId: normalizedGroupId
  });
  const deletedCount = await deleteAiproxyGroupChannels(normalizedGroupId, {
    assertValid,
    createdAtOrBeforeMs: activeMember ? entry.createdAt : undefined
  });
  assertValid?.();
  await injectRepo(AIModelCatalogRepoToken).acknowledgeChannelCleanups?.({
    scope: parsedScope,
    entries: [{ groupId: normalizedGroupId, maxCreatedAt: entry.createdAt }]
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

/** 供渠道创建后主库复核使用：判断指定团队成员当前是否存在未结案的 AI Proxy 清理待办。 */
export const hasPendingMemberChannelCleanup = async ({
  teamId,
  tmbId
}: {
  teamId: string;
  tmbId: string;
}): Promise<boolean> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const groupId = getMemberGroupId(tmbId);
  const entry = await getPendingChannelCleanupEntry({
    scope: { scope: ModelScopeEnum.team, teamId: normalizedTeamId },
    groupId
  });
  return entry !== null;
};

/** 启动 AI Proxy 渠道清理 BullMQ Worker。 */
export const initAiproxyChannelCleanupWorker = () =>
  aiproxyChannelCleanupMQService.getWorker(async (job) => {
    await executeAiproxyChannelCleanupJob(job.data);
  });

/** 仅遍历有待清理分组的目录作用域并补建清理任务；单目录损坏隔离告警，租约失效时立即中止本轮恢复。 */
export const recoverAiproxyChannelCleanups = async (assertValid: () => void) => {
  const catalogRepo = injectRepo(AIModelCatalogRepoToken);
  if (
    !catalogRepo.iterateScopesWithPendingChannelCleanups ||
    !catalogRepo.listPendingChannelCleanups
  ) {
    return;
  }

  const logger = getLogger(LogCategories.INFRA.QUEUE);
  for await (const scope of catalogRepo.iterateScopesWithPendingChannelCleanups()) {
    assertValid();
    let pendingEntries: PendingChannelCleanup[];
    try {
      pendingEntries = await catalogRepo.listPendingChannelCleanups(scope);
    } catch (error) {
      // 读库阶段失租必须立即抛出中止本轮，绝不继续读取后续团队。
      assertValid();
      logger.error('Failed to read pending AI Proxy channel cleanups for scope', {
        scope,
        error
      });
      continue;
    }
    for (const entry of pendingEntries) {
      assertValid();
      await enqueueAiproxyChannelCleanup({
        scope,
        groupId: entry.groupId
      });
    }
  }
};

/**
 * 外传事务提交后的短临界区补偿：在 `withMemberChannelCreateLock` 锁内主库复核成员仍非活跃时，
 * 单调推进 `pendingChannelCleanups.createdAt` 后再入队，关闭「外传 tx 返回 → 提交」微窗口内
 * 刚完成建渠的在途请求；若成员已重邀恢复活跃则不推进截止时间，避免误删重邀后新渠道。
 */
const advanceCutoffAndEnqueueAfterExternalTxCommit = async ({
  teamScope,
  tmbId,
  groupId
}: {
  teamScope: Extract<AIModelCatalogScope, { scope: ModelScopeEnum.team }>;
  tmbId: string;
  groupId: string;
}): Promise<void> => {
  try {
    await withMemberChannelCreateLock({
      tmbId,
      fn: async () => {
        if (!(await isActiveMemberInActiveTeam({ scope: teamScope, groupId }))) {
          await injectRepo(AIModelCatalogRepoToken).appendPendingChannelCleanups?.({
            scope: teamScope,
            entries: [{ groupId, createdAt: Date.now() }]
          });
        }
      }
    });
  } catch (error) {
    getLogger(LogCategories.INFRA.QUEUE).warn(
      'AI Proxy channel cleanup post-commit cutoff advance skipped',
      { error, scope: teamScope, groupId }
    );
  }
  await enqueueAiproxyChannelCleanup({
    scope: teamScope,
    groupId
  });
};

/**
 * 成员离职事务内清理其个人私有团队模型，同步登记模型失效扫描与 AI Proxy 分组清理意图：
 * - 调用方必须在外层通过 `withMemberChannelCreateLock({ tmbId })` 与 `createChannel` 串行化
 *   （本函数内不重复加锁以避免非重入锁死锁）；
 * - 外传 `tx` 入口可传 `advanceCutoffAfterCommit: true`，在提交后异步 fire-and-forget 回调内
 *   补一次短锁推进截止时间（仅当成员仍非活跃），关闭外部事务返回到提交之间的微窗口；
 * - 即使该成员在数据库中仅有 0 个模型，仍登记其 AI Proxy 分组及不可变 `createdAt`，防止孤立渠道残留；
 * - 事务回滚时模型软删、失效扫描与渠道清理 outbox 一起回滚，不触发 `afterCommit`；
 * - 提交后 `afterCommit` 回调同步返回 `void`（fire-and-forget），绝不阻塞后续登出等回调。
 */
export const deleteMemberTeamModelsInTx = async ({
  teamId,
  tmbId,
  tx,
  advanceCutoffAfterCommit = false
}: {
  teamId: string;
  tmbId: string;
  tx: DbSession;
  advanceCutoffAfterCommit?: boolean;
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
    entries: [{ groupId, createdAt: Date.now() }],
    tx
  });
  tx.afterCommit(() => {
    if (advanceCutoffAfterCommit) {
      void advanceCutoffAndEnqueueAfterExternalTxCommit({
        teamScope,
        tmbId: normalizedTmbId,
        groupId
      });
      return;
    }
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
 *   并按 `listIdsBatchInScope(limit: 200)` 命中 `fg_ai_model_team_active_id` 顺序读取，不在内存跨页累积模型 ID；
 * - 成员按 `listIdPageByTeam(limit: 200)` 游标逐页读取，每页立即落 outbox 后释放；
 * - 即时异步唤醒受 `MAX_IMMEDIATE_CLEANUP_WAKEUPS`（20）与 `pLimit(5)` 双重上限约束，超出部分由 `recoverAiproxyChannelCleanups` 兜底消费。
 */
export const cleanupTeamModelsForDeletedTeam = async ({
  teamId
}: {
  teamId: string;
}): Promise<void> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const teamScope = { scope: ModelScopeEnum.team, teamId: normalizedTeamId } as const;
  const aiModelRepo = injectRepo(AIModelRepoToken);

  while (true) {
    const deletedCount = await runModelTransaction(teamScope, async (tx) => {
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
        return 0;
      }
      await deleteModelRecords(ids, tx);
      return ids.length;
    });
    if (deletedCount === 0) {
      break;
    }
  }
  invalidateTeamModelCatalog(normalizedTeamId);

  const catalogRepo = injectRepo(AIModelCatalogRepoToken);
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  const limit = pLimit(CHANNEL_CLEANUP_ENQUEUE_CONCURRENCY);
  const createdAt = Date.now();
  let scheduledWakeups = 0;

  const persistAndSchedulePage = async (rawTmbIds: readonly string[]) => {
    const pageGroupIds = new Set<string>();
    const entries: PendingChannelCleanup[] = [];
    for (const rawId of rawTmbIds) {
      const trimmed = String(rawId).trim();
      if (!trimmed) continue;
      const groupId = getMemberGroupId(trimmed);
      if (pageGroupIds.has(groupId)) continue;
      pageGroupIds.add(groupId);
      entries.push({ groupId, createdAt });
    }
    if (entries.length === 0) return;

    if (catalogRepo.appendPendingChannelCleanups) {
      await catalogRepo.appendPendingChannelCleanups({
        scope: teamScope,
        entries
      });
    }

    const remainingWakeupBudget = MAX_IMMEDIATE_CLEANUP_WAKEUPS - scheduledWakeups;
    if (remainingWakeupBudget <= 0) return;

    const wakeEntries = entries.slice(0, remainingWakeupBudget);
    scheduledWakeups += wakeEntries.length;
    void Promise.allSettled(
      wakeEntries.map((entry) =>
        limit(() =>
          enqueueAiproxyChannelCleanup({
            scope: teamScope,
            groupId: entry.groupId
          })
        )
      )
    );
  };

  if (teamMemberRepo.listIdPageByTeam) {
    let afterId: string | undefined;
    while (true) {
      const page = await teamMemberRepo.listIdPageByTeam({
        teamId: normalizedTeamId,
        afterId,
        limit: CHANNEL_CLEANUP_OUTBOX_BATCH_SIZE
      });
      if (page.items.length > 0) {
        await persistAndSchedulePage(page.items);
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
      await persistAndSchedulePage(
        allMemberIds.slice(offset, offset + CHANNEL_CLEANUP_OUTBOX_BATCH_SIZE)
      );
    }
  }
};
