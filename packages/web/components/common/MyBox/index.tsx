import React, { forwardRef } from 'react';
import { Box, type BoxProps, type FlexProps, type SpinnerProps } from '@chakra-ui/react';
import Loading, { type LoadingVariant } from '../MyLoading';

type Props = BoxProps & {
  isLoading?: boolean;
  text?: string;
  size?: SpinnerProps['size'];
  loadingVariant?: LoadingVariant;
  loadingIndicatorProps?: FlexProps;
};

const MyBox = (
  { text, isLoading, children, size, loadingVariant, loadingIndicatorProps, ...props }: Props,
  ref: any
) => {
  return (
    <Box ref={ref} position={isLoading ? 'relative' : 'unset'} {...props}>
      {children}
      {isLoading && (
        <Loading
          fixed={false}
          text={text}
          size={size}
          variant={loadingVariant}
          indicatorProps={loadingIndicatorProps}
        />
      )}
    </Box>
  );
};

export default React.memo(forwardRef(MyBox));
