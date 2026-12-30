import type { DateRangeType } from '@fastgpt/web/components/common/DateRangePicker';
import type { UsageCommonFilters } from '@fastgpt/global/support/wallet/usage/filter';
import type { MultiSelectFilterValue } from '@fastgpt/web/components/common/TagFilter/multiSelectFilterUtils';

export type UnitType = 'day' | 'month';

export type UsageFilterParams = {
  dateRange: DateRangeType;
  usageCategory?: UsageCommonFilters['usageCategory'];
  sceneFilter: MultiSelectFilterValue<NonNullable<UsageCommonFilters['usageScenes']>[number]>;
  projectName: string;
  unit: UnitType;
};
