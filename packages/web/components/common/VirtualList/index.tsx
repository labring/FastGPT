import React, { type ReactNode, type RefObject } from 'react';
import { Box, type BoxProps } from '@chakra-ui/react';
import { useVirtualListView } from '../../../hooks/useVirtualView';

export type VirtualListProps<T> = {
  data: T[];
  itemHeight: number;
  overscan?: number;
  containerRef?: RefObject<HTMLDivElement>;
  children: (item: T, index: number) => ReactNode;
} & Omit<BoxProps, 'children'>;

/**
 * 纯视图单列虚拟列表：位于 ScrollList 内时自动消费外层滚动容器 Context，
 * 也可显式传 containerRef 独立使用。
 */
export default function VirtualList<T>({
  data,
  itemHeight,
  overscan,
  containerRef,
  children,
  ...boxProps
}: VirtualListProps<T>) {
  const { virtualDataList, topPlaceholderHeight, bottomPlaceholderHeight } = useVirtualListView({
    data,
    itemHeight,
    overscan,
    containerRef
  });

  return (
    <Box flexShrink={0} display="flex" flexDirection="column" {...boxProps}>
      {topPlaceholderHeight > 0 && (
        <Box flexShrink={0} h={`${topPlaceholderHeight}px`} pointerEvents="none" />
      )}
      {virtualDataList.map(({ data: item, index }) => children(item, index))}
      {bottomPlaceholderHeight > 0 && (
        <Box flexShrink={0} h={`${bottomPlaceholderHeight}px`} pointerEvents="none" />
      )}
    </Box>
  );
}

export { default as VirtualTableBody } from './VirtualTableBody';
