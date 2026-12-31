import { useCopyData } from '../../../hooks/useCopyData';
import React from 'react';
import MyTooltip from '../MyTooltip';
import { useTranslation } from 'next-i18next';
import { Box, type BoxProps } from '@chakra-ui/react';

const CopyBox = ({
  value,
  children,
  showOnlyWhenOverflow = false,
  ...props
}: { value: string; children: React.ReactNode; showOnlyWhenOverflow?: boolean } & BoxProps) => {
  const { copyData } = useCopyData();
  const { t } = useTranslation();

  if (showOnlyWhenOverflow) {
    return (
      <MyTooltip label={value} showOnlyWhenOverflow>
        <Box
          as="button"
          type="button"
          textAlign="start"
          aria-label={`${value} ${t('common:click_to_copy')}`}
          isTruncated
          onClick={() => copyData(value)}
          {...props}
        >
          {children}
        </Box>
      </MyTooltip>
    );
  }

  return (
    <MyTooltip label={t('common:click_to_copy')}>
      <Box cursor={'pointer'} onClick={() => copyData(value)} {...props}>
        {children}
      </Box>
    </MyTooltip>
  );
};

export default CopyBox;
