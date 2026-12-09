import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { RuntimeSkillMetadataType } from '@fastgpt/global/core/ai/skill/type';
import type { ClientSession } from '../../../../common/mongo';
import {
  bridgeClientSessionToDbSession,
  bridgeDbSessionToClientSession
} from '../../../../common/mongo/sessionRun';
import type { UpdateSkillData } from './types';

type UpdateCurrentVersionParams = {
  skillId: string;
  teamId?: string;
  currentVersionId: string;
  runtimeSkills: RuntimeSkillMetadataType[];
  updateTime?: Date;
  session?: ClientSession;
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
  teamId,
  data,
  session,
  tx
}: {
  skillId: string;
  teamId?: string;
  data: UpdateSkillData;
  session?: ClientSession;
  tx?: DbSession;
}): Promise<{ avatar?: string } | null> {
  if (
    session !== undefined &&
    tx !== undefined &&
    session !== bridgeDbSessionToClientSession(tx, 'main')
  ) {
    throw new DbConfigurationError('updateSkill received mismatched ClientSession and DbSession');
  }
  const effectiveTx = tx ?? bridgeClientSessionToDbSession(session, 'main');
  const snapshot = await injectRepo(AgentSkillRepoToken).updateMetadataById({
    id: skillId,
    teamId,
    data: {
      ...data,
      updateTime: new Date()
    },
    tx: effectiveTx
  });
  return snapshot !== null ? { avatar: snapshot.avatar } : null;
}

/**
 * 将当前可用的 version id 绑定到 skill，并把创建状态标记为 ready。
 *
 * 这里返回 boolean，而不是在 skill 行消失时抛错。异步创建可能在用户删除
 * pending skill 后才完成，调用方会依赖这个 boolean 判断刚上传的包是否需要清理。
 */
export async function updateCurrentVersion({
  skillId,
  teamId,
  currentVersionId,
  runtimeSkills,
  updateTime = new Date(),
  session,
  tx
}: UpdateCurrentVersionParams): Promise<boolean> {
  if (
    session !== undefined &&
    tx !== undefined &&
    session !== bridgeDbSessionToClientSession(tx, 'main')
  ) {
    throw new DbConfigurationError(
      'updateCurrentVersion received mismatched ClientSession and DbSession'
    );
  }
  const effectiveTx = tx ?? bridgeClientSessionToDbSession(session, 'main');
  return injectRepo(AgentSkillRepoToken).bindCurrentVersion({
    id: skillId,
    teamId,
    data: {
      currentVersionId,
      runtimeSkills,
      markReady: true,
      updateTime
    },
    tx: effectiveTx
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
  teamId,
  error,
  session,
  tx
}: {
  skillId: string;
  teamId?: string;
  error: string;
  session?: ClientSession;
  tx?: DbSession;
}): Promise<void> {
  if (
    session !== undefined &&
    tx !== undefined &&
    session !== bridgeDbSessionToClientSession(tx, 'main')
  ) {
    throw new DbConfigurationError(
      'updateSkillCreationFailed received mismatched ClientSession and DbSession'
    );
  }
  const effectiveTx = tx ?? bridgeClientSessionToDbSession(session, 'main');
  await injectRepo(AgentSkillRepoToken).markCreationFailed({
    id: skillId,
    teamId,
    error,
    tx: effectiveTx
  });
}
