import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { bridgeDbSessionToClientSession } from '../../../common/mongo/sessionRun';
import { MongoOpenApi } from '../schema';

/**
 * 停用指定成员在当前团队内的个人 API Key（含未迁移的历史个人记录），不删除也不变更归属。
 * 仅接受显式 `DbSession` 事务参数，由上层编排统一管理事务边界。
 */
export const disablePersonalApiKeys = async ({
  teamId,
  tmbIds,
  tx
}: {
  teamId: string;
  tmbIds: string[];
  tx?: DbSession;
}): Promise<number> => {
  if (tmbIds.length === 0) return 0;
  const session = bridgeDbSessionToClientSession(tx);
  const normalizedTmbIds = tmbIds.map((id) => normalizeEntityId(String(id)));
  const result = await MongoOpenApi.updateMany(
    {
      teamId,
      tmbId: { $in: normalizedTmbIds },
      type: { $ne: ApiKeyTypeEnum.app },
      disabled: { $ne: true }
    },
    {
      $set: { disabled: true }
    },
    session ? { session } : undefined
  );
  return result.modifiedCount;
};
