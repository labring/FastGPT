import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { computeFilterIntersection } from '../utils';

type CollectionMetadataMatch = {
  createTime?: { $gte?: string; $lte?: string };
  collectionIds?: string[];
};

/**
 * 将文件或文件夹 ID 展开为真正可召回的非文件夹 Collection ID。
 * 查询始终受 teamId + datasetIds 限制，防止跨知识库展开。
 */
export const expandCollectionIds = async ({
  teamId,
  datasetIds,
  parentCollectionIds
}: {
  teamId: string;
  datasetIds: string[];
  parentCollectionIds?: string[];
}): Promise<string[] | undefined> => {
  if (!parentCollectionIds) return;
  if (parentCollectionIds.length === 0) return [];

  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const normalizedTeamId = String(teamId);
  const normalizedDatasetIds = datasetIds.map(String);

  const collections = await datasetCollectionRepo.listIdsAndTypesByDatasetsAndIds({
    teamId: normalizedTeamId,
    datasetIds: normalizedDatasetIds,
    ids: parentCollectionIds.map(String),
    useReadReplica: true
  });

  const resultIds = new Set(
    collections.filter((item) => item.type !== 'folder').map((item) => String(item._id))
  );
  const folderIds = collections
    .filter((item) => item.type === 'folder')
    .map((item) => String(item._id));

  if (folderIds.length > 0) {
    const childCollectionIds = await datasetCollectionRepo.listIdsByDatasetsAndParents({
      teamId: normalizedTeamId,
      datasetIds: normalizedDatasetIds,
      parentIds: folderIds,
      useReadReplica: true
    });
    const childIds = await expandCollectionIds({
      teamId,
      datasetIds,
      parentCollectionIds: childCollectionIds
    });
    childIds?.forEach((id) => resultIds.add(id));
  }

  return [...resultIds];
};

/** 将标签结果与时间、Collection ID 条件求交。 */
export const applySharedCollectionMetadataFilters = async ({
  teamId,
  datasetIds,
  metadataMatch,
  tagCollectionIds
}: {
  teamId: string;
  datasetIds: string[];
  metadataMatch: CollectionMetadataMatch;
  tagCollectionIds?: string[];
}): Promise<string[] | undefined> => {
  const getCreateTime = metadataMatch.createTime?.$gte;
  const lteCreateTime = metadataMatch.createTime?.$lte;
  const createTimeCollectionIds =
    getCreateTime || lteCreateTime
      ? await injectRepo(DatasetCollectionRepoToken).listIdsByDatasetsAndCreateTime({
          teamId: String(teamId),
          datasetIds: datasetIds.map(String),
          ...(getCreateTime ? { createTimeGte: new Date(getCreateTime) } : {}),
          ...(lteCreateTime ? { createTimeLte: new Date(lteCreateTime) } : {}),
          useReadReplica: true
        })
      : undefined;

  const inputCollectionIds =
    Array.isArray(metadataMatch.collectionIds) && metadataMatch.collectionIds.length > 0
      ? await expandCollectionIds({
          teamId,
          datasetIds,
          parentCollectionIds: metadataMatch.collectionIds
        })
      : undefined;
  if (inputCollectionIds?.length === 0) return [];

  const collectionIds = computeFilterIntersection([
    tagCollectionIds,
    createTimeCollectionIds,
    inputCollectionIds
  ]);

  return expandCollectionIds({ teamId, datasetIds, parentCollectionIds: collectionIds });
};
