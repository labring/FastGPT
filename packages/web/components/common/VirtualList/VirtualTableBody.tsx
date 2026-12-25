import React, { forwardRef, type ReactNode } from 'react';
import { Tbody, Td, Tr, type TableBodyProps } from '@chakra-ui/react';

export type VirtualTableBodyProps = {
  colSpan: number;
  topPlaceholderHeight: number;
  bottomPlaceholderHeight: number;
  children: ReactNode;
} & TableBodyProps;

/** 虚拟表格专用 Tbody：统一渲染上下占位行，消除各表格手写 <Tr><Td colSpan /></Tr> 样板。 */
const VirtualTableBody = forwardRef<HTMLTableSectionElement, VirtualTableBodyProps>(
  function VirtualTableBody(
    { colSpan, topPlaceholderHeight, bottomPlaceholderHeight, children, ...props },
    ref
  ) {
    return (
      <Tbody ref={ref} {...props}>
        {topPlaceholderHeight > 0 && (
          <Tr h={`${topPlaceholderHeight}px`} aria-hidden>
            <Td colSpan={colSpan} h={`${topPlaceholderHeight}px`} p={0} border={0} />
          </Tr>
        )}
        {children}
        {bottomPlaceholderHeight > 0 && (
          <Tr h={`${bottomPlaceholderHeight}px`} aria-hidden>
            <Td colSpan={colSpan} h={`${bottomPlaceholderHeight}px`} p={0} border={0} />
          </Tr>
        )}
      </Tbody>
    );
  }
);

export default VirtualTableBody;
