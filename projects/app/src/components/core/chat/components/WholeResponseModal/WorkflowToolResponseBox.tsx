import React, { useRef } from 'react';
import { Box, useDisclosure } from '@chakra-ui/react';
import type { ChatHistoryItemResSkeletonType } from '@fastgpt/global/core/chat/type';
import { WholeResponseSideTab } from './SideTab';
import { MobileResponseDetailPanel } from './WholeResponseContent';
import { getSideTabItems } from './responseData';
import { useHydratedResponseTree } from './useLazyNodeResponse';

/**
 * 工作流工具专用完整结果：列表沿用工具面板的父级滚动，详情覆盖整个结果区域。
 */
export const WorkflowToolResponseBox = React.memo(function WorkflowToolResponseBox({
  response,
  dataId
}: {
  response: ChatHistoryItemResSkeletonType[];
  dataId?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { flattedResponse, currentNodeKey, setCurrentNodeKey, activeModule, handleHydrated } =
    useHydratedResponseTree({ response, dataId });
  // 流式响应会暂时按 parentId 挂成树，工具面板需要和历史结果保持一致，逐节点展示完整执行链路。
  const sliderResponseList = getSideTabItems(flattedResponse);
  const { isOpen: isOpenDetail, onOpen: onOpenDetail, onClose: onCloseDetail } = useDisclosure();

  return (
    <Box ref={rootRef} minH={'100%'} h={'100%'}>
      {isOpenDetail && activeModule ? (
        <MobileResponseDetailPanel
          dataId={dataId}
          activeModule={activeModule}
          onBack={onCloseDetail}
          onHydrated={handleHydrated}
        />
      ) : (
        <WholeResponseSideTab
          response={sliderResponseList}
          value={currentNodeKey}
          onChange={(item: string) => {
            setCurrentNodeKey(item);
            rootRef.current?.parentElement?.scrollTo({ top: 0 });
            onOpenDetail();
          }}
          isMobile={true}
        />
      )}
    </Box>
  );
});
