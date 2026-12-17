import type { DatasetListItemType } from '@fastgpt/global/core/dataset/type';
import { isKnownDatasetType } from '@fastgpt/global/core/dataset/utils';

/**
 * 判断知识库列表项是否为已知类型且允许交互操作（进入详情/目录、拖拽、操作菜单、批量选择与提交）。
 * 单行交互、拖拽、全选与批量提交统一复用该判断。
 */
export const isDatasetItemOperable = (dataset: Pick<DatasetListItemType, 'type'>) =>
  isKnownDatasetType(dataset.type);

/** 判断知识库列表项是否可参与批量选择、全选及批量移动/删除。 */
export const canBatchOperateDataset = (dataset: Pick<DatasetListItemType, 'type' | 'permission'>) =>
  isDatasetItemOperable(dataset) &&
  Boolean(dataset.permission?.hasManagePer || dataset.permission?.isOwner);

/** 过滤出允许进入批量移动/删除提交的知识库项。 */
export const filterBatchOperableDatasets = <
  T extends Pick<DatasetListItemType, '_id' | 'type' | 'permission'>
>(
  datasets: T[],
  selectedIds?: readonly string[]
): T[] => {
  const selectedIdSet = selectedIds ? new Set(selectedIds) : undefined;
  return datasets.filter(
    (dataset) =>
      canBatchOperateDataset(dataset) && (!selectedIdSet || selectedIdSet.has(dataset._id))
  );
};
