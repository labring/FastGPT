import { useEffect, useRef } from 'react';
import { Box } from '@chakra-ui/react';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { AiChatRows, CommonInfoRows, DatasetSearchRows, WorkflowResultRows } from './ResponseRows';

export const WholeResponseContent = ({
  activeModule,
  hideTabs,
  dataId,
  contentHeight,
  isFullscreen = false,
  onOpenRequestIdDetail
}: {
  activeModule: ChatHistoryItemResType;
  hideTabs?: boolean;
  dataId?: string;
  contentHeight?: number;
  isFullscreen?: boolean;
  onOpenRequestIdDetail?: (requestId: string) => void;
}) => {
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [activeModule]);

  if (!activeModule) return null;

  return (
    <Box
      h={'100%'}
      minH={0}
      ref={contentRef}
      py={3}
      // 详情页移动端需要让内容贴合滚动容器，水平留白由外层面板负责。
      // 桌面端保留原有留白，避免改变完整结果的布局。
      px={hideTabs ? [0, 4] : 3}
      display={'flex'}
      flexDirection={'column'}
      gap={3}
      {...(hideTabs
        ? {}
        : {
            flex: '1 0 0',
            overflow: 'auto'
          })}
    >
      <Box
        w={'100%'}
        maxW={isFullscreen ? '610px' : undefined}
        mx={'auto'}
        display={isFullscreen ? 'flex' : 'contents'}
        flexDirection={'column'}
        gap={3}
      >
        <CommonInfoRows activeModule={activeModule} />
        <AiChatRows activeModule={activeModule} onOpenRequestIdDetail={onOpenRequestIdDetail} />
        {activeModule.collectionFilterMatch?.mode === 'auto' &&
          activeModule.collectionFilterMatch.conditions.length > 0 && (
            <Box border={'1px solid'} borderColor={'borderColor.low'} borderRadius={'md'} p={3}>
              <Box fontSize={'sm'} fontWeight={'medium'} mb={2}>
                自动生成标签过滤
              </Box>
              <Box fontSize={'sm'} color={'myGray.600'}>
                {activeModule.collectionFilterMatch.conditions
                  .map(
                    (condition) =>
                      `${condition.tag ?? '-'} ${condition.op ?? ''} ${String(condition.value ?? '')}`
                  )
                  .join(' AND ')}
              </Box>
            </Box>
          )}
        <DatasetSearchRows activeModule={activeModule} dataId={dataId} />
        <WorkflowResultRows activeModule={activeModule} contentHeight={contentHeight} />
      </Box>
    </Box>
  );
};
