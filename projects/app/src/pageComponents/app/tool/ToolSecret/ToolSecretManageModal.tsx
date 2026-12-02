import UseGuideModal from '@/components/common/Modal/UseGuideModal';
import { deletePluginToolSecret, getPluginToolSecretList } from '@/web/core/plugin/team/api';
import { Box, Button, Flex, HStack, IconButton, Skeleton, Tag, VStack } from '@chakra-ui/react';
import { DEFAULT_USER_AVATAR } from '@fastgpt/global/common/system/constants';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import type { PluginToolSecretListItemType } from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import MyAvatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';
import React, { useState } from 'react';
import InlineSecretForm from './InlineSecretForm';

export type ToolSecretManageModalProps = {
  toolId: string;
  source?: string;
  version?: string;
  inputList: InputConfigType[];
  hasSystemSecret?: boolean;
  secretCost?: number;
  isFolder?: boolean;
  courseUrl?: string;
  readmeUrl?: string;
  onClose: () => void;
};

/**
 * 系统工具管理页「密钥激活」管理视角弹窗（3 分组：我的密钥 / 团队密钥 / 系统密钥）。
 */
const ToolSecretManageModal = ({
  toolId,
  source,
  version,
  inputList,
  hasSystemSecret,
  secretCost = 0,
  isFolder,
  courseUrl,
  readmeUrl,
  onClose
}: ToolSecretManageModalProps) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const [isCreating, setIsCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  const { ConfirmModal, openConfirm } = useConfirm({
    type: 'delete'
  });

  const {
    data: secretListData,
    loading: loadingList,
    runAsync: refreshList
  } = useRequest(
    () =>
      getPluginToolSecretList({
        toolId,
        source,
        version
      }),
    {
      manual: false,
      refreshDeps: [toolId, source, version]
    }
  );

  const mySecrets = secretListData?.mySecrets ?? [];
  const teamSecrets = secretListData?.teamSecrets ?? [];

  const { runAsync: handleDelete, loading: deleting } = useRequest(
    (id: string) => deletePluginToolSecret({ id }),
    {
      onSuccess() {
        toast({
          status: 'success',
          title: t('common:delete_success')
        });
        refreshList();
      }
    }
  );

  const renderMissingTip = (item: PluginToolSecretListItemType) => {
    if (item.available || item.missingRequiredKeys.length === 0) return null;
    return (
      <MyTooltip
        label={t('app:tool_secret_missing_fields_tip', {
          fields: item.missingRequiredKeys.join(', ')
        })}
      >
        <Flex alignItems={'center'} color={'amber.600'} flexShrink={0}>
          <MyIcon name={'common/warn'} w={'14px'} />
        </Flex>
      </MyTooltip>
    );
  };

  return (
    <MyModal
      isOpen
      onClose={onClose}
      title={t('app:toolkit_activation_label')}
      size={'md'}
      isCentered
      footer={
        <Button variant={'whiteBase'} onClick={onClose}>
          {t('common:Close')}
        </Button>
      }
    >
      <VStack align={'stretch'} spacing={5}>
        {/* 1. 我的密钥 */}
        <Box>
          <Flex alignItems={'center'} justifyContent={'space-between'} mb={2.5}>
            <HStack spacing={2}>
              <Box fontSize={'sm'} fontWeight={'600'} color={'myGray.900'}>
                {t('app:my_secret')}
              </Box>
              {(courseUrl || readmeUrl) && (
                <UseGuideModal
                  title={t('app:toolkit_activation_label')}
                  iconSrc="key"
                  link={courseUrl}
                  readmeUrl={readmeUrl}
                >
                  {({ onClick }) => (
                    <HStack
                      spacing={1}
                      color={'primary.600'}
                      cursor={'pointer'}
                      _hover={{ textDecoration: 'underline' }}
                      onClick={onClick}
                    >
                      <MyIcon name={'book'} w={'14px'} />
                      <Box fontSize={'xs'}>{t('app:secret_get_course')}</Box>
                    </HStack>
                  )}
                </UseGuideModal>
              )}
            </HStack>
            <Button
              size={'xs'}
              variant={'whiteBase'}
              leftIcon={<MyIcon name={'common/addLight'} w={'14px'} />}
              onClick={() => {
                setEditingId(null);
                setIsCreating(true);
              }}
            >
              {t('common:Add')}
            </Button>
          </Flex>

          <VStack align={'stretch'} spacing={2}>
            {isCreating && (
              <InlineSecretForm
                toolId={toolId}
                source={source}
                version={version}
                inputList={inputList}
                onCancel={() => setIsCreating(false)}
                onSaved={() => {
                  setIsCreating(false);
                  refreshList();
                }}
              />
            )}

            {loadingList ? (
              <Skeleton h={10} borderRadius={'md'} />
            ) : mySecrets.length > 0 ? (
              mySecrets.map((item) =>
                editingId === item.id ? (
                  <InlineSecretForm
                    key={item.id}
                    toolId={toolId}
                    source={source}
                    version={version}
                    inputList={inputList}
                    secretId={item.id}
                    onCancel={() => setEditingId(null)}
                    onSaved={() => {
                      setEditingId(null);
                      refreshList();
                    }}
                  />
                ) : (
                  <Flex
                    key={item.id}
                    role={'group'}
                    alignItems={'center'}
                    justifyContent={'space-between'}
                    px={3}
                    py={2.5}
                    borderRadius={'md'}
                    border={'1px solid'}
                    borderColor={'myGray.200'}
                    bg={'white'}
                    transition={'border-color 0.15s'}
                    _hover={{ borderColor: 'primary.500' }}
                  >
                    <HStack spacing={2} minW={0} flex={1}>
                      <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.900'} noOfLines={1}>
                        {item.name}
                      </Box>
                      <Tag
                        size={'sm'}
                        flexShrink={0}
                        colorScheme={item.isShared ? 'green' : 'gray'}
                        variant={'subtle'}
                      >
                        {item.isShared ? t('app:tool_secret_shared') : t('app:tool_secret_private')}
                      </Tag>
                      {renderMissingTip(item)}
                    </HStack>

                    <HStack
                      spacing={1}
                      opacity={0}
                      _groupHover={{ opacity: 1 }}
                      transition={'opacity 0.15s'}
                      flexShrink={0}
                    >
                      <IconButton
                        aria-label={t('common:Edit')}
                        icon={<MyIcon name={'edit'} w={'14px'} />}
                        size={'xs'}
                        variant={'ghost'}
                        color={'myGray.600'}
                        _hover={{ color: 'primary.600', bg: 'primary.50' }}
                        onClick={() => {
                          setIsCreating(false);
                          setEditingId(item.id);
                        }}
                      />
                      <IconButton
                        aria-label={t('common:Delete')}
                        icon={<MyIcon name={'delete'} w={'14px'} />}
                        size={'xs'}
                        variant={'ghost'}
                        color={'myGray.600'}
                        isLoading={deleting}
                        _hover={{ color: 'red.600', bg: 'red.50' }}
                        onClick={() =>
                          openConfirm({
                            customContent: t('app:tool_secret_delete_confirm', {
                              name: item.name
                            }),
                            onConfirm: () => handleDelete(item.id)
                          })()
                        }
                      />
                    </HStack>
                  </Flex>
                )
              )
            ) : (
              !isCreating && (
                <Flex
                  alignItems={'center'}
                  justifyContent={'center'}
                  py={4}
                  borderRadius={'md'}
                  border={'1px dashed'}
                  borderColor={'myGray.200'}
                  color={'myGray.500'}
                  fontSize={'xs'}
                  cursor={'pointer'}
                  _hover={{ borderColor: 'primary.400', color: 'primary.600' }}
                  onClick={() => setIsCreating(true)}
                >
                  {t('app:tool_secret_empty_mine')}
                </Flex>
              )
            )}
          </VStack>
        </Box>

        {/* 2. 团队密钥（只读） */}
        <Box>
          <Box fontSize={'sm'} fontWeight={'600'} color={'myGray.900'} mb={2.5}>
            {t('app:team_secret')}
          </Box>
          {loadingList ? (
            <Skeleton h={10} borderRadius={'md'} />
          ) : teamSecrets.length > 0 ? (
            <VStack align={'stretch'} spacing={2}>
              {teamSecrets.map((item) => (
                <Flex
                  key={item.id}
                  alignItems={'center'}
                  justifyContent={'space-between'}
                  px={3}
                  py={2.5}
                  borderRadius={'md'}
                  border={'1px solid'}
                  borderColor={'myGray.200'}
                  bg={'myGray.25'}
                  gap={2}
                >
                  <HStack spacing={2} minW={0} flex={1}>
                    <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.900'} noOfLines={1}>
                      {item.name}
                    </Box>
                    {renderMissingTip(item)}
                  </HStack>
                  <HStack spacing={1.5} flexShrink={0}>
                    <MyAvatar
                      src={item.owner.avatar || DEFAULT_USER_AVATAR}
                      w={'18px'}
                      h={'18px'}
                      borderRadius={'50%'}
                    />
                    <Box fontSize={'xs'} color={'myGray.600'} maxW={'120px'} noOfLines={1}>
                      {item.owner.name}
                    </Box>
                  </HStack>
                </Flex>
              ))}
            </VStack>
          ) : (
            <Flex
              alignItems={'center'}
              justifyContent={'center'}
              py={4}
              borderRadius={'md'}
              border={'1px solid'}
              borderColor={'myGray.150'}
              bg={'myGray.25'}
              color={'myGray.500'}
              fontSize={'xs'}
            >
              {t('app:tool_secret_empty_team')}
            </Flex>
          )}
        </Box>

        {/* 3. 系统密钥（仅管理员已配置时展示，只读） */}
        {hasSystemSecret && (
          <Box>
            <Box fontSize={'sm'} fontWeight={'600'} color={'myGray.900'} mb={2.5}>
              {t('app:system_secret')}
            </Box>
            <Box
              px={3}
              py={3}
              borderRadius={'md'}
              border={'1px solid'}
              borderColor={'myGray.200'}
              bg={'myGray.25'}
            >
              <Box fontSize={'xs'} color={'myGray.600'} mb={1.5}>
                {t('app:tool_active_system_config_desc')}
              </Box>
              <HStack spacing={1.5}>
                <MyIcon name={'common/info'} w={'1rem'} color={'primary.600'} />
                <Box fontSize={'xs'} color={'myGray.700'}>
                  {isFolder
                    ? t('app:tool_active_system_config_price_desc_folder')
                    : t('app:tool_active_system_config_price_desc', { price: secretCost })}
                </Box>
              </HStack>
            </Box>
          </Box>
        )}
      </VStack>

      <ConfirmModal />
    </MyModal>
  );
};

export default ToolSecretManageModal;
