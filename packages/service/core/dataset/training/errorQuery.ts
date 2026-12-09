import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetTrainingErrorRepoToken } from '@fastgpt/dal/db/repos/datasetTrainingError/repo';
import type {
  DatasetTrainingErrorCollectionPageInput,
  DatasetTrainingErrorItemDTO,
  DatasetTrainingErrorPageInput,
  DatasetTrainingErrorRepository,
  DatasetTrainingErrorScope
} from '@fastgpt/dal/db/repos/datasetTrainingError/repo.type';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { getCollectionSourceData } from '@fastgpt/global/core/dataset/collection/utils';
import type { DatasetCollectionTrainingPausedStatus } from '@fastgpt/global/core/dataset/type';
import type {
  GetDatasetTrainingErrorResponse,
  TrainingErrorItemType
} from '@fastgpt/global/openapi/core/dataset/training/api';

const pausedErrorMsgMap: Record<DatasetCollectionTrainingPausedStatus, string> = {
  paused_unpaid: i18nT('common:code_error.team_error.ai_points_not_enough'),
  paused_capacity: i18nT('common:code_error.team_error.dataset_size_not_enough')
};

const mapTrainingErrorItem = (item: DatasetTrainingErrorItemDTO): TrainingErrorItemType => {
  const { pausedStatus, ...rest } = item;
  return {
    ...rest,
    ...(pausedStatus ? { errorMsg: rest.errorMsg ?? pausedErrorMsgMap[pausedStatus] } : {})
  };
};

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

  async getItemPage(
    input: DatasetTrainingErrorPageInput
  ): Promise<{ items: TrainingErrorItemType[]; total: number }> {
    const { items, total } = await this.repo.getItemPage(input);
    return {
      total,
      items: items.map(mapTrainingErrorItem)
    };
  }

  /** 为分页结果补齐集合的来源信息和预览状态，并将欠费阻塞标记映射为国际化提示文案。 */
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
        items: items.map(mapTrainingErrorItem),
        errorCount,
        hasMoreItems: items.length < errorCount
      }))
    };
  }
}

export const datasetTrainingErrorService = new DatasetTrainingErrorService();
