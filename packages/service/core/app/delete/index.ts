import { recoverJobs } from '../../../common/system/mqRecovery';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { appDeleteProcessor } from './processor';
import { appDeleteMQService, type AppDeleteJobData } from '@fastgpt/dal/redis/bullmq';

export type { AppDeleteJobData } from '@fastgpt/dal/redis/bullmq';

// 创建工作进程
export const initAppDeleteWorker = () => {
  return appDeleteMQService.getWorker(appDeleteProcessor);
};

// 添加删除任务
export const addAppDeleteJob = (data: AppDeleteJobData) => appDeleteMQService.addJob(data);

/** 只恢复已提交删除标记的资源，沿用原投递入口去重和重排失败任务。 */
export const recoverAppDeleteJobs = (assertValid: () => void) =>
  recoverJobs({
    rows: injectRepo(AppRepoToken).iterateDeletionRoots(),
    assertValid,
    enqueue: ({ _id, teamId }) => addAppDeleteJob({ teamId, appId: _id })
  });
