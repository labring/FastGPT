import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { skillDeleteMQService, type AgentSkillDeleteJobData } from '@fastgpt/dal/redis/bullmq';
import { recoverJobs } from '../../../../common/system/mqRecovery';
import { agentSkillDeleteProcessor } from './processor';

export type { AgentSkillDeleteJobData } from '@fastgpt/dal/redis/bullmq';

/** 删除任务涉及目录和文件清理，仍由原来的单并发 Worker 处理。 */
export const initAgentSkillDeleteWorker = () =>
  skillDeleteMQService.getWorker(agentSkillDeleteProcessor);

/** 仅补已标记的个人技能删除树根，包括孤立子节点。 */
export const resumeMarkedSkillDeleteJobs = (assertValid: () => void) =>
  recoverJobs({
    rows: injectRepo(AgentSkillRepoToken).iterateDeletionRoots(),
    assertValid,
    enqueue: ({ _id, teamId }) => addAgentSkillDeleteJob({ teamId, skillId: _id })
  });

/**
 * 投递 Skill 删除任务。
 *
 * 使用 teamId-skillId 作为 jobId，让重复删除请求自然合并到同一个后台清理任务。
 */
export const addAgentSkillDeleteJob = (data: AgentSkillDeleteJobData) =>
  skillDeleteMQService.addJob(data);
