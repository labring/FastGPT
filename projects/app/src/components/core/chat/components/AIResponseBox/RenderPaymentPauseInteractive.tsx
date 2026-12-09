import { Box, Button } from '@chakra-ui/react';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { useTranslation } from 'next-i18next';
import React from 'react';
import { useChatInstanceActions } from '../../ChatContainer/context/chatInstanceActionsContext';

const RenderPaymentPauseInteractive = React.memo(function RenderPaymentPauseInteractive({
  interactive
}: {
  interactive: Extract<ClientInteractiveCard, { type: 'paymentPause' }>;
}) {
  const { t } = useTranslation();
  const { continueInteractive } = useChatInstanceActions();

  if (interactive.params.continue || interactive.status === 'submitted') {
    return <Box>{t('chat:task_has_continued')}</Box>;
  }

  // 已过期或已取消的欠费暂停卡片仅保留只读提示，不提供可点击的续跑按钮。
  if (interactive.status !== 'pending') {
    return <Box color={'myGray.500'}>{t(interactive.params.description)}</Box>;
  }

  return (
    <>
      <Box color={'myGray.500'}>{t(interactive.params.description)}</Box>
      <Button
        maxW={'250px'}
        onClick={() => {
          continueInteractive({ text: 'Continue', interruptId: interactive.interruptId });
        }}
      >
        {t('chat:continue_run')}
      </Button>
    </>
  );
});

export default RenderPaymentPauseInteractive;
