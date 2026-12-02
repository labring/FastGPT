import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import type { TransferredResourceItem } from '@fastgpt/global/support/user/team/type';
import { bridgeDbSessionToClientSession } from '../../../../common/mongo/sessionRun';
import { MongoAgentSkills } from '../model/schema';

/** 将离职成员在团队内拥有的全部技能转移给目标成员，返回已转移 ID 及未删除资源的通知清单。 */
export const transferMemberSkills = async ({
  teamId,
  fromTmbId,
  toTmbId,
  tx
}: {
  teamId: string;
  fromTmbId: string;
  toTmbId: string;
  tx?: DbSession;
}): Promise<{ ids: string[]; resources: TransferredResourceItem[] }> => {
  const session = bridgeDbSessionToClientSession(tx);
  const sessionOpts = session ? { session } : undefined;
  const rows = await MongoAgentSkills.find(
    { teamId, tmbId: fromTmbId },
    '_id name type deleteTime',
    sessionOpts
  ).lean();
  const ids = rows.map((skill) => normalizeEntityId(String(skill._id)));
  if (ids.length > 0) {
    await MongoAgentSkills.updateMany(
      { teamId, _id: { $in: ids }, tmbId: fromTmbId },
      { $set: { tmbId: toTmbId } },
      sessionOpts
    );
  }
  const resources: TransferredResourceItem[] = rows
    .filter((skill) => skill.deleteTime === null || skill.deleteTime === undefined)
    .map((skill) => ({
      kind: skill.type === AgentSkillTypeEnum.folder ? 'skillFolder' : 'skill',
      name: skill.name
    }));
  return { ids, resources };
};
