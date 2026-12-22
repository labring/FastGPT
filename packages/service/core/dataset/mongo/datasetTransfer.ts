import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isPermissionSyncDataset } from '@fastgpt/global/core/dataset/apiDataset/utils';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { TransferredResourceItem } from '@fastgpt/global/support/user/team/type';

export type DatasetCollectionPermissionMeta = {
  collectionPermissionEnabled: boolean;
  isPermissionSync: boolean;
};

/** 将离职成员在团队内拥有的全部知识库转移给目标成员，返回已转移 ID 及未删除资源的通知清单。 */
export const transferMemberDatasets = async ({
  teamId,
  fromTmbId,
  toTmbId,
  tx
}: {
  teamId: string;
  fromTmbId: string;
  toTmbId: string;
  tx?: DbSession;
}): Promise<{ ids: string[]; resources: TransferredResourceItem[] }> => {
  const datasetRepo = injectRepo(DatasetRepoToken);
  const normalizedTeamId = String(teamId);
  const normalizedFromTmbId = String(fromTmbId);
  const normalizedToTmbId = String(toTmbId);

  const rows = await datasetRepo.listTransferItemsByOwner({
    teamId: normalizedTeamId,
    tmbId: normalizedFromTmbId,
    tx
  });
  const ids = rows.map((dataset) => normalizeEntityId(String(dataset._id)));
  if (ids.length > 0) {
    await datasetRepo.transferOwnerByIds({
      teamId: normalizedTeamId,
      datasetIds: ids,
      fromTmbId: normalizedFromTmbId,
      toTmbId: normalizedToTmbId,
      tx
    });
  }
  const resources: TransferredResourceItem[] = rows
    .filter((dataset) => dataset.deleteTime === null || dataset.deleteTime === undefined)
    .map((dataset) => ({
      kind: dataset.type === DatasetTypeEnum.folder ? 'datasetFolder' : 'dataset',
      name: dataset.name
    }));
  return { ids, resources };
};

/**
 * 按 `_id` 升序对指定 datasetIds 递增 `collectionPermissionVersion` 获取事务写锁，并返回锁后的集合权限开关与外部托管状态。
 * 与 `dataset/update` 开启外部托管和 `datasetSwitch` 启停集合权限共享同一写锁，防止快照读遗漏并发开启的外部托管状态。
 */
export const lockDatasetCollectionPermissionMeta = async ({
  teamId,
  datasetIds,
  tx
}: {
  teamId: string;
  datasetIds: string[];
  tx?: DbSession;
}): Promise<Map<string, DatasetCollectionPermissionMeta>> => {
  const uniqueIds = Array.from(
    new Set(datasetIds.filter(Boolean).map((id) => normalizeEntityId(String(id))))
  ).sort();
  if (uniqueIds.length === 0) return new Map();

  const datasetRepo = injectRepo(DatasetRepoToken);
  const normalizedTeamId = String(teamId);
  const result = new Map<string, DatasetCollectionPermissionMeta>();

  for (const datasetId of uniqueIds) {
    const dataset = tx
      ? await datasetRepo.lockCollectionPermissionMeta({
          datasetId,
          teamId: normalizedTeamId,
          tx
        })
      : await datasetRepo.findCollectionPermissionMeta({
          datasetId,
          teamId: normalizedTeamId
        });
    if (!dataset) continue;
    if (tx && dataset.collectionPermissionTask) throw DatasetErrEnum.collectionPermissionBusy;
    result.set(datasetId, {
      collectionPermissionEnabled: Boolean(dataset.collectionPermissionEnabled),
      isPermissionSync: isPermissionSyncDataset(dataset.apiDatasetServer)
    });
  }

  return result;
};
