import { ensureSharedQueueOpsObserver } from '../../../../common/opsQueue/events';
import { recoverJobs } from '../../../../common/system/mqRecovery';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { teamDeleteProcessor } from './processor';
import { teamDeleteMQService, type TeamDeleteJobData } from '@fastgpt/dal/redis/bullmq';
import { QueueNames } from '@fastgpt/dal/redis/bullmq/names';

export type { TeamDeleteJobData } from '@fastgpt/dal/redis/bullmq';

// 创建工作进程
export const initTeamDeleteWorker = () => {
  ensureSharedQueueOpsObserver([QueueNames.teamDelete]);
  return teamDeleteMQService.getWorker(teamDeleteProcessor);
};

// 添加删除任务
export const addTeamDeleteJob = (data: TeamDeleteJobData) => teamDeleteMQService.addJob(data);

/** 只恢复已提交删除标记的资源，沿用原投递入口去重和重排失败任务。 */
export const recoverTeamDeleteJobs = (assertValid: () => void) =>
  recoverJobs({
    rows: injectRepo(TeamRepoToken).iterateMarkedDeletionIds(),
    assertValid,
    enqueue: (teamId) => addTeamDeleteJob({ teamId })
  });
