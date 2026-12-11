import { APP_LIST_SORT_SPEC_MAP, AppListSortEnum } from '@fastgpt/global/core/app/constants';

const toMongoSort = ([field, direction]: readonly [string, 1 | -1]): Record<string, 1 | -1> => ({
  [field]: direction
});

/**
 * 列表排序枚举到 MongoDB 物理排序字段映射（派生自 `@fastgpt/global` 共享排序定义，不向前端或全局层泄露驱动排序结构）。
 */
export const APP_LIST_SORT_MONGO_MAP: Record<AppListSortEnum, Record<string, 1 | -1>> = {
  [AppListSortEnum.updateTimeDesc]: toMongoSort(
    APP_LIST_SORT_SPEC_MAP[AppListSortEnum.updateTimeDesc]
  ),
  [AppListSortEnum.createTimeDesc]: toMongoSort(
    APP_LIST_SORT_SPEC_MAP[AppListSortEnum.createTimeDesc]
  ),
  [AppListSortEnum.createTimeAsc]: toMongoSort(
    APP_LIST_SORT_SPEC_MAP[AppListSortEnum.createTimeAsc]
  )
};
