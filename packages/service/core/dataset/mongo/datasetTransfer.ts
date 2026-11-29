import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bridgeDbSessionToClientSession } from '../../../common/mongo/sessionRun';
import { MongoDataset } from '../schema';

export type DatasetCollectionPermissionMeta = {
  collectionPermissionEnabled: boolean;
  isPermissionSync: boolean;
};

/** 将离职成员在团队内拥有的全部知识库转移给目标成员，并返回已转移的知识库 ID 列表。 */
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
}): Promise<string[]> => {
  const session = bridgeDbSessionToClientSession(tx);
  const ownedDatasets = await MongoDataset.find(
    { teamId, tmbId: fromTmbId },
    '_id',
    session ? { session } : undefined
  ).lean();
  const ownedDatasetIds = ownedDatasets.map((dataset) => normalizeEntityId(String(dataset._id)));

  if (ownedDatasetIds.length > 0) {
    await MongoDataset.updateMany(
      {
        teamId,
        _id: { $in: ownedDatasetIds },
        tmbId: fromTmbId
      },
      {
        $set: { tmbId: toTmbId }
      },
      session ? { session } : undefined
    );
  }

  return ownedDatasetIds;
};

/** 仅针对指定 datasetIds 批量读取集合权限开关与外部托管同步标记，避免全团队扫描。 */
export const findDatasetCollectionPermissionMeta = async ({
  teamId,
  datasetIds,
  tx
}: {
  teamId: string;
  datasetIds: string[];
  tx?: DbSession;
}): Promise<Map<string, DatasetCollectionPermissionMeta>> => {
  const uniqueIds = Array.from(new Set(datasetIds.filter(Boolean)));
  if (uniqueIds.length === 0) return new Map();

  const session = bridgeDbSessionToClientSession(tx);
  const datasets = await MongoDataset.find(
    { teamId, _id: { $in: uniqueIds } },
    '_id collectionPermissionEnabled apiDatasetServer.permissionSync',
    session ? { session } : undefined
  ).lean();

  return new Map(
    datasets.map((dataset) => [
      normalizeEntityId(String(dataset._id)),
      {
        collectionPermissionEnabled: Boolean(dataset.collectionPermissionEnabled),
        isPermissionSync: Boolean(dataset.apiDatasetServer?.permissionSync)
      }
    ])
  );
};
