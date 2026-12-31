import React, { useMemo, useRef } from 'react';
import { Box, Flex, useDisclosure } from '@chakra-ui/react';
import { useSize } from 'ahooks';
import type { ChatHistoryItemResSkeletonType } from '@fastgpt/global/core/chat/type';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { WHOLE_RESPONSE_SIDE_TAB_PANEL_PADDING, WholeResponseSideTab } from './SideTab';
import { MobileResponseDetailPanel, WholeResponseContent } from './WholeResponseContent';
import { getSideTabItems, getSideTabMaxDepth } from './responseData';
import { useHydratedResponseTree } from './useLazyNodeResponse';

const sideTabBaseWidth = 204;
const sideTabDeepTreeExtraWidth = 50;
const sideTabDeepTreeMinDepth = 4;

export const ResponseBox = React.memo(function ResponseBox({
  response,
  dataId,
  hideTabs = false,
  isFullscreen = false
}: {
  response: ChatHistoryItemResSkeletonType[];
  dataId?: string;
  hideTabs?: boolean;
  isFullscreen?: boolean;
}) {
  const { isPc } = useSystem();
  const { mergedResponse, currentNodeKey, setCurrentNodeKey, activeModule, handleHydrated } =
    useHydratedResponseTree({ response, dataId });

  const sliderResponseList = useMemo(() => getSideTabItems(mergedResponse), [mergedResponse]);
  const maxDepth = getSideTabMaxDepth(sliderResponseList);
  const sideTabWidth = `${sideTabBaseWidth + (maxDepth >= sideTabDeepTreeMinDepth ? sideTabDeepTreeExtraWidth : 0)}px`;

  const mobileModal = useDisclosure();
  const contentPanelRef = useRef<HTMLDivElement>(null);
  const contentPanelSize = useSize(contentPanelRef);

  return isPc ? (
    <Flex
      overflow={'hidden'}
      height={'100%'}
      minH={0}
      bg={'myGray.25'}
      border={'1px solid'}
      borderColor={'myGray.200'}
      borderRadius={'12px'}
    >
      <Box
        w={isFullscreen ? 0 : sideTabWidth}
        minW={sideTabWidth}
        flex={isFullscreen ? '1 1 0' : undefined}
        flexShrink={isFullscreen ? 1 : 0}
        borderRight={'1px solid'}
        borderColor={'myGray.200'}
        p={`${WHOLE_RESPONSE_SIDE_TAB_PANEL_PADDING}px`}
        overflowY={'auto'}
        overflowX={'hidden'}
      >
        <WholeResponseSideTab
          response={sliderResponseList}
          value={currentNodeKey}
          onChange={setCurrentNodeKey}
        />
      </Box>
      <Box
        ref={contentPanelRef}
        flex={isFullscreen ? '3 1 0' : '1 0 0'}
        w={0}
        h={'100%'}
        minH={0}
        minW={0}
        overflow={'hidden'}
      >
        {activeModule && (
          <WholeResponseContent
            dataId={dataId}
            activeModule={activeModule}
            hideTabs={hideTabs}
            isFullscreen={isFullscreen}
            contentHeight={contentPanelSize?.height}
            enableRequestIdDetail
            onHydrated={handleHydrated}
          />
        )}
      </Box>
    </Flex>
  ) : (
    <Box h={'100%'} minH={0} overflow={'hidden'} position={'relative'}>
      <Box h={'100%'} minH={0} overflow={'auto'}>
        <WholeResponseSideTab
          response={sliderResponseList}
          value={currentNodeKey}
          onChange={(item: string) => {
            setCurrentNodeKey(item);
            mobileModal.onOpen();
          }}
          isMobile={true}
        />
      </Box>
      {mobileModal.isOpen && activeModule && (
        <MobileResponseDetailPanel
          dataId={dataId}
          activeModule={activeModule}
          onBack={mobileModal.onClose}
          onHydrated={handleHydrated}
          contentRef={contentPanelRef}
          contentHeight={contentPanelSize?.height}
          highlightError
          overlay
        />
      )}
    </Box>
  );
});
