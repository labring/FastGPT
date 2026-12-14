import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import {
  defaultSubtreeMaxDepth,
  defaultSubtreeMaxNodes,
  getDescendantFolderIds
} from '@fastgpt/global/common/parentFolder/subtree';
import { getFolderPathIndex } from '@fastgpt/global/common/parentFolder/tree';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';

const logger = getLogger(LogCategories.MODULE.DATASET);

type DatasetFolderPathItem = {
  _id: string;
  parentId: string | null;
  ancestorIds: string[];
  type: DatasetTypeEnum.folder;
};

/** 加载当前知识库目录树的文件夹 ID，并基于 parentId 生成可用于浏览的路径。 */
export const getDatasetFolderListScope = async ({
  teamId,
  currentFolderId
}: {
  teamId: string;
  currentFolderId: string | null;
}): Promise<{ folders: DatasetFolderPathItem[]; folderIds: string[] }> => {
  const datasetRepo = injectRepo(DatasetRepoToken);
  const normalizedTeamId = String(teamId);
  const loadFolders = async (ids?: string[]) =>
    datasetRepo.listFolderHierarchyNodes({
      teamId: normalizedTeamId,
      ...(ids ? { ids } : {}),
      activeOnly: true
    });

  const currentFolder = currentFolderId
    ? await datasetRepo.findParentLinkById({
        id: String(currentFolderId),
        teamId: normalizedTeamId,
        activeOnly: true,
        folderOnly: true
      })
    : null;
  if (currentFolderId && !currentFolder) return { folders: [], folderIds: [] };

  const folderDocs = currentFolderId
    ? await (async () => {
        const [indexedDescendants, descendants] = await Promise.all([
          datasetRepo.listActiveDescendantFolderIdsByAncestor({
            teamId: normalizedTeamId,
            ancestorId: String(currentFolderId)
          }),
          getDescendantFolderIds({
            rootIds: [currentFolderId],
            maxDepth: defaultSubtreeMaxDepth,
            maxNodes: defaultSubtreeMaxNodes,
            findChildFolders: async (parentIds) => {
              const children = await datasetRepo.listParentLinksByParent({
                teamId: normalizedTeamId,
                parentIds,
                activeOnly: true,
                folderOnly: true
              });
              return children.map(({ _id }) => String(_id));
            }
          })
        ]);
        if (descendants.truncated) {
          logger.warn(
            `[getDatasetFolderListScope] parentId fallback traversal truncated: folderId=${currentFolderId}`
          );
        }
        const ids = new Set([currentFolderId, ...indexedDescendants, ...descendants.ids]);
        return loadFolders([...ids]);
      })()
    : await loadFolders();

  const paths = getFolderPathIndex({
    folders: folderDocs.map((folder) => ({
      id: String(folder._id),
      parentId: folder.parentId ? String(folder.parentId) : null
    })),
    currentFolderId,
    // 展示路径只用于定位文件夹，不施加“新建文件夹”的策略上限，否则深层历史目录会被直接过滤掉。
    maxDepth: defaultSubtreeMaxDepth
  });
  const folders = folderDocs.flatMap((folder) => {
    const id = String(folder._id);
    const ancestorIds = paths.get(id);
    return ancestorIds === undefined
      ? []
      : [
          {
            _id: id,
            parentId: folder.parentId ? String(folder.parentId) : null,
            ancestorIds,
            type: DatasetTypeEnum.folder as const
          }
        ];
  });

  return { folders, folderIds: folders.map(({ _id }) => _id) };
};

/** 判断非所有者是否拥有文件夹真实读取权限，或可通过其可读子资源浏览。 */
export const hasReadableDatasetFolderChild = async ({
  teamId,
  folderIds,
  readableResourceIds
}: {
  teamId: string;
  folderIds: string[];
  readableResourceIds: string[];
}) => {
  if (folderIds.length === 0 || readableResourceIds.length === 0) return false;
  return injectRepo(DatasetRepoToken).hasActiveChildInFolders({
    teamId: String(teamId),
    folderIds: folderIds.map(String),
    datasetIds: readableResourceIds.map(String)
  });
};
