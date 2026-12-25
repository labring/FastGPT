import React, { useMemo, useState, type ReactNode } from 'react';
import { Box, Flex, type PlacementWithLogical } from '@chakra-ui/react';
import { type CollectionTagFilterItem } from '@fastgpt/global/core/dataset/type';
import FilterSearchInput, { filterSelectOptionsBySearch } from './FilterSearchInput';
import TagFilterPanel from './TagFilterPanel';
import MyPopover from '../MyPopover';
import FilterButton from './FilterButton';

type MultiTagFilterValue = string | number;

export type MultiTagFilterGroup = {
  tagId: string;
  label: string;
  values: Array<{
    value: MultiTagFilterValue;
    label: string;
  }>;
};

type MultiTagFilterLabels = {
  title: ReactNode;
  all: ReactNode;
  searchPlaceholder: string;
  selected: ReactNode;
  item: ReactNode;
  clear: ReactNode;
  noValues: ReactNode;
  noMatch: ReactNode;
};

type MultiTagFilterProps = {
  groups: MultiTagFilterGroup[];
  selected: CollectionTagFilterItem[];
  onSelectedChange: (next: CollectionTagFilterItem[]) => void;
  isLoading?: boolean;
  isLoadingValues?: boolean;
  labels: MultiTagFilterLabels;
  placement?: PlacementWithLogical;
  offset?: [number, number];
  onOpen?: () => void;
};

/**
 * 双栏标签值筛选：左侧分组、右侧勾选值即生效。同一标签多值为 OR，不同标签由调用方按 AND 解释。
 */
const toggleMultiTagFilterValue = (
  selected: CollectionTagFilterItem[],
  tagId: string,
  value: MultiTagFilterValue
): CollectionTagFilterItem[] => {
  const current = selected.find((item) => item.tagId === tagId);
  if (!current) {
    return [...selected, { tagId, values: [value] }];
  }

  const exists = current.values.some((item) => item === value);
  const nextValues = exists
    ? current.values.filter((item) => item !== value)
    : [...current.values, value];

  if (nextValues.length === 0) {
    return selected.filter((item) => item.tagId !== tagId);
  }

  return selected.map((item) => (item.tagId === tagId ? { ...item, values: nextValues } : item));
};

const MultiTagFilter = ({
  groups,
  selected,
  onSelectedChange,
  isLoading = false,
  isLoadingValues = false,
  labels,
  placement = 'bottom-start',
  offset = [0, 4],
  onOpen
}: MultiTagFilterProps) => {
  const [activeTagId, setActiveTagId] = useState('');
  const [searchValue, setSearchValue] = useState('');
  const resolvedActiveTagId = groups.some((group) => group.tagId === activeTagId)
    ? activeTagId
    : (groups[0]?.tagId ?? '');

  const selectedCountByTagId = useMemo(() => {
    const countMap = new Map<string, number>();
    for (const item of selected) {
      countMap.set(item.tagId, item.values.length);
    }
    return countMap;
  }, [selected]);

  const selectedCount = useMemo(
    () => selected.reduce((sum, item) => sum + item.values.length, 0),
    [selected]
  );

  const summary = useMemo(() => {
    if (selectedCount === 0) {
      return (
        <Box overflow={'hidden'} textOverflow={'ellipsis'} whiteSpace={'nowrap'}>
          {labels.all}
        </Box>
      );
    }

    const firstSelected = selected[0];
    const firstGroup = groups.find((group) => group.tagId === firstSelected.tagId);
    const firstValue = firstSelected.values[0];
    const firstValueLabel =
      firstGroup?.values.find((item) => item.value === firstValue)?.label ?? String(firstValue);
    const firstText = firstGroup ? `${firstGroup.label}: ${firstValueLabel}` : firstValueLabel;
    const extraCount = selectedCount - 1;

    return (
      <Flex alignItems={'center'} gap={1} minW={0}>
        <Box
          minW={0}
          px={1}
          py={'2px'}
          bg={'myGray.100'}
          borderRadius={'xs'}
          overflow={'hidden'}
          textOverflow={'ellipsis'}
          whiteSpace={'nowrap'}
        >
          {firstText}
        </Box>
        {extraCount > 0 && (
          <Box
            flexShrink={0}
            px={1}
            py={'2px'}
            bg={'myGray.100'}
            borderRadius={'full'}
            whiteSpace={'nowrap'}
          >
            +{extraCount}
          </Box>
        )}
      </Flex>
    );
  }, [groups, labels.all, selected, selectedCount]);

  const activeGroup = groups.find((group) => group.tagId === resolvedActiveTagId);
  const filteredValues = filterSelectOptionsBySearch(activeGroup?.values ?? [], searchValue);
  const checked = selected.find((item) => item.tagId === resolvedActiveTagId)?.values;

  const emptyRightText = (() => {
    if (!activeGroup) return '';
    if (isLoadingValues) return '';
    if (activeGroup.values.length === 0) return labels.noValues;
    if (filteredValues.length === 0) return labels.noMatch;
    return '';
  })();

  return (
    <MyPopover
      placement={placement}
      autoFocus
      hasArrow={false}
      offset={offset}
      w={'320px'}
      maxW={'calc(100vw - 16px)'}
      closeOnBlur={true}
      trigger={'click'}
      onOpenFunc={onOpen}
      Trigger={<FilterButton title={labels.title} value={summary} />}
    >
      {() => (
        <TagFilterPanel
          isLoading={isLoading}
          groups={groups.map(({ tagId, label }) => ({
            id: tagId,
            label,
            active: tagId === resolvedActiveTagId,
            count: selectedCountByTagId.get(tagId),
            onSelect: () => {
              setActiveTagId(tagId);
              setSearchValue('');
            }
          }))}
          search={
            <FilterSearchInput
              value={searchValue}
              onChange={setSearchValue}
              placeholder={labels.searchPlaceholder}
            />
          }
          emptyText={emptyRightText}
          options={filteredValues.map(({ value, label }) => ({
            id: value,
            label,
            checked: checked?.includes(value) ?? false,
            onToggle: () =>
              onSelectedChange(toggleMultiTagFilterValue(selected, resolvedActiveTagId, value))
          }))}
          status={
            <Flex gap={2} alignItems="center">
              {labels.selected}
              <Box fontWeight="medium">{selectedCount}</Box>
              {labels.item}
            </Flex>
          }
          clearLabel={labels.clear}
          canClear={selectedCount > 0}
          onClear={() => {
            onSelectedChange([]);
            setSearchValue('');
          }}
        />
      )}
    </MyPopover>
  );
};

export default React.memo(MultiTagFilter);
