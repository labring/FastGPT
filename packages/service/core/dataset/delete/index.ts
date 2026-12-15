import { recoverJobs } from '../../../common/system/mqRecovery';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { datasetDeleteProcessor } from './processor';
import { datasetDeleteMQService, type DatasetDeleteJobData } from '@fastgpt/dal/redis/bullmq';

export type { DatasetDeleteJobData } from '@fastgpt/dal/redis/bullmq';

// 创建工作进程
export const initDatasetDeleteWorker = () => {
  return datasetDeleteMQService.getWorker(datasetDeleteProcessor);
};

// 添加删除任务
export const addDatasetDeleteJob = (data: DatasetDeleteJobData) =>
  datasetDeleteMQService.addJob(data);

/** 只恢复已提交删除标记的资源，沿用原投递入口去重和重排失败任务。 */
export const recoverDatasetDeleteJobs = (assertValid: () => void) =>
  recoverJobs({
    rows: injectRepo(DatasetRepoToken).iterateDeletionRoots(),
    assertValid,
    enqueue: ({ _id, teamId }) => addDatasetDeleteJob({ teamId, datasetId: _id })
  });
