import { fileDownload } from '@/web/common/file/utils';
import { getModelList } from '@/web/core/ai/model/modelData';
import { addModelNamesToAppForm, filterSensitiveFormData } from '@/web/core/app/utils';
import { filterSensitiveChatConfig } from '@/web/core/workflow/utils';
import { Box, Button, Checkbox, Divider, Flex, useDisclosure } from '@chakra-ui/react';
import { type RequireOnlyOne } from '@fastgpt/global/common/type/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { serializeAppFormForExport } from '@fastgpt/global/core/app/formEdit/utils';
import {
  isKnownAppType,
  type AppChatConfigType,
  type AppTypeRead
} from '@fastgpt/global/core/app/type';
import { type StoreEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import { type StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { type WorkflowReferenceSnapshot } from '@fastgpt/global/core/workflow/type/io';
import { addModelNamesToWorkflow } from '@fastgpt/global/common/workflow/model/export';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyBox from '@fastgpt/web/components/common/MyBox';
import MyPopover from '@fastgpt/web/components/common/MyPopover';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import { useCopyData } from '@fastgpt/web/hooks/useCopyData';
import { cloneDeep } from 'lodash-es';
import { useTranslation } from 'next-i18next';
import React, { useCallback, useRef, useState } from 'react';

type ExportConfigPopoverProps = {
  appType: AppTypeRead;
  appName: string;
  appIntro?: string | null;
  chatConfig?: AppChatConfigType;
  trigger?: 'hover' | 'click';
  filterSensitiveInfo?: boolean;
  onFilterSensitiveInfoChange?: (value: boolean) => void;
} & RequireOnlyOne<{
  /** 调用方按导出选项完成节点侧脱敏。 */
  getWorkflowData: (filterSensitiveInfo: boolean) =>
    | {
        nodes: StoreNodeItemType[];
        edges: StoreEdgeItemType[];
        chatConfig?: AppChatConfigType;
        referenceSnapshots?: WorkflowReferenceSnapshot[];
      }
    | undefined;
  appForm: AppFormEditFormType;
}>;

const ExportConfigPopover = ({
  appForm,
  getWorkflowData,
  chatConfig,
  appType,
  appName,
  appIntro,
  trigger = 'hover',
  filterSensitiveInfo: filterSensitiveInfoProp,
  onFilterSensitiveInfoChange
}: ExportConfigPopoverProps) => {
  const { t } = useTranslation();
  const { copyData } = useCopyData();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { isOpen, onOpen, onClose } = useDisclosure();

  const [localFilterSensitiveInfo, setLocalFilterSensitiveInfo] = useState<boolean>(true);
  const filterSensitiveInfo = filterSensitiveInfoProp ?? localFilterSensitiveInfo;

  const setFilterSensitiveInfo = useCallback(
    (value: boolean) => {
      onFilterSensitiveInfoChange?.(value);

      if (filterSensitiveInfoProp === undefined) {
        setLocalFilterSensitiveInfo(value);
      }
    },
    [filterSensitiveInfoProp, onFilterSensitiveInfoChange]
  );

  const onExportWorkflow = useCallback(
    async (mode: 'copy' | 'json') => {
      if (!isKnownAppType(appType)) return;
      const modelList = await getModelList();

      let config = '';

      if (appForm) {
        const appConfig = cloneDeep(
          filterSensitiveInfo ? filterSensitiveFormData(appForm) : appForm
        );
        if (filterSensitiveInfo) {
          appConfig.chatConfig = filterSensitiveChatConfig(appConfig.chatConfig);
        }
        addModelNamesToAppForm({ appForm: appConfig, models: modelList });
        const exportConfig = serializeAppFormForExport(appConfig);
        config = JSON.stringify(
          {
            ...exportConfig,
            type: appType,
            name: appName,
            intro: appIntro ?? ''
          },
          null,
          2
        );
      } else if (getWorkflowData) {
        const workflowData = getWorkflowData(filterSensitiveInfo);
        if (!workflowData) return;
        const nodes = cloneDeep(workflowData.nodes);
        const sourceChatConfig = workflowData.chatConfig ?? chatConfig;
        const exportChatConfig = cloneDeep(
          filterSensitiveInfo && sourceChatConfig
            ? filterSensitiveChatConfig(sourceChatConfig)
            : sourceChatConfig
        );
        addModelNamesToWorkflow({ nodes, chatConfig: exportChatConfig, models: modelList });
        config = JSON.stringify(
          {
            nodes,
            edges: workflowData.edges,
            chatConfig: exportChatConfig,
            // 已删除引用来源的历史展示元数据；为空时不写进 DSL，导入侧本来就容忍缺失。
            ...(workflowData.referenceSnapshots?.length
              ? { referenceSnapshots: workflowData.referenceSnapshots }
              : {}),
            type: appType,
            name: appName,
            intro: appIntro ?? ''
          },
          null,
          2
        );
      }

      if (!config) {
        return;
      }

      if (mode === 'copy') {
        copyData(
          config,
          filterSensitiveInfo
            ? t('app:export_filtered_sensitive_config_successful')
            : t('app:export_config_successful')
        );
      } else if (mode === 'json') {
        fileDownload({
          text: config,
          type: 'application/json;charset=utf-8',
          filename: `${appName}.json`
        });
      }
    },
    [
      appForm,
      appIntro,
      appName,
      appType,
      chatConfig,
      copyData,
      getWorkflowData,
      t,
      filterSensitiveInfo
    ]
  );

  const triggerLabel = (
    <>
      <MyIcon name={'export'} w={'16px'} mr={2} flexShrink={0} />
      <Box as={'span'} flex={1} minW={0} fontSize={'sm'}>
        {t('app:export_configs')}
      </Box>
    </>
  );

  return (
    <MyPopover
      placement={'right-start'}
      offset={[0, 0]}
      hasArrow={true}
      trigger={trigger}
      usePortal={trigger === 'hover'}
      closeOnBlur={trigger === 'click'}
      flip={trigger === 'click'}
      zIndex={2000}
      data-my-menu-ignore-outside-click
      w={'8.8rem'}
      aria-label={trigger === 'click' ? t('app:export_configs') : undefined}
      {...(trigger === 'click' ? { isOpen, onOpenFunc: onOpen, onCloseFunc: onClose } : {})}
      onKeyDown={(event) => {
        // 浮层内切换过焦点后，按 Escape 关闭仍应回到导出按钮。
        if (trigger === 'click' && event.key === 'Escape') triggerRef.current?.focus();
      }}
      Trigger={
        trigger === 'click' ? (
          <Button
            ref={triggerRef}
            variant={'ghost'}
            size={'sm'}
            w={'full'}
            px={2}
            textAlign={'left'}
            _focusVisible={{ boxShadow: 'focus' }}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || !isOpen) return;
              event.preventDefault();
              event.stopPropagation();
              onClose();
            }}
          >
            {triggerLabel}
          </Button>
        ) : (
          <MyBox
            display={'flex'}
            alignItems={'center'}
            w={'100%'}
            cursor={'pointer'}
            onClick={(e) => e.stopPropagation()}
          >
            {triggerLabel}
          </MyBox>
        )
      }
    >
      {() => (
        <Box
          p={1}
          w={'100%'}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <Flex
            as={'button'}
            type={'button'}
            w={'100%'}
            textAlign={'left'}
            py={'0.38rem'}
            px={1}
            color={'myGray.600'}
            _hover={{
              bg: 'myGray.05',
              color: 'primary.600',
              cursor: 'pointer'
            }}
            _focusVisible={{ boxShadow: 'focus' }}
            borderRadius={'xs'}
            onClick={() => onExportWorkflow('copy')}
          >
            <MyIcon name={'copy'} w={'1rem'} mr={2} flexShrink={0} />
            <Box as={'span'} flex={1} minW={0} fontSize={'mini'}>
              {t('common:copy_to_clipboard')}
            </Box>
          </Flex>
          <Flex
            as={'button'}
            type={'button'}
            w={'100%'}
            textAlign={'left'}
            py={'0.38rem'}
            px={1}
            color={'myGray.600'}
            _hover={{
              bg: 'myGray.05',
              color: 'primary.600',
              cursor: 'pointer'
            }}
            _focusVisible={{ boxShadow: 'focus' }}
            borderRadius={'xs'}
            onClick={() => onExportWorkflow('json')}
          >
            <MyIcon name={'configmap'} w={'1rem'} mr={2} flexShrink={0} />
            <Box as={'span'} flex={1} minW={0} fontSize={'mini'}>
              {t('common:export_to_json')}
            </Box>
          </Flex>

          <Divider my={1} />

          <Flex
            w={'100%'}
            py={'0.38rem'}
            px={1}
            alignItems={'center'}
            color={'myGray.600'}
            _hover={{
              bg: 'myGray.05',
              color: 'primary.600',
              cursor: 'pointer'
            }}
            borderRadius={'xs'}
          >
            <Checkbox
              flex={1}
              size="sm"
              colorScheme="primary"
              isChecked={filterSensitiveInfo}
              onChange={(e) => setFilterSensitiveInfo(e.target.checked)}
              sx={{
                '& .chakra-checkbox__control[data-focus-visible]': {
                  outline: '2px solid',
                  outlineColor: 'primary.600',
                  outlineOffset: '2px'
                }
              }}
            >
              <Box fontSize={'mini'}>{t('common:filter_sensitive_info')}</Box>
            </Checkbox>
            <Box display={'flex'} alignItems={'center'} ml={1} flexShrink={0}>
              <QuestionTip
                color={'inherit'}
                maxW={'320px'}
                label={
                  appType === AppTypeEnum.chatAgent
                    ? t('app:export_agent_filter_sensitive_info_tip')
                    : t('common:filter_sensitive_info_tip')
                }
              />
            </Box>
          </Flex>
        </Box>
      )}
    </MyPopover>
  );
};

export default React.memo(ExportConfigPopover);
