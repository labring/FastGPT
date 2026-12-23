import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { DatasetTypeRead } from '@fastgpt/global/core/dataset/type';
import {
  isKnownDatasetCollectionType,
  isKnownDatasetType
} from '@fastgpt/global/core/dataset/utils';
import type { DatasetCollectionsListItemType } from '@fastgpt/global/openapi/core/dataset/collection/api';

type CollectionEligibilityTarget = Pick<
  DatasetCollectionsListItemType,
  'type' | 'folderAccessMode'
>;

/**
 * 判断集合条目是否具备常规可操作资格（非导航目录且自身为已知集合类型）。
 * 拖拽、行内开关、操作菜单、多选/全选及批量提交统一复用该判断。
 */
export const isCollectionItemOperable = (collection: CollectionEligibilityTarget) =>
  collection.folderAccessMode !== 'navigate' && isKnownDatasetCollectionType(collection.type);

/**
 * 判断集合行是否允许点击下钻：
 * - 导航目录允许继续进入已知文件夹以访问可读后代；
 * - 其余条目仅已知集合类型允许进入目录或分块详情，未知集合禁止下钻。
 */
export const canOpenCollectionItem = (collection: CollectionEligibilityTarget) =>
  collection.folderAccessMode === 'navigate'
    ? collection.type === DatasetCollectionTypeEnum.folder
    : isKnownDatasetCollectionType(collection.type);

/** 判断父知识库与单条集合组合是否允许打标签（单行菜单与批量打标签共用）。 */
export const canTagCollectionItem = ({
  datasetType,
  collection
}: {
  datasetType: DatasetTypeRead;
  collection: CollectionEligibilityTarget;
}) =>
  isKnownDatasetType(datasetType) &&
  datasetType !== DatasetTypeEnum.websiteDataset &&
  isCollectionItemOperable(collection);

/** 过滤可参与表格多选与全选的集合列表。 */
export const getSelectableCollections = <T extends CollectionEligibilityTarget>(
  collections: T[]
): T[] => collections.filter(isCollectionItemOperable);

/** 过滤具备写权限且可操作的已选集合（供批量打标签提交）。 */
export const getWritableBatchCollections = <
  T extends CollectionEligibilityTarget & Pick<DatasetCollectionsListItemType, 'permission'>
>(
  selectedItems: T[]
): T[] =>
  selectedItems.filter(
    (item) => isCollectionItemOperable(item) && Boolean(item.permission?.hasWritePer)
  );

/** 过滤具备 Owner 权限且可操作的已选集合（供批量删除提交）。 */
export const getDeletableBatchCollections = <
  T extends CollectionEligibilityTarget & Pick<DatasetCollectionsListItemType, 'permission'>
>(
  selectedItems: T[]
): T[] =>
  selectedItems.filter(
    (item) => isCollectionItemOperable(item) && Boolean(item.permission?.isOwner)
  );

/** 过滤允许进入批量下载提交的可操作集合 ID。 */
export const getDownloadableBatchCollectionIds = <
  T extends CollectionEligibilityTarget & Pick<DatasetCollectionsListItemType, '_id'>
>(
  selectedItems: T[]
): string[] => selectedItems.filter(isCollectionItemOperable).map((item) => item._id);
