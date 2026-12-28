import React, { useState } from 'react';
import { Box, Button, Collapse, Flex } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import {
  getInteractiveFallbackLabelKey,
  isPendingInteractiveCard,
  type WorkflowInteractiveCard
} from '../../ChatContainer/ChatBox/utils/interactiveCard';
import RenderUserFormInteractive from './RenderUserFormInteractive';
import RenderUserSelectInteractive from './RenderUserSelectInteractive';

const ROW_BASE_STYLE = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 2,
  maxW: '100%',
  h: '32px',
  minH: '32px',
  px: 2,
  py: 1,
  borderRadius: 'full',
  bg: 'transparent',
  textAlign: 'left',
  fontWeight: 'normal'
} as const;

const INTERACTIVE_ROW_BUTTON_STYLE = {
  ...ROW_BASE_STYLE,
  cursor: 'pointer',
  transition: 'background-color 0.15s ease',
  _hover: { bg: 'myGray.05' },
  _focusVisible: { bg: 'myGray.05', outline: 'none' },
  _active: { transform: 'none' }
} as const;

/**
 * 气泡内工作流交互节点统一轻量行（承载 `userInput` / `userSelect` 三态展示）：
 * - `submitted`（已回复）：默认折叠，点击展开/收起下方只读回执卡；
 * - `pending`（待回复）：恒定右箭头 `>`，点击直接聚焦底部交互面板对应卡片，不在气泡内展开表单；
 * - `expired`（已跳过）：纯静态不可点击行（无箭头、无展开）。
 */
const BubbleInteractiveNode = React.memo(function BubbleInteractiveNode({
  interactive,
  responseData,
  onFocusPending
}: {
  interactive: WorkflowInteractiveCard;
  responseData?: ChatHistoryItemResType[];
  onFocusPending?: () => void;
}) {
  const { t } = useSafeTranslation();
  const [isExpanded, setIsExpanded] = useState(false);

  const label = interactive.nodeName?.trim() || t(getInteractiveFallbackLabelKey(interactive.type));
  const mode = (() => {
    if (isPendingInteractiveCard(interactive)) return 'pending' as const;
    if (
      interactive.status === 'submitted' ||
      (interactive.type === 'userSelect' && Boolean(interactive.params.userSelectedVal))
    ) {
      return 'submitted' as const;
    }
    return 'expired' as const;
  })();

  const statusText =
    mode === 'submitted'
      ? t('chat:interactive.pill.replied')
      : mode === 'pending'
        ? t('chat:interactive.pill.pending')
        : t('chat:interactive.pill.skipped');

  const rowContent = (
    <>
      {mode === 'submitted' ? (
        <MyIcon name={'check'} w={'16px'} h={'16px'} color={'myGray.500'} flexShrink={0} />
      ) : (
        <Flex w={'16px'} h={'16px'} alignItems={'center'} justifyContent={'center'} flexShrink={0}>
          <Box
            w={'8px'}
            h={'8px'}
            borderRadius={'full'}
            bg={mode === 'pending' ? 'primary.600' : 'myGray.400'}
          />
        </Flex>
      )}
      <MyTooltip label={label} showOnlyWhenOverflow>
        <Box
          fontSize={'md'}
          fontWeight={500}
          lineHeight={'24px'}
          color={mode === 'expired' ? 'myGray.500' : 'myGray.900'}
          minW={0}
          overflow={'hidden'}
          textOverflow={'ellipsis'}
          whiteSpace={'nowrap'}
        >
          {label}
        </Box>
      </MyTooltip>
      <Box
        fontSize={'sm'}
        fontWeight={mode === 'pending' ? 500 : 400}
        lineHeight={'20px'}
        color={mode === 'pending' ? 'primary.700' : 'myGray.500'}
        whiteSpace={'nowrap'}
        flexShrink={0}
      >
        {statusText}
      </Box>
      {(mode === 'submitted' || (mode === 'pending' && Boolean(onFocusPending))) && (
        <MyIcon
          name={'core/chat/chevronRight'}
          w={'16px'}
          h={'16px'}
          color={'myGray.500'}
          flexShrink={0}
          transform={mode === 'submitted' && isExpanded ? 'rotate(90deg)' : undefined}
          transition={
            mode === 'submitted' ? 'transform 0.2s cubic-bezier(0.25, 0.1, 0.25, 1)' : undefined
          }
        />
      )}
    </>
  );

  if (mode === 'submitted') {
    return (
      <Flex flexDirection={'column'} alignItems={'flex-start'} maxW={'100%'}>
        <Button
          type={'button'}
          variant={'unstyled'}
          {...INTERACTIVE_ROW_BUTTON_STYLE}
          aria-expanded={isExpanded}
          onClick={() => setIsExpanded((prev) => !prev)}
        >
          {rowContent}
        </Button>
        <Collapse in={isExpanded} animateOpacity unmountOnExit style={{ width: '100%' }}>
          <Box mt={2} maxW={'100%'}>
            {interactive.type === 'userSelect' ? (
              <RenderUserSelectInteractive interactive={interactive} hideTitle disableCollapse />
            ) : (
              <RenderUserFormInteractive
                interactive={interactive}
                responseData={responseData}
                hideTitle
              />
            )}
          </Box>
        </Collapse>
      </Flex>
    );
  }

  if (mode === 'pending' && onFocusPending) {
    return (
      <Button
        type={'button'}
        variant={'unstyled'}
        {...INTERACTIVE_ROW_BUTTON_STYLE}
        onClick={onFocusPending}
      >
        {rowContent}
      </Button>
    );
  }

  return <Flex {...ROW_BASE_STYLE}>{rowContent}</Flex>;
});

export default BubbleInteractiveNode;
