import { Box, Flex } from '@chakra-ui/react';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import React, { useMemo, useState } from 'react';
import styles from '../FormComponent/styles.module.scss';
import { cardStyles } from '../../constants';
import AppCard from './AppCard';
import ChatTest from './ChatTest';
import MyBox from '@fastgpt/web/components/common/MyBox';
import EditForm from './EditForm';
import { HttpToolConfigTypeSchema } from '@fastgpt/global/core/app/tool/httpTool/type';
import { useContextSelector } from 'use-context-selector';
import { AppContext } from '../../context';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { resolveHttpToolSetEditorState } from './utils';

const Edit = () => {
  const { isPc } = useSystem();
  const appDetail = useContextSelector(AppContext, (v) => v.appDetail);
  const toolSetData = useMemo(() => {
    const toolSetNode = appDetail.nodes.find(
      (item) => item.flowNodeType === FlowNodeTypeEnum.toolSet
    );
    return toolSetNode?.toolConfig?.httpToolSet;
  }, [appDetail.nodes]);

  const editorState = useMemo(() => resolveHttpToolSetEditorState(toolSetData), [toolSetData]);
  const isUnsupportedConfig = editorState.status === 'unsupported';
  const displayToolSetData = editorState.toolSet;

  const [selectedToolIndex, setSelectedToolIndex] = useState<number>(0);
  const baseUrl = displayToolSetData?.baseUrl ?? '';
  const toolList = useMemo(() => displayToolSetData?.toolList ?? [], [displayToolSetData]);
  const activeToolIndex =
    toolList.length === 0
      ? -1
      : selectedToolIndex >= 0 && selectedToolIndex < toolList.length
        ? selectedToolIndex
        : 0;
  const currentTool = activeToolIndex >= 0 ? toolList[activeToolIndex] : undefined;
  const apiSchemaStr = displayToolSetData?.apiSchemaStr;
  const headerSecret = displayToolSetData?.headerSecret ?? {};
  const customHeaders = displayToolSetData?.customHeaders;
  const runnableCurrentTool = useMemo(() => {
    const parsed = HttpToolConfigTypeSchema.safeParse(currentTool);
    return parsed.success ? parsed.data : undefined;
  }, [currentTool]);
  const isUnsupportedSelectedTool = Boolean(
    !runnableCurrentTool && (currentTool || isUnsupportedConfig)
  );
  const parsedCustomHeaders = useMemo(() => {
    try {
      return JSON.parse(customHeaders || '{}') || {};
    } catch {
      return {};
    }
  }, [customHeaders]);

  return (
    <MyBox
      display={['block', 'flex']}
      flex={'1 0 0'}
      h={0}
      mt={[4, 0]}
      gap={1}
      borderRadius={'lg'}
      overflowY={['auto', 'unset']}
    >
      <Flex
        flexDirection={'column'}
        className={styles.EditAppBox}
        pr={[0, 1]}
        minW={['auto', '580px']}
        mb={3}
        flex={'1 0 0'}
      >
        <Box {...cardStyles} boxShadow={'2'}>
          <AppCard />
        </Box>

        <Box mt={4} {...cardStyles} flex={'1 0 0'} overflow={'auto'} boxShadow={'2'}>
          <EditForm
            selectedToolIndex={activeToolIndex}
            onSelectToolIndex={setSelectedToolIndex}
            toolList={toolList}
            baseUrl={baseUrl}
            apiSchemaStr={apiSchemaStr}
            headerSecret={headerSecret}
            customHeaders={customHeaders}
            isUnsupportedConfig={isUnsupportedConfig}
          />
        </Box>
      </Flex>
      {isPc && (
        <Box flex={'2 0 0'} w={0} mb={3}>
          <ChatTest
            apiSchemaStr={apiSchemaStr}
            currentTool={runnableCurrentTool}
            isUnsupportedTool={isUnsupportedSelectedTool}
            baseUrl={baseUrl}
            headerSecret={headerSecret}
            customHeaders={parsedCustomHeaders}
          />
        </Box>
      )}
    </MyBox>
  );
};

export default React.memo(Edit);
