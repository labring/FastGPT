import React from 'react';
import {
  Box,
  Drawer,
  DrawerBody,
  DrawerCloseButton,
  DrawerContent,
  DrawerHeader,
  Flex,
  Tag,
  Text,
  VStack
} from '@chakra-ui/react';
import Avatar from '@fastgpt/web/components/common/Avatar';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import type { MarketplaceModelPresetSummaryType } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import type { ModelPresetCardItem } from './ModelPresetCard';

const formatContextLength = (value?: number): string | null => {
  if (!value || value <= 0) return null;
  if (value >= 1000) {
    const k = Math.round(value / 1000);
    return `${k}k`;
  }
  return String(value);
};

const MODEL_TYPE_KEY_MAP = {
  llm: 'marketplace:model_preset_type_llm',
  embedding: 'marketplace:model_preset_type_embedding',
  rerank: 'marketplace:model_preset_type_rerank',
  tts: 'marketplace:model_preset_type_tts',
  stt: 'marketplace:model_preset_type_stt'
} as const;

type KnownModelType = keyof typeof MODEL_TYPE_KEY_MAP;

const isKnownModelType = (value: string): value is KnownModelType =>
  Object.hasOwn(MODEL_TYPE_KEY_MAP, value);

const ModelRow = ({ model }: { model: MarketplaceModelPresetSummaryType }) => {
  const { t } = useSafeTranslation();
  const contextLabel = formatContextLength(model.maxContext ?? model.maxToken);
  const typeLabel = isKnownModelType(model.type) ? t(MODEL_TYPE_KEY_MAP[model.type]) : model.type;

  return (
    <Flex
      py={3}
      px={3.5}
      bg={'white'}
      border={'1px solid'}
      borderColor={'myGray.200'}
      borderRadius={'8px'}
      justifyContent={'space-between'}
      alignItems={'flex-start'}
      gap={3}
    >
      <Box minW={0} flex={1}>
        <Text
          fontSize={'13px'}
          fontWeight={'600'}
          color={'myGray.900'}
          wordBreak={'break-all'}
        >
          {model.model}
        </Text>
        <Flex mt={1.5} gap={1.5} flexWrap={'wrap'}>
          {contextLabel && (
            <Tag size={'sm'} bg={'myGray.100'} color={'myGray.700'} fontSize={'11px'} px={2}>
              {contextLabel}
            </Tag>
          )}
          {model.vision && (
            <Tag size={'sm'} bg={'myGray.100'} color={'myGray.700'} fontSize={'11px'} px={2}>
              {t('marketplace:model_preset_cap_vision')}
            </Tag>
          )}
          {model.reasoning && (
            <Tag size={'sm'} bg={'myGray.100'} color={'myGray.700'} fontSize={'11px'} px={2}>
              {t('marketplace:model_preset_cap_reasoning')}
            </Tag>
          )}
          {model.audio && (
            <Tag size={'sm'} bg={'myGray.100'} color={'myGray.700'} fontSize={'11px'} px={2}>
              {t('marketplace:model_preset_cap_audio')}
            </Tag>
          )}
          {model.video && (
            <Tag size={'sm'} bg={'myGray.100'} color={'myGray.700'} fontSize={'11px'} px={2}>
              {t('marketplace:model_preset_cap_video')}
            </Tag>
          )}
          {model.toolChoice && (
            <Tag size={'sm'} bg={'myGray.100'} color={'myGray.700'} fontSize={'11px'} px={2}>
              {t('marketplace:model_preset_cap_tool')}
            </Tag>
          )}
        </Flex>
      </Box>

      <Tag
        size={'sm'}
        bg={'blue.50'}
        color={'primary.600'}
        fontSize={'11px'}
        fontWeight={'500'}
        px={2}
        flexShrink={0}
      >
        {typeLabel}
      </Tag>
    </Flex>
  );
};

const ModelPresetDrawer = ({
  item,
  onClose
}: {
  item: ModelPresetCardItem | null;
  onClose: () => void;
}) => {
  const { t } = useSafeTranslation();

  return (
    <Drawer isOpen={Boolean(item)} placement={'right'} onClose={onClose} size={'md'}>
      <DrawerContent
        bg={'white'}
        borderLeft={'1px solid'}
        borderColor={'myGray.200'}
        boxShadow={'-8px 0 32px rgba(17, 24, 36, 0.08)'}
      >
        <DrawerCloseButton top={4} right={4} />
        <DrawerHeader
          bg={'white'}
          pt={6}
          pb={4}
          px={6}
          borderBottom={'1px solid'}
          borderColor={'myGray.150'}
        >
          {item && (
            <Box pr={8}>
              <Flex alignItems={'center'} gap={3}>
                <Avatar
                  src={item.icon}
                  w={'40px'}
                  h={'40px'}
                  borderRadius={'8px'}
                  objectFit={'contain'}
                  flexShrink={0}
                />
                <Text fontSize={'18px'} fontWeight={'600'} color={'myGray.900'}>
                  {item.name}
                </Text>
              </Flex>
              {item.description && (
                <Text mt={2.5} fontSize={'13px'} fontWeight={'normal'} color={'myGray.600'}>
                  {item.description}
                </Text>
              )}
            </Box>
          )}
        </DrawerHeader>

        <DrawerBody bg={'white'} px={6} py={5}>
          {item && (
            <>
              <Flex alignItems={'center'} justifyContent={'space-between'} mb={3}>
                <Text fontSize={'14px'} fontWeight={'600'} color={'myGray.900'}>
                  {t('marketplace:model_preset_models_list_title')}
                </Text>
                <Text fontSize={'12px'} color={'myGray.500'}>
                  {t('marketplace:model_preset_model_count', { count: item.modelCount })}
                </Text>
              </Flex>

              {item.models.length > 0 ? (
                <VStack align={'stretch'} spacing={2.5} pb={4}>
                  {item.models.map((model) => (
                    <ModelRow key={`${model.type}:${model.model}`} model={model} />
                  ))}
                </VStack>
              ) : (
                <EmptyTip />
              )}
            </>
          )}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
};

export default React.memo(ModelPresetDrawer);
