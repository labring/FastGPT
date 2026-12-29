import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import type {
  AIModelDomainDTO,
  ScheduledSystemModelDTO
} from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  modelDeprecationMQService,
  type ModelDeprecationTask
} from '@fastgpt/dal/redis/bullmq/services/modelDeprecation';
import { UserError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import {
  getDeprecationDaysRemaining,
  MODEL_DEPRECATION_DAY_MS,
  MODEL_DEPRECATION_WARNING_DAYS
} from '@fastgpt/global/core/ai/model/deprecation';
import { getLogger, LogCategories } from '../../../common/logger';
import { updatedReloadSystemModel } from './catalog/service';
import { incrementModelCatalogRevision } from './catalog/transaction';
import { collectModelStatusChange, registerModelIssueScan } from './issueScan';

const logger = getLogger(LogCategories.MODULE.AI.MODEL);
type ModelState = Pick<
  AIModelDomainDTO,
  'isActive' | 'isUpcomingDeprecation' | 'plannedDeprecationAt'
>;

/** 预警由日期和启停状态共同决定。未配置日期的旧模型在普通编辑时保留原标记。 */
export const getSystemModelDeprecationUpdate = ({
  existing,
  plannedDeprecationAt,
  isActive,
  restoreDisabledHistory = false
}: {
  existing?: ModelState;
  plannedDeprecationAt?: Date | null;
  isActive?: boolean;
  restoreDisabledHistory?: boolean;
}) => {
  const cleared = { plannedDeprecationAt: null, isUpcomingDeprecation: false };
  if (plannedDeprecationAt === null) return cleared;
  const date = plannedDeprecationAt ?? existing?.plannedDeprecationAt;
  if (!date) return { isUpcomingDeprecation: undefined };

  // 未提供排期读写能力的数据库不能将新日期静默丢弃后仍向管理员报告成功。
  if (!injectRepo(AIModelRepoToken).applyScheduledDeprecation) {
    throw new DbConfigurationError('Scheduled model deprecation is unavailable');
  }
  const enabled = isActive ?? existing?.isActive ?? false;
  const days = getDeprecationDaysRemaining(date);
  if (days <= 0) {
    // 自动停用后保留原日期供核对，仅在重新启用时移除。仍在等待 D-0 任务的模型不因普通编辑撤销预警。
    if (isActive && !existing?.isActive && plannedDeprecationAt === undefined) return cleared;
    // 仅 JSON 全量回导允许恢复已停用模型的历史日期，不能借导入让过期模型上线。
    if (plannedDeprecationAt && (!restoreDisabledHistory || isActive !== false)) {
      throw new UserError(i18nT('config_model:model_deprecation.error_future_deadline'));
    }
    return { plannedDeprecationAt, isUpcomingDeprecation: enabled ? undefined : false };
  }
  return {
    plannedDeprecationAt,
    isUpcomingDeprecation: enabled && days <= MODEL_DEPRECATION_WARNING_DAYS
  };
};

/** 事务提交后按变更前后实际启用的日期撤销旧任务、安排新任务，单个任务失败由 MQ 恢复处理。 */
export const scheduleModelDeprecation = async ({
  modelId,
  before,
  after
}: {
  modelId: string;
  before?: ModelState;
  after?: ModelState;
}) => {
  const previous = before?.plannedDeprecationAt;
  const date =
    after && (after.plannedDeprecationAt === undefined ? previous : after.plannedDeprecationAt);
  const sameDate = previous?.getTime() === date?.getTime();
  if (sameDate && before?.isActive === after?.isActive) return;

  if (previous && (!sameDate || !after?.isActive)) {
    await modelDeprecationMQService
      .cancelJobs({ modelId, plannedDeprecationAt: previous })
      .catch((error) =>
        logger.warn('Failed to remove obsolete model deprecation jobs', { modelId, error })
      );
  }
  if (date && after?.isActive) {
    await ensureDeprecationJobs({
      modelId,
      plannedDeprecationAt: date,
      isUpcomingDeprecation: after.isUpcomingDeprecation
    });
  }
};

/** 仅按计划日期读取启用的系统模型，供 App 任务补建和 Pro 每日通知共用。 */
export async function* iterateScheduledSystemModels({
  after,
  through
}: { after?: Date; through?: Date } = {}): AsyncGenerator<ScheduledSystemModelDTO> {
  yield* injectRepo(AIModelRepoToken).iterateScheduledSystemModels?.({ after, through }) ?? [];
}

/** Redis 数据丢失或提交后未成功入队时，从模型上的日期重建尚未执行的任务。 */
export const recoverModelDeprecationJobs = async (assertValid: () => void) => {
  for await (const {
    _id,
    plannedDeprecationAt,
    isUpcomingDeprecation
  } of iterateScheduledSystemModels()) {
    await ensureDeprecationJobs(
      { modelId: _id, plannedDeprecationAt, isUpcomingDeprecation },
      assertValid
    );
  }
};

/** 过期任务或重复投递必须在更新目录修订号之前退出。 */
export const processModelDeprecation = async (task: ModelDeprecationTask) => {
  const { action, modelId, plannedDeprecationAt } = task;
  const warn = action === 'warn';
  const context = { scope: ModelScopeEnum.system } as const;
  const updated = await runInTransaction(
    async (tx) => {
      const days = getDeprecationDaysRemaining(plannedDeprecationAt);
      if (warn ? days <= 0 || days > MODEL_DEPRECATION_WARNING_DAYS : days > 0) return false;
      const repo = injectRepo(AIModelRepoToken);
      if (!repo.applyScheduledDeprecation) {
        throw new DbConfigurationError('Scheduled model deprecation is unavailable');
      }
      const before = await repo.applyScheduledDeprecation({ data: task, tx });
      if (!before) return false;

      const revision = await incrementModelCatalogRevision({ scope: context, tx });
      await registerModelIssueScan({
        context,
        revision,
        changes: collectModelStatusChange({
          modelId,
          modelScope: context.scope,
          revision,
          before,
          after: { isActive: warn, isUpcomingDeprecation: warn }
        }),
        tx
      });
      return true;
    },
    {
      repos: [AIModelRepoToken, AIModelCatalogRepoToken],
      readConsistency: 'snapshot',
      writeDurability: 'majority'
    }
  );
  if (!updated) return;

  logger.info('Scheduled system model status changed', { modelId, action, plannedDeprecationAt });
  await updatedReloadSystemModel();
};

/** D-60 过后尚未预警则立即补投。已到 D-0 只投停用，避免先显示过时的预警。 */
const ensureDeprecationJobs = async (
  {
    modelId,
    plannedDeprecationAt,
    isUpcomingDeprecation
  }: Pick<ModelDeprecationTask, 'modelId' | 'plannedDeprecationAt'> &
    Pick<ModelState, 'isUpcomingDeprecation'>,
  assertValid?: () => void
) => {
  const deadline = plannedDeprecationAt.getTime();
  const add = (action: ModelDeprecationTask['action'], runAt: number) => {
    assertValid?.();
    return modelDeprecationMQService
      .addJob({ modelId, plannedDeprecationAt, action }, runAt)
      .catch((error) =>
        logger.warn('Model deprecation job pending recovery', { modelId, action, error })
      );
  };
  await add('disable', deadline);
  if (deadline > Date.now() && !isUpcomingDeprecation) {
    await add('warn', deadline - MODEL_DEPRECATION_WARNING_DAYS * MODEL_DEPRECATION_DAY_MS);
  }
};
