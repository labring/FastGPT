import React from 'react';
import { Box, Flex, Text } from '@chakra-ui/react';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import {
  MarketplaceModelPresetMetaSchema,
  type MarketplaceModelPresetSummaryType,
  type MarketplaceToolListItemType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import Avatar from '../../../common/Avatar';
import MyTooltip from '../../../common/MyTooltip';
import { useSafeTranslation } from '../../../../hooks/useSafeTranslation';

export type ModelPresetCardItem = {
  id: string;
  name: string;
  description: string;
  icon?: string;
  provider: string;
  modelCount: number;
  models: MarketplaceModelPresetSummaryType[];
};

/**
 * 将插件市场返回的 `type === 'model'` 列表项归一化为模型预设卡片数据。
 * 忽略非 `model` 类型项，避免旧版市场未按 type 筛选时将工具混入模型预设视图。
 */
export const buildMarketplaceModelPresets = (
  tools: readonly MarketplaceToolListItemType[] | undefined,
  language: string
): ModelPresetCardItem[] => {
  if (!tools || !Array.isArray(tools)) return [];

  return tools.flatMap((tool): ModelPresetCardItem[] => {
    if (tool.type !== 'model') return [];

    const parsedMeta = MarketplaceModelPresetMetaSchema.safeParse(tool.meta);
    const models = parsedMeta.success ? parsedMeta.data.models : [];
    const modelCount = parsedMeta.success ? parsedMeta.data.modelCount : models.length;
    const provider = parsedMeta.success
      ? parsedMeta.data.provider
      : parseI18nString(tool.name || '', language) || tool.toolId;

    return [
      {
        id: tool.toolId || tool.pluginId,
        name: parseI18nString(tool.name || '', language) || provider,
        description: parseI18nString(tool.description || '', language) || '',
        icon: tool.icon,
        provider,
        modelCount,
        models
      }
    ];
  });
};

/**
 * 计算模型预设列表应展示的提供商总数：
 * - 分页场景下优先采用接口返回的 `total`，避免首页仅加载 20 条时误显为 20；
 * - 兼容旧版未按 `type=model` 筛选的远端市场：若原始返回混入了非 `model` 项，则退回过滤后的条数。
 */
export const getMarketplaceModelPresetTotalCount = ({
  rawCount,
  filteredCount,
  total
}: {
  rawCount: number;
  filteredCount: number;
  total: number;
}): number => {
  if (filteredCount === 0) return 0;
  if (rawCount === filteredCount) {
    return Math.max(total, filteredCount);
  }
  return filteredCount;
};

const ModelPresetCard = ({ item, onClick }: { item: ModelPresetCardItem; onClick: () => void }) => {
  const { t } = useSafeTranslation();

  return (
    <Flex
      as={'button'}
      type={'button'}
      w={'full'}
      textAlign={'left'}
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
      _focusVisible={{
        outline: '2px solid',
        outlineColor: 'primary.500',
        outlineOffset: '2px'
      }}
      onClick={onClick}
    >
      <Flex alignItems={'center'} gap={3} w={'full'}>
        <Avatar
          src={item.icon}
          w={'36px'}
          h={'36px'}
          borderRadius={'8px'}
          objectFit={'contain'}
          flexShrink={0}
        />
        <MyTooltip label={item.name} showOnlyWhenOverflow>
          <Text
            flex={1}
            minW={0}
            fontSize={'16px'}
            fontWeight={'600'}
            color={'myGray.900'}
            isTruncated
          >
            {item.name}
          </Text>
        </MyTooltip>
      </Flex>

      <Text
        mt={3}
        w={'full'}
        flex={1}
        fontSize={'13px'}
        lineHeight={'20px'}
        color={'myGray.600'}
        noOfLines={2}
      >
        {item.description}
      </Text>

      <Flex
        mt={4}
        pt={3}
        w={'full'}
        borderTop={'1px solid'}
        borderColor={'myGray.100'}
        alignItems={'center'}
      >
        <Box fontSize={'12px'} color={'myGray.500'} fontWeight={'500'}>
          {t('marketplace:model_preset_model_count', { count: item.modelCount })}
        </Box>
      </Flex>
    </Flex>
  );
};

export default React.memo(ModelPresetCard);
