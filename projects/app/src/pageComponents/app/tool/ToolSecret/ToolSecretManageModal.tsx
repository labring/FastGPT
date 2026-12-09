import { getPluginToolSecretList } from '@/web/core/plugin/team/api';
import { Box, Button, HStack, VStack } from '@chakra-ui/react';
import { isTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import React from 'react';
import ManagedToolSecretsList from './ManagedToolSecretsList';

export type ToolSecretManageModalProps = {
  toolId: string;
  source?: string;
  version?: string;
  inputList: InputConfigType[];
  hasSystemSecret?: boolean;
  secretCost?: number;
  isFolder?: boolean;
  onClose: () => void;
};

/**
 * 系统工具管理页「密钥激活」管理视角弹窗（3 分组：我的密钥 / 团队密钥 / 系统密钥）。
 * 与编排选择弹窗复用同一托管密钥列表组件，仅不包含临时密钥分组。
 */
const ToolSecretManageModal = ({
  toolId,
  source,
  version,
  inputList,
  hasSystemSecret,
  secretCost = 0,
  isFolder,
  onClose
}: ToolSecretManageModalProps) => {
  const { t } = useSafeTranslation();

  const effectiveHasSystemSecret = !isTeamPluginSource(source) && Boolean(hasSystemSecret);

  const {
    data: secretListData,
    loading: loadingList,
    run: refreshList
  } = useRequest(
    () =>
      getPluginToolSecretList({
        pluginId: toolId,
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

  return (
    <MyModal
      isOpen
      onClose={onClose}
      closeOnOverlayClick={false}
      maxH={'90vh'}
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
        <ManagedToolSecretsList
          toolId={toolId}
          source={source}
          version={version}
          inputList={inputList}
          mySecrets={mySecrets}
          teamSecrets={teamSecrets}
          loading={loadingList}
          hasSystemSecret={effectiveHasSystemSecret}
          onRefresh={refreshList}
          sectionTitleFontSize={'sm'}
        />

        {/* 3. 系统密钥（仅非团队自安装插件且管理员已配置时展示，只读） */}
        {effectiveHasSystemSecret && (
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
    </MyModal>
  );
};

export default ToolSecretManageModal;
