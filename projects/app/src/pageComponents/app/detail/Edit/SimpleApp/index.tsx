import React, { useState } from 'react';
import Header from '../FormComponent/Header';
import { useContextSelector } from 'use-context-selector';
import { AppContext, TabEnum } from '../../context';
import { Box, Flex } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { useSimpleAppSnapshots } from '../FormComponent/useSnapshots';
import { useDebounceEffect, useMount } from 'ahooks';
import { defaultAppSelectFileConfig } from '@fastgpt/global/core/app/constants';
import { form2AppWorkflow, appWorkflow2Form } from './utils';
import { useResolveLegacyMainModelId } from '../FormComponent/useResolveLegacyMainModelId';
import PublishChannel from '../../Publish';
import Logs from '../../Logs';
import Edit from './Edit';

const SimpleEdit = () => {
  const { t } = useTranslation();

  const { currentTab, appDetail } = useContextSelector(AppContext, (v) => v);
  const { forbiddenSaveSnapshot, past, setPast, saveSnapshot } = useSimpleAppSnapshots(
    appDetail._id,
    appDetail.versionId
  );

  const [appForm, setAppForm] = useState(() => {
    if (past.length === 0) {
      return appWorkflow2Form({
        nodes: appDetail.nodes,
        chatConfig: {
          ...appDetail.chatConfig,
          fileSelectConfig: appDetail.chatConfig?.fileSelectConfig || {
            ...defaultAppSelectFileConfig,
            canSelectFile: true
          }
        }
      });
    }
    return past[0].appForm;
  });

  // 旧版应用只保存主模型名称，先解析出 modelId，自动标签过滤复用主模型时才可发布。
  useResolveLegacyMainModelId({ appForm, setAppForm });

  // Init app form
  useMount(() => {
    // 初始化snapshot
    if (past.length === 0) {
      saveSnapshot({
        appForm,
        title: t('app:initial_form'),
        isSaved: true,
        sourceVersionId: appDetail.versionId
      });
      setAppForm(appForm);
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
        form2WorkflowFn={form2AppWorkflow}
        form2AppWorkflowFn={appWorkflow2Form}
      />
      {currentTab === TabEnum.appEdit ? (
        <Edit appForm={appForm} setAppForm={setAppForm} setPast={setPast} />
      ) : (
        <Box
          flex={'1 0 0'}
          h={0}
          minH={0}
          overflowY={'auto'}
          overflowX={'hidden'}
          mt={[4, 0]}
          mb={[2, 4]}
          bg={'white'}
        >
          {currentTab === TabEnum.publish && <PublishChannel />}
          {currentTab === TabEnum.logs && <Logs />}
        </Box>
      )}
    </Flex>
  );
};

export default React.memo(SimpleEdit);
