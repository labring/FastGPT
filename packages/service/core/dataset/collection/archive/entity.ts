import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionArchiveItemDTO } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { DatasetCollectionSchemaType } from '@fastgpt/global/core/dataset/type';
import { MongoDatasetData } from '../../data/schema';

export type DatasetArchiveCollection = {
  collectionId: string;
  parentId: string | null;
  name: string;
  type: string;
  fileId?: string;
};

export type DatasetArchiveImageFile = {
  dataId: string;
  collectionId: string;
  imageId: string;
};

export type DatasetArchiveCollectionPermissionItem = Pick<
  DatasetCollectionSchemaType,
  '_id' | 'datasetId' | 'tmbId' | 'parentId' | 'inheritPermission' | 'type'
>;

const normalizeArchiveCollection = (
  collection: DatasetCollectionArchiveItemDTO
): DatasetArchiveCollection => ({
  collectionId: collection._id,
  parentId: collection.parentId,
  name: collection.name,
  type: collection.type,
  fileId: collection.fileId
});

/** 按可信团队和知识库边界批量读取指定 Collection。 */
export const findArchiveCollectionsByIds = async ({
  teamId,
  datasetId,
  collectionIds
}: {
  teamId: string;
  datasetId: string;
  collectionIds: string[];
}) => {
  const collections = await injectRepo(DatasetCollectionRepoToken).findArchiveItemsByIds({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionIds: collectionIds.map(String)
  });

  return collections.map(normalizeArchiveCollection);
};

/**
 * 按可信团队和知识库边界流式读取一层子 Collection。
 * 底层游标使用固定批次拉取，调用方提前退出迭代时也会关闭服务端游标。
 */
export async function* iterateArchiveCollectionsByParentIds({
  teamId,
  datasetId,
  parentIds
}: {
  teamId: string;
  datasetId: string;
  parentIds: string[];
}) {
  const iterator = injectRepo(DatasetCollectionRepoToken).iterateArchiveItemsByParentIds({
    teamId: String(teamId),
    datasetId: String(datasetId),
    parentIds: parentIds.map(String),
    batchSize: 500
  });
  for await (const collection of iterator) {
    yield normalizeArchiveCollection(collection);
  }
}

/**
 * 按可信团队和知识库边界分批读取 data 中的原始图片 key。
 * 不补读 training，避免训练迁移期间两次查询之间发生漏读；仅在训练队列中的图片暂不归档。
 */
export async function* iterateArchiveImageFilesByCollectionIds({
  teamId,
  datasetId,
  collectionIds
}: {
  teamId: string;
  datasetId: string;
  collectionIds: string[];
}): AsyncGenerator<DatasetArchiveImageFile> {
  if (collectionIds.length === 0) return;

  const filter = {
    teamId,
    datasetId,
    collectionId: { $in: collectionIds },
    imageId: { $type: 'string', $ne: '' }
  };
  const fields = '_id collectionId imageId chunkIndex';
  const sort = { collectionId: 1, chunkIndex: 1, _id: 1 } as const;

  const dataCursor = MongoDatasetData.find(filter, fields)
    .sort(sort)
    .lean()
    .cursor({ batchSize: 500 });

  try {
    for await (const item of dataCursor) {
      if (typeof item.imageId !== 'string' || !item.imageId) continue;
      yield {
        dataId: String(item._id),
        collectionId: String(item.collectionId),
        imageId: item.imageId
      };
    }
  } finally {
    await dataCursor.close().catch(() => undefined);
  }
}

/** 按归档边界读取 Collection 权限解析所需的完整字段。 */
export const findArchiveCollectionPermissionItems = ({
  teamId,
  datasetId,
  collectionIds
}: {
  teamId: string;
  datasetId: string;
  collectionIds: string[];
}): Promise<DatasetArchiveCollectionPermissionItem[]> =>
  injectRepo(DatasetCollectionRepoToken).listPermissionItemsByIds({
    teamId: String(teamId),
    datasetId: String(datasetId),
    ids: collectionIds.map(String)
  });
