import React from 'react';
import { Box, Button, Checkbox, Flex } from '@chakra-ui/react';
import {
  teamUsageCategories,
  usageLabels,
  usageScenes
} from '@fastgpt/global/support/wallet/usage/constants';
import MyIcon from '@fastgpt/web/components/common/Icon';
import type { IconNameType } from '@fastgpt/web/components/common/Icon/type';
import MyPopover from '@fastgpt/web/components/common/MyPopover';
import {
  FilterButton,
  FilterSummaryValue,
  createMultiSelectFilter
} from '@fastgpt/web/components/common/TagFilter';
import { filterPopoverProps } from '@fastgpt/web/components/common/TagFilter/styles';
import { toggleMultiSelectFilterValue } from '@fastgpt/web/components/common/TagFilter/multiSelectFilterUtils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import type { UsageFilterParams } from './type';

type Category = UsageFilterParams['usageCategory'];
type Selection = UsageFilterParams['sceneFilter'];
const icons = {
  appRun: 'core/app/simpleBot',
  buildAssist: 'codeCopilot',
  debug: 'core/workflow/debug',
  evaluation: 'chart',
  dataset: 'core/dataset/datasetLight',
  tts: 'core/app/simpleMode/tts',
  stt: 'file/fill/audio'
} satisfies Record<NonNullable<Category>, IconNameType>;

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
  const selected = selection.values;
  const scenes = category ? usageScenes[category] : [];
  return (
    <MyPopover
      {...filterPopoverProps}
      w="max-content"
      maxW="calc(100vw - 24px)"
      Trigger={
        <FilterButton
          title={t('account_usage:user_type')}
          value={
            <FilterSummaryValue
              text={selected.length ? [label, t(usageLabels[selected[0]])].join(' / ') : label}
              extraCount={selected.length - 1}
            />
          }
        />
      }
    >
      {({ onClose }) => (
        <Flex p="6px" fontSize="sm" maxH="65vh" overflowY="auto">
          <Box minW={0}>
            {[undefined, ...teamUsageCategories].map((key) => (
              <Button
                key={key ?? 'all'}
                variant="ghost"
                size="sm"
                w="100%"
                justifyContent="start"
                gap={2}
                px={2}
                aria-pressed={key === category}
                color={key === category ? 'primary.700' : 'myGray.800'}
                bg={key === category ? 'primary.50' : undefined}
                onClick={() => {
                  if (key !== category) onChange(key, createMultiSelectFilter());
                  if (!key || usageScenes[key].length === 1) onClose();
                }}
              >
                {key && <MyIcon name={icons[key]} w="16px" flexShrink={0} />}
                <Box whiteSpace="normal" textAlign="start">
                  {key ? t(usageLabels[key]) : all}
                </Box>
              </Button>
            ))}
          </Box>
          {scenes.length > 1 && (
            <Flex
              direction="column"
              borderInlineStart="1px solid"
              borderColor="myGray.200"
              gap={3}
              ps={3}
              pe={2}
              py={2}
              ms={2}
              minW={0}
            >
              <Checkbox
                isChecked={selection.mode === 'all'}
                onChange={() => onChange(category, createMultiSelectFilter())}
              >
                {all}
              </Checkbox>
              {scenes.map((scene) => (
                <Checkbox
                  key={scene}
                  isChecked={selected.includes(scene)}
                  onChange={() =>
                    onChange(category, toggleMultiSelectFilterValue(selection, scene))
                  }
                >
                  {t(usageLabels[scene])}
                </Checkbox>
              ))}
            </Flex>
          )}
        </Flex>
      )}
    </MyPopover>
  );
};
export default UsageTypeFilter;
