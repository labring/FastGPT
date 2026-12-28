import { Box } from '@chakra-ui/react';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import React, { useMemo, useState } from 'react';
import { useContextSelector } from 'use-context-selector';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import AIResponseBox from '../../../../components/AIResponseBox';
import RenderProcessingCollapse from '../../../../components/AIResponseBox/RenderProcessingCollapse';
import RenderProcessingPreview, {
  getProcessingPreviewLabel,
  getProcessingPreviewTarget,
  type ProcessingPreviewTarget
} from '../../../../components/AIResponseBox/RenderProcessingPreview';
import type { AIChatBubbleContentProps, IndexedAIChatValue } from './type';
import { getVisibleChatValueTools, hasAiFoldableProcessingContent } from './utils';

/**
 * 汇总连续处理分组的实时标题与预览目标：
 * - 仅在 `isProcessing` 时聚合可见的运行中未完成工具（多工具展示并行计数，单工具锁定运行项）；
 * - `showRunningStatus === false` 时剥离工具仅回退可见思考内容，作为 `previewValue` 单一事实源避免泄露工具名/参数或展示空折叠条；
 * - 历史或已停止分组直接回退最后一条可见处理项，避免未完成工具永久显示并行执行。
 */
export const getProcessingGroupSummary = ({
  items,
  t,
  isProcessing = true,
  showRunningStatus = true
}: {
  items: readonly IndexedAIChatValue[];
  t: (key: string, options?: Record<string, unknown>) => string;
  isProcessing?: boolean;
  showRunningStatus?: boolean;
}) => {
  const visibility = { showRunningStatus };
  const fallbackItem = items.findLast((item) =>
    hasAiFoldableProcessingContent(item.value, visibility)
  );
  if (!fallbackItem) return undefined;

  const runningEntries = isProcessing
    ? items.flatMap((item) =>
        getVisibleChatValueTools(item.value, visibility)
          .filter((tool) => tool.response === undefined)
          .map((tool) => ({ item, tool }))
      )
    : [];

  const latestRunning = runningEntries.at(-1);
  const previewItem = latestRunning?.item ?? fallbackItem;
  const activeTool = latestRunning?.tool;
  const previewValue: AIChatItemValueItemType = activeTool
    ? { tools: [activeTool] }
    : showRunningStatus
      ? previewItem.value
      : { ...previewItem.value, tool: undefined, tools: undefined };

  return {
    label:
      runningEntries.length > 1
        ? t('chat:processing_parallel_tools', { count: runningEntries.length })
        : getProcessingPreviewLabel(previewValue, t),
    previewItem,
    activeTool,
    previewValue,
    previewTarget: getProcessingPreviewTarget(previewValue)
  };
};

/**
 * 展示一组连续的思考与工具调用，分组和运行状态由上层决定。
 * 点击运行预览时展开对应详情；正文、交互及版本卡片由各场景的内容组件单独展示。
 */
const ProcessingGroup = ({
  items,
  isProcessing,
  chatValue,
  responseData,
  dataId,
  isLastChild,
  isChatting,
  allowedCitationIds,
  externalQuoteMap,
  onOpenCiteModal
}: AIChatBubbleContentProps & {
  items: IndexedAIChatValue[];
  isProcessing: boolean;
}) => {
  const { t } = useSafeTranslation();
  const showRunningStatus = useContextSelector(ChatItemContext, (v) => v.showRunningStatus);
  const [expandedPreview, setExpandedPreview] = useState<{
    valueIndex: number;
    target: ProcessingPreviewTarget;
  }>();
  const summary = useMemo(
    () => getProcessingGroupSummary({ items, t, isProcessing, showRunningStatus }),
    [items, t, isProcessing, showRunningStatus]
  );
  if (!summary) return null;

  const { label, previewItem, previewValue, previewTarget } = summary;

  return (
    <Box>
      <RenderProcessingCollapse
        isProcessing={isProcessing}
        label={label}
        preview={<RenderProcessingPreview value={previewValue} showAnimation={isProcessing} />}
        onPreviewOpen={
          previewTarget
            ? () => setExpandedPreview({ valueIndex: previewItem.index, target: previewTarget })
            : undefined
        }
      >
        {items.map(({ value, index }) => (
          <Box key={`${dataId}-ai-${index}`}>
            <AIResponseBox
              chatItemDataId={dataId}
              value={value}
              responseData={responseData}
              isLastResponseValue={isLastChild && index === chatValue.length - 1}
              isLastChild={isLastChild}
              isChatting={isChatting}
              onOpenCiteModal={onOpenCiteModal}
              allowedCitationIds={allowedCitationIds}
              externalQuoteMap={externalQuoteMap}
              wrapProcessing={false}
              showAnswer={false}
              showInteractive={false}
              showWorkflowBuilderVersion={false}
              showStandaloneProcessing={false}
              defaultExpandProcessing={false}
              defaultExpandedProcessingTarget={
                expandedPreview?.valueIndex === index ? expandedPreview.target : undefined
              }
            />
          </Box>
        ))}
      </RenderProcessingCollapse>
    </Box>
  );
};

export default React.memo(ProcessingGroup);
