import React from 'react';
import { Box, Flex, Text } from '@chakra-ui/react';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';
import type { MarketplaceModelPresetSummaryType } from '@fastgpt/global/openapi/core/plugin/marketplace/api';

export type ModelPresetCardItem = {
  id: string;
  name: string;
  description: string;
  icon?: string;
  provider: string;
  modelCount: number;
  models: MarketplaceModelPresetSummaryType[];
};

const ModelPresetCard = ({
  item,
  onClick
}: {
  item: ModelPresetCardItem;
  onClick: () => void;
}) => {
  const { t } = useTranslation();

  return (
    <Flex
      direction={'column'}
      h={'full'}
      minH={'152px'}
      p={5}
      bg={'white'}
      borderRadius={'12px'}
      border={'1px solid'}
      borderColor={'myGray.200'}
      cursor={'pointer'}
      transition={'all 0.15s ease'}
      _hover={{
        borderColor: 'primary.400',
        boxShadow: '0 4px 14px rgba(17, 24, 36, 0.06)'
      }}
      onClick={onClick}
    >
      <Flex alignItems={'center'} gap={3}>
        <Avatar
          src={item.icon}
          w={'36px'}
          h={'36px'}
          borderRadius={'8px'}
          objectFit={'contain'}
          flexShrink={0}
        />
        <MyTooltip label={item.name} showOnlyWhenOverflow>
          <Text fontSize={'16px'} fontWeight={'600'} color={'myGray.900'} noOfLines={1}>
            {item.name}
          </Text>
        </MyTooltip>
      </Flex>

      <Text
        mt={3}
        flex={1}
        fontSize={'13px'}
        lineHeight={'20px'}
        color={'myGray.600'}
        noOfLines={2}
      >
        {item.description}
      </Text>

      <Flex mt={4} pt={3} borderTop={'1px solid'} borderColor={'myGray.100'} alignItems={'center'}>
        <Box fontSize={'12px'} color={'myGray.500'} fontWeight={'500'}>
          {t('marketplace:model_preset_model_count', { count: item.modelCount })}
        </Box>
      </Flex>
    </Flex>
  );
};

export default React.memo(ModelPresetCard);
