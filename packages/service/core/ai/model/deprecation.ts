import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import type {
  AIModelDomainDTO,
  ScheduledSystemModelDTO
} from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { SystemErrEnum } from '@fastgpt/global/common/error/code/system';
import { UserError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import {
  getDeprecationDaysRemaining,
  MODEL_DEPRECATION_REMINDER_DAYS,
  MODEL_DEPRECATION_WARNING_DAYS
} from '@fastgpt/global/core/ai/model/deprecation';
import {
  AdminAuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID
} from '@fastgpt/global/support/user/audit/constants';
import { getLogger, LogCategories } from '../../../common/logger';
import { serviceEnv } from '../../../env';
import { addAuditLog } from '../../../support/user/audit/util';
import { buildModelAuditResource } from './audit';
import { updatedReloadSystemModel } from './catalog/service';
import { incrementModelCatalogRevision } from './catalog/transaction';
import { collectModelStatusChange, registerModelIssueScan } from './issueScan';

const logger = getLogger(LogCategories.MODULE.AI.MODEL);
const CATALOG_REFRESH_BATCH_SIZE = 100;

/** 每日汇总只写一份通知快照。控制模型数和名称总字节，给重复字段、渠道和回执留出空间。 */
export const MAX_MODEL_DEPRECATION_CANDIDATES = 1000;
export const MAX_MODEL_DEPRECATION_NAME_BYTES = 1024 * 1024;
const exceedsCapacity = (count: number, nameBytes: number) =>
  count > MAX_MODEL_DEPRECATION_CANDIDATES || nameBytes > MAX_MODEL_DEPRECATION_NAME_BYTES;
export const assertModelDeprecationCapacity = (count: number, nameBytes = 0) => {
  if (exceedsCapacity(count, nameBytes)) {
    throw new RangeError(
      `Model deprecation notification capacity exceeded (${count} models, ${nameBytes} name bytes)`
    );
  }
};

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

  // 日扫仅由 Pro 执行。降级后普通编辑不重算历史排期，仍可清除日期和旧预警。
  if (!serviceEnv.PRO_URL) {
    if (plannedDeprecationAt) throw new UserError(SystemErrEnum.commercialFeature);
    if (isActive && !existing?.isActive) {
      if (getDeprecationDaysRemaining(date) <= 0) return cleared;
      throw new UserError(SystemErrEnum.commercialFeature);
    }
    return { isUpcomingDeprecation: isActive === false ? false : undefined };
  }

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

/** 沿用单条状态事务，过期快照或并发输家不登记扫描、不记审计。 */
const applyModelTransition = async (
  { _id: modelId, plannedDeprecationAt, name }: ScheduledSystemModelDTO,
  action: 'disable' | 'warn' | 'clearWarning'
) => {
  const context = { scope: ModelScopeEnum.system } as const;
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
          after: { isActive: action !== 'disable', isUpcomingDeprecation: action === 'warn' }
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
  if (!updated) return false;

  // 后台变更没有登录管理员，只有事务成功后才以系统身份记录实际生效的状态切换。
  const change = {
    trigger: 'system-cron',
    modelId,
    action,
    plannedDeprecationAt,
    changedAt: new Date()
  };
  logger.info('Scheduled system model status changed', change);
  const resource = buildModelAuditResource({ modelId, name });
  const metadata = {
    ...change,
    plannedDeprecationAt: plannedDeprecationAt.toISOString(),
    changedAt: change.changedAt.toISOString()
  };
  await addAuditLog({
    scope: 'system',
    teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
    resources: resource ? [resource] : [],
    event:
      action === 'disable'
        ? AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS
        : AdminAuditEventEnum.ADMIN_UPDATE_MODEL,
    params:
      action === 'disable'
        ? { ...metadata, isActive: 'false' }
        : { ...metadata, changedFields: ['isUpcomingDeprecation'] }
  });
  return true;
};

/** 日扫逐条同步开关，只保留 30 天内的通知候选。超限也必须完成后续模型的预警和停用。 */
export const syncScheduledModelDeprecations = async (
  now: Date
): Promise<ScheduledSystemModelDTO[]> => {
  const candidates: ScheduledSystemModelDTO[] = [];
  let candidateCount = 0;
  let nameBytes = 0;
  let pendingRefresh = 0;
  try {
    for await (const model of iterateScheduledSystemModels()) {
      const days = getDeprecationDaysRemaining(model.plannedDeprecationAt, now);
      const expired = now >= model.plannedDeprecationAt;
      const warn = !expired && days <= MODEL_DEPRECATION_WARNING_DAYS;
      if (expired || (model.isUpcomingDeprecation === true) !== warn) {
        const action = expired ? 'disable' : warn ? 'warn' : 'clearWarning';
        if (!(await applyModelTransition(model, action))) continue;
        pendingRefresh++;
        if (pendingRefresh === CATALOG_REFRESH_BATCH_SIZE) {
          await updatedReloadSystemModel();
          pendingRefresh = 0;
        }
      }
      if (days <= 0 || days > MODEL_DEPRECATION_REMINDER_DAYS) continue;
      candidateCount++;
      nameBytes += Buffer.byteLength(model.name);
      if (!exceedsCapacity(candidateCount, nameBytes)) {
        candidates.push({ ...model, isUpcomingDeprecation: true });
      }
    }
  } finally {
    // 后续游标或事务失败时，先前已提交的开关也要对当前节点可见。
    if (pendingRefresh > 0) await updatedReloadSystemModel();
  }
  assertModelDeprecationCapacity(candidateCount, nameBytes);
  return candidates;
};
