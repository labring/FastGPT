import { useEffect, useRef, useState, type RefObject } from 'react';
import { Box, Button, Flex, IconButton, Spinner } from '@chakra-ui/react';
import dynamic from 'next/dynamic';
import type * as chatType from '@fastgpt/global/core/chat/type';
import { moduleTemplatesFlat } from '@fastgpt/global/core/workflow/template/constants';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { AiChatRows, CommonInfoRows, DatasetSearchRows, WorkflowResultRows } from './ResponseRows';
import { useLazyNodeResponse } from './useLazyNodeResponse';

type ResNode = chatType.ChatHistoryItemResType;
type SkelNode = chatType.ChatHistoryItemResSkeletonType;
const RequestIdDetailModal = dynamic(() => import('@/components/core/ai/requestId'));

/** 共享运行详情加载失败纯错误占位页（含原地重试按钮，不展示下方残缺摘要字段）。 */
export const ResponseLoadError = ({ onRetry }: { onRetry: () => void }) => {
  const { t } = useSafeTranslation();
  return (
    <Flex h="100%" minH="180px" direction="column" justify="center" align="center" gap={3} py={8}>
      <Box color="red.600" fontSize="sm">
        {t('common:load_failed')}
      </Box>
      <Button size="xs" variant="whiteBase" onClick={onRetry}>
        {t('common:refresh')}
      </Button>
    </Flex>
  );
};

export const WholeResponseContent = (props: {
  activeModule: SkelNode;
  hideTabs?: boolean;
  dataId?: string;
  contentHeight?: number;
  isFullscreen?: boolean;
  enableRequestIdDetail?: boolean;
  onHydrated?: (nodes: ResNode[]) => void;
}) => {
  const { activeModule, hideTabs, dataId, contentHeight, onHydrated } = props;
  const { isFullscreen = false, enableRequestIdDetail = false } = props;
  const contentRef = useRef<HTMLDivElement>(null);
  const [selectedRequestId, setSelectedRequestId] = useState<string>();
  const { resolvedModule, isLoading, hasError, retry } = useLazyNodeResponse({
    dataId,
    activeModule,
    onHydrated
  });
  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [activeModule?.id, activeModule?.parentId]);
  if (!activeModule) return null;

  return (
    <Box
      h="100%"
      minH={0}
      ref={contentRef}
      py={3}
      px={hideTabs ? [0, 4] : 3}
      display="flex"
      flexDirection="column"
      gap={3}
      {...(hideTabs ? {} : { flex: '1 0 0', overflow: 'auto' })}
    >
      {isLoading ? (
        <Flex h="100%" minH="180px" justify="center" align="center" py={8}>
          <Spinner size="sm" />
        </Flex>
      ) : hasError ? (
        <ResponseLoadError onRetry={retry} />
      ) : resolvedModule ? (
        <Box
          w="100%"
          maxW={isFullscreen ? '610px' : undefined}
          mx="auto"
          display={isFullscreen ? 'flex' : 'contents'}
          flexDirection="column"
          gap={3}
        >
          <CommonInfoRows activeModule={resolvedModule} />
          <AiChatRows
            activeModule={resolvedModule}
            onOpenRequestIdDetail={enableRequestIdDetail ? setSelectedRequestId : undefined}
          />
          <DatasetSearchRows activeModule={resolvedModule} dataId={dataId} />
          <WorkflowResultRows activeModule={resolvedModule} contentHeight={contentHeight} />
        </Box>
      ) : null}
      {selectedRequestId && (
        <RequestIdDetailModal
          onClose={() => setSelectedRequestId(undefined)}
          requestId={selectedRequestId}
        />
      )}
    </Box>
  );
};

/** 移动端与工作流工具详情页共用的返回顶栏 + 滚动详情面板。 */
export const MobileResponseDetailPanel = (props: {
  dataId?: string;
  activeModule: SkelNode;
  onBack: () => void;
  onHydrated: (nodes: ResNode[]) => void;
  contentRef?: RefObject<HTMLDivElement>;
  contentHeight?: number;
  highlightError?: boolean;
  overlay?: boolean;
}) => {
  const { dataId, activeModule, onBack, onHydrated, contentRef, contentHeight } = props;
  const { highlightError = false, overlay = false } = props;
  const { t } = useSafeTranslation();
  const avatarSrc =
    activeModule.moduleLogo ||
    moduleTemplatesFlat.find((tpl) => activeModule.moduleType === tpl.flowNodeType)?.avatar;
  const titleColor = !highlightError
    ? undefined
    : activeModule.error || activeModule.errorText
      ? 'red.500'
      : 'myGray.900';
  return (
    <Flex
      bg="white"
      flexDirection="column"
      h="100%"
      minH={0}
      {...(overlay ? { position: 'absolute', inset: 0, zIndex: 1 } : {})}
    >
      <Flex
        align="center"
        justifyContent="center"
        px={2}
        py={2}
        borderBottom="sm"
        position="relative"
        height="40px"
        flexShrink={0}
      >
        <IconButton
          type="button"
          aria-label={t('common:back')}
          icon={<MyIcon w={4} h={4} name="common/backLight" />}
          variant="ghost"
          size="xs"
          boxSize={6}
          minW={0}
          position="absolute"
          left={2}
          _hover={{ color: 'primary.500', bg: 'transparent' }}
          _focusVisible={{ boxShadow: 'inset 0 0 0 2px var(--chakra-colors-primary-500)' }}
          onClick={(e) => {
            e.stopPropagation();
            onBack();
          }}
        />
        <Avatar src={avatarSrc} w="1.25rem" h="1.25rem" borderRadius="sm" />
        <Box ml={1.5} lineHeight="1.25rem" alignItems="center" color={titleColor}>
          {t(activeModule.moduleName, activeModule.moduleNameArgs)}
        </Box>
      </Flex>
      <Box ref={contentRef} flex="1 1 0" minH={0} overflowY="auto">
        <WholeResponseContent
          dataId={dataId}
          activeModule={activeModule}
          hideTabs
          contentHeight={contentHeight}
          enableRequestIdDetail
          onHydrated={onHydrated}
        />
      </Box>
    </Flex>
  );
};
