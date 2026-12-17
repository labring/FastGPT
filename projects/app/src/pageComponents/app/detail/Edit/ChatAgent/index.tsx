import React, { useState } from 'react';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { agentForm2AppWorkflow, appWorkflow2AgentForm } from './utils';

import Header from '../FormComponent/Header';
import { useContextSelector } from 'use-context-selector';
import { AppContext, TabEnum } from '../../context';
import dynamic from 'next/dynamic';
import { Box, Flex } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { useSimpleAppSnapshots } from '../FormComponent/useSnapshots';
import { useDebounceEffect, useMount } from 'ahooks';
import { defaultAppSelectFileConfig } from '@fastgpt/global/core/app/constants';

const Edit = dynamic(() => import('./Edit'));
const Logs = dynamic(() => import('../../Logs/index'));
const PublishChannel = dynamic(() => import('../../Publish'));

const AgentEdit = () => {
  const { t } = useTranslation();

  const { currentTab, appDetail, openPublishedVersion } = useContextSelector(AppContext, (v) => v);
  const { forbiddenSaveSnapshot, past, saveSnapshot, clearSourceVersionId } = useSimpleAppSnapshots(
    appDetail._id
  );

  const [appForm, setAppForm] = useState<AppFormEditFormType>(() => {
    if (past.length === 0) {
      return appWorkflow2AgentForm({
        nodes: appDetail.nodes,
        chatConfig: {
          ...appDetail.chatConfig,
          fileSelectConfig: appDetail.chatConfig.fileSelectConfig || {
            ...defaultAppSelectFileConfig,
            canSelectFile: true
          }
        }
      });
    }

    return past[0].appForm;
  });

  // Init snapshot
  useMount(() => {
    if (past.length === 0) {
      saveSnapshot({
        appForm,
        title: t('app:initial_form'),
        isSaved: true,
        ...(openPublishedVersion && appDetail.publishedVersionId
          ? { sourceVersionId: appDetail.publishedVersionId }
          : {})
      });
    }
  });

  // Save snapshot to local
  useDebounceEffect(
    () => {
      saveSnapshot({
        appForm
      });
    },
    [appForm],
    { wait: 500 }
  );

  return (
    <Flex
      h={'100%'}
      minH={0}
      flexDirection={'column'}
      px={[3, 0]}
      pr={[3, 3]}
      borderLeft={currentTab === TabEnum.publish ? '1px solid' : undefined}
      borderColor={'myGray.200'}
    >
      <Header
        appForm={appForm}
        forbiddenSaveSnapshot={forbiddenSaveSnapshot}
        setAppForm={setAppForm}
        past={past}
        saveSnapshot={saveSnapshot}
        clearSourceVersionId={clearSourceVersionId}
        form2WorkflowFn={agentForm2AppWorkflow}
        form2AppWorkflowFn={appWorkflow2AgentForm}
      />
      {currentTab === TabEnum.appEdit ? (
        <Edit appForm={appForm} setAppForm={setAppForm} />
      ) : (
        <Box
          flex={'1 0 0'}
          h={0}
          minH={0}
          overflowY={'auto'}
          overflowX={'hidden'}
          mt={[4, 0]}
          mb={[2, 4]}
        >
          {currentTab === TabEnum.publish && <PublishChannel />}
          {currentTab === TabEnum.logs && <Logs />}
        </Box>
      )}
    </Flex>
  );
};

export default React.memo(AgentEdit);
