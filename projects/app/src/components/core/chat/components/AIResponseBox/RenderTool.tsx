import Markdown from '@/components/Markdown';
import {
  Accordion,
  AccordionButton,
  AccordionIcon,
  AccordionItem,
  AccordionPanel,
  Box,
  Flex,
  HStack
} from '@chakra-ui/react';
import type { ToolModuleResponseItemType } from '@fastgpt/global/core/chat/type';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import React, { useMemo, useState } from 'react';
import {
  accordionButtonStyle,
  processingContentClipStyle,
  processingItemClipStyle,
  processingItemHeaderStyle
} from './constants';
import { useCollapseScroll } from './useCollapseScroll';
import { useStickyHeaderClip } from './useStickyHeaderClip';
import {
  getWorkflowBuilderToolDisplayName,
  getWorkflowBuilderToolPresentation
} from './WorkflowBuilder/utils';
import { isTerminalToolWithoutSubAgentRef } from '../../ChatContainer/ChatBox/utils/subAgentStreamStore';
import SubAgentTracePanel, { type RenderSubAgentValuesFn } from './SubAgentTracePanel';

/** 生成不会与正文内波浪线冲突的 Markdown 围栏代码块，避免内容含 `~~~` 时提前闭合。 */
export const formatFencedCodeBlock = (lang: string, content: string): string => {
  const maxTildes = content.match(/~{3,}/g)?.reduce((max, s) => Math.max(max, s.length), 0) ?? 0;
  const fence = '~'.repeat(Math.max(3, maxTildes + 1));
  return `${fence}${lang}\n${content}\n${fence}`;
};

/** 仅解析对象或数组 JSON 并格式化；非结构化文本（如 Markdown、纯字符串或数字）返回 `undefined`。 */
export const formatStructuredJson = (value: string): string | undefined => {
  const trimmed = value.trim();
  if (
    !(trimmed.startsWith('{') && trimmed.endsWith('}')) &&
    !(trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    return undefined;
  }
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return undefined;
  }
};

const PlainTextContent = ({ label, value }: { label: string; value: string }) => (
  <Box _notLast={{ mb: 3 }}>
    <Box mb={1} color={'myGray.600'} fontSize={'12px'} fontWeight={500} lineHeight={'18px'}>
      {label}
    </Box>
    <Box
      as="pre"
      m={0}
      p={3}
      maxH={'360px'}
      overflow={'auto'}
      border={'1px solid'}
      borderColor={'myGray.200'}
      borderRadius={'sm'}
      bg={'myGray.50'}
      color={'myGray.700'}
      fontFamily={'mono'}
      fontSize={'12px'}
      lineHeight={'18px'}
      letterSpacing={0}
      whiteSpace={'pre-wrap'}
      overflowWrap={'anywhere'}
    >
      {value}
    </Box>
  </Box>
);

const ToolDetail = ({
  isToolGenerating,
  tool
}: {
  isToolGenerating: boolean;
  tool: ToolModuleResponseItemType;
}) => {
  const params = tool.params;
  const response = tool.response || '';
  const formattedParams = useMemo(
    () => (isToolGenerating ? params : (formatStructuredJson(params) ?? params)),
    [isToolGenerating, params]
  );
  const formattedJsonResponse = useMemo(
    () => (!isToolGenerating && response ? formatStructuredJson(response) : undefined),
    [isToolGenerating, response]
  );

  if (isToolGenerating) {
    return (
      <>
        {formattedParams && formattedParams !== '{}' && (
          <PlainTextContent label="Input" value={formattedParams} />
        )}
        {response && <PlainTextContent label="Response" value={response} />}
      </>
    );
  }

  return (
    <>
      {formattedParams && formattedParams !== '{}' && (
        <Box mb={3}>
          <Markdown source={formatFencedCodeBlock('json#Input', formattedParams)} />
        </Box>
      )}
      {response &&
        (formattedJsonResponse !== undefined ? (
          <Markdown source={formatFencedCodeBlock('json#Response', formattedJsonResponse)} />
        ) : (
          <Box
            p={3}
            maxH={'360px'}
            overflow={'auto'}
            border={'1px solid'}
            borderColor={'myGray.200'}
            borderRadius={'sm'}
            bg={'myGray.50'}
          >
            <Markdown source={response} />
          </Box>
        ))}
    </>
  );
};

const RenderTool = React.memo(function RenderTool({
  showAnimation,
  tool,
  defaultExpanded = false,
  toolPathKey,
  renderSubValues
}: {
  showAnimation: boolean;
  tool: ToolModuleResponseItemType;
  defaultExpanded?: boolean;
  toolPathKey?: string;
  renderSubValues?: RenderSubAgentValuesFn;
}) {
  const { t } = useSafeTranslation();
  const [isExpanded, setIsExpanded] = useState(defaultExpanded);
  const { collapseRef, onCollapseChange } = useCollapseScroll();
  const contentRef = useStickyHeaderClip(collapseRef);
  const isToolGenerating = showAnimation && tool.response === undefined;
  const workflowBuilderPresentation = getWorkflowBuilderToolPresentation(tool.functionName);
  const displayAvatar = tool.toolAvatar || workflowBuilderPresentation?.avatar || '';
  const displayName = getWorkflowBuilderToolDisplayName({ ...tool, t });
  const toolInfo = (
    <>
      <HStack h={'24px'} lineHeight={'24px'} mr={1} spacing="0" minW={0} overflow={'hidden'}>
        <Flex w="24px" h="24px" flexShrink={0} alignItems="center" justifyContent="center">
          <Avatar src={displayAvatar} w="16px" h="16px" borderRadius="xs" />
        </Flex>
        <Box
          fontSize="16px"
          lineHeight="24px"
          color="myGray.600"
          minW={0}
          overflow={'hidden'}
          textOverflow={'ellipsis'}
          whiteSpace={'nowrap'}
        >
          {displayName}
        </Box>
      </HStack>
      {isToolGenerating && <MyIcon name={'common/loading'} w={'14px'} color="myGray.500" />}
    </>
  );

  // 内部活动只呈现工具与执行状态，不提供可展开入口，即使调用方要求默认展开也不展示详情。
  if (tool.hideDetails) {
    return (
      <Flex alignItems={'center'} h={'24px'} maxW={'100%'} lineHeight={'24px'}>
        {toolInfo}
      </Flex>
    );
  }

  return (
    <Accordion
      allowToggle
      index={isExpanded ? 0 : -1}
      onChange={(index) => {
        onCollapseChange(index);
        setIsExpanded(Array.isArray(index) ? index.length > 0 : index === 0);
      }}
    >
      <AccordionItem
        ref={collapseRef}
        borderTop={'none'}
        borderBottom={'none'}
        lineHeight={'24px'}
        sx={processingItemClipStyle}
      >
        <Box {...processingItemHeaderStyle}>
          <AccordionButton
            {...accordionButtonStyle}
            h={'24px'}
            minH={'24px'}
            w={'fit-content'}
            maxW={'100%'}
            display={'flex'}
            alignItems={'center'}
            overflow={'hidden'}
            lineHeight={'24px'}
            p={0}
            bg={'transparent'}
            border={'none'}
            borderRadius={0}
            boxShadow={'none'}
            color={'myGray.600'}
            _hover={{ bg: 'transparent', color: 'myGray.600' }}
            _expanded={{ color: 'myGray.600' }}
          >
            {toolInfo}
            <AccordionIcon ml={1} w={'16px'} h={'16px'} color={'myGray.500'} />
          </AccordionButton>
        </Box>
        {isExpanded && (
          <AccordionPanel
            ref={contentRef}
            py={0}
            px={0}
            mt={2}
            borderRadius={'md'}
            // 详情随聊天区域滚动；放开折叠容器裁剪，让代码头部在工具标题下吸顶。
            motionProps={{ style: { overflow: 'visible' } }}
            sx={processingContentClipStyle}
          >
            <Box data-processing-content display={'flow-root'}>
              {renderSubValues && !isTerminalToolWithoutSubAgentRef(tool) ? (
                <SubAgentTracePanel
                  toolPathKey={toolPathKey ?? tool.id}
                  subAgentRef={tool.subAgentRef}
                  isToolGenerating={isToolGenerating}
                  renderSubValues={renderSubValues}
                  fallback={<ToolDetail isToolGenerating={isToolGenerating} tool={tool} />}
                />
              ) : (
                <ToolDetail isToolGenerating={isToolGenerating} tool={tool} />
              )}
            </Box>
          </AccordionPanel>
        )}
      </AccordionItem>
    </Accordion>
  );
});

export default RenderTool;
