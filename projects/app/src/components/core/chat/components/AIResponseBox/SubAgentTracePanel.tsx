import { Box, Button, Flex, Spinner } from '@chakra-ui/react';
import type { AIChatItemValueItemType, SubAgentToolRefType } from '@fastgpt/global/core/chat/type';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import React, { useCallback, useSyncExternalStore } from 'react';
import { useContextSelector } from 'use-context-selector';
import { getSubAgentItems } from '@/web/core/chat/record/api';
import { useChatAuthApiTarget } from '@/web/core/chat/utils';
import { ChatBoxContext } from '../../ChatContainer/ChatBox/Provider';
import { WorkflowRuntimeContext } from '../../ChatContainer/context/workflowRuntimeContext';

export type RenderSubAgentValuesFn = (
  values: AIChatItemValueItemType[],
  isChatting: boolean,
  toolPathKey: string
) => React.ReactNode;

/**
 * 展开后的子 Agent 轨迹面板：
 * - 运行中通过 `useSyncExternalStore` 按 `toolPathKey` O(1) 订阅实时流；
 * - 历史轮次通过 `WorkflowRuntimeContext` + `useRequest` 按鉴权维度缓存懒加载，结果为空时回退至 `<ToolDetail>`。
 */
const SubAgentTracePanel = React.memo(function SubAgentTracePanel({
  toolPathKey,
  subAgentRef,
  isToolGenerating,
  renderSubValues,
  fallback
}: {
  toolPathKey: string;
  subAgentRef?: SubAgentToolRefType;
  isToolGenerating: boolean;
  renderSubValues: RenderSubAgentValuesFn;
  fallback: React.ReactNode;
}) {
  const { t } = useSafeTranslation();
  const store = useContextSelector(ChatBoxContext, (v) => v.subAgentStreamStore);
  const sourceKey = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceKey);
  const sourceTarget = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceTarget);
  const outLinkAuthData = useContextSelector(WorkflowRuntimeContext, (v) => v.outLinkAuthData);
  const chatId = useContextSelector(WorkflowRuntimeContext, (v) => v.chatId);
  const chatAuthTarget = useChatAuthApiTarget({ sourceTarget, outLinkAuthData });

  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(toolPathKey, listener),
    [store, toolPathKey]
  );
  const getSnapshot = useCallback(() => store.getSnapshot(toolPathKey), [store, toolPathKey]);
  const liveValues = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const hasLiveValues = liveValues.length > 0;
  const subSessionId = subAgentRef?.subSessionId;
  const runSeq = subAgentRef?.runSeq;
  // 拿到终态 subAgentRef 后以服务端持久化合并轨迹为准（防止刷新后恢复仅收到后半段实时流时遮挡前半段）；
  // 请求返回前继续展示已有实时值，避免加载闪烁。
  const canLoadPersisted = Boolean(chatId && subSessionId && runSeq !== undefined);
  const cacheKey = canLoadPersisted
    ? `subagent:${sourceKey}:${outLinkAuthData?.shareId ?? ''}:${outLinkAuthData?.outLinkUid ?? ''}:${chatId}:${subSessionId}:${runSeq}`
    : undefined;

  const {
    data: loadedValues,
    loading,
    error,
    run: reload
  } = useRequest(
    () =>
      getSubAgentItems({
        ...chatAuthTarget,
        chatId,
        subSessionId: subSessionId!,
        runSeq: runSeq!
      }),
    {
      manual: false,
      ready: canLoadPersisted,
      cacheKey,
      staleTime: -1,
      refreshDeps: [cacheKey],
      errorToast: ''
    }
  );

  const hasLoadedPersisted = canLoadPersisted && loadedValues !== undefined;
  const values = hasLoadedPersisted ? loadedValues : hasLiveValues ? liveValues : [];
  const isLoading = canLoadPersisted && loading && !hasLiveValues;
  const hasError = canLoadPersisted && Boolean(error) && !hasLiveValues;

  if (values.length === 0 && !isLoading && !hasError) {
    return <>{fallback}</>;
  }

  return (
    <Box
      data-no-sticky-clip
      pl={3}
      py={2}
      pr={2}
      maxH={'480px'}
      overflowY={'auto'}
      borderLeft={'2px solid'}
      borderColor={'myGray.200'}
      borderRadius={'sm'}
      bg={'myGray.25'}
      sx={{
        // 嵌套独立滚动容器内重置代码头与处理标题吸顶偏移，彻底脱离外层聊天列表变量。
        '--code-header-top': '0px',
        '--processing-header-offset': '0px'
      }}
    >
      {isLoading ? (
        <Flex alignItems={'center'} justifyContent={'center'} py={4}>
          <Spinner size={'sm'} color={'myGray.500'} />
        </Flex>
      ) : hasError ? (
        <Flex alignItems={'center'} gap={2} py={2} fontSize={'12px'} color={'red.500'}>
          <Box as="span">{t('common:load_failed')}</Box>
          <Button size={'xs'} variant={'link'} color={'primary.600'} onClick={reload}>
            {t('common:refresh')}
          </Button>
        </Flex>
      ) : (
        renderSubValues(values, !hasLoadedPersisted && isToolGenerating, toolPathKey)
      )}
    </Box>
  );
});

export default SubAgentTracePanel;
