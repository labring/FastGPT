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

/**
 * 删除团队下所有成员的模型使用权缓存，下一次鉴权惰性重建。
 * 模型 ACL、用户组、组织、成员变更时调用；模型目录变化由 catalogVersion 自动失效，无需调用。
 * 同库事务内与权限写入原子提交/回滚；跨方言事务延后到提交后执行。
 */
export const clearMemberModelsCache = async ({
  teamId,
  tx
}: {
  teamId: string;
  tx?: DbSession;
}): Promise<{ deletedCount: number }> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const prefix = getMemberModelsCachePrefix(normalizedTeamId);

  if (tx !== undefined) {
    if (canExecuteInMainTx(tx)) {
      const deletedCount = await injectRepo(TmpDataRepoToken).deleteByDataIdPrefix({
        prefix,
        tx
      });
      return { deletedCount };
    }

    tx.afterCommit(async () => {
      await clearMemberModelsCache({ teamId: normalizedTeamId });
    });
    return { deletedCount: 0 };
  }

  const deletedCount = await injectRepo(TmpDataRepoToken).deleteByDataIdPrefix({ prefix });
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
