import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ApiFileUpdateTimeStateRepo } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { UserError } from '@fastgpt/global/common/error/utils';
import { buildDatasetCollectionNameSortKey } from './sortKey';

/**
 * 批量统计指定团队知识库内所有层级的非目录 collection 数量，不按文件权限过滤。
 * 未命中或非法的 datasetId 返回 0；没有有效 ID 时不查询数据库。
 * 复用类型/目录索引避免回表，精确计数仍需扫描范围内的非目录索引项。
 */
export const countDatasetCollectionsByDatasetIds = async ({
  teamId,
  datasetIds
}: {
  teamId: string;
  datasetIds: string[];
}): Promise<Map<string, number>> =>
  injectRepo(DatasetCollectionRepoToken).countNonFolderByDatasetIds({
    teamId: String(teamId),
    datasetIds: datasetIds.map(String)
  });

/** 首次直接上传时原子初始化稳定图片目录；重训继承该值，不依赖当前集合 _id 清理旧目录。 */
export const getOrCreateChunkImagePrefixId = async ({
  teamId,
  datasetId,
  collectionId,
  tx
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  tx?: DbSession;
}) => {
  const prefixId = await injectRepo(DatasetCollectionRepoToken).ensureChunkImagePrefixId({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionId: String(collectionId),
    tx
  });
  if (!prefixId) throw new UserError('Collection no longer exists');
  return prefixId;
};

/** 校验指定集合是否持有给定的正文图片目录标识；用于同事务内联图片归属核验。 */
export const hasCollectionChunkImagePrefix = async ({
  teamId,
  datasetId,
  collectionId,
  chunkImagePrefixId,
  tx
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  chunkImagePrefixId: string;
  tx?: DbSession;
}): Promise<boolean> =>
  injectRepo(DatasetCollectionRepoToken).hasChunkImagePrefixId({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionId: String(collectionId),
    chunkImagePrefixId,
    tx
  });

/** 重建前从删除事务读取最新目录；鉴权或远端拉取期间可能刚发生首次上传，不能沿用旧快照。 */
export const readChunkImagePrefixIdForRebuild = async ({
  teamId,
  datasetId,
  collectionId,
  tx
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  tx?: DbSession;
}) => {
  const res = await injectRepo(DatasetCollectionRepoToken).findChunkImagePrefixId({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionId: String(collectionId),
    tx
  });
  if (!res.exists) throw new UserError('Collection no longer exists');
  return res.chunkImagePrefixId;
};

/**
 * 同步收敛时更新单个 collection 的名称与已确认的远端标记。
 * 走专用仓储方法（同 metadata.apiFileSourceId 的写入通道），条件固定 `_id + teamId + datasetId`，
 * 防止跨团队/跨库误写；两者都没有可写值时不发空更新。
 */
export const updateApiFileCollectionSyncMetadata = async ({
  collectionId,
  teamId,
  datasetId,
  name,
  apiFileUpdateTime,
  tx
}: {
  collectionId: string;
  teamId: string;
  datasetId: string;
  name?: string;
  /** 远端时间与来源指纹成对写入：只有时间没有来源的标记不可信，不允许出现中间态。 */
  apiFileUpdateTime?: ApiFileUpdateTimeStateRepo;
  /** 调用方事务：需要和名称/时间同批提交时传入；独立写调用可省略。 */
  tx?: DbSession;
}) => {
  if (name === undefined && apiFileUpdateTime === undefined) return;

  const state = {
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionId: String(collectionId),
    apiFileUpdateTime,
    tx
  };
  await injectRepo(DatasetCollectionRepoToken).updateApiFileSyncStateById(
    name !== undefined
      ? { ...state, name, nameSortKey: buildDatasetCollectionNameSortKey(name) }
      : state
  );
};
