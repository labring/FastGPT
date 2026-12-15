import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import type { AIModelIssueScanDTO } from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  modelIssueScanMQService,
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
      if (issueChanges.length > 0) {
        await injectRepo(AIModelCatalogRepoToken).appendPendingIssueScan({
          scope: context,
          batch: { revision, changes: issueChanges },
          tx
        });
        hasPendingScan = true;
        tx.afterCommit(() => deliverModelIssueScans(context));
      }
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
let recoveryRetry: ReturnType<typeof setTimeout> | undefined;
let recovering: Promise<void> | undefined;

const scheduleRecoveryRetry = (error: unknown, context?: ModelCatalogScope) => {
  getLogger(LogCategories.INFRA.QUEUE).warn('Model issue scan delivery pending; will retry', {
    error,
    context
  });
  recoveryRetry ??= setTimeout(async () => {
    // 当前游标可能已经越过失败的目录，等它结束后重新查询。
    await recovering;
    recoveryRetry = undefined;
    void recoverModelIssueScans();
  }, RECOVERY_RETRY_DELAY_MS).unref();
};

const deliverModelIssueScans = (context: ModelCatalogScope) => {
  const catalogRepo = injectRepo(AIModelCatalogRepoToken);
  return modelIssueScanMQService
    .deliverPending(context, {
      load: () => catalogRepo.listPendingIssueScans(context),
      acknowledge: (revision) => catalogRepo.acknowledgeIssueScans({ scope: context, revision })
    })
    .catch((error) => scheduleRecoveryRetry(error, context));
};

/** 启动时恢复已提交批次。投递失败才安排重试，健康运行时没有定时扫描。 */
export const recoverModelIssueScans = () => {
  recovering ??= (async () => {
    for await (const scope of injectRepo(
      AIModelCatalogRepoToken
    ).iterateScopesWithPendingIssueScans()) {
      await deliverModelIssueScans(scope);
    }
  })()
    .catch((error) => scheduleRecoveryRetry(error))
    .finally(() => {
      recovering = undefined;
    });
  return recovering;
};

/** 启动扫描 Worker 并登记恢复入口；接手 Job 前先确认生产方可能未确认的批次。 */
export const initModelIssueScanWorker = (
  processor: Parameters<typeof modelIssueScanMQService.getWorker>[0]
) => {
  const worker = modelIssueScanMQService.getWorker(processor, (scope, revision) =>
    injectRepo(AIModelCatalogRepoToken).acknowledgeIssueScans({
      scope:
        scope.scope === 'system'
          ? { scope: ModelScopeEnum.system }
          : { scope: ModelScopeEnum.team, teamId: scope.teamId },
      revision
    })
  );
  worker.on('ready', recoverModelIssueScans);
  void recoverModelIssueScans();
  return worker;
};
