import { Box } from '@chakra-ui/react';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { useTranslation } from 'next-i18next';
import React from 'react';

/**
 * 渲染只读的 `paymentPause` 历史回执（待继续操作统一由底部/侧栏 `PendingInterruptDock` 承接）。
 */
const RenderPaymentPauseInteractive = React.memo(function RenderPaymentPauseInteractive({
  interactive
}: {
  interactive: Extract<ClientInteractiveCard, { type: 'paymentPause' }>;
}) {
  const { t } = useTranslation();

  if (interactive.status === 'submitted') {
    return <Box>{t('chat:task_has_continued')}</Box>;
  }

  return <Box color={'myGray.500'}>{t(interactive.params.description)}</Box>;
});

export default RenderPaymentPauseInteractive;
