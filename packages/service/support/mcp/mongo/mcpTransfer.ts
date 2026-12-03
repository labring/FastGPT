import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bridgeDbSessionToClientSession } from '../../../common/mongo/sessionRun';
import { MongoMcpKey } from '../schema';

/**
 * 在成员正式离职事务内删除其在当前团队创建的全部 MCP 服务凭证，
 * 避免同步模式下成员重新入职复用原 `tmbId` 时旧 MCP 服务重新生效。
 */
export const deleteMemberMcpKeys = async ({
  teamId,
  tmbId,
  tx
}: {
  teamId: string;
  tmbId: string;
  tx?: DbSession;
}): Promise<number> => {
  const session = bridgeDbSessionToClientSession(tx);
  const result = await MongoMcpKey.deleteMany(
    {
      teamId,
      tmbId: normalizeEntityId(String(tmbId))
    },
    session ? { session } : undefined
  );
  return result.deletedCount;
};
