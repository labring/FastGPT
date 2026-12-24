import React from 'react';
import { Flex, type FlexProps } from '@chakra-ui/react';
import Pagination, { type PaginationProps } from './index';

/** 表格通用分页页脚：默认仅在超过一页（或处于非首页）时居中渲染 Pagination。 */
export default function PaginationFooter({
  paginationProps,
  showWhenSinglePage = false,
  mt = 3,
  ...flexProps
}: {
  paginationProps: PaginationProps;
  showWhenSinglePage?: boolean;
} & FlexProps) {
  const shouldShow =
    showWhenSinglePage ||
    paginationProps.total > paginationProps.pageSize ||
    paginationProps.pageNum > 1;
  if (!shouldShow) return null;

  return (
    <Flex mt={mt} justifyContent={'center'} {...flexProps}>
      <Pagination {...paginationProps} />
    </Flex>
  );
}
