import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import { getRootUser } from './users';

/** 创建独立的知识库和集合；返回一致的归属字段，供测试显式构造 data 和 training。 */
export const createDatasetCollectionFixture = async ({
  user
}: { user?: Awaited<ReturnType<typeof getRootUser>> } = {}) => {
  const root = user ?? (await getRootUser());
  const owner = { teamId: String(root.teamId), tmbId: String(root.tmbId) };
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: { ...owner, name: 'test' }
  });
  const collection = await MongoDatasetCollection.create({
    ...owner,
    datasetId: dataset._id,
    name: 'test',
    type: DatasetCollectionTypeEnum.file
  });
  const scope = {
    teamId: String(root.teamId),
    tmbId: String(root.tmbId),
    datasetId: String(dataset._id),
    collectionId: String(collection._id)
  };
  return { root, dataset, collection, scope };
};
