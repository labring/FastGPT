import React, { type RefObject } from 'react';
import { Flex, Box, Menu, MenuButton, MenuItem, MenuList, type FlexProps } from '@chakra-ui/react';
import MyIcon from '../Icon';
import type { IconNameType } from '../Icon/type';
import { useTranslation } from 'next-i18next';
import { useSystem } from '../../../hooks/useSystem';

const IconButton = ({
  icon,
  isDisabled,
  onClick,
  ...props
}: { icon: IconNameType; isDisabled: boolean; onClick: () => void } & FlexProps) => (
  <Flex
    as="button"
    type="button"
    aria-disabled={isDisabled}
    onClick={isDisabled ? undefined : onClick}
    alignItems="center"
    justifyContent="center"
    borderRadius="full"
    w="24px"
    h="24px"
    cursor={isDisabled ? 'default' : 'pointer'}
    bg="myGray.150"
    opacity={isDisabled ? 0.5 : 1}
    {...props}
  >
    <MyIcon name={icon} w="6px" color="myGray.900" />
  </Flex>
);

export type PaginationProps = {
  pageNum: number;
  pageSize: number;
  total: number;
  pageSizeOptions: number[];
  isLoading: boolean;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  paginationRef?: RefObject<HTMLDivElement>;
};

export default function Pagination({
  pageNum,
  pageSize,
  total,
  pageSizeOptions,
  isLoading,
  onPageChange,
  onPageSizeChange,
  paginationRef
}: PaginationProps) {
  const { t } = useTranslation();
  const { isPc } = useSystem();
  const maxPage = Math.max(1, Math.ceil(total / pageSize));
  return (
    <Flex
      ref={paginationRef}
      aria-busy={isLoading}
      alignItems={'center'}
      justifyContent={'center'}
      fontSize={'sm'}
      userSelect={'none'}
    >
      {isPc && <Box color={'myGray.500'}>{t('common:total_num', { num: total })}</Box>}

      <Flex alignItems={'center'} ml={6} mr={4}>
        {isPc && (
          <IconButton
            mr={2}
            isDisabled={pageNum === 1}
            icon="common/first_page"
            aria-label={`1 / ${maxPage}`}
            onClick={() => onPageChange(1)}
          />
        )}
        <IconButton
          isDisabled={pageNum === 1}
          icon="common/leftArrowLight"
          aria-label={t('common:date_picker.previous')}
          onClick={() => onPageChange(pageNum - 1)}
        />
        <Box ml={4} color={'myGray.500'}>
          {pageNum}
        </Box>
        <Box mx={1} color={'myGray.500'}>
          /
        </Box>
        <Box mr={4} color={'myGray.900'}>
          {maxPage}
        </Box>

        <IconButton
          isDisabled={pageNum >= maxPage}
          icon="common/rightArrow"
          aria-label={t('common:date_picker.next')}
          onClick={() => onPageChange(pageNum + 1)}
        />
        {isPc && (
          <IconButton
            ml={2}
            isDisabled={pageNum >= maxPage}
            icon="common/latest_page"
            aria-label={`${maxPage} / ${maxPage}`}
            onClick={() => onPageChange(maxPage)}
          />
        )}
      </Flex>

      {isPc && (
        <Menu strategy="fixed" isLazy>
          <MenuButton type="button" whiteSpace="nowrap">
            <Flex as="span" alignItems="center">
              <Box as="span" color="myGray.900">
                {pageSize}
              </Box>
              <Box as="span" mx={1} color="myGray.500">
                /
              </Box>
              <Box as="span" color="myGray.500">
                {t('common:page')}
              </Box>
              <MyIcon ml={1} name="core/chat/chevronDown" w="14px" color="myGray.900" />
            </Flex>
          </MenuButton>
          <MenuList minW="80px" p="6px">
            {pageSizeOptions.map((size) => (
              <MenuItem
                key={size}
                borderRadius="sm"
                color={pageSize === size ? 'primary.700' : 'myGray.600'}
                fontWeight={pageSize === size ? 'bold' : 'normal'}
                onClick={() => onPageSizeChange(size)}
              >
                {size}
              </MenuItem>
            ))}
          </MenuList>
        </Menu>
      )}
    </Flex>
  );
}
