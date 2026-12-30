import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import type {
  AIModelDomainDTO,
  ScheduledSystemModelDTO
} from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { UserError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import {
  getDeprecationDaysRemaining,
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
    // 自动停用后保留原日期供核对，仅在重新启用时移除。仍在等待当日扫描的模型不因普通编辑撤销预警。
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

/** 每日状态同步读取全部排期，通知投递时可按下架日期区间复核。 */
export async function* iterateScheduledSystemModels({
  after,
  through
}: { after?: Date; through?: Date } = {}): AsyncGenerator<ScheduledSystemModelDTO> {
  yield* injectRepo(AIModelRepoToken).iterateScheduledSystemModels?.({ after, through }) ?? [];
}

/** 只扫描一次排期，先同步开关，再把未到期模型交给同轮通知汇总。 */
export const syncScheduledModelDeprecations = async (
  now: Date
): Promise<ScheduledSystemModelDTO[]> => {
  const context = { scope: ModelScopeEnum.system } as const;
  const remaining: ScheduledSystemModelDTO[] = [];
  for await (const model of iterateScheduledSystemModels()) {
    const { _id: modelId, plannedDeprecationAt } = model;
    const expired = now >= plannedDeprecationAt;
    const warn =
      !expired &&
      getDeprecationDaysRemaining(plannedDeprecationAt, now) <= MODEL_DEPRECATION_WARNING_DAYS;
    if (!expired && (model.isUpcomingDeprecation === true) === warn) {
      remaining.push(model);
      continue;
    }

    // 逐条提交。与管理员改期、停用或其他实例竞争时，未命中即跳过旧快照。
    const action = expired ? 'disable' : warn ? 'warn' : 'clearWarning';
    const updated = await runInTransaction(
      async (tx) => {
        const repo = injectRepo(AIModelRepoToken);
        if (!repo.applyScheduledDeprecation) {
          throw new DbConfigurationError('Scheduled model deprecation is unavailable');
        }
        const before = await repo.applyScheduledDeprecation({
          data: { modelId, plannedDeprecationAt, action },
          tx
        });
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
            after: { isActive: !expired, isUpcomingDeprecation: warn }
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
    if (!updated) continue;

    // 后台变更没有登录管理员，只有事务成功后才以系统身份记录实际生效的状态切换。
    logger.info('Scheduled system model status changed', {
      trigger: 'system-cron',
      modelId,
      action,
      plannedDeprecationAt,
      changedAt: new Date()
    });
    await updatedReloadSystemModel();
    if (!expired) remaining.push({ ...model, isUpcomingDeprecation: warn });
  }
  return remaining;
};
