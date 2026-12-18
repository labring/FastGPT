import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { RuntimeSkillMetadataType } from '@fastgpt/global/core/ai/skill/type';
import type { UpdateSkillData } from './types';

type UpdateCurrentVersionParams = {
  skillId: string;
  currentVersionId: string;
  runtimeSkills: RuntimeSkillMetadataType[];
  onlyInitialCreation?: boolean;
  updateTime?: Date;
  tx?: DbSession;
};

/**
 * Update skill metadata and return the pre-update avatar snapshot hit by this write
 * so callers can schedule S3 avatar TTL transitions against the actual replaced value.
 *
 * This function intentionally does not update SKILL.md/package content. Content
 * changes must go through version/deploy flows so the current version pointer stays valid.
 */
export async function updateSkill({
  skillId,
  data,
  tx
}: {
  skillId: string;
  data: UpdateSkillData;
  tx?: DbSession;
}): Promise<{ _id: string; avatar?: string } | null> {
  return injectRepo(AgentSkillRepoToken).updateMetadataById({
    id: skillId,
    data: {
      ...data,
      updateTime: new Date()
    },
    tx
  });
}

/**
 * 将当前可用的 version id 绑定到 skill，并把创建状态标记为 ready。
 *
 * 这里返回 boolean，而不是在 skill 行消失时抛错。异步创建可能在用户删除
 * pending skill 后才完成，调用方会依赖这个 boolean 判断刚上传的包是否需要清理。
 */
export async function updateCurrentVersion({
  skillId,
  currentVersionId,
  runtimeSkills,
  onlyInitialCreation,
  updateTime = new Date(),
  tx
}: UpdateCurrentVersionParams): Promise<boolean> {
  return injectRepo(AgentSkillRepoToken).bindCurrentVersion({
    id: skillId,
    data: {
      currentVersionId,
      runtimeSkills,
      markReady: true,
      ...(onlyInitialCreation !== undefined ? { onlyInitialCreation } : {}),
      updateTime
    },
    tx
  });
}

/**
 * 将异步创建的 skill 标记为失败，并保留可见行用于删除和问题诊断。
 *
 * 仅允许仍处于 creating 且未绑定 currentVersionId 的有效记录原子转为 failed，
 * 避免事务已提交但回执丢失或并发重投时覆盖已就绪状态。
 */
export async function updateSkillCreationFailed({
  skillId,
  error,
  tx
}: {
  skillId: string;
  error: string;
  tx?: DbSession;
}): Promise<void> {
  await injectRepo(AgentSkillRepoToken).markCreationFailed({
    id: skillId,
    error,
    tx
  });
}
