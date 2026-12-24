import { Box, Flex, type FlexProps } from '@chakra-ui/react';
import type { DatasetTypeRead } from '@fastgpt/global/core/dataset/type';
import { getDatasetTypeMeta } from '@fastgpt/global/core/dataset/utils';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import React from 'react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';

const DatasetTypeTag = ({
  type,
  label,
  iconSrc,
  ...props
}: {
  type: DatasetTypeRead;
  label?: string;
  iconSrc?: string;
} & FlexProps) => {
  const { t } = useSafeTranslation();
  const item = getDatasetTypeMeta(type);

  return (
    <Flex
      bg={'myGray.100'}
      borderWidth={'1px'}
      borderColor={'myGray.200'}
      pl={iconSrc ? 2 : 3}
      pr={3}
      py={1.5}
      h={'1.75rem'}
      borderRadius={'sm'}
      fontSize={'xs'}
      alignItems={'center'}
      {...props}
    >
      {iconSrc ? (
        <Avatar src={iconSrc} w={'16px'} h={'16px'} mr={1.5} borderRadius={'3px'} flexShrink={0} />
      ) : (
        <MyIcon name={item.icon as any} w={'16px'} mr={2} color={'myGray.400'} />
      )}
      <Box lineHeight={1}>{label || t(item.label)}</Box>
    </Flex>
  );
};

export default DatasetTypeTag;
