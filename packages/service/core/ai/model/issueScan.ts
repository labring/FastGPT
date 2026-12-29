import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import type { AIModelIssueScanDTO } from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  modelIssueScanMQService,
  getModelIssueScanTiming,
  type ModelStatusChange
} from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { getLogger, LogCategories } from '../../../common/logger';
import type { ModelCatalogScope } from './catalog/entity';
import { runModelTransaction } from './catalog/transaction';
import { resolveEffectiveModelStatus } from './issue';

type ModelFlags = Pick<AIModelIssueScanDTO, 'isActive' | 'isUpcomingDeprecation'>;

/** 只收集未删除模型的有效状态变化；删除后以空终态传入。 */
export const collectModelStatusChange = ({
  modelId,
  modelScope,
  revision,
  before,
  after
}: {
  modelId: string;
  modelScope: ModelStatusChange['modelScope'];
  revision: number;
  before: ModelFlags;
  after: ModelFlags | null;
}): ModelStatusChange[] => {
  const initialStatus = resolveEffectiveModelStatus(before);
  const nextStatus = resolveEffectiveModelStatus(after);
  if (initialStatus === 'invalid' || initialStatus === nextStatus) return [];
  return [{ modelId, modelScope, revision, initialStatus, nextStatus }];
};

/** 管理员写入和后台条件更新共用同一条引用扫描登记与投递路径。 */
export const registerModelIssueScan = async ({
  context,
  revision,
  changes,
  tx
}: {
  context: ModelCatalogScope;
  revision: number;
  changes: readonly ModelStatusChange[];
  tx: DbSession;
}) => {
  if (changes.length === 0) return;
  await injectRepo(AIModelCatalogRepoToken).appendPendingIssueScan({
    scope: context,
    batch: { revision, ...getModelIssueScanTiming(), changes },
    tx
  });
  tx.afterCommit(() => deliverModelIssueScans(context));
};

/** 有效状态变更与目录修订号同事务登记，提交后才访问投递路径。 */
export const runModelTransactionWithIssueScan = async <
  T extends { issueChanges: readonly ModelStatusChange[] }
>(
  context: ModelCatalogScope,
  write: (tx: DbSession, revision: number) => Promise<T>
) => {
  let hasPendingScan = false;
  try {
    return await runModelTransaction(context, async (tx, revision) => {
      hasPendingScan = false;
      const { issueChanges, ...result } = await write(tx, revision);
      await registerModelIssueScan({ context, revision, changes: issueChanges, tx });
      hasPendingScan = issueChanges.length > 0;
      return result;
    });
  } catch (error) {
    if (hasPendingScan && isDbTransactionOutcomeUnknownError(error)) {
      // 提交确认丢失时不会触发提交后钩子。稍后按作用域重读 Mongo 中已提交的批次。
      setTimeout(() => void deliverModelIssueScans(context), RECOVERY_RETRY_DELAY_MS).unref();
    }
    throw error;
  }
};

const RECOVERY_RETRY_DELAY_MS = 60_000;

const getScanOutbox = (scope: ModelCatalogScope) => {
  const repo = injectRepo(AIModelCatalogRepoToken);
  return {
    load: () => repo.listPendingIssueScans(scope),
    acknowledge: (revisions: readonly number[]) => repo.acknowledgeIssueScans({ scope, revisions })
  };
};

/** 单个目录投递失败不影响已提交的模型变更，其登记留给统一补建任务。 */
const deliverModelIssueScans = (context: ModelCatalogScope) =>
  modelIssueScanMQService.deliverPending(context, getScanOutbox(context)).catch((error) => {
    getLogger(LogCategories.INFRA.QUEUE).warn('Model issue scan delivery pending', {
      error,
      context
    });
  });

/** 仅遍历有待办的目录，租约过期时停止本轮补建。 */
export const recoverModelIssueScans = async (assertValid: () => void) => {
  const catalog = injectRepo(AIModelCatalogRepoToken);
  for await (const scope of catalog.iterateScopesWithPendingIssueScans()) {
    assertValid();
    await deliverModelIssueScans(scope);
  }
};

/** 扫描成功后才确认对应的目录修订号。 */
export const initModelIssueScanWorker = (
  processor: Parameters<typeof modelIssueScanMQService.getWorker>[0]
) =>
  modelIssueScanMQService.getWorker(processor, (scope) =>
    getScanOutbox(
      scope.scope === 'system'
        ? { scope: ModelScopeEnum.system }
        : { scope: ModelScopeEnum.team, teamId: scope.teamId }
    )
  );
