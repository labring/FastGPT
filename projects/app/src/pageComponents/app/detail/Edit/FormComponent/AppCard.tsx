import React, { useRef, useState } from 'react';
import {
  Box,
  Flex,
  Button,
  IconButton,
  HStack,
  ModalBody,
  Checkbox,
  ModalFooter,
  Popover,
  PopoverTrigger,
  PopoverContent,
  Portal
} from '@chakra-ui/react';
import { useRouter } from 'next/router';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { useTranslation } from 'next-i18next';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { ToastHandledError } from '@fastgpt/global/common/error/utils';
import { AppContext } from '@/pageComponents/app/detail/context';
import { useContextSelector } from 'use-context-selector';
import MyMenu from '@fastgpt/web/components/common/MyMenu';
import MyModal from '@fastgpt/web/components/common/MyModal';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { postTransition2Workflow } from '@/web/core/app/api/app';
import type { SimpleAppSnapshotType } from './useSnapshots';
import ExportConfigPopover from '@/pageComponents/app/detail/ExportConfigPopover';
import { ChatSidebarPaneEnum } from '@/pageComponents/chat/constants';
import type { Form2WorkflowFnType } from './type';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';

type AppCardProps = {
  appForm: AppFormEditFormType;
} & (
  | {
      setPast: (value: React.SetStateAction<SimpleAppSnapshotType[]>) => void;
      form2WorkflowFn: Form2WorkflowFnType;
      getWorkflowData?: never;
    }
  | {
      getWorkflowData: (filterSensitiveInfo: boolean) => ReturnType<Form2WorkflowFnType>;
      form2WorkflowFn?: never;
      setPast?: never;
    }
);

const AppCard = ({ appForm, setPast, form2WorkflowFn, getWorkflowData }: AppCardProps) => {
  const router = useRouter();
  const { t } = useTranslation();
  const onSaveApp = useContextSelector(AppContext, (v) => v.onSaveApp);
  const appDetail = useContextSelector(AppContext, (v) => v.appDetail);
  const onOpenInfoEdit = useContextSelector(AppContext, (v) => v.onOpenInfoEdit);
  const onDelApp = useContextSelector(AppContext, (v) => v.onDelApp);
  const moreButtonRef = useRef<HTMLButtonElement>(null);

  const appId = appDetail._id;
  const [filterSensitiveInfo, setFilterSensitiveInfo] = useState(true);

  // transition to workflow
  const [transitionCreateNew, setTransitionCreateNew] = useState<boolean>();
  const { runAsync: onTransition, loading: transiting } = useRequest(
    async () => {
      if (!form2WorkflowFn) return;
      const { nodes, edges } = form2WorkflowFn(appForm, t);
      const saved = await onSaveApp({
        nodes,
        edges,
        chatConfig: appForm.chatConfig,
        isPublish: false,
        versionName: t('app:transition_to_workflow')
      });
      if (!saved) return Promise.reject(new ToastHandledError('Workflow save failed'));

      return postTransition2Workflow({ appId, createNew: transitionCreateNew });
    },
    {
      onSuccess: (response) => {
        if (response?.id) {
          router.replace({
            query: {
              appId: response.id
            }
          });
        } else {
          setPast?.([]);
          router.reload();
        }
      },
      successToast: t('common:Success')
    }
  );

  const moreButton = (
    <IconButton
      ref={moreButtonRef}
      variant={'whitePrimary'}
      size={'mdSquare'}
      icon={<MyIcon name={'more'} w={'18px'} />}
      aria-label={t('common:More')}
      _focusVisible={{ boxShadow: 'focus' }}
    />
  );
  const exportConfig = (
    <ExportConfigPopover
      appType={appDetail.type}
      appName={appDetail.name}
      appIntro={appDetail.intro}
      {...(getWorkflowData ? { getWorkflowData } : { appForm })}
      trigger={getWorkflowData ? 'click' : undefined}
      filterSensitiveInfo={filterSensitiveInfo}
      onFilterSensitiveInfoChange={setFilterSensitiveInfo}
    />
  );

  return (
    <>
      {/* basic info */}
      <Box px={[4, 6]} py={5} position={'relative'}>
        {/* Header: Avatar, Name and Action Icons */}
        <Flex alignItems={'center'} justifyContent={'space-between'} mb={5}>
          <Flex alignItems={'center'} flex={1} minW={0}>
            <Avatar src={appDetail.avatar} borderRadius={'md'} w={'28px'} h={'28px'} />
            <MyTooltip label={appDetail.name} showOnlyWhenOverflow>
              <Box
                ml={3}
                fontWeight={'bold'}
                fontSize={'lg'}
                color={'myGray.900'}
                flex={1}
                noOfLines={1}
              >
                {appDetail.name}
              </Box>
            </MyTooltip>
          </Flex>

          {/* Right Action Icons */}
          <HStack spacing={2} ml={4}>
            <IconButton
              variant={'whitePrimary'}
              size={'mdSquare'}
              icon={<MyIcon name={'core/chat/chatLight'} w={'18px'} />}
              aria-label={'chat'}
              onClick={() =>
                window.open(
                  `/chat?appId=${appId}&pane=${ChatSidebarPaneEnum.RECENTLY_USED_APPS}`,
                  '_blank',
                  'noopener'
                )
              }
            />
            {appDetail.permission.hasManagePer && (
              <IconButton
                variant={'whitePrimary'}
                size={'mdSquare'}
                icon={<MyIcon name={'common/settingLight'} w={'18px'} />}
                aria-label={'settings'}
                onClick={onOpenInfoEdit}
              />
            )}
            {appDetail.permission.isOwner &&
              (getWorkflowData ? (
                <Popover placement={'bottom-end'} isLazy>
                  {({ onClose }) => (
                    <>
                      <PopoverTrigger>{moreButton}</PopoverTrigger>
                      <Portal>
                        <PopoverContent
                          w={'fit-content'}
                          p={1.5}
                          aria-label={t('common:More')}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') moreButtonRef.current?.focus();
                          }}
                        >
                          {exportConfig}
                          <Button
                            variant={'ghost'}
                            size={'sm'}
                            px={2}
                            justifyContent={'flex-start'}
                            color={'red.600'}
                            leftIcon={<MyIcon name={'delete'} w={'16px'} />}
                            _focusVisible={{ boxShadow: 'focus' }}
                            onClick={() => {
                              onClose();
                              onDelApp();
                            }}
                          >
                            {t('common:Delete')}
                          </Button>
                        </PopoverContent>
                      </Portal>
                    </>
                  )}
                </Popover>
              ) : (
                <MyMenu
                  size={'xs'}
                  Button={moreButton}
                  menuList={[
                    {
                      children: [
                        { label: <Flex>{exportConfig}</Flex> },
                        {
                          icon: 'core/app/type/workflow',
                          label: t('app:transition_to_workflow'),
                          onClick: () => setTransitionCreateNew(true)
                        }
                      ]
                    },
                    {
                      children: [
                        {
                          icon: 'delete',
                          type: 'danger',
                          label: t('common:Delete'),
                          onClick: onDelApp
                        }
                      ]
                    }
                  ]}
                />
              ))}
          </HStack>
        </Flex>

        {/* Intro Text */}
        <MyTooltip
          label={appDetail.intro || t('common:core.app.tip.Add a intro to app')}
          showOnlyWhenOverflow
        >
          <Box
            className={'textEllipsis2'}
            wordBreak={'break-all'}
            color={'myGray.600'}
            fontSize={'sm'}
            lineHeight={'1.6'}
            height={'40px'}
          >
            {appDetail.intro || t('common:core.app.tip.Add a intro to app')}
          </Box>
        </MyTooltip>
      </Box>
      {transitionCreateNew !== undefined && (
        <MyModal isOpen title={t('app:transition_to_workflow')} iconSrc="core/app/type/workflow">
          <ModalBody>
            <Box mb={3}>{t('app:transition_to_workflow_create_new_tip')}</Box>
            <HStack cursor={'pointer'} onClick={() => setTransitionCreateNew((state) => !state)}>
              <Checkbox
                isChecked={transitionCreateNew}
                icon={<MyIcon name={'common/check'} w={'12px'} />}
              />
              <Box>{t('app:transition_to_workflow_create_new_placeholder')}</Box>
            </HStack>
          </ModalBody>
          <ModalFooter>
            <Button variant={'whiteBase'} onClick={() => setTransitionCreateNew(undefined)} mr={3}>
              {t('common:Close')}
            </Button>
            <Button variant={'dangerFill'} isLoading={transiting} onClick={() => onTransition()}>
              {t('common:Confirm')}
            </Button>
          </ModalFooter>
        </MyModal>
      )}
    </>
  );
};

export default React.memo(AppCard);
