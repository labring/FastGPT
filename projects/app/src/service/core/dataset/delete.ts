import type { ApiRequestProps } from '@fastgpt/next/type';
import { OwnerPermissionVal } from '@fastgpt/global/support/permission/constant';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { findDatasetAndAllChildren } from '@fastgpt/service/core/dataset/controller';
import { removeDatasetSyncSchedulers } from '@fastgpt/service/core/dataset/delete/processor';
import { markDatasetsForDeletion } from '@fastgpt/service/core/dataset/delete/mongo/mark';
import { addDatasetDeleteJob } from '@fastgpt/service/core/dataset/delete';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import { addAuditLog, getI18nDatasetType } from '@fastgpt/service/support/user/audit/util';
import { buildDatasetAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';

/**
 * 删除知识库或文件夹子树：标记删除后移除同步调度、投递清理任务并记录审计日志。
 * 返回被删除的知识库与文件夹 ID 列表。
 */
export const deleteDataset = async ({
  req,
  id
}: {
  req: ApiRequestProps;
  id: string;
}): Promise<string[]> => {
  const { teamId, tmbId, dataset } = await authDataset({
    req,
    authToken: true,
    authApiKey: true,
    datasetId: id,
    per: OwnerPermissionVal
  });
  const datasets = await findDatasetAndAllChildren({
    teamId,
    datasetId: id,
    fields: '_id'
  });
  const datasetIds = datasets.map((item) => item._id);

  await runInTransaction(
    async (tx) => {
      await markDatasetsForDeletion({ teamId, datasetIds }, tx);
      // 调度撤销和删除投递独立执行，任一步失败都可以按已提交的标记恢复。
      tx.afterCommit(() => removeDatasetSyncSchedulers(datasetIds));
      tx.afterCommit(async () => {
        await addDatasetDeleteJob({ teamId, datasetId: id });
      });
    },
    withMongoCommitTimeout([DatasetRepoToken, DatasetCollectionRepoToken])
  );

  addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.DELETE_DATASET,
    resources: [
      buildDatasetAuditResource(
        { _id: id, name: dataset.name, avatar: dataset.avatar, type: dataset.type },
        { deleted: true }
      )
    ],
    params: {
      datasetName: dataset.name,
      datasetType: getI18nDatasetType(dataset.type)
    }
  });

  return datasetIds.map(String);
};
