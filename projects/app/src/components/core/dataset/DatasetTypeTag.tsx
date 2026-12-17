import { Box, Flex, type FlexProps } from '@chakra-ui/react';
import type { DatasetTypeRead } from '@fastgpt/global/core/dataset/type';
import { getDatasetTypeMeta } from '@fastgpt/global/core/dataset/utils';
import MyIcon from '@fastgpt/web/components/common/Icon';
import React from 'react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';

const DatasetTypeTag = ({ type, ...props }: { type: DatasetTypeRead } & FlexProps) => {
  const { t } = useSafeTranslation();
  const item = getDatasetTypeMeta(type);

  return (
    <Flex
      bg={'myGray.100'}
      borderWidth={'1px'}
      borderColor={'myGray.200'}
      px={3}
      py={1.5}
      h={'1.75rem'}
      borderRadius={'sm'}
      fontSize={'xs'}
      alignItems={'center'}
      {...props}
    >
      <MyIcon name={item.icon as any} w={'16px'} mr={2} color={'myGray.400'} />
      <Box>{t(item.label)}</Box>
    </Flex>
  );
};

export default DatasetTypeTag;
