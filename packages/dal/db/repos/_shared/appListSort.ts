import { AppListSortEnum } from '@fastgpt/global/core/app/constants';

/**
 * 列表排序枚举到 MongoDB 物理排序字段映射（DAL 内部共享，不向前端或全局层泄露驱动排序结构）。
 */
export const APP_LIST_SORT_MONGO_MAP: Record<AppListSortEnum, Record<string, 1 | -1>> = {
  [AppListSortEnum.updateTimeDesc]: { updateTime: -1 },
  [AppListSortEnum.createTimeDesc]: { createTime: -1 },
  [AppListSortEnum.createTimeAsc]: { createTime: 1 }
};
