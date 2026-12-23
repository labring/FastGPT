import { injectRepo } from '@fastgpt/dal/db/container';
import { DbBoundedDeleteBudgetError } from '@fastgpt/dal/db/errors';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { resolveTransactionDialect } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { TmpDataEnum } from '@fastgpt/global/support/tmpData/constants';
import { getTmpData, setTmpData } from '../../tmpData/controller';

/** dataId 固定为 `my_models--{teamId}--{tmbId}`，统一按小写规范化实体 ID 构造前缀。 */
const getMemberModelsCachePrefix = (teamId: string) =>
  `${TmpDataEnum.MemberModels}--${normalizeEntityId(String(teamId))}--`;

const canExecuteInMainTx = (tx?: DbSession): boolean =>
  tx !== undefined &&
  tx.datasource === 'main' &&
  tx.dialect === resolveTransactionDialect([TmpDataRepoToken]);

/** 单笔主库事务内全队模型权限缓存删除的累计行数上限；超限整体回滚，由事务拥有者经 `runWithMemberModelsCacheBudgetRecovery` 在事务外分批清理后重跑。 */
export const MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS = 1_000;

/** 预算超限回滚后的默认最大事务外清理重试次数。 */
export const DEFAULT_MEMBER_MODELS_CACHE_BUDGET_RECOVERY_ATTEMPTS = 2;

/**
 * 标记全队模型权限缓存删除因事务内 `maxRows` 预算超限而确定回滚的业务错误。
 * 携带需在事务外分批清理的全部受影响团队 ID（已去重并规范化为小写 `EntityId`）。
 */
export class MemberModelsCacheDeleteBudgetError extends DbBoundedDeleteBudgetError {
  readonly teamIds: readonly string[];

  constructor({
    teamIds,
    cause
  }: {
    teamIds: readonly string[];
    cause: DbBoundedDeleteBudgetError;
  }) {
    super({
      table: cause.table,
      maxRows: cause.maxRows,
      message: cause.message,
      cause
    });
    this.teamIds = Array.from(new Set(teamIds.map((id) => normalizeEntityId(String(id)))));
  }
}

export type ClearMemberModelsCacheParams =
  | {
      teamId: string;
      tmbId?: string;
      tx?: DbSession;
      maxRows?: undefined;
    }
  | {
      teamId: string;
      tmbId?: string;
      tx: DbSession;
      maxRows?: number;
    };

/**
 * 删除团队下全部成员（或指定 `tmbId` 单成员）的模型使用权缓存，下一次鉴权惰性重建。
 * 模型 ACL、用户组、组织、成员变更时调用；模型目录变化由 catalogVersion 自动失效，无需调用。
 * 同库事务内与权限写入原子提交/回滚（全队删除受 `MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS` 或显式 `maxRows` 预算约束，
 * 超限抛出 `MemberModelsCacheDeleteBudgetError` 触发整体回滚）；跨方言事务延后到提交后执行。
 */
export const clearMemberModelsCache = async ({
  teamId,
  tmbId,
  tx,
  maxRows
}: ClearMemberModelsCacheParams): Promise<{ deletedCount: number }> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const prefix = getMemberModelsCachePrefix(normalizedTeamId);
  const normalizedTmbId = tmbId !== undefined ? normalizeEntityId(String(tmbId)) : undefined;
  const targetDataId = normalizedTmbId !== undefined ? `${prefix}${normalizedTmbId}` : undefined;

  if (maxRows !== undefined && tx === undefined) {
    throw new RangeError('clearMemberModelsCache maxRows requires an active transaction (tx)');
  }

  if (tx !== undefined) {
    if (canExecuteInMainTx(tx)) {
      const tmpDataRepo = injectRepo(TmpDataRepoToken);
      if (targetDataId !== undefined) {
        const deletedCount = await tmpDataRepo.deleteActiveByDataId({ dataId: targetDataId, tx });
        return { deletedCount };
      }
      try {
        const deletedCount = await tmpDataRepo.deleteByDataIdPrefix({
          prefix,
          maxRows: maxRows ?? MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS,
          tx
        });
        return { deletedCount };
      } catch (error) {
        if (error instanceof DbBoundedDeleteBudgetError) {
          throw new MemberModelsCacheDeleteBudgetError({
            teamIds: [normalizedTeamId],
            cause: error
          });
        }
        throw error;
      }
    }

    tx.afterCommit(async () => {
      await clearMemberModelsCache({
        teamId: normalizedTeamId,
        ...(normalizedTmbId !== undefined ? { tmbId: normalizedTmbId } : {})
      });
    });
    return { deletedCount: 0 };
  }

  const tmpDataRepo = injectRepo(TmpDataRepoToken);
  const deletedCount =
    targetDataId !== undefined
      ? await tmpDataRepo.deleteActiveByDataId({ dataId: targetDataId })
      : await tmpDataRepo.deleteByDataIdPrefix({ prefix });
  return { deletedCount };
};

/**
 * 独立事务拥有者入口的全队模型缓存删除预算超限恢复封装：
 * - 仅捕获已确认因 `MemberModelsCacheDeleteBudgetError` 回滚的异常（绝不重放 `DbTransactionOutcomeUnknownError` 或普通 `DbError`）；
 * - 按 `error.teamIds` 去重并在事务外分批清理缓存后再重新执行 `fn`（回调须包含权限复核、原子事务与同事务最终缓存失效）；
 * - 超过 `maxRecoveryAttempts` 后原样上抛。外层已传入 `tx` 的路径严禁调用本函数。
 */
export const runWithMemberModelsCacheBudgetRecovery = async <T>(
  fn: () => Promise<T>,
  options?: { maxRecoveryAttempts?: number }
): Promise<T> => {
  const maxRecoveryAttempts =
    options?.maxRecoveryAttempts ?? DEFAULT_MEMBER_MODELS_CACHE_BUDGET_RECOVERY_ATTEMPTS;
  if (!Number.isInteger(maxRecoveryAttempts) || maxRecoveryAttempts < 0) {
    throw new RangeError(
      `runWithMemberModelsCacheBudgetRecovery maxRecoveryAttempts must be a non-negative integer, got ${maxRecoveryAttempts}`
    );
  }

  for (let recoveryAttempt = 0; ; recoveryAttempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (
        !(error instanceof MemberModelsCacheDeleteBudgetError) ||
        recoveryAttempt >= maxRecoveryAttempts
      ) {
        throw error;
      }
      for (const teamId of error.teamIds) {
        await clearMemberModelsCache({ teamId });
      }
    }
  }
};

/** 读取与当前模型目录和管理身份匹配的完整成员 active 模型使用权缓存。 */
export const getMemberModelsCache = async ({
  teamId,
  tmbId,
  catalogVersion,
  hasManagePer
}: {
  teamId: string;
  tmbId: string;
  catalogVersion: string;
  hasManagePer: boolean;
}) => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const normalizedTmbId = normalizeEntityId(String(tmbId));
  const cached = await getTmpData({
    type: TmpDataEnum.MemberModels,
    metadata: { teamId: normalizedTeamId, tmbId: normalizedTmbId }
  });
  if (cached?.data.catalogVersion === catalogVersion && cached.data.hasManagePer === hasManagePer) {
    return cached.data;
  }
};

/** 保存完整成员 active 模型使用权集合；不接受单次待检查模型作为完整缓存范围。 */
export const setMemberModelsCache = ({
  teamId,
  tmbId,
  modelIds,
  catalogVersion,
  hasManagePer
}: {
  teamId: string;
  tmbId: string;
  modelIds: string[];
  catalogVersion: string;
  hasManagePer: boolean;
}) => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const normalizedTmbId = normalizeEntityId(String(tmbId));
  return setTmpData({
    type: TmpDataEnum.MemberModels,
    metadata: { teamId: normalizedTeamId, tmbId: normalizedTmbId },
    data: {
      teamId: normalizedTeamId,
      tmbId: normalizedTmbId,
      modelIds,
      catalogVersion,
      hasManagePer
    }
  });
};
