import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';

/** 在同一事务内标记知识库删除并撤销在途训练的提交权。 */
export const markDatasetsForDeletion = async (
  input: { teamId: string; datasetIds?: string[] },
  tx?: DbSession
): Promise<void> => {
  if (!tx) {
    return runInTransaction((tx) => markDatasetsForDeletion(input, tx), {
      repos: [DatasetRepoToken, DatasetCollectionRepoToken]
    });
  }
  const { teamId, datasetIds } = input;
  const normalizedTeamId = String(teamId);
  const normalizedDatasetIds = datasetIds?.map(String);
  await injectRepo(DatasetRepoToken).markDeleted({
    teamId: normalizedTeamId,
    ...(normalizedDatasetIds !== undefined ? { datasetIds: normalizedDatasetIds } : {}),
    tx
  });
  // 集合版本和 Worker 回写使用同一写锁，也会锁住尚未分配 runId 的活跃轮次。
  await injectRepo(DatasetCollectionRepoToken).revokeActiveTrainingByDatasets({
    teamId: normalizedTeamId,
    ...(normalizedDatasetIds !== undefined ? { datasetIds: normalizedDatasetIds } : {}),
    tx
  });
};
