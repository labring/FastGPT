import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import {
  isUsableCollectionTagFilterValue,
  sortCollectionTagValues
} from '@fastgpt/global/core/dataset/tagUtils';
import type { TagFilterOptionItemType } from '@fastgpt/global/openapi/core/dataset/collection/api';

/**
 * 聚合当前知识库 Collection 上已被使用的标签值，不含标签定义。
 * 底层按 tagId 去重后再拉回 Node，空串和非有限数字在本地丢掉。
 */
export const getDatasetTagFilterOptions = async ({
  teamId,
  datasetId
}: {
  teamId: string;
  datasetId: string;
}): Promise<TagFilterOptionItemType[]> => {
  const grouped = await injectRepo(DatasetCollectionRepoToken).aggregateUsedTagValues({
    teamId: String(teamId),
    datasetId: String(datasetId)
  });

  return grouped
    .map((item) => ({
      tagId: String(item.tagId),
      values: sortCollectionTagValues(item.values.filter(isUsableCollectionTagFilterValue))
    }))
    .filter((item) => item.values.length > 0)
    .sort((a, b) => a.tagId.localeCompare(b.tagId));
};
