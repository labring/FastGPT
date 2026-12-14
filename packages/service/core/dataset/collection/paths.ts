import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { ParentTreePathItemType } from '@fastgpt/global/common/parentFolder/type';
import { LEGACY_SYSTEM_ROOT_API_FILE_ID } from '../apiDataset/utils';
import { type ClientSession } from '../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../common/mongo/sessionRun';
import { getFolderParentPathItems } from '../../../common/parentFolder/ancestorIds';

/**
 * 查询同一团队和知识库内的面包屑，包含当前资源；环、断链或超深路径会被截断。
 * 审计更新可传入 session，让祖先目录与集合属性共用同一事务快照。
 */
export async function getDatasetCollectionPaths({
  parentId = '',
  teamId,
  datasetId,
  session
}: {
  parentId?: string;
  teamId: string;
  datasetId: string;
  session?: ClientSession;
}): Promise<ParentTreePathItemType[]> {
  const tx = bridgeClientSessionToDbSession(session, 'main');
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  return getFolderParentPathItems({
    folderId: parentId || null,
    findFolder: (id) =>
      collectionRepo.findPathNodeById({
        id: String(id),
        teamId: String(teamId),
        datasetId: String(datasetId),
        // 当前资源可为文件，其余祖先只能是文件夹；同时跳过升级过渡期残留的 SYSTEM_ROOT 虚拟根哨兵。
        excludeApiFileId: LEGACY_SYSTEM_ROOT_API_FILE_ID,
        folderOnly: id !== parentId,
        tx
      })
  });
}
