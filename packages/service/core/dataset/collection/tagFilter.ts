import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { type CollectionTagFilterItem } from '@fastgpt/global/core/dataset/type';
import {
  isUsableCollectionTagFilterValue,
  sortCollectionTagValues
} from '@fastgpt/global/core/dataset/tagUtils';
import type { TagFilterOptionItemType } from '@fastgpt/global/openapi/core/dataset/collection/api';

/**
 * 按 tagFilters 组装 Collection 列表的标签过滤条件。
 * 多个标签或同一标签多值均为 OR。
 */
export const buildCollectionListTagMatch = (tagFilters: CollectionTagFilterItem[] = []) => {
  if (tagFilters.length === 0) return {};

  const conditions = tagFilters.map((filter) => ({
    tags: {
      $elemMatch: {
        tagId: filter.tagId,
        value: { $in: filter.values }
      }
    }
  }));

  if (conditions.length === 1) return conditions[0];
  return { $or: conditions };
};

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
