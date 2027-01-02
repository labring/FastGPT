import React from 'react';
import { useTranslation } from 'next-i18next';
import { Box, Button, Code, Flex, ModalBody, ModalFooter, Text, VStack } from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/common/MyModal';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';
import { MarketplaceCommunitySource } from '@fastgpt/global/openapi/core/plugin/marketplace/api';

export type DeleteVersionTarget = {
  pluginId: string;
  pluginName: string;
  version: string;
  source: string;
  type: MarketplacePluginType;
  etag?: string;
  totalVersions: number;
  isLatest: boolean;
};

type DeleteVersionModalProps = {
  target: DeleteVersionTarget | null;
  isDeleting: boolean;
  onClose: () => void;
  onConfirm: (target: DeleteVersionTarget) => void | Promise<void>;
};

/**
 * 删除插件指定版本的确认弹窗，明确展示 pluginId、version、type、source 与影响范围。
 */
const DeleteVersionModal = ({
  target,
  isDeleting,
  onClose,
  onConfirm
}: DeleteVersionModalProps) => {
  const { t } = useTranslation();

  if (!target) return null;

  const isLastVersion = target.totalVersions <= 1;

  return (
    <MyModal
      isOpen={Boolean(target)}
      onClose={isDeleting ? undefined : onClose}
      iconSrc={'common/confirm/deleteTip'}
      title={t('marketplace:admin_delete_modal_title')}
      maxW={['92vw', '500px']}
      isCentered
      closeOnOverlayClick={!isDeleting}
    >
      <ModalBody>
        <VStack align={'stretch'} spacing={3.5}>
          <Text fontSize={'sm'} color={'myGray.700'}>
            {t('marketplace:admin_delete_desc_prefix')}{' '}
            <Code fontSize={'xs'}>POST /api/admin/pkg/delete</Code>{' '}
            {t('marketplace:admin_delete_desc_middle')} <Code fontSize={'xs'}>.pkg</Code>
            {t('marketplace:admin_delete_desc_suffix')}
          </Text>

          <Box
            p={3.5}
            borderRadius={'md'}
            bg={'myGray.50'}
            border={'1px solid'}
            borderColor={'myGray.200'}
          >
            <VStack align={'stretch'} spacing={2} fontSize={'xs'}>
              <Flex justifyContent={'space-between'} gap={3}>
                <Text color={'myGray.500'} flexShrink={0}>
                  {t('marketplace:admin_plugin_name_label')}
                </Text>
                <Text fontWeight={'semibold'} color={'myGray.900'} textAlign={'right'}>
                  {target.pluginName}
                </Text>
              </Flex>
              <Flex justifyContent={'space-between'} gap={3} alignItems={'center'}>
                <Text color={'myGray.500'} flexShrink={0}>
                  {t('marketplace:admin_plugin_id_label')}
                </Text>
                <Code fontSize={'xs'}>{target.pluginId}</Code>
              </Flex>
              <Flex justifyContent={'space-between'} gap={3} alignItems={'center'}>
                <Text color={'myGray.500'} flexShrink={0}>
                  {t('marketplace:admin_target_version')}
                </Text>
                <Flex alignItems={'center'} gap={1.5}>
                  <Code fontSize={'xs'} colorScheme={'red'}>
                    v{target.version}
                  </Code>
                  {target.isLatest && (
                    <MyTag colorSchema={'blue'} type={'borderFill'}>
                      {t('marketplace:admin_label_current_latest')}
                    </MyTag>
                  )}
                </Flex>
              </Flex>
              <Flex justifyContent={'space-between'} gap={3} alignItems={'center'}>
                <Text color={'myGray.500'} flexShrink={0}>
                  {t('marketplace:admin_type_and_source')}
                </Text>
                <Flex alignItems={'center'} gap={1.5}>
                  <MyTag
                    colorSchema={
                      target.type === 'moderation'
                        ? 'purple'
                        : target.type === 'externalDataset'
                          ? 'green'
                          : target.type === 'model'
                            ? 'cyan'
                            : 'blue'
                    }
                    type={'borderFill'}
                  >
                    {target.type === 'moderation'
                      ? t('marketplace:admin_type_moderation_full')
                      : target.type === 'externalDataset'
                        ? t('marketplace:admin_type_external_dataset_full')
                        : target.type === 'model'
                          ? t('marketplace:admin_type_model_full')
                          : t('marketplace:admin_type_tool_full')}
                  </MyTag>
                  <MyTag
                    colorSchema={target.source === MarketplaceCommunitySource ? 'green' : 'gray'}
                    type={'borderFill'}
                  >
                    {target.source}
                  </MyTag>
                </Flex>
              </Flex>
              {target.etag && (
                <Flex justifyContent={'space-between'} gap={3} alignItems={'center'}>
                  <Text color={'myGray.500'} flexShrink={0}>
                    ETag
                  </Text>
                  <MyTooltip label={target.etag} showOnlyWhenOverflow>
                    <Text fontFamily={'mono'} color={'myGray.600'} isTruncated maxW={'260px'}>
                      {target.etag}
                    </Text>
                  </MyTooltip>
                </Flex>
              )}
            </VStack>
          </Box>

          {isLastVersion ? (
            <Box
              p={3}
              borderRadius={'md'}
              bg={'red.50'}
              border={'1px solid'}
              borderColor={'red.200'}
              color={'red.700'}
              fontSize={'xs'}
            >
              {t('marketplace:admin_delete_warn_last_prefix')}{' '}
              <strong>{t('marketplace:admin_delete_warn_last_strong')}</strong>{' '}
              {t('marketplace:admin_delete_warn_last_suffix')}
            </Box>
          ) : target.isLatest ? (
            <Box
              p={3}
              borderRadius={'md'}
              bg={'yellow.50'}
              border={'1px solid'}
              borderColor={'yellow.200'}
              color={'yellow.800'}
              fontSize={'xs'}
            >
              {t('marketplace:admin_delete_warn_latest', { count: target.totalVersions - 1 })}
            </Box>
          ) : null}
        </VStack>
      </ModalBody>
      <ModalFooter gap={2}>
        <Button variant={'whiteBase'} onClick={onClose} isDisabled={isDeleting}>
          {t('marketplace:admin_cancel')}
        </Button>
        <Button
          variant={'dangerFill'}
          isLoading={isDeleting}
          loadingText={t('marketplace:admin_delete_deleting')}
          onClick={() => onConfirm(target)}
        >
          {t('marketplace:admin_delete_confirm_btn', { version: target.version })}
        </Button>
      </ModalFooter>
    </MyModal>
  );
};

export default DeleteVersionModal;
