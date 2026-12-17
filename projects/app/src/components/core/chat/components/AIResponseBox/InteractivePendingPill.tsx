import { Box, Button, Flex } from '@chakra-ui/react';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';
import React from 'react';
import { useChatInstanceActions } from '../../ChatContainer/context/chatInstanceActionsContext';

const getInteractiveFallbackLabelKey = (type: ClientInteractiveCard['type']) => {
  switch (type) {
    case 'userInput':
      return 'chat:interactive.dock.fallback_form';
    case 'userSelect':
      return 'chat:interactive.dock.fallback_select';
    case 'paymentPause':
      return 'chat:interactive.dock.fallback_payment';
    case 'agentAsk':
      return 'chat:interactive.dock.fallback_ask';
    case 'workflowBuilderPreview':
      return 'chat:interactive.dock.fallback_preview';
  }
};

/**
 * 聊天气泡内的轻量化单行交互定位胶囊（动静分离）：
 * - AI 气泡内不再渲染可编辑表单/操作按钮，仅展示来源节点名与待交互状态；
 * - 点击后聚焦并展开底部/侧栏统一交互区对应的 Tab。
 */
const InteractivePendingPill = React.memo(function InteractivePendingPill({
  interactive
}: {
  interactive: ClientInteractiveCard;
}) {
  const { t } = useTranslation();
  const { focusInterrupt } = useChatInstanceActions();
  const canFocus = Boolean(focusInterrupt);
  const label = interactive.nodeName?.trim() || t(getInteractiveFallbackLabelKey(interactive.type));
  const isPaymentPause = interactive.type === 'paymentPause';

  return (
    <Button
      type="button"
      variant="unstyled"
      display="inline-flex"
      alignItems="center"
      maxW="100%"
      h="auto"
      px={3}
      py={2}
      borderRadius="md"
      border="1px solid"
      borderColor={isPaymentPause ? 'amber.300' : 'primary.200'}
      bg={isPaymentPause ? 'amber.50' : 'primary.50'}
      color={isPaymentPause ? 'amber.700' : 'primary.700'}
      isDisabled={!canFocus}
      _disabled={{ opacity: 0.85, cursor: 'default' }}
      _hover={
        canFocus
          ? {
              bg: isPaymentPause ? 'amber.100' : 'primary.100'
            }
          : undefined
      }
      onClick={() => focusInterrupt?.(interactive.interruptId)}
    >
      <Flex alignItems="center" gap={2} minW={0} maxW="100%">
        <Box
          w="8px"
          h="8px"
          borderRadius="full"
          flexShrink={0}
          bg={isPaymentPause ? 'amber.500' : 'primary.500'}
        />
        <MyTooltip label={label} showOnlyWhenOverflow>
          <Box fontSize="sm" fontWeight="medium" noOfLines={1} minW={0}>
            {label}
          </Box>
        </MyTooltip>
        <Box fontSize="xs" color="myGray.600" flexShrink={0}>
          {canFocus ? t('chat:interactive.pill.pending_action') : t('chat:interactive.dock.title')}
        </Box>
        {canFocus && <MyIcon name="core/chat/chevronRight" w="14px" flexShrink={0} />}
      </Flex>
    </Button>
  );
});

export default InteractivePendingPill;
