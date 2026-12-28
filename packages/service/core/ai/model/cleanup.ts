import pLimit from 'p-limit';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { getModelIssueScanTiming } from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { getLogger, LogCategories } from '../../../common/logger';
import { aiProxyClient } from '../../../thirdProvider/aiproxy/client';
import { getMemberGroupId } from '../../../thirdProvider/aiproxy/group';
import { getAiProxyBaseUrl } from '../config';
import { modelStatusProbeRecordService } from '../modelStatus/recordService';
import { invalidateTeamModelCatalog } from './catalog/cache';
import { incrementModelCatalogRevision, runModelTransaction } from './catalog/transaction';
import { withMemberChannelCreateLock } from './channel/lock';
import { collectModelStatusChange, deliverModelIssueScans } from './issueScan';

const AIPROXY_CHANNEL_DELETE_BATCH_SIZE = 100;
const MAX_AIPROXY_CLEANUP_ROUNDS = 20;
const TEAM_MODEL_CLEANUP_BATCH_SIZE = 200;
const TEAM_MEMBER_CLEANUP_PAGE_SIZE = 200;
const TEAM_CHANNEL_CLEANUP_CONCURRENCY = 5;

const logger = getLogger(LogCategories.MODULE.AI.MODEL);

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
 * 幂等同步清空指定 AI Proxy 分组下的全部渠道，直至重查确认 0 残留：
 * - 未配置 AI Proxy 时直接返回 0；
 * - 最多 20 轮循环：每轮直接调用 `client.listAll()`（仅 page===1 的真实 HTTP 404 返回空数组，HTTP 500 含 `record not found` 绝不静默放行），空即退出，否则按每批 100 条调用 `batchDelete`；
 * - 任一 AI Proxy 错误或达最大轮次仍有残留均抛错中止。
 */
export const deleteAiproxyGroupChannels = async (
  groupId: string,
  options?: {
    assertValid?: () => void;
  }
): Promise<number> => {
  if (!getAiProxyBaseUrl()) return 0;
  const normalizedGroupId = groupId.trim();
  if (!normalizedGroupId) return 0;

  const { assertValid } = options ?? {};
  const client = aiProxyClient.group(normalizedGroupId).channels;
  let deletedCount = 0;

  for (let round = 0; round < MAX_AIPROXY_CLEANUP_ROUNDS; round += 1) {
    assertValid?.();
    const channels = await client.listAll();
    // 末次 listAll 返回空数组前可能发生租约失效，退出前必须再复核执行权。
    assertValid?.();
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
 * 成员离职事务内清理其个人私有团队模型，并同步登记模型失效扫描与目录缓存失效：
 * - 调用方（或外层事务编排层）须在事务外按 `withMemberChannelCreateLock({ tmbId })` 同步清空 AI Proxy 分组
 *   并持锁覆盖至事务提交完毕（本函数内不重复加锁以免非重入锁死锁）；
 * - 事务回滚时模型软删、ACL/探测清理与失效扫描一起回滚，不触发 `afterCommit`。
 */
export const deleteMemberTeamModelsInTx = async ({
  teamId,
  tmbId,
  tx
}: {
  teamId: string;
  tmbId: string;
  tx: DbSession;
}): Promise<{ deletedModelIds: string[] }> => {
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
  // 即使离职快照中仅有 0 个模型，仍须在同一事务内写入团队目录修订号，
  // 与并发的 createModel / createModelsFromTemplates 经 ai_default_models 写冲突串行化，
  // 防止离职事务与首次建模型同时提交并在离职后遗留活跃私有模型。
  const revision = await incrementModelCatalogRevision({ scope: teamScope, tx });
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

  return { deletedModelIds };
};

/**
 * 团队注销阶段一（纯 DB，可在 `withTeamLock` 内执行）：
 * - 仅消费有界查询 `listIdsBatchInScope(200)` + `runModelTransaction` 软删团队模型、同批 ACL 与探测记录（含空确认轮）；
 * - 若当前方言尚未适配 `listIdsBatchInScope`（如 OceanBase 独立适配 PR 落地前的过渡窗口），记录告警并跳过而不回退无界全量查询，
 *   确保过渡期原有团队注销流程保持可用。
 */
export const cleanupTeamModelRecordsForDeletedTeam = async ({
  teamId,
  assertTeamLockValid
}: {
  teamId: string;
  assertTeamLockValid?: () => void;
}): Promise<void> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const teamScope = { scope: ModelScopeEnum.team, teamId: normalizedTeamId } as const;
  const aiModelRepo = injectRepo(AIModelRepoToken);
  if (!aiModelRepo.listIdsBatchInScope) {
    logger.warn(
      'Skipping bounded team model cleanup: AIModelRepository.listIdsBatchInScope is not yet implemented for active dialect',
      { teamId: normalizedTeamId }
    );
    return;
  }
  const listIdsBatchInScope = aiModelRepo.listIdsBatchInScope.bind(aiModelRepo);

  while (true) {
    assertTeamLockValid?.();
    const deletedCount = await runModelTransaction(teamScope, async (tx) => {
      const ids = await listIdsBatchInScope({
        scope: teamScope,
        limit: TEAM_MODEL_CLEANUP_BATCH_SIZE,
        tx
      });
      if (ids.length === 0) {
        assertTeamLockValid?.();
        return 0;
      }
      await deleteModelRecords(ids, tx);
      assertTeamLockValid?.();
      return ids.length;
    });
    if (deletedCount === 0) {
      break;
    }
  }
  invalidateTeamModelCatalog(normalizedTeamId);
  assertTeamLockValid?.();
};

/**
 * 团队注销阶段二（**完全在 `withTeamLock` 之外执行**，不阻塞任何团队操作，也不在租约保护区内等待 AI Proxy HTTP）：
 * - 仅消费有界游标分页 `listIdPageByTeam(200)`，并发 ≤ 5；
 * - 对每个成员先短进短出 `withMemberChannelCreateLock` 作为内存/分布式屏障（0 HTTP，仅等待 `deleteTime` 落库前已进入的在途 `createChannel` 释放锁；
 *   由于 `teams.deleteTime` 已持久落库且不可逆，屏障之后的新 `createChannel` 均会被活跃校验拦截），释放成员锁后再无锁同步执行 `deleteAiproxyGroupChannels`；
 * - 若当前方言尚未适配 `listIdPageByTeam`，记录告警并跳过而不回退无界全量查询。
 */
export const cleanupTeamMemberChannelsForDeletedTeam = async ({
  teamId
}: {
  teamId: string;
}): Promise<void> => {
  if (!getAiProxyBaseUrl()) return;

  const normalizedTeamId = normalizeEntityId(String(teamId));
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  if (!teamMemberRepo.listIdPageByTeam) {
    logger.warn(
      'Skipping bounded team member channel cleanup: TeamMemberRepository.listIdPageByTeam is not yet implemented for active dialect',
      { teamId: normalizedTeamId }
    );
    return;
  }
  const listIdPageByTeam = teamMemberRepo.listIdPageByTeam.bind(teamMemberRepo);
  const limit = pLimit(TEAM_CHANNEL_CLEANUP_CONCURRENCY);

  const cleanupMemberPage = async (rawTmbIds: readonly string[]) => {
    const tmbIds = Array.from(
      new Set(
        rawTmbIds
          .map((rawId) => String(rawId).trim())
          .filter(Boolean)
          .map((id) => normalizeEntityId(id))
      )
    );
    if (tmbIds.length === 0) return;

    let firstError: unknown;
    let hasError = false;
    await Promise.all(
      tmbIds.map((tmbId) =>
        limit(async () => {
          if (hasError) return;
          try {
            // 短进短出成员锁屏障（不执行外部 HTTP）：等待 teams.deleteTime 落库前已开始的在途 createChannel 释放锁，
            // 释放后因 deleteTime 不可逆，新 createChannel 会被直接拒绝，随后完全无锁同步清空该成员 AI Proxy 渠道。
            await withMemberChannelCreateLock({
              tmbId,
              fn: async () => undefined
            });
            await deleteAiproxyGroupChannels(getMemberGroupId(tmbId));
          } catch (error) {
            if (!hasError) {
              hasError = true;
              firstError = error;
            }
          }
        })
      )
    );
    if (hasError) {
      throw firstError;
    }
  };

  let afterId: string | undefined;
  while (true) {
    const page = await listIdPageByTeam({
      teamId: normalizedTeamId,
      afterId,
      limit: TEAM_MEMBER_CLEANUP_PAGE_SIZE
    });
    if (page.items.length > 0) {
      await cleanupMemberPage(page.items);
    }
    if (!page.nextCursor) {
      break;
    }
    afterId = page.nextCursor;
  }
};

/** 团队注销组合清理入口（先批删团队模型，再无锁按页同步清空全员 AI Proxy 渠道）。 */
export const cleanupTeamModelsForDeletedTeam = async ({
  teamId,
  assertTeamLockValid
}: {
  teamId: string;
  assertTeamLockValid?: () => void;
}): Promise<void> => {
  await cleanupTeamModelRecordsForDeletedTeam({ teamId, assertTeamLockValid });
  await cleanupTeamMemberChannelsForDeletedTeam({ teamId });
};
