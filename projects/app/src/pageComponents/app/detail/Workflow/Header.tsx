import {
  Box,
  Button,
  Flex,
  HStack,
  IconButton,
  ModalBody,
  ModalFooter,
  useDisclosure
} from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import React, { useCallback, useMemo } from 'react';

import MyIcon from '@fastgpt/web/components/common/Icon';
import MyBackButton from '@fastgpt/web/components/common/MyBackButton';
import { useRouter } from 'next/router';
import { useContextSelector } from 'use-context-selector';
import { AppContext, TabEnum } from '../context';
import RouteTab from '../RouteTab';

import { useSystemStore } from '@/web/common/system/useSystemStore';
import { formatTime2YMDHMS } from '@fastgpt/global/common/string/time';
import MyModal from '@fastgpt/web/components/common/MyModal';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { useToast } from '@fastgpt/web/hooks/useToast';
import PublishHistories from '../PublishHistoriesSlider';
import SaveButton from '../Workflow/components/SaveButton';
import AppCard from '../WorkflowComponents/AppCard';
import { useWorkflowModalValue } from '../WorkflowComponents/Flow/panels/workflowPanelState';
import {
  useWorkflowHistory,
  useWorkflowPersistence
} from '@/web/core/workflow/editor/session/workflowSession';
import type { WorkflowVersionEntry } from '@/web/core/workflow/editor/session/workflowHistory';
import { runWorkflowTest } from './runWorkflowTest';

const Header = () => {
  const { t } = useTranslation();
  const { isPc } = useSystem();
  const router = useRouter();
  const { toast: backSaveToast } = useToast({
    containerStyle: {
      mt: '60px'
    }
  });

  const onSaveApp = useContextSelector(AppContext, (v) => v.onSaveApp);
  const appId = useContextSelector(AppContext, (v) => v.appId);
  const currentTab = useContextSelector(AppContext, (v) => v.currentTab);
  const parentId = useContextSelector(AppContext, (v) => v.appDetail.parentId);
  const scheduledTasks = useContextSelector(AppContext, (v) => v.appDetail.scheduledTasks);
  const setAppDetail = useContextSelector(AppContext, (v) => v.setAppDetail);
  const savedScheduledTasks = useContextSelector(AppContext, (v) => v.savedScheduledTasks);
  const setSavedScheduledTasks = useContextSelector(AppContext, (v) => v.setSavedScheduledTasks);
  const {
    isOpen: isOpenBackConfirm,
    onOpen: onOpenBackConfirm,
    onClose: onCloseBackConfirm
  } = useDisclosure();

  const openWorkflowTest = useWorkflowModalValue((v) => v.openWorkflowTest);
  const { versions, switchVersion, switchCloudVersion } = useWorkflowHistory();

  // Scheduled tasks are part of a version: loading a cloud version must load its tasks too,
  // otherwise the next save would carry the previous task list onto the new version.
  const onSwitchCloudVersion = useCallback(
    (appVersion: Parameters<typeof switchCloudVersion>[0]) => {
      const switched = switchCloudVersion(appVersion);
      if (switched) {
        const versionTasks = JSON.stringify(appVersion.scheduledTasks ?? []);
        setAppDetail((state) => ({ ...state, scheduledTasks: appVersion.scheduledTasks ?? [] }));
        setSavedScheduledTasks(versionTasks);
      }
      return switched;
    },
    [setAppDetail, setSavedScheduledTasks, switchCloudVersion]
  );
  const {
    isSaved: workflowIsSaved,
    leaveSaveSign,
    createSaveRequest,
    markSaved,
    discardLocalDraft,
    serializeWorkflowAndCheck: flowData2StoreDataAndCheck,
    checkWorkflowForPublish
  } = useWorkflowPersistence();
  // The workflow runtime does not observe scheduled tasks: a task-only change is unsaved work too.
  const tasksDirty =
    savedScheduledTasks !== null && savedScheduledTasks !== JSON.stringify(scheduledTasks ?? []);
  const isSaved = workflowIsSaved && !tasksDirty;
  const leaveSaveSignRef = leaveSaveSign;

  const activePanel = useWorkflowModalValue((v) => v.activePanel);
  const openPanel = useWorkflowModalValue((v) => v.openPanel);
  const closePanel = useWorkflowModalValue((v) => v.closePanel);
  const showHistoryModal = activePanel === 'history';

  const { lastAppListRouteType } = useSystemStore();

  const { runAsync: onClickSave, loading } = useRequest(
    async ({
      isPublish,
      versionName = formatTime2YMDHMS(new Date())
    }: {
      isPublish?: boolean;
      versionName?: string;
    }) => {
      const request = createSaveRequest(appId, { explicit: true });
      if (!request) return false;

      const saved = await onSaveApp(
        {
          ...request.data,
          // 定时任务的工作副本独立于工作流 Runtime，显式保存时随载荷整体提交。
          scheduledTasks: scheduledTasks ?? [],
          isPublish,
          versionName
        },
        request
      );
      if (!saved) return false;

      return markSaved(request);
    },
    {
      manual: true,
      refreshDeps: [appId, onSaveApp, createSaveRequest, markSaved, scheduledTasks]
    }
  );

  const onBack = useCallback(async () => {
    leaveSaveSignRef.current = false;
    router.push({
      pathname: '/dashboard/agent',
      query: {
        parentId,
        type: lastAppListRouteType
      }
    });
  }, [lastAppListRouteType, leaveSaveSignRef, parentId, router]);

  const Render = useMemo(() => {
    return (
      <>
        {!isPc && (
          <Flex pt={2} justifyContent={'center'}>
            <RouteTab />
          </Flex>
        )}
        <Flex
          mt={[2, 0]}
          pl={[2, 4]}
          pr={[2, 6]}
          alignItems={['flex-start', 'center']}
          userSelect={'none'}
          h={['auto', '67px']}
          flexWrap={'wrap'}
          flexShrink={0}
          position={currentTab === TabEnum.appEdit ? 'relative' : 'fixed'}
          top={0}
          left={0}
          right={0}
          zIndex={100}
          {...(currentTab === TabEnum.appEdit
            ? {
                bg: 'rgba(255, 255, 255, 0.70)',
                backdropFilter: 'blur(6px)'
              }
            : {
                bg: 'transparent',
                borderBottomColor: 'transparent'
              })}
        >
          {/* back */}
          <MyBackButton onClick={isSaved ? onBack : onOpenBackConfirm} />

          {/* app info */}
          <Box ml={1}>
            <AppCard isSaved={isSaved} showSaveStatus />
          </Box>

          {isPc && (
            <Box position={'absolute'} left={'50%'} transform={'translateX(-50%)'}>
              <RouteTab />
            </Box>
          )}
          <Box flex={1} />

          {currentTab === TabEnum.appEdit && (
            <HStack flexDirection={['column', 'row']} spacing={[2, 3]}>
              <IconButton
                icon={<MyIcon name={'history'} w={'18px'} />}
                aria-label={''}
                size={'mdSquare'}
                variant={'whitePrimary'}
                onClick={() => (showHistoryModal ? closePanel() : openPanel('history'))}
              />
              <Button
                leftIcon={<MyIcon name={'core/workflow/debug'} w={['14px', '16px']} />}
                w={'81px'}
                variant={'whitePrimary'}
                flexShrink={0}
                onClick={async () => {
                  await runWorkflowTest({
                    serializeWorkflowAndCheck: flowData2StoreDataAndCheck,
                    open: openWorkflowTest
                  });
                }}
              >
                {t('common:core.workflow.Run')}
              </Button>
              <SaveButton
                colorSchema={'black'}
                isLoading={loading}
                isDisabled={showHistoryModal}
                onClickSave={onClickSave}
                checkPublish={checkWorkflowForPublish}
                onEditIssues={() => openPanel('issues')}
              />
            </HStack>
          )}
        </Flex>
      </>
    );
  }, [
    isPc,
    currentTab,
    isSaved,
    onBack,
    onOpenBackConfirm,
    showHistoryModal,
    t,
    loading,
    onClickSave,
    openPanel,
    closePanel,
    checkWorkflowForPublish,
    flowData2StoreDataAndCheck,
    openWorkflowTest
  ]);

  return (
    <>
      {Render}
      {currentTab === TabEnum.appEdit && (
        <PublishHistories<WorkflowVersionEntry>
          isOpen={showHistoryModal}
          onClose={() => {
            closePanel();
          }}
          past={versions}
          onSwitchCloudVersion={onSwitchCloudVersion}
          onSwitchTmpVersion={switchVersion}
        />
      )}

      <MyModal
        isOpen={isOpenBackConfirm}
        onClose={onCloseBackConfirm}
        iconSrc="common/warn"
        title={t('common:Exit')}
        w={'400px'}
      >
        <ModalBody>
          <Box>{t('workflow:workflow.exit_tips')}</Box>
        </ModalBody>
        <ModalFooter gap={3}>
          <Button
            variant={'whiteDanger'}
            onClick={() => {
              discardLocalDraft();
              void onBack();
            }}
          >
            {t('common:exit_directly')}
          </Button>
          <Button
            isLoading={loading}
            onClick={async () => {
              try {
                const saved = await onClickSave({});
                if (!saved) return;
                onCloseBackConfirm();
                onBack();
                backSaveToast({
                  status: 'success',
                  title: t('app:saved_success'),
                  position: 'top-right'
                });
              } catch {}
            }}
          >
            {t('common:Save_and_exit')}
          </Button>
        </ModalFooter>
      </MyModal>
    </>
  );
};

export default React.memo(Header);
