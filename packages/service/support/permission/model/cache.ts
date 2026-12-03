import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import type { DbSession } from '@fastgpt/dal/db/types';
import { TmpDataEnum } from '@fastgpt/global/support/tmpData/constants';
import type { ClientSession } from '../../../common/mongo';
import {
  bridgeClientSessionToDbSession,
  bridgeDbSessionToClientSession
} from '../../../common/mongo/sessionRun';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { getTmpData, setTmpData } from '../../tmpData/controller';

/** dataId 固定为 `my_models--{teamId}--{tmbId}`，按前缀即可定位团队或全部成员缓存。 */
const getMemberModelsCachePrefix = (teamId?: string) =>
  `${TmpDataEnum.MemberModels}--${teamId ? `${teamId}--` : ''}`;

/** 统一解析并强校验同时传入的 `session` 与 `tx`，防止双会话指向不同事务或半边脱出事务。 */
const resolveCacheTx = ({
  session,
  tx
}: {
  session?: ClientSession;
  tx?: DbSession;
}): DbSession | undefined => {
  if (session !== undefined && tx !== undefined) {
    const unwrapped = bridgeDbSessionToClientSession(tx, 'main');
    if (unwrapped !== session) {
      throw new DbConfigurationError('Conflicting session and tx passed to member models cache');
    }
    return tx;
  }
  return tx ?? bridgeClientSessionToDbSession(session, 'main');
};

/**
 * 删除团队下所有成员的模型使用权缓存，下一次鉴权惰性重建。
 * 模型 ACL、用户组、组织、成员变更时调用；模型目录变化由 catalogVersion 自动失效，无需调用。
 */
export const clearMemberModelsCache = async ({
  teamId,
  session,
  tx
}: {
  teamId: string;
  session?: ClientSession;
  tx?: DbSession;
}): Promise<{ deletedCount: number }> => {
  const deletedCount = await injectRepo(TmpDataRepoToken).deleteByDataIdPrefix({
    prefix: getMemberModelsCachePrefix(teamId),
    tx: resolveCacheTx({ session, tx })
  });
  return { deletedCount };
};

/** 删除全部成员的模型使用权缓存，仅用于批量迁移权限数据。 */
export const clearAllMemberModelsCache = async ({
  session,
  tx
}: {
  session?: ClientSession;
  tx?: DbSession;
} = {}): Promise<{ deletedCount: number }> => {
  const deletedCount = await injectRepo(TmpDataRepoToken).deleteByDataIdPrefix({
    prefix: getMemberModelsCachePrefix(),
    tx: resolveCacheTx({ session, tx })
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
  const cached = await getTmpData({ type: TmpDataEnum.MemberModels, metadata: { teamId, tmbId } });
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
}) =>
  setTmpData({
    type: TmpDataEnum.MemberModels,
    metadata: { teamId, tmbId },
    data: {
      teamId,
      tmbId,
      modelIds,
      catalogVersion,
      hasManagePer
    }
  });
