import { Box, Flex, type FlexProps } from '@chakra-ui/react';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { DatasetTypeRead } from '@fastgpt/global/core/dataset/type';
import { getDatasetTypeMeta } from '@fastgpt/global/core/dataset/utils';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import React from 'react';
import { useTranslation } from 'next-i18next';

const SideTag = ({
  type,
  label,
  iconSrc,
  ...props
}: {
  type: DatasetTypeRead;
  label?: string;
  iconSrc?: string;
} & FlexProps) => {
  const { t } = useTranslation();
  if (type === DatasetTypeEnum.folder) return null;

  const item = getDatasetTypeMeta(type);

  return (
    <Flex
      bg={'myGray.100'}
      py={0.75}
      pl={'8px'}
      pr={'12px'}
      borderRadius={'md'}
      fontSize={'xs'}
      alignItems={'center'}
      {...props}
    >
      {iconSrc ? (
        <Avatar src={iconSrc} w={'0.8rem'} h={'0.8rem'} borderRadius={'3px'} flexShrink={0} />
      ) : (
        <MyIcon name={item.icon as any} w={'0.8rem'} color={'myGray.400'} />
      )}
      <Box fontSize={'mini'} ml={1}>
        {label || t(item.label)}
      </Box>
    </Flex>
  );
};

export default SideTag;
