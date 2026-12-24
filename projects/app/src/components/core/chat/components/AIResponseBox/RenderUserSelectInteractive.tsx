import { Box } from '@chakra-ui/react';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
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
 * 渲染只读的 `userSelect` 历史选择回执（待选项统一由底部 `PendingInterruptDock` 承接）。
 */
const RenderUserSelectInteractive = React.memo(function RenderUserSelectInteractive({
  interactive
}: {
  interactive: Extract<ClientInteractiveCard, { type: 'userSelect' }>;
}) {
  const effectiveAnswer = interactive.params.userSelectedVal || '';
  const { isOptionsExpanded, selectedAnswerPlacement, shouldShowOptions, toggleOptionsExpanded } =
    useInteractiveChoiceCollapse(effectiveAnswer);

  return (
    <InteractiveCard>
      {interactive.nodeName && (
        <Box mb={2}>
          <MyTooltip label={interactive.nodeName} showOnlyWhenOverflow>
            <Box
              fontSize={'md'}
              fontWeight={500}
              lineHeight={'24px'}
              color={'myGray.600'}
              minW={0}
              overflow={'hidden'}
              textOverflow={'ellipsis'}
              whiteSpace={'nowrap'}
            >
              {interactive.nodeName}
            </Box>
          </MyTooltip>
        </Box>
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
