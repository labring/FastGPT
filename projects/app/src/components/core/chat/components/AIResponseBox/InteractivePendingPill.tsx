import React from 'react';
import { Box, Button, Flex } from '@chakra-ui/react';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { getInteractiveFallbackLabelKey } from '../../ChatContainer/ChatBox/utils/interactiveCard';

type PendingPillCard = Extract<ClientInteractiveCard, { type: 'userSelect' | 'userInput' }>;

const PILL_CONTAINER_STYLE = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 2,
  maxW: '100%',
  h: 'auto',
  minH: 'unset',
  px: 3,
  py: 1.5,
  borderRadius: 'lg',
  border: '1px solid',
  borderColor: 'myGray.200',
  bg: 'myGray.50',
  textAlign: 'left',
  fontWeight: 'normal'
} as const;

/**
 * 气泡内极简中性占位胶囊（仅用于 `userInput` / `userSelect` 的 `pending` 态）：
 * 避免纯交互节点挂起时 AI 气泡出现空白，同时作为收起底部交互区后重新展开并定位到对应卡片的自然入口。
 */
const InteractivePendingPill = React.memo(function InteractivePendingPill({
  interactive,
  onFocus
}: {
  interactive: PendingPillCard;
  onFocus?: () => void;
}) {
  const { t } = useSafeTranslation();
  const label = interactive.nodeName?.trim() || t(getInteractiveFallbackLabelKey(interactive.type));
  const isClickable = Boolean(onFocus);

  const content = (
    <>
      <Box w={'6px'} h={'6px'} borderRadius={'full'} bg={'myGray.400'} flexShrink={0} />
      <MyTooltip label={label} showOnlyWhenOverflow>
        <Box
          fontSize={'sm'}
          fontWeight={500}
          color={'myGray.900'}
          minW={0}
          overflow={'hidden'}
          textOverflow={'ellipsis'}
          whiteSpace={'nowrap'}
        >
          {label}
        </Box>
      </MyTooltip>
      <Box fontSize={'xs'} color={'myGray.500'} whiteSpace={'nowrap'} flexShrink={0}>
        {isClickable
          ? t('chat:interactive.pill.pending_action')
          : t('chat:interactive.pill.pending')}
      </Box>
    </>
  );

  if (isClickable) {
    return (
      <Button
        type={'button'}
        variant={'unstyled'}
        {...PILL_CONTAINER_STYLE}
        cursor={'pointer'}
        transition={'background-color 0.15s ease, border-color 0.15s ease'}
        _hover={{ bg: 'myGray.100', borderColor: 'myGray.250' }}
        _focusVisible={{ outline: '2px solid', outlineColor: 'myGray.300', outlineOffset: '1px' }}
        onClick={onFocus}
      >
        {content}
      </Button>
    );
  }

  return <Flex {...PILL_CONTAINER_STYLE}>{content}</Flex>;
});

export default InteractivePendingPill;
