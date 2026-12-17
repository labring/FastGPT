import FolderPath from '@/components/common/folder/Path';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { getAppFolderPath } from '@/web/core/app/api/app';
import { useUserStore } from '@/web/support/user/useUserStore';
import { Box, Flex, IconButton } from '@chakra-ui/react';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { formatTime2YMDHMS } from '@fastgpt/global/common/string/time';
import { isProduction } from '@fastgpt/global/common/system/constants';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTag from '@fastgpt/web/components/common/Tag/index';
import { useBeforeunload } from '@fastgpt/web/hooks/useBeforeunload';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useBoolean, useLockFn, useMemoizedFn } from 'ahooks';
import { useTranslation } from 'next-i18next';
import { useRouter } from 'next/router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useContextSelector } from 'use-context-selector';
import { publishStatusStyle } from '../../constants';
import { AppContext, TabEnum, usePublishedVersionToast } from '../../context';
import PublishHistories from '../../PublishHistoriesSlider';
import RouteTab from '../../RouteTab';
import SaveButton from '../../Workflow/components/SaveButton';
import { checkAppFormBeforePublish } from './checkAppForm';
import type { AppForm2WorkflowFnType, Form2WorkflowFnType } from './type';
import {
  compareSimpleAppSnapshot,
  type onSaveSnapshotFnType,
  type SimpleAppSnapshotType
} from './useSnapshots';

const Header = ({
  forbiddenSaveSnapshot: forbiddenSaveSnapshotRef,
  appForm,
  setAppForm,
  past,
  saveSnapshot,
  clearSourceVersionId,
  form2WorkflowFn,
  form2AppWorkflowFn
}: {
  forbiddenSaveSnapshot: React.MutableRefObject<boolean>;
  appForm: AppFormEditFormType;
  setAppForm: (form: AppFormEditFormType) => void;
  past: SimpleAppSnapshotType[];
  saveSnapshot: onSaveSnapshotFnType;
  clearSourceVersionId?: (sourceVersionId?: string) => void;
  form2AppWorkflowFn: AppForm2WorkflowFnType;
  form2WorkflowFn: Form2WorkflowFnType;
}) => {
  usePublishedVersionToast();
  const { t } = useTranslation();
  const { isPc } = useSystem();
  const { toast } = useToast();
  const router = useRouter();
  const appId = useContextSelector(AppContext, (v) => v.appId);
  const appName = useContextSelector(AppContext, (v) => v.appDetail?.name);
  const onSaveApp = useContextSelector(AppContext, (v) => v.onSaveApp);
  const currentTab = useContextSelector(AppContext, (v) => v.currentTab);
  const openPublishedVersion = useContextSelector(AppContext, (v) => v.openPublishedVersion);
  const publishedVersionId = useContextSelector(
    AppContext,
    (v) => v.appDetail?.publishedVersionId
  );

  const { lastAppListRouteType, feConfigs } = useSystemStore();
  const { teamPlanStatus } = useUserStore();
  const enableSandbox = !teamPlanStatus?.standard || !!teamPlanStatus?.standard?.enableSandbox;
  const showSandbox = feConfigs.show_agent_sandbox;

  const { data: paths = [] } = useRequest(
    () => getAppFolderPath({ sourceId: appId, type: 'parent' }),
    {
      manual: false,
      refreshDeps: [appId]
    }
  );
  const onClickRoute = useCallback(
    (parentId: ParentIdType) => {
      router.push({
        pathname: '/dashboard/agent',
        query: {
          parentId: parentId || '',
          type: lastAppListRouteType
        }
      });
    },
    [router, lastAppListRouteType]
  );

  const [lastSavedForm, setLastSavedForm] = useState<AppFormEditFormType>();
  // undefined 表示沿用初始状态（如 openPublishedVersion），null 表示已显式清空。
  const [restoredSourceVersionId, setRestoredSourceVersionId] = useState<string | null>();
  const activeSourceVersionId =
    restoredSourceVersionId === undefined
      ? openPublishedVersion && !lastSavedForm
        ? publishedVersionId
        : undefined
      : (restoredSourceVersionId ?? undefined);
  const { runAsync: onClickSave, loading } = useRequest(
    async ({
      isPublish,
      versionName = formatTime2YMDHMS(new Date()),
      autoSave
    }: {
      isPublish?: boolean;
      versionName?: string;
      autoSave?: boolean;
    }) => {
      const submittedForm = appForm;
      const submittedSourceVersionId = activeSourceVersionId;
      const { nodes, edges } = form2WorkflowFn(submittedForm, t);
      const saved = await onSaveApp({
        nodes,
        edges,
        chatConfig: submittedForm.chatConfig,
        isPublish,
        versionName,
        autoSave,
        ...(submittedSourceVersionId ? { sourceVersionId: submittedSourceVersionId } : {})
      });
      // 表单历史在保存期间还会变化，回执只确认本次提交的内容。
      if (saved) {
        setLastSavedForm(submittedForm);
        setRestoredSourceVersionId((prev) =>
          prev === submittedSourceVersionId || (prev === undefined && openPublishedVersion)
            ? null
            : prev
        );
        clearSourceVersionId?.(submittedSourceVersionId);
      }
      return saved;
    }
  );

  const [isShowHistories, { setTrue: setIsShowHistories, setFalse: closeHistories }] =
    useBoolean(false);

  const onSwitchTmpVersion = useCallback(
    (data: SimpleAppSnapshotType, customTitle: string) => {
      setAppForm(data.appForm);

      // Remove multiple "copy-"
      const copyText = t('app:version_copy');
      const regex = new RegExp(`(${copyText}-)\\1+`, 'g');
      const title = customTitle.replace(regex, `$1`);

      setRestoredSourceVersionId(data.sourceVersionId ?? null);
      return saveSnapshot({
        appForm: data.appForm,
        title,
        sourceVersionId: data.sourceVersionId ?? null
      });
    },
    [saveSnapshot, setAppForm, t]
  );
  const onSwitchCloudVersion = useCallback(
    (appVersion: AppVersionSchemaType) => {
      const appForm = form2AppWorkflowFn({
        nodes: appVersion.nodes,
        chatConfig: appVersion.chatConfig
      });

      const res = saveSnapshot({
        appForm,
        title: `${t('app:version_copy')}-${appVersion.versionName}`,
        sourceVersionId: appVersion._id
      });
      setRestoredSourceVersionId(appVersion._id);
      forbiddenSaveSnapshotRef.current = true;

      setAppForm(appForm);

      return res;
    },
    [forbiddenSaveSnapshotRef, form2AppWorkflowFn, saveSnapshot, setAppForm, t]
  );

  const initialSavedForm = past.find((snapshot) => snapshot.isSaved)?.appForm;
  const savedForm = lastSavedForm ?? initialSavedForm;
  const isSaved = useMemo(() => compareSimpleAppSnapshot(savedForm, appForm), [savedForm, appForm]);

  const onLeaveAutoSave = useMemoizedFn(
    useLockFn(async () => {
      if (isSaved) return;
      try {
        return await onClickSave({ isPublish: false, autoSave: true });
      } catch (error) {
        console.error(error);
      }
    })
  );
  useEffect(() => {
    return () => {
      if (isProduction) {
        void onLeaveAutoSave();
      }
    };
  }, [onLeaveAutoSave]);
  useBeforeunload({
    tip: t('common:core.tip.leave page'),
    callback: onLeaveAutoSave
  });

  return (
    <Box h={14}>
      {!isPc && (
        <Flex justifyContent={'center'}>
          <RouteTab />
        </Flex>
      )}
      <Box
        w={'full'}
        h={'full'}
        display={isPc ? 'grid' : 'flex'}
        gridTemplateColumns={isPc ? 'minmax(0, 1fr) auto minmax(0, 1fr)' : undefined}
        alignItems={'center'}
        gap={3}
      >
        <Box flex={isPc ? undefined : '1'} minW={0} ml={'16px'} overflow={'hidden'}>
          <FolderPath
            rootName={t('common:navbar.Agent')}
            paths={paths}
            currentName={appName}
            hoverStyle={{ color: 'primary.600' }}
            onClick={onClickRoute}
            fontSize={'14px'}
          />
        </Box>
        {isPc && (
          <Box justifySelf={'center'}>
            <RouteTab />
          </Box>
        )}
        {currentTab === TabEnum.appEdit ? (
          <Flex alignItems={'center'} justifySelf={'end'} flexShrink={0}>
            {!isShowHistories && isPc && (
              <MyTag
                mr={3}
                type={'borderFill'}
                showDot
                colorSchema={
                  isSaved
                    ? publishStatusStyle.published.colorSchema
                    : publishStatusStyle.unPublish.colorSchema
                }
              >
                {isSaved
                  ? t(publishStatusStyle.published.text)
                  : t(publishStatusStyle.unPublish.text)}
              </MyTag>
            )}

            <IconButton
              mr={[2, 4]}
              icon={<MyIcon name={'history'} w={'18px'} />}
              aria-label={''}
              size={'mdSquare'}
              variant={'whitePrimary'}
              onClick={isShowHistories ? closeHistories : setIsShowHistories}
            />
            <SaveButton
              colorSchema="primary"
              isLoading={loading}
              isDisabled={isShowHistories}
              onClickSave={onClickSave}
              checkPublish={async () => {
                const result = await checkAppFormBeforePublish({
                  appId,
                  appForm,
                  form2WorkflowFn,
                  showSandbox,
                  enableSandbox,
                  t
                });

                if ('error' in result) {
                  toast({
                    title: result.error,
                    status: 'warning'
                  });
                  return;
                }

                return result;
              }}
            />
          </Flex>
        ) : (
          isPc && <Box />
        )}
      </Box>

      <PublishHistories<SimpleAppSnapshotType>
        isOpen={isShowHistories && currentTab === TabEnum.appEdit}
        onClose={closeHistories}
        past={past}
        onSwitchTmpVersion={onSwitchTmpVersion}
        onSwitchCloudVersion={onSwitchCloudVersion}
        topOffset={14}
        panelHeight={'calc(100vh - 68px)'}
      />
    </Box>
  );
};

export default Header;
