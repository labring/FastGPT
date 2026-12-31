import { Box, Button, Flex, Spinner } from '@chakra-ui/react';
import React, { useMemo } from 'react';
import { useContextSelector } from 'use-context-selector';
import { PluginRunContext } from '../context';
import Markdown from '@/components/Markdown';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import AIResponseBox from '../../../components/AIResponseBox';
import { useTranslation } from 'next-i18next';
import ComplianceTip from '@/components/common/ComplianceTip/index';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { useLazyPluginResponseData } from '../hooks/useLazyPluginResponseData';

const RenderOutput = () => {
  const { t } = useTranslation();

  const histories = useContextSelector(ChatRecordContext, (v) => v.chatRecords);
  const isChatting = useContextSelector(PluginRunContext, (v) => v.isChatting);
  // 没有 onStartChat 即为日志详情等只读回看场景（与 RenderInput 隐藏运行按钮的判断一致），
  // 此时不展示底部“内容由 AI 生成”合规提示
  const complianceTipPlacement = useContextSelector(
    PluginRunContext,
    (v) => v.complianceTipPlacement
  );
  const onStartChat = useContextSelector(PluginRunContext, (v) => v.onStartChat);
  const aiRecord = useMemo(
    () => [...histories].reverse().find((item) => item.obj === ChatRoleEnum.AI),
    [histories]
  );

  const {
    isLoading: isLoadingResData,
    hasError: isLoadResDataError,
    retry: retryLoadResData
  } = useLazyPluginResponseData({ requirePluginOutput: true });

  const pluginOutputs = useMemo(() => {
    const pluginOutputs = aiRecord?.responseData?.find(
      (item) => item.moduleType === FlowNodeTypeEnum.pluginOutput
    )?.pluginOutput;

    return JSON.stringify(pluginOutputs, null, 2);
  }, [aiRecord]);

  return (
    <>
      <Box border={'base'} rounded={'md'} bg={'myGray.25'}>
        <Box p={4} color={'myGray.900'}>
          <Box color={'myGray.900'} fontWeight={'bold'}>
            {t('chat:stream_output')}
          </Box>
          {aiRecord && aiRecord.value.length > 0 ? (
            <Box mt={2}>
              {aiRecord.value.map((value, i) => {
                const key = `${aiRecord.dataId}-ai-${i}`;
                return (
                  <AIResponseBox
                    chatItemDataId={aiRecord.dataId}
                    key={key}
                    value={value as AIChatItemValueItemType}
                    isLastResponseValue={true}
                    isLastChild={true}
                    isChatting={isChatting}
                  />
                );
              })}
            </Box>
          ) : null}
        </Box>
      </Box>
      <Box border={'base'} mt={4} rounded={'md'} bg={'myGray.25'}>
        <Box p={4} color={'myGray.900'} fontWeight={'bold'}>
          <Box>{t('chat:plugins_output')}</Box>
          {isLoadingResData ? (
            <Flex align={'center'} py={3}>
              <Spinner size={'sm'} />
            </Flex>
          ) : isLoadResDataError ? (
            <Flex align={'center'} gap={3} py={2} fontWeight={'normal'}>
              <Box color={'red.600'} fontSize={'sm'}>
                {t('common:load_failed')}
              </Box>
              <Button size={'xs'} variant={'whiteBase'} onClick={retryLoadResData}>
                {t('common:refresh')}
              </Button>
            </Flex>
          ) : aiRecord?.responseData ? (
            <Markdown source={`~~~json\n${pluginOutputs}`} />
          ) : null}
        </Box>
      </Box>
      {!!onStartChat && complianceTipPlacement !== 'external' && <ComplianceTip type={'chat'} />}
    </>
  );
};

export default RenderOutput;
