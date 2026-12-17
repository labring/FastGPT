import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { collectionDeleteMQService } from '@fastgpt/dal/redis/bullmq';
import { recoverJobs } from '../../../common/system/mqRecovery';
import { cleanupDeletedCollections } from './controller';

/** 在独立队列中按知识库处理已提交的集合删除标记。 */
export const initCollectionDeleteWorker = () =>
  collectionDeleteMQService.getWorker(({ data }) => cleanupDeletedCollections(data));

/** 提交后入队失败、任务耗尽或运行末尾又有新标记，统一按库补投。 */
export const recoverCollectionDeleteJobs = (assertValid: () => void) =>
  recoverJobs({
    rows: injectRepo(DatasetCollectionRepoToken).iterateDeletionDatasets(),
    assertValid,
    enqueue: ({ _id, teamId }) => collectionDeleteMQService.addJob({ teamId, datasetId: _id })
  });
