import { Box, Flex } from '@chakra-ui/react';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';
import React from 'react';
import { SelectOptionsComponent } from '../Interactive/InteractiveComponents';
import {
  ChoiceCollapseToggleButton,
  SelectedAnswerText,
  useInteractiveChoiceCollapse
} from '../Interactive/InteractiveChoiceCollapse';
import InteractiveCard from './InteractiveCard';

const NOOP = () => {};

/**
 * 渲染只读的 `userSelect` 历史选择回执（动静分离后待选项统一收敛至底部/侧栏 `PendingInterruptDock`）。
 */
const RenderUserSelectInteractive = React.memo(function RenderUserSelectInteractive({
  interactive
}: {
  interactive: Extract<ClientInteractiveCard, { type: 'userSelect' }>;
}) {
  const { t } = useTranslation();
  const effectiveAnswer = interactive.params.userSelectedVal || '';
  const { isOptionsExpanded, selectedAnswerPlacement, shouldShowOptions, toggleOptionsExpanded } =
    useInteractiveChoiceCollapse(effectiveAnswer);

  return (
    <InteractiveCard>
      {(interactive.nodeName || interactive.status === 'expired') && (
        <Flex alignItems={'center'} justifyContent={'space-between'} gap={2} mb={2}>
          {interactive.nodeName && (
            <MyTooltip label={interactive.nodeName} showOnlyWhenOverflow>
              <Box fontSize={'xs'} fontWeight={'medium'} color={'myGray.600'} noOfLines={1}>
                {interactive.nodeName}
              </Box>
            </MyTooltip>
          )}
          {interactive.status === 'expired' && (
            <Box fontSize={'xs'} color={'myGray.500'} flexShrink={0}>
              {t('chat:interactive.pill.expired')}
            </Box>
          )}
        </Flex>
      )}
      {selectedAnswerPlacement === 'above' && (
        <Box mb={3}>
          <SelectedAnswerText answer={effectiveAnswer} />
        </Box>
      )}
      {shouldShowOptions && (
        <SelectOptionsComponent
          interactiveParams={{
            ...interactive.params,
            userSelectedVal: effectiveAnswer
          }}
          isDisabled
          onSelect={NOOP}
        />
      )}
      {selectedAnswerPlacement === 'below' && (
        <Box mt={3}>
          <SelectedAnswerText answer={effectiveAnswer} />
        </Box>
      )}
      <ChoiceCollapseToggleButton
        answer={effectiveAnswer}
        isOptionsExpanded={isOptionsExpanded}
        onToggle={toggleOptionsExpanded}
        mt={selectedAnswerPlacement === 'above' && !shouldShowOptions ? 0 : 3}
      />
    </InteractiveCard>
  );
});

export default RenderUserSelectInteractive;
