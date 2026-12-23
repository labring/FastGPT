import { testModel } from '@/web/core/ai/model/api';
import { Table, Thead, Tbody, Tr, Th, Td, Box, Flex, Button, HStack } from '@chakra-ui/react';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import Avatar from '@fastgpt/web/components/common/Avatar';
import { HUGGING_FACE_ICON } from '@fastgpt/global/common/system/constants';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import MyTag from '@fastgpt/web/components/common/Tag/index';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { getErrResponse, getErrText } from '@fastgpt/global/common/error/utils';
import { batchRun, delayWithSignal } from '@fastgpt/global/common/system/utils';
import { useToast } from '@fastgpt/web/hooks/useToast';
import MyIconButton from '@fastgpt/web/components/common/Icon/button';
import { useModelConfig } from '@/web/core/ai/model/useModelConfig';
import { FixedTableLayout } from '@fastgpt/web/components/common/FixedTable';
import type { ChannelType } from '@fastgpt/global/core/ai/model/scope';

type ModelTestItem = {
  avatar: string;
  modelId: string;
  model: string;
  mappedModel: string;
  status: 'waiting' | 'running' | 'success' | 'error';
  message?: string;
  duration?: number;
  loading?: boolean; // 单个模型的loading状态
};

const MODEL_TEST_BATCH_CONCURRENCY = 5;
const MODEL_TEST_WINDOW_LIMIT = 5;
// 服务端 ModelTest 为 1s 固定窗口 5 QPS；客户端按 1.1s 滑动窗口限频，预留抖动余量避免边界撞窗。
const MODEL_TEST_WINDOW_MS = 1100;

type ModelTestWindow = {
  recentStarts: number[];
  resumeAt: number;
};

/** 同一弹窗的首次派发和重试共用额度，等待期间收到限流响应时重新计算放行时间。 */
const waitForModelTestSlot = async (
  limiter: ModelTestWindow,
  signal: AbortSignal
): Promise<boolean> => {
  const { recentStarts } = limiter;
  while (true) {
    if (signal.aborted) return false;
    const now = Date.now();
    while (recentStarts.length > 0 && now - recentStarts[0] >= MODEL_TEST_WINDOW_MS) {
      recentStarts.shift();
    }
    const nextSlot =
      recentStarts.length < MODEL_TEST_WINDOW_LIMIT ? now : recentStarts[0] + MODEL_TEST_WINDOW_MS;
    const waitMs = Math.max(nextSlot, limiter.resumeAt) - now;
    if (waitMs <= 0) {
      recentStarts.push(now);
      return true;
    }
    try {
      await delayWithSignal(waitMs, signal);
    } catch (error) {
      // 仅把当前 signal 触发的中断视为正常取消，其余错误继续抛出。
      if (signal.aborted) return false;
      throw error;
    }
  }
};

/** 按渠道持久化 model_mapping 展示配置映射；非空目标按原字符串使用，与 AIProxy 行为一致。 */
const getConfiguredMappedModel = (model: string, modelMapping?: Record<string, string>): string => {
  if (!modelMapping || !Object.prototype.hasOwnProperty.call(modelMapping, model)) {
    return model;
  }
  const mapped = modelMapping[model];
  return mapped !== '' ? mapped : model;
};

const ModelTest = ({
  channelId,
  models,
  modelMapping,
  channelType,
  onClose
}: {
  channelId: number;
  models: string[];
  modelMapping?: Record<string, string>;
  channelType: ChannelType;
  onClose: () => void;
}) => {
  const { t, i18n } = useSafeTranslation();
  const {
    getModelProvider,
    models: availableModels,
    loading: loadingModels
  } = useModelConfig({ channelType, language: i18n.language });
  const { toast } = useToast();
  const [testModelList, setTestModelList] = useState<ModelTestItem[]>([]);
  const hasAutoStartedRef = useRef(false);
  const mountedRef = useRef(true);
  const limiterRef = useRef<ModelTestWindow>({ recentStarts: [], resumeAt: 0 });
  const activeControllersRef = useRef(new Set<AbortController>());

  useEffect(() => {
    mountedRef.current = true;
    const controllers = activeControllersRef.current;
    return () => {
      mountedRef.current = false;
      controllers.forEach((controller) => controller.abort());
      controllers.clear();
    };
  }, []);

  const createRunController = (abortExisting = false) => {
    if (abortExisting) {
      activeControllersRef.current.forEach((controller) => controller.abort());
      activeControllersRef.current.clear();
    }
    const controller = new AbortController();
    activeControllersRef.current.add(controller);
    return {
      signal: controller.signal,
      release: () => {
        activeControllersRef.current.delete(controller);
      }
    };
  };

  const statusMap = useMemo(
    () =>
      ({
        waiting: {
          label: t('config_model:waiting_test'),
          colorSchema: 'gray'
        },
        running: {
          label: t('config_model:running_test'),
          colorSchema: 'blue'
        },
        success: {
          label: t('common:Success'),
          colorSchema: 'green'
        },
        error: {
          label: t('common:failed'),
          colorSchema: 'red'
        }
      }) as const,
    [t]
  );

  /** 等待可用派发额度后执行单个模型测试并更新对应行状态，取消或卸载时直接退出。 */
  const executeSingleModelTest = async (modelId: string, signal: AbortSignal): Promise<boolean> => {
    const limiter = limiterRef.current;
    const updateRow = (
      change: Pick<ModelTestItem, 'status' | 'message' | 'duration' | 'loading'>
    ) =>
      setTestModelList((prev) =>
        prev.map((item) => (item.modelId === modelId ? { ...item, ...change } : item))
      );

    for (let attempt = 0; ; attempt++) {
      const acquired = await waitForModelTestSlot(limiter, signal);
      if (!acquired || signal.aborted || !mountedRef.current) return true;

      updateRow({ status: 'running', message: '', loading: true });
      const start = Date.now();
      try {
        await testModel({ modelId, channelId, channelType });
        if (signal.aborted || !mountedRef.current) return true;
        updateRow({ status: 'success', duration: (Date.now() - start) / 1000, loading: false });
        return true;
      } catch (error) {
        if (signal.aborted || !mountedRef.current) return true;
        const response = getErrResponse(error);
        // 成员限流发生在调用模型前。以收到拒绝的时间重新计窗，只重排一次，避免重放上游请求。
        if (response?.code === 429 && response.statusText === ERROR_ENUM.tooManyRequest) {
          limiter.resumeAt = Date.now() + MODEL_TEST_WINDOW_MS;
          if (attempt === 0) {
            updateRow({ status: 'waiting' });
            continue;
          }
        }
        updateRow({ status: 'error', message: getErrText(error), loading: false });
        return false;
      }
    }
  };

  const { run: onStartTest, loading: isAnyModelLoading } = useRequest(
    async (targetList?: ModelTestItem[]) => {
      const listToRun = targetList ?? testModelList;
      if (listToRun.length === 0) return;

      const { signal, release } = createRunController(true);

      let errorNum = 0;
      setTestModelList((prev) =>
        prev.map((item) => ({ ...item, status: 'waiting', message: '', loading: true }))
      );

      try {
        await batchRun({
          arr: listToRun,
          fn: async (testItem) => {
            const ok = await executeSingleModelTest(testItem.modelId, signal);
            if (!ok) errorNum++;
          },
          batchSize: MODEL_TEST_BATCH_CONCURRENCY
        });
      } finally {
        release();
      }

      if (mountedRef.current && !signal.aborted && errorNum > 0) {
        toast({
          status: 'warning',
          title: t('config_model:test_failed', { num: errorNum })
        });
      }
    },
    {
      manual: true
    }
  );

  useEffect(() => {
    if (loadingModels || hasAutoStartedRef.current) return;

    const list = models.flatMap((model) => {
      const modelData = availableModels.find((item) => item.model === model);
      if (!modelData) return [];
      const provider = getModelProvider(modelData.provider, i18n.language);

      return [
        {
          avatar: provider.avatar || HUGGING_FACE_ICON,
          modelId: modelData.modelId,
          model: modelData.model,
          mappedModel: getConfiguredMappedModel(modelData.model, modelMapping),
          status: 'waiting' as const,
          loading: false
        }
      ];
    });
    setTestModelList((prev) => (list.length === 0 && prev.length === 0 ? prev : list));

    // 弹窗打开且模型元数据就绪后自动执行一次批量测试，无需用户再手动点击。
    if (list.length > 0) {
      hasAutoStartedRef.current = true;
      onStartTest(list);
    }
  }, [
    availableModels,
    getModelProvider,
    i18n.language,
    loadingModels,
    modelMapping,
    models,
    onStartTest
  ]);

  const { run: onTestOneModel, loading: testingOneModel } = useRequest(
    async (modelId: string) => {
      if (!testModelList.some((item) => item.modelId === modelId)) return;
      setTestModelList((prev) =>
        prev.map((item) =>
          item.modelId === modelId
            ? { ...item, status: 'waiting', message: '', loading: true }
            : item
        )
      );
      const { signal, release } = createRunController();
      try {
        await executeSingleModelTest(modelId, signal);
      } finally {
        release();
      }
    },
    {
      manual: true
    }
  );

  const isTesting = isAnyModelLoading || testingOneModel;

  return (
    <MyModal
      isLoading={loadingModels}
      title={t('config_model:channel_test')}
      w={'100%'}
      maxW={['90vw', '1090px']}
      h={'80vh'}
      overflow={'hidden'}
      bodyStyles={{ overflow: 'hidden' }}
      isOpen
      footer={
        <>
          <Button variant={'whiteBase'} onClick={onClose}>
            {t('common:Cancel')}
          </Button>
          <Button isLoading={isTesting} variant={'primary'} onClick={() => onStartTest()}>
            {t('config_model:start_test', { num: testModelList.length })}
          </Button>
        </>
      }
    >
      <Flex flex={'1 0 0'} h={0} minH={0} flexDirection="column" overflow="hidden">
        <FixedTableLayout
          scrollMode="normal"
          rootProps={{ flex: '1 0 0', h: 0 }}
          bodyProps={{ flex: '1 0 0', h: 0, fontSize: 'sm' }}
          renderHeader={({ headerTableWidth }) => (
            <Table
              minW="800px"
              sx={{
                tableLayout: 'fixed',
                width: `${headerTableWidth} !important`
              }}
            >
              <colgroup>
                <col />
                <col />
                <col style={{ width: '280px' }} />
                <col style={{ width: '80px' }} />
              </colgroup>
              <Thead>
                <Tr>
                  <Th>{t('config_model:model.model_id')}</Th>
                  <Th>{t('config_model:channel_configured_mapping')}</Th>
                  <Th>{t('config_model:channel_status')}</Th>
                  <Th></Th>
                </Tr>
              </Thead>
            </Table>
          )}
          renderBody={() => (
            <Table minW="800px" sx={{ tableLayout: 'fixed' }}>
              <colgroup>
                <col />
                <col />
                <col style={{ width: '280px' }} />
                <col style={{ width: '80px' }} />
              </colgroup>
              <Tbody>
                {testModelList.map((item) => {
                  const data = statusMap[item.status];
                  return (
                    <Tr key={item.model}>
                      <Td>
                        <HStack>
                          <Avatar src={item.avatar} w={'1rem'} flexShrink={0} />
                          <Box>{item.model}</Box>
                        </HStack>
                      </Td>
                      <Td>{item.mappedModel}</Td>
                      <Td>
                        <Flex alignItems={'center'}>
                          <MyTag mr={1} type="borderSolid" colorSchema={data.colorSchema}>
                            {data.label}
                          </MyTag>
                          {item.message && <QuestionTip label={item.message} />}
                          {item.status === 'success' && item.duration !== undefined && (
                            <Box fontSize={'sm'} color={'myGray.500'}>
                              {t('config_model:request_duration', {
                                duration: item.duration.toFixed(2)
                              })}
                            </Box>
                          )}
                        </Flex>
                      </Td>
                      <Td>
                        {(!isAnyModelLoading || item.loading) && (
                          <MyIconButton
                            isLoading={item.loading}
                            icon={'core/chat/sendLight'}
                            tip={t('config_model:model.test_model')}
                            onClick={() => onTestOneModel(item.modelId)}
                          />
                        )}
                      </Td>
                    </Tr>
                  );
                })}
              </Tbody>
            </Table>
          )}
        />
      </Flex>
    </MyModal>
  );
};

export default ModelTest;
