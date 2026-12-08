import { Box } from '@chakra-ui/react';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import React from 'react';
import { SelectOptionsComponent } from '../Interactive/InteractiveComponents';
import {
  ChoiceCollapseToggleButton,
  SelectedAnswerText,
  useInteractiveChoiceCollapse
} from '../Interactive/InteractiveChoiceCollapse';
import InteractiveCard from './InteractiveCard';
import { useChatInstanceActions } from '../../ChatContainer/context/chatInstanceActionsContext';

const RenderUserSelectInteractive = React.memo(function RenderUserSelectInteractive({
  interactive
}: {
  interactive: Extract<ClientInteractiveCard, { type: 'userSelect' }>;
}) {
  const { continueInteractive } = useChatInstanceActions();
  const [submittedAnswer, setSubmittedAnswer] = React.useState('');
  const effectiveAnswer = interactive.params.userSelectedVal || submittedAnswer;
  const isReadOnly = interactive.status !== 'pending' || !!effectiveAnswer;
  const {
    isOptionsExpanded,
    selectedAnswerPlacement,
    shouldShowOptions,
    collapseOptions,
    toggleOptionsExpanded
  } = useInteractiveChoiceCollapse(effectiveAnswer);

  return (
    <InteractiveCard>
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
          isDisabled={isReadOnly}
          onSelect={(value) => {
            if (isReadOnly) return;
            setSubmittedAnswer(value);
            collapseOptions();
            continueInteractive({ text: value, interruptId: interactive.interruptId });
          }}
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
