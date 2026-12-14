import { Box } from '@chakra-ui/react';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import React, { useEffect, useMemo, useRef } from 'react';
import { getWorkflowBuilderToolDisplayName } from './WorkflowBuilder/utils';
import { getVisibleChatValueTools } from '../../ChatContainer/ChatBox/components/AIChatBubble/utils';

const PROCESSING_PREVIEW_MAX_LENGTH = 8192;

export type ProcessingPreviewTarget =
  | {
      type: 'reasoning';
    }
  | {
      type: 'tool';
      toolId: string;
    };

/** 限制折叠预览的 DOM 体积；完整工具参数仍由消息状态直接保存和渲染。 */
const getProcessingPreview = (content: string) => content.slice(-PROCESSING_PREVIEW_MAX_LENGTH);

/** 返回预览文本对应的详情目标，确保预览展示与点击展开使用同一套优先级。 */
export const getProcessingPreviewTarget = (
  value: AIChatItemValueItemType
): ProcessingPreviewTarget | undefined => {
  const tool = getVisibleChatValueTools(value).at(-1);
  if (tool?.params && !tool.hideDetails) {
    return {
      type: 'tool',
      toolId: tool.id
    };
  }
  if (!tool && value.reasoning?.content && !value.hideReason) {
    return {
      type: 'reasoning'
    };
  }
};

const ProcessingPreviewBody = React.memo(function ProcessingPreviewBody({
  content,
  showAnimation
}: {
  content: string;
  showAnimation: boolean;
}) {
  const previewRef = useRef<HTMLPreElement>(null);
  const shouldFollowOutputRef = useRef(true);

  useEffect(() => {
    if (!showAnimation || !shouldFollowOutputRef.current) return;

    const frameId = window.requestAnimationFrame(() => {
      const preview = previewRef.current;
      if (preview) preview.scrollTop = preview.scrollHeight;
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [content, showAnimation]);

  if (!content) return null;

  return (
    <Box position={'relative'} mt={2}>
      <Box
        ref={previewRef}
        as="pre"
        maxH={'80px'}
        m={0}
        overflowY={'auto'}
        color={'myGray.500'}
        fontFamily={'mono'}
        fontSize={'13px'}
        fontWeight={400}
        lineHeight={'20px'}
        letterSpacing={0}
        whiteSpace={'pre-wrap'}
        overflowWrap={'anywhere'}
        onScroll={(event: React.UIEvent<HTMLPreElement>) => {
          const target = event.currentTarget;
          shouldFollowOutputRef.current =
            target.scrollHeight - target.scrollTop - target.clientHeight <= 8;
        }}
        sx={{
          '&::-webkit-scrollbar': {
            display: 'none'
          }
        }}
        css={{
          scrollbarWidth: 'none'
        }}
      >
        {content}
      </Box>
    </Box>
  );
});

/** 使用调用方当前语言生成预览标题，翻译函数必须显式传入。 */
export const getProcessingPreviewLabel = (
  value: AIChatItemValueItemType,
  t: (key: string) => string
) => {
  const tool = getVisibleChatValueTools(value).at(-1);
  if (tool) {
    return getWorkflowBuilderToolDisplayName({ ...tool, t });
  }
  if (value.reasoning?.content && !value.hideReason) {
    return t('chat:history_generating');
  }

  return '';
};

const RenderProcessingPreview = React.memo(function RenderProcessingPreview({
  value,
  showAnimation
}: {
  value: AIChatItemValueItemType;
  showAnimation: boolean;
}) {
  const tool = getVisibleChatValueTools(value).at(-1);
  const reasoningContent = value.reasoning?.content ?? '';
  const previewContent = useMemo(
    () => getProcessingPreview(tool ? (tool.hideDetails ? '' : tool.params) : reasoningContent),
    [tool, reasoningContent]
  );

  if (tool && !previewContent) return null;
  if (!tool && (!reasoningContent || value.hideReason)) return null;

  return <ProcessingPreviewBody content={previewContent} showAnimation={showAnimation} />;
});

export default RenderProcessingPreview;
