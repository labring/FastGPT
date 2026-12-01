import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetTrainingErrorRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetTrainingErrorCollectionPageInput } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { getCollectionSourceData } from '@fastgpt/global/core/dataset/collection/utils';
import type { GetDatasetTrainingErrorResponse } from '@fastgpt/global/openapi/core/dataset/training/api';

export const datasetTrainingErrorQuery = injectRepo(DatasetTrainingErrorRepoToken);

/** 为分页结果补齐集合的来源信息和预览状态。 */
export const getTrainingErrorCollectionPage = async (
  input: DatasetTrainingErrorCollectionPageInput
): Promise<GetDatasetTrainingErrorResponse> => {
  const { list, total } = await datasetTrainingErrorQuery.getCollectionPage(input);
  return {
    total,
    list: list.map(({ collection, items, errorCount }) => ({
      collection: {
        _id: collection._id,
        collectionId: collection._id,
        name: collection.name,
        type: collection.type,
        ...getCollectionSourceData(collection)
      },
      items,
      errorCount,
      hasMoreItems: items.length < errorCount
    }))
  };
};
