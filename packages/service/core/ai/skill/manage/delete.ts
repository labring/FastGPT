import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type { AgentSkillNodeDTO } from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import type { ClientSession } from '../../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../../common/mongo/sessionRun';
import { findSkillAndAllChildren } from './folder';

/**
 * 将 skill 或 folder 子树标记为逻辑删除。
 *
 * 这里不做真正的外部资源清理。API 删除流程会先在事务中把整棵子树标记为删除，
 * 让列表、鉴权、运行时注入立即不可见；事务提交后再投递 MQ，由后台 worker 清理 S3、
 * 头像、sandbox、权限记录并最终硬删除数据库记录。
 *
 * 版本表没有删除状态。主表 deleteTime 已足够让整个 skill 不可访问；
 * 后台 worker 会在最终清理阶段硬删除这些版本记录。
 */
export async function markSkillSubtreeDeleted({
  skillId,
  tx
}: {
  skillId: string;
  tx?: DbSession;
}): Promise<void> {
  const repo = injectRepo(AgentSkillRepoToken);
  const skill = await repo.findActiveById({
    id: skillId,
    tx
  });

  if (!skill) {
    throw new Error('Skill not found');
  }

  if (skill.source === AgentSkillSourceEnum.system) {
    throw new Error('Cannot delete system skill');
  }

  let deleteList: AgentSkillNodeDTO[];
  if (skill.type === AgentSkillTypeEnum.folder) {
    if (!skill.teamId) {
      throw new Error('Skill not found');
    }
    deleteList = await findSkillAndAllChildren({
      teamId: skill.teamId,
      skillId,
      tx
    });
  } else {
    deleteList = [skill];
  }

  await repo.markDeletedByIds({
    ids: deleteList.map((s) => s._id),
    teamId: skill.teamId,
    deleteTime: new Date(),
    tx
  });
}

/**
 * 兼容旧调用名。
 *
 * 当前函数语义是“标记删除”，真正清理由 agentSkillDelete MQ worker 完成。
 */
export async function deleteSkill(skillId: string, session?: ClientSession): Promise<void> {
  return markSkillSubtreeDeleted({
    skillId,
    tx: bridgeClientSessionToDbSession(session, 'main')
  });
}
