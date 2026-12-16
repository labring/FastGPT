import { useChatStore } from '@/web/core/chat/context/useChatStore';
import React, { useMemo, useState } from 'react';
import { useContextSelector } from 'use-context-selector';
import { AppContext } from '../../context';
import ChatItemContextProvider from '@/web/core/chat/context/chatItemContext';
import ChatRecordContextProvider from '@/web/core/chat/context/chatRecordContext';
import { Box, Button, Flex, HStack } from '@chakra-ui/react';
import { cardStyles } from '../../constants';
import { useTranslation } from 'next-i18next';
import { type McpToolConfigType } from '@fastgpt/global/core/app/tool/mcpTool/type';
import { useForm } from 'react-hook-form';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import Markdown from '@/components/Markdown';
import { postRunMCPTool } from '@/web/core/app/api/mcpTools';
import { type StoreSecretValueType } from '@fastgpt/global/common/secret/type';
import { valueTypeToInputType } from '@/components/core/app/formRender/utils';
import { getNodeInputTypeFromSchemaInputType } from '@fastgpt/global/core/app/jsonschema';
import LabelAndFormRender from '@/components/core/app/formRender/LabelAndForm';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import ValueTypeLabel from '../../WorkflowComponents/Flow/nodes/render/ValueTypeLabel';
import { valueTypeFormat } from '@fastgpt/global/core/workflow/runtime/utils';

const ChatTest = ({
  currentTool,
  url,
  headerSecret
}: {
  currentTool?: McpToolConfigType;
  url: string;
  headerSecret: StoreSecretValueType;
}) => {
  const { t } = useTranslation();
  const appId = useContextSelector(AppContext, (v) => v.appDetail._id || v.appId);

  const [output, setOutput] = useState<string>('');

  const form = useForm();
  const { handleSubmit } = form;

  const { runAsync: runTool, loading: isRunning } = useRequest(
    async (data: Record<string, any>) => {
      if (!currentTool) return;

      // Format type
      Object.entries(currentTool?.inputSchema?.properties || {}).forEach(
        ([paramName, paramInfo]) => {
          const valueType = getNodeInputTypeFromSchemaInputType({
            type: paramInfo.type,
            arrayItems: paramInfo.items
          });
          if (data[paramName] !== undefined) {
            data[paramName] = valueTypeFormat({ value: data[paramName], valueType });
          }
        }
      );

      return await postRunMCPTool({
        params: data,
        url,
        headerSecret,
        toolName: currentTool.name,
        ...(appId ? { appId } : {})
      });
    },
    {
      onSuccess: (res) => {
        try {
          const resStr = JSON.stringify(res, null, 2);
          setOutput(resStr);
        } catch (error) {
          console.error(error);
        }
      }
    }
  );

  return (
    <Flex h={'full'} gap={2}>
      <Box
        flex={'1 0 0'}
        w={0}
        display={'flex'}
        position={'relative'}
        flexDirection={'column'}
        h={'full'}
        py={4}
        {...cardStyles}
        boxShadow={'3'}
      >
        <Flex px={[2, 5]} pb={4}>
          <Box fontSize={['md', 'lg']} fontWeight={'bold'} color={'myGray.900'} mr={3}>
            {t('app:chat_debug')}
          </Box>
          <Box flex={1} />
        </Flex>

        <Box flex={1} px={[2, 5]} overflow={'auto'}>
          {Object.keys(currentTool?.inputSchema?.properties || {}).length > 0 && (
            <>
              <Box color={'myGray.900'} fontSize={'16px'} fontWeight={'medium'} mb={3}>
                {t('common:Input')}
              </Box>
              <Box border={'1px solid'} borderColor={'myGray.200'} borderRadius={'8px'} p={3}>
                {Object.entries(currentTool?.inputSchema?.properties || {}).map(
                  ([paramName, paramInfo]) => {
                    const inputType = valueTypeToInputType(
                      getNodeInputTypeFromSchemaInputType({ type: paramInfo.type })
                    );
                    const required = currentTool?.inputSchema?.required?.includes(paramName);

                    return (
                      <LabelAndFormRender
                        label={
                          <HStack spacing={0} mr={2}>
                            <FormLabel required={required}>{paramName}</FormLabel>
                            <ValueTypeLabel
                              valueType={getNodeInputTypeFromSchemaInputType({
                                type: paramInfo.type,
                                arrayItems: paramInfo.items
                              })}
                              h={'auto'}
                            />
                          </HStack>
                        }
                        required={required}
                        key={paramName}
                        inputType={inputType}
                        form={form}
                        fieldName={paramName}
                        bg={'myGray.50'}
                        description={paramInfo.description}
                      />
                    );
                  }
                )}
              </Box>
            </>
          )}

          <Button mt={3} isLoading={isRunning} onClick={handleSubmit(runTool)}>
            {t('common:Run')}
          </Button>

          {output && (
            <>
              <Box color={'myGray.900'} fontSize={'16px'} fontWeight={'medium'} mb={3} mt={8}>
                {t('common:Output')}
              </Box>
              <Box>
                <Markdown source={`~~~json\n${output}`} />
              </Box>
            </>
          )}
        </Box>
      </Box>
    </Flex>
  );
};

const Render = ({
  currentTool,
  url,
  headerSecret
}: {
  currentTool?: McpToolConfigType;
  url: string;
  headerSecret: StoreSecretValueType;
}) => {
  const { chatId } = useChatStore();
  const { appDetail } = useContextSelector(AppContext, (v) => v);

  const chatRecordProviderParams = useMemo(
    () => ({
      chatId: chatId,
      appId: appDetail._id
    }),
    [appDetail._id, chatId]
  );

  // 每次切换或重新解析工具都递增选择序号以重建 ChatTest，确保表单、输出结果和在途请求状态同步清空（含 A -> B -> A 切回复用同一工具引用的场景）
  const [toolSelection, setToolSelection] = useState<{
    tool?: McpToolConfigType;
    seq: number;
  }>({ tool: currentTool, seq: 0 });
  if (toolSelection.tool !== currentTool) {
    setToolSelection({ tool: currentTool, seq: toolSelection.seq + 1 });
  }

  return (
    <ChatItemContextProvider
      showRouteToDatasetDetail={true}
      canDownloadSource={true}
      isShowCite={true}
      isShowFullText={true}
      showRunningStatus={true}
      showSkillReferences={true}
      showWholeResponse={true}
    >
      <ChatRecordContextProvider params={chatRecordProviderParams}>
        <ChatTest
          key={toolSelection.seq}
          currentTool={currentTool}
          url={url}
          headerSecret={headerSecret}
        />
      </ChatRecordContextProvider>
    </ChatItemContextProvider>
  );
};

export default React.memo(Render);
