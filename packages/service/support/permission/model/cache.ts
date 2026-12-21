import { injectRepo } from '@fastgpt/dal/db/container';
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

/** 单笔主库事务内全队模型权限缓存删除的累计行数上限；超限整体回滚，需先在事务外分批调用 `clearMemberModelsCache({ teamId })` 再重试。 */
export const MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS = 1_000;

/**
 * 删除团队下全部成员（或指定 `tmbId` 单成员）的模型使用权缓存，下一次鉴权惰性重建。
 * 模型 ACL、用户组、组织、成员变更时调用；模型目录变化由 catalogVersion 自动失效，无需调用。
 * 同库事务内与权限写入原子提交/回滚（全队删除受 `MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS` 预算约束，超限整体回滚，
 * 调用方可先在事务外调用 `clearMemberModelsCache({ teamId })` 分批清理再重试）；跨方言事务延后到提交后执行。
 */
export const clearMemberModelsCache = async ({
  teamId,
  tmbId,
  tx
}: {
  teamId: string;
  tmbId?: string;
  tx?: DbSession;
}): Promise<{ deletedCount: number }> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const prefix = getMemberModelsCachePrefix(normalizedTeamId);
  const normalizedTmbId = tmbId !== undefined ? normalizeEntityId(String(tmbId)) : undefined;
  const targetDataId = normalizedTmbId !== undefined ? `${prefix}${normalizedTmbId}` : undefined;

  if (tx !== undefined) {
    if (canExecuteInMainTx(tx)) {
      const tmpDataRepo = injectRepo(TmpDataRepoToken);
      const deletedCount =
        targetDataId !== undefined
          ? await tmpDataRepo.deleteActiveByDataId({ dataId: targetDataId, tx })
          : await tmpDataRepo.deleteByDataIdPrefix({
              prefix,
              maxRows: MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS,
              tx
            });
      return { deletedCount };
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
