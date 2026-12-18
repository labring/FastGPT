import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { TmpDataEnum } from '@fastgpt/global/support/tmpData/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { getTmpData, setTmpData } from '../../tmpData/controller';

/** dataId 固定为 `my_models--{teamId}--{tmbId}`，按团队前缀定位该团队全部成员缓存。 */
const getMemberModelsCachePrefix = (teamId: string) =>
  `${TmpDataEnum.MemberModels}--${normalizeEntityId(teamId)}--`;

/**
 * 删除团队下所有成员的模型使用权缓存，下一次鉴权惰性重建。
 * 模型 ACL、用户组、组织、成员变更时调用；模型目录变化由 catalogVersion 自动失效，无需调用。
 */
export const clearMemberModelsCache = async ({
  teamId,
  tx
}: {
  teamId: string;
  tx?: DbSession;
}): Promise<{ deletedCount: number }> => {
  const deletedCount = await injectRepo(TmpDataRepoToken).deleteByDataIdPrefix({
    prefix: getMemberModelsCachePrefix(teamId),
    tx
  });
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
  const normalizedTeamId = normalizeEntityId(teamId);
  const normalizedTmbId = normalizeEntityId(tmbId);
  const cached = await getTmpData({
    type: TmpDataEnum.MemberModels,
    metadata: { teamId: normalizedTeamId, tmbId: normalizedTmbId }
  });
  if (cached?.data.catalogVersion === catalogVersion && cached.data.hasManagePer === hasManagePer)
    return cached.data;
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
  const normalizedTeamId = normalizeEntityId(teamId);
  const normalizedTmbId = normalizeEntityId(tmbId);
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
