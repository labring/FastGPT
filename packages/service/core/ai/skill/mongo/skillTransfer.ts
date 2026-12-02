import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bridgeDbSessionToClientSession } from '../../../../common/mongo/sessionRun';
import { MongoAgentSkills } from '../model/schema';

/** 将离职成员在团队内拥有的全部技能转移给目标成员，并返回已转移的技能 ID 列表。 */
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
}): Promise<string[]> => {
  const session = bridgeDbSessionToClientSession(tx);
  const ownedSkills = await MongoAgentSkills.find(
    { teamId, tmbId: fromTmbId },
    '_id',
    session ? { session } : undefined
  ).lean();
  const ownedSkillIds = ownedSkills.map((skill) => normalizeEntityId(String(skill._id)));

  if (ownedSkillIds.length > 0) {
    await MongoAgentSkills.updateMany(
      {
        teamId,
        _id: { $in: ownedSkillIds },
        tmbId: fromTmbId
      },
      {
        $set: { tmbId: toTmbId }
      },
      session ? { session } : undefined
    );
  }

  return ownedSkillIds;
};
