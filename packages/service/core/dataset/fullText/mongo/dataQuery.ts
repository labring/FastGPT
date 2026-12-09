import type { DatasetDataSchemaType } from '@fastgpt/global/core/dataset/type';
import { MongoDatasetData } from '../../data/schema';
import { datasetDataSelectField } from '../../search/defaultRecall/constant';

/**
 * 按团队、知识库、集合范围与候选向量 ID 从主库一次性读取有效业务块，
 * 用于过滤孤儿向量/已替换旧向量并直接带出召回所需投影字段。
 */
export const findActiveDatasetDataByVectorIds = async ({
  teamId,
  datasetIds,
  collectionIds,
  vectorIds
}: {
  teamId: string;
  datasetIds: string[];
  collectionIds: string[];
  vectorIds: string[];
}): Promise<DatasetDataSchemaType[]> =>
  (await MongoDatasetData.find(
    {
      teamId,
      datasetId: { $in: datasetIds },
      collectionId: { $in: collectionIds },
      'indexes.dataId': { $in: vectorIds }
    },
    datasetDataSelectField
  )
    .read('primary')
    .lean()) as DatasetDataSchemaType[];
