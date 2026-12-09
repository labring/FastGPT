import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import type { TransferredResourceItem } from '@fastgpt/global/support/user/team/type';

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
  const repo = injectRepo(AgentSkillRepoToken);
  const rows = await repo.listTeamTransferItems({
    teamId,
    tmbId: fromTmbId,
    includeDeleted: true,
    tx
  });
  const ids = rows.map((skill) => skill._id);
  if (ids.length > 0) {
    await repo.reassignOwnerByIds({
      teamId,
      ids,
      fromTmbId,
      toTmbId,
      tx
    });
  }
  const resources: TransferredResourceItem[] = rows
    .filter((skill) => skill.deleteTime === null)
    .map((skill) => ({
      kind: skill.type === AgentSkillTypeEnum.folder ? 'skillFolder' : 'skill',
      name: skill.name
    }));
  return { ids, resources };
};
