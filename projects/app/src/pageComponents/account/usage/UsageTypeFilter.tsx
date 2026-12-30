import React from 'react';
import {
  teamUsageCategories,
  usageLabels,
  usageScenes,
  usageTypeSeparator
} from '@fastgpt/global/support/wallet/usage/constants';
import MyPopover from '@fastgpt/web/components/common/MyPopover';
import FilterButton, {
  FilterSummaryValue
} from '@fastgpt/web/components/common/TagFilter/FilterButton';
import TagFilterPanel from '@fastgpt/web/components/common/TagFilter/TagFilterPanel';
import { filterPopoverProps } from '@fastgpt/web/components/common/TagFilter/styles';
import {
  createMultiSelectFilter,
  toggleMultiSelectFilterValue
} from '@fastgpt/web/components/common/TagFilter/multiSelectFilterUtils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import type { UsageFilterParams } from './type';

type Category = UsageFilterParams['usageCategory'];
type Selection = UsageFilterParams['sceneFilter'];

const UsageTypeFilter = ({
  category,
  selection,
  onChange
}: {
  category: Category;
  selection: Selection;
  onChange: (category: Category, selection: Selection) => void;
}) => {
  const { t } = useSafeTranslation();
  const all = t('common:All');
  const label = category ? t(usageLabels[category]) : all;
  const { values } = selection;
  const count = values.length;
  const summary = (() => {
    if (!count || (count === 1 && values[0] === category)) return label;
    const scene =
      count === 1 ? t(usageLabels[values[0]]) : t('account_usage:scene_count', { count });
    return `${label}${usageTypeSeparator}${scene}`;
  })();

  // 重新选择一级即选中整个类别，取消最后一个场景也保留一级。
  const selectCategory = (next?: Category) => onChange(next, createMultiSelectFilter());

  return (
    <MyPopover
      {...filterPopoverProps}
      placement="bottom-end"
      autoFocus
      w="320px"
      maxW="calc(100vw - 16px)"
      Trigger={
        <FilterButton
          title={t('account_usage:user_type')}
          value={<FilterSummaryValue text={summary} />}
          maxW="420px"
        />
      }
    >
      {() => (
        <TagFilterPanel
          groups={[undefined, ...teamUsageCategories].map((key) => ({
            id: key ?? 'all',
            label: key ? t(usageLabels[key]) : all,
            active: key === category,
            count: key === category ? count : 0,
            hideArrow: !key,
            onSelect: () => selectCategory(key)
          }))}
          options={(category ? usageScenes[category] : []).map((scene) => ({
            id: scene,
            label: t(usageLabels[scene]),
            checked: values.includes(scene),
            onToggle: () => onChange(category, toggleMultiSelectFilterValue(selection, scene))
          }))}
          emptyText={!category && t('account_usage:all_selected')}
          status={
            category && !count
              ? t('account_usage:selected_category', { category: label })
              : t('common:select_count_num', { num: count })
          }
          clearLabel={t('common:Clear')}
          canClear={!!category}
          onClear={() => selectCategory()}
        />
      )}
    </MyPopover>
  );
};
export default UsageTypeFilter;
