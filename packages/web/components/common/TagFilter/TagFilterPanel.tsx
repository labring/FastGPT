import React, { useRef, type ReactNode } from 'react';
import { Box, Button, Checkbox, Flex } from '@chakra-ui/react';
import MyIcon from '../Icon';
import MyBox from '../MyBox';
import MyTooltip from '../MyTooltip';
import { FILTER_LIST_HEIGHTS, filterListScrollSx, stopFilterListWheel } from './styles';

type Props = {
  groups: {
    id: string;
    label: string;
    active: boolean;
    count?: number;
    hideArrow?: boolean;
    onSelect: () => void;
  }[];
  options: {
    id: string | number;
    label: string;
    checked: boolean;
    onToggle: () => void;
  }[];
  search?: ReactNode;
  isLoading?: boolean;
  emptyText?: ReactNode;
  status: ReactNode;
  clearLabel: ReactNode;
  canClear: boolean;
  onClear: () => void;
};

const scrollProps = {
  overflowY: 'auto',
  sx: filterListScrollSx,
  onWheel: stopFilterListWheel
} as const;

/** 知识库标签和使用类型共用双栏面板，分组切换与勾选范围由调用方控制。 */
const TagFilterPanel = ({
  groups,
  options,
  search,
  isLoading,
  emptyText,
  status,
  clearLabel,
  canClear,
  onClear
}: Props) => {
  const firstGroupRef = useRef<HTMLButtonElement>(null);

  return (
    <MyBox
      isLoading={isLoading}
      p="6px"
      fontSize="xs"
      color="myGray.600"
      onClick={(e) => e.stopPropagation()}
    >
      <Flex gap={1} h={search ? FILTER_LIST_HEIGHTS.sm : 'min(252px, 50dvh)'}>
        <Flex direction="column" gap={1} w={search ? '120px' : '49%'} {...scrollProps}>
          {groups.map(({ id, label, active, count, hideArrow, onSelect }, index) => (
            <Button
              key={id}
              ref={index === 0 ? firstGroupRef : undefined}
              variant="unstyled"
              size="xs"
              display="flex"
              justifyContent="start"
              flexShrink={0}
              gap={1}
              h="28px"
              px={1}
              borderRadius="xs"
              fontSize="xs"
              fontWeight="medium"
              aria-pressed={active}
              bg={active ? 'primary.50' : 'transparent'}
              color={active ? 'primary.700' : 'myGray.600'}
              _hover={{ bg: active ? 'primary.50' : 'myGray.50' }}
              onClick={onSelect}
            >
              <MyTooltip label={label} showOnlyWhenOverflow>
                <Box flex={1} minW={0} textAlign="start" isTruncated>
                  {label}
                </Box>
              </MyTooltip>
              {!!count && (
                <Box
                  minW="16px"
                  lineHeight="16px"
                  borderRadius="full"
                  bg="myGray.05"
                  color="myGray.600"
                >
                  {count}
                </Box>
              )}
              {!hideArrow && (
                <MyIcon
                  name="core/chat/chevronRight"
                  w="16px"
                  flexShrink={0}
                  color={active ? 'primary.700' : 'myGray.400'}
                />
              )}
            </Button>
          ))}
        </Flex>
        <Box w="1px" bg="myGray.200" />
        <Flex flex={1} minW={0} direction="column" gap={1} px={search ? 1 : 0}>
          {search}
          <Flex flex={1} minH={0} direction="column" gap={1} {...scrollProps}>
            {emptyText ? (
              <Box m={search ? 0 : 'auto'} px={1} py="6px" color="myGray.500">
                {emptyText}
              </Box>
            ) : (
              options.map(({ id, label, checked, onToggle }) => (
                <Checkbox
                  key={id}
                  flexShrink={0}
                  h="28px"
                  px={1}
                  borderRadius="xs"
                  size="sm"
                  isChecked={checked}
                  onChange={onToggle}
                  _hover={{ bg: checked ? 'primary.50' : 'myGray.50' }}
                  sx={{
                    '.chakra-checkbox__label': { minW: 0, fontSize: 'xs', fontFamily: 'inherit' }
                  }}
                >
                  <MyTooltip label={label} showOnlyWhenOverflow>
                    <Box isTruncated>{label}</Box>
                  </MyTooltip>
                </Checkbox>
              ))
            )}
          </Flex>
        </Flex>
      </Flex>
      <Box h="1px" bg="myGray.200" my={1} />
      <Flex alignItems="center" justifyContent="space-between" gap={1}>
        <Box role="status">{status}</Box>
        <Button
          size="sm"
          px="14px"
          variant="primaryOutline"
          fontSize="xs"
          isDisabled={!canClear}
          onClick={() => {
            // 清空会禁用当前按钮，先把焦点移回面板内，避免失焦关闭浮层。
            firstGroupRef.current?.focus();
            onClear();
          }}
        >
          {clearLabel}
        </Button>
      </Flex>
    </MyBox>
  );
};

export default TagFilterPanel;
