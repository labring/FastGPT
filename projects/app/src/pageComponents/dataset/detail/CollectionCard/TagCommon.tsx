import React from 'react';
import { Box, Flex, type FlexProps } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useOverflowCount } from '@fastgpt/web/hooks/useOverflowCount';
import dayjs from 'dayjs';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import {
  DatasetCollectionTagTypeEnum,
  type DatasetTagType
} from '@fastgpt/global/core/dataset/type';
import {
  isUsableCollectionTagFilterValue,
  sortCollectionTagValues
} from '@fastgpt/global/core/dataset/tagUtils';

export type CollectionTagDisplayItem = string | { tag: string; value?: string | number | string[] };

export const OVERFLOW_CHIP_GAP_PX = 8;

/** 列表/选项输入共用的 chip 溢出测量。itemKey 变化时重新量。 */
export const useOverflowChipCount = ({
  itemKey,
  itemCount,
  gapPx = OVERFLOW_CHIP_GAP_PX
}: {
  itemKey: unknown;
  itemCount: number;
  gapPx?: number;
}) =>
  useOverflowCount({
    itemKey,
    itemCount,
    gapPx,
    itemSelector: '[data-tag-chip]',
    badgeSelector: '[data-overflow-chip]'
  });

export const formatCollectionTagValueText = (
  value: string | number | string[] | undefined,
  tagType?: DatasetTagType['tagType']
): string => {
  if (value === null || value === undefined || value === '') return '';
  if (Array.isArray(value)) return value.filter(Boolean).join(', ');
  if (tagType === 'datetime') {
    const d = dayjs(value);
    return d.isValid() ? formatTime2YMDHM(d.valueOf()) : String(value);
  }
  return String(value);
};

/**
 * 把列表返回的展示格式（名称或 { tag, value }）解析成标签定义和值。
 * 旧字符串按名称或 ID 找回定义；选项类旧字符串当作单个选项。
 */
export const resolveDisplayedCollectionTag = (
  item: CollectionTagDisplayItem,
  tags: DatasetTagType[]
) => {
  const tagNameOrId = typeof item === 'string' ? item : item.tag;
  const tagDoc = tags.find((tag) => tag.tag === tagNameOrId || String(tag._id) === tagNameOrId);
  if (!tagDoc) return;

  const value = (() => {
    if (typeof item !== 'string') {
      if (item.value !== null && item.value !== undefined && item.value !== '') return item.value;
      return tagDoc.tagType === DatasetCollectionTagTypeEnum.array ? [] : '';
    }
    return tagDoc.tagType === DatasetCollectionTagTypeEnum.array ? [item] : item;
  })();

  return { tagDoc, value };
};

/**
 * 组装筛选弹窗右侧的值列表。
 * 选项类用标签管理里的预设 options，并与文件上已用但不在预设里的值取并集；
 * 文本/数字/日期没有预设列表，只展示已用值。
 */
export const buildTagFilterValues = (
  tag: Pick<DatasetTagType, 'tagType' | 'options'>,
  usedValues: Array<string | number> = []
): Array<string | number> => {
  const values = new Map<string, string | number>();
  const addValue = (value: string | number) => {
    if (!isUsableCollectionTagFilterValue(value)) return;
    values.set(String(value), value);
  };

  if (tag.tagType === DatasetCollectionTagTypeEnum.array) {
    for (const option of tag.options ?? []) addValue(option);
  }
  for (const value of usedValues) addValue(value);

  return sortCollectionTagValues(Array.from(values.values()));
};

/** 新格式展示「名称：值」；旧字符串标签只展示名称。 */
export const formatCollectionTagChipText = (
  item: CollectionTagDisplayItem,
  tagDefs: DatasetTagType[] = []
): string => {
  if (typeof item === 'string') return item;

  const tagType = tagDefs.find((def) => def.tag === item.tag)?.tagType;
  const valueText = formatCollectionTagValueText(item.value, tagType);
  return valueText ? `${item.tag}: ${valueText}` : item.tag;
};

export const parseCollectionTagParts = (
  item: CollectionTagDisplayItem,
  tagDefs: DatasetTagType[] = []
): { name: string; value?: string } => {
  if (typeof item === 'string') return { name: item };

  const tagType = tagDefs.find((def) => def.tag === item.tag)?.tagType;
  const valueText = formatCollectionTagValueText(item.value, tagType);
  return {
    name: item.tag,
    value: valueText || undefined
  };
};

export const TagTooltipItem = ({ name, value }: { name: string; value?: string }) => (
  <Box
    fontSize={'xs'}
    lineHeight={'1.5'}
    color={'#24282C'}
    wordBreak={'break-all'}
    whiteSpace={'pre-wrap'}
  >
    <Box as={'span'} fontWeight={'medium'}>
      {name}
      {value ? '：' : ''}
    </Box>
    {value && (
      <Box as={'span'} fontWeight={'normal'}>
        {value}
      </Box>
    )}
  </Box>
);

export const TAG_TOOLTIP_PROPS = {
  placement: 'bottom' as const,
  offset: [0, 8] as [number, number],
  hasArrow: true,
  arrowSize: 10,
  px: 3,
  py: 2,
  borderRadius: '6px',
  fontSize: 'xs',
  lineHeight: '18px',
  color: '#24282C',
  bg: 'white',
  maxW: '360px',
  whiteSpace: 'pre-wrap' as const,
  wordBreak: 'break-all' as const,
  arrowShadowColor: 'rgba(121, 141, 159, 0.25)',
  boxShadow: '0px 2px 4px 0px rgba(161, 167, 179, 0.25), 0px 0px 1px 0px rgba(121, 141, 159, 0.25)'
};

export const SaveActionIcon = ({ isEnabled }: { isEnabled: boolean }) => {
  if (!isEnabled) {
    return <MyIcon name={'common/checkSquareBroken'} w={'16px'} h={'16px'} />;
  }

  return (
    <Box position={'relative'} w={'16px'} h={'16px'}>
      <MyIcon
        name={'common/checkSquareBrokenPrimary'}
        w={'16px'}
        h={'16px'}
        position={'absolute'}
        inset={0}
      />
      <MyIcon
        name={'common/checkSquareBrokenPrimaryHover'}
        w={'16px'}
        h={'16px'}
        position={'absolute'}
        inset={0}
        opacity={0}
        className={'tag-save-icon-hover'}
      />
    </Box>
  );
};

type TagActionButtonProps = {
  label: string;
  icon: React.ReactElement;
  onClick?: (e?: React.MouseEvent) => void;
  isDisabled?: boolean;
  color?: string;
  hoverColor?: string;
  hoverIconClassName?: string;
} & Omit<FlexProps, 'children'>;

export const TagActionButton = React.forwardRef<HTMLDivElement, TagActionButtonProps>(
  function TagActionButton(
    {
      label,
      icon,
      onClick,
      isDisabled = false,
      color = 'myGray.500',
      hoverColor,
      hoverIconClassName,
      ...props
    },
    ref
  ) {
    return (
      <MyTooltip label={label} shouldWrapChildren={false} {...TAG_TOOLTIP_PROPS}>
        <Flex
          ref={ref}
          as={'button'}
          type={'button'}
          aria-label={label}
          alignItems={'center'}
          justifyContent={'center'}
          w={'24px'}
          h={'24px'}
          p={0}
          borderRadius={'sm'}
          color={color}
          cursor={isDisabled ? 'not-allowed' : 'pointer'}
          aria-disabled={isDisabled}
          _hover={
            isDisabled
              ? undefined
              : {
                  bg: 'myGray.05',
                  ...(hoverColor ? { color: hoverColor } : {}),
                  ...(hoverIconClassName ? { [`& .${hoverIconClassName}`]: { opacity: 1 } } : {})
                }
          }
          {...props}
          onClick={isDisabled ? undefined : onClick}
        >
          {icon}
        </Flex>
      </MyTooltip>
    );
  }
);

export const TagTableContainer = ({ children, ...props }: FlexProps) => (
  <Flex
    direction={'column'}
    flex={1}
    minH={0}
    border={'1px solid'}
    borderColor={'myGray.200'}
    borderRadius={'lg'}
    p={2}
    overflow={'hidden'}
    {...props}
  >
    {children}
  </Flex>
);

export const TagTableHeader = ({
  columns,
  children
}: {
  columns: string;
  children: React.ReactNode;
}) => (
  <Box
    display={'grid'}
    gridTemplateColumns={columns}
    h={'40px'}
    flexShrink={0}
    alignItems={'center'}
    bg={'myGray.100'}
    borderRadius={'sm'}
    color={'myGray.600'}
    fontSize={'xs'}
    fontWeight={'bold'}
    letterSpacing={'0.58px'}
    lineHeight={'16px'}
  >
    {children}
  </Box>
);
