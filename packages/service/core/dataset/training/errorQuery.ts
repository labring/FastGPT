import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetTrainingErrorRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type {
  DatasetTrainingErrorCollectionPageInput,
  DatasetTrainingErrorPageInput,
  DatasetTrainingErrorRepository,
  DatasetTrainingErrorScope
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { getCollectionSourceData } from '@fastgpt/global/core/dataset/collection/utils';
import type { GetDatasetTrainingErrorResponse } from '@fastgpt/global/openapi/core/dataset/training/api';

/** 为已授权范围提供训练异常查询，由构造函数注入仓储。 */
export class DatasetTrainingErrorService {
  private readonly repo: DatasetTrainingErrorRepository;

  constructor({
    repo = injectRepo(DatasetTrainingErrorRepoToken)
  }: { repo?: DatasetTrainingErrorRepository } = {}) {
    this.repo = repo;
  }

  hasErrors(scope: DatasetTrainingErrorScope): Promise<boolean> {
    return this.repo.hasErrors(scope);
  }

  getItemPage(
    input: DatasetTrainingErrorPageInput
  ): ReturnType<DatasetTrainingErrorRepository['getItemPage']> {
    return this.repo.getItemPage(input);
  }

  /** 为分页结果补齐集合的来源信息和预览状态。 */
  async getCollectionPage(
    input: DatasetTrainingErrorCollectionPageInput
  ): Promise<GetDatasetTrainingErrorResponse> {
    const { list, total } = await this.repo.getCollectionPage(input);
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
  }
}

export const datasetTrainingErrorService = new DatasetTrainingErrorService();
