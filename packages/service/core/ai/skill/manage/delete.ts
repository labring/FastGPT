import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import type { ClientSession } from '../../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../../common/mongo/sessionRun';
import { findSkillAndAllChildren } from './folder';

const isDbSession = (value: ClientSession | DbSession): value is DbSession =>
  'dialect' in value && 'datasource' in value && 'afterCommit' in value;

/**
 * 将 skill 或 folder 子树标记为逻辑删除。
 *
 * 根节点与子树分别使用窄节点/纯 ID 视图（`findNodeById` / `findSubtree({ fields: ['_id'] })`），隔离非节点及后代历史脏字段
 * （如损坏的 `currentRuntimeSkills`/`category`/`creationStatus`/`avatar`），确保异常记录仍可正常删除。
 *
 * 这里不做真正的外部资源清理。API 删除流程会先在事务中把整棵子树标记为删除，
 * 让列表、鉴权、运行时注入立即不可见；事务提交后再投递 MQ，由后台 worker 清理 S3、
 * 头像、sandbox、权限记录并最终硬删除数据库记录。
 *
 * 版本表没有删除状态。主表 deleteTime 已足够让整个 skill 不可访问；
 * 后台 worker 会在最终清理阶段硬删除这些版本记录。
 */
export async function markSkillSubtreeDeleted(
  skillId: string,
  session?: ClientSession | DbSession
): Promise<void> {
  const tx = session
    ? isDbSession(session)
      ? session
      : bridgeClientSessionToDbSession(session, 'main')
    : undefined;
  const repo = injectRepo(AgentSkillRepoToken);
  const skill = await repo.findNodeById({
    id: skillId,
    tx
  });

  if (!skill) {
    throw new Error('Skill not found');
  }

  if (skill.source === AgentSkillSourceEnum.system) {
    throw new Error('Cannot delete system skill');
  }

  let deleteIds: string[];
  if (skill.type === AgentSkillTypeEnum.folder) {
    const deleteList = await findSkillAndAllChildren({
      teamId: skill.teamId!.toString(),
      skillId,
      fields: '_id',
      tx
    });
    deleteIds = deleteList.map((s) => s._id);
  } else {
    deleteIds = [skill._id];
  }

  await repo.markDeletedByIds({
    ids: deleteIds,
    deleteTime: new Date(),
    tx
  });
}

/**
 * 兼容旧调用名。
 *
 * 当前函数语义是“标记删除”，真正清理由 agentSkillDelete MQ worker 完成。
 */
export async function deleteSkill(
  skillId: string,
  session?: ClientSession | DbSession
): Promise<void> {
  return markSkillSubtreeDeleted(skillId, session);
}
