import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { getLogger, LogCategories } from '../../../../common/logger';
import { computeFilterIntersection } from '../utils';

const logger = getLogger(LogCategories.MODULE.DATASET.COLLECTION);
// 远高于系统允许的最大目录深度上限（20），既不截断历史深层目录，又防止异常脏数据无限查询。
const MAX_FOLDER_EXPAND_DEPTH = 32;

type CollectionMetadataMatch = {
  createTime?: { $gte?: string; $lte?: string };
  collectionIds?: string[];
};

/**
 * 将文件或文件夹 ID 展开为真正可召回的非文件夹 Collection ID。
 * 查询始终受 teamId + datasetIds 限制，防止跨知识库展开；
 * 迭代展开并记录已访问目录，防止历史脏 parentId 成环导致无限查库。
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

  const resultIds = new Set<string>();
  const visitedFolderIds = new Set<string>();
  let frontier = [...new Set(parentCollectionIds.map(String))];
  let depth = 0;

  while (frontier.length > 0) {
    const collections = await datasetCollectionRepo.listIdsAndTypesByDatasetsAndIds({
      teamId: normalizedTeamId,
      datasetIds: normalizedDatasetIds,
      ids: frontier,
      useReadReplica: true
    });

    const nextFolderIds: string[] = [];
    for (const item of collections) {
      const id = String(item._id);
      if (item.type !== 'folder') {
        resultIds.add(id);
        continue;
      }
      if (!visitedFolderIds.has(id)) {
        visitedFolderIds.add(id);
        nextFolderIds.push(id);
      }
    }

    if (nextFolderIds.length === 0) {
      break;
    }

    if (depth >= MAX_FOLDER_EXPAND_DEPTH) {
      logger.warn('Dataset collection folder expansion reached max depth; stopping traversal', {
        teamId: normalizedTeamId,
        datasetIds: normalizedDatasetIds,
        depth,
        pendingFolderCount: nextFolderIds.length
      });
      break;
    }

    const childCollectionIds = await datasetCollectionRepo.listIdsByDatasetsAndParents({
      teamId: normalizedTeamId,
      datasetIds: normalizedDatasetIds,
      parentIds: nextFolderIds,
      useReadReplica: true
    });
    frontier = [
      ...new Set(
        childCollectionIds
          .map(String)
          .filter((id) => !visitedFolderIds.has(id) && !resultIds.has(id))
      )
    ];
    depth += 1;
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
