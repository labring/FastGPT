import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bridgeDbSessionToClientSession } from '../../../../common/mongo/sessionRun';
import { getOrgIdSetWithParentByTmbId } from '../controllers';

/** 读取成员所属组织及全部祖先组织 ID，供交接合并权限前核对接收人继承权限。 */
export const findMemberOrgIdsWithParents = async ({
  teamId,
  tmbId,
  tx
}: {
  teamId: string;
  tmbId: string;
  tx?: DbSession;
}): Promise<string[]> => {
  const session = bridgeDbSessionToClientSession(tx);
  const orgIds = await getOrgIdSetWithParentByTmbId({ teamId, tmbId, session });
  return Array.from(orgIds, (id) => normalizeEntityId(String(id)));
};
