import React, { useCallback, useMemo } from 'react';
import { Box, Button, Flex, useColorMode } from '@chakra-ui/react';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { parseAgentAskArguments } from '@fastgpt/global/core/ai/agent/utils';
import type { AgentAskQuestion } from '@fastgpt/global/core/ai/agent/type';
import type { WorkflowInterruptAnswerItem } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import {
  canCollapseInterruptDock,
  getInteractiveFallbackLabelKey,
  type DockInteractiveCard
} from '../../utils/interactiveCard';
import {
  FormInputComponent,
  SelectOptionsComponent
} from '../../../../components/Interactive/InteractiveComponents';
import { buildUserInputFormDefaultValues } from '../../../../components/FormInputResult';
import { WorkflowBuilderPreviewComposer } from '../../../../components/AIResponseBox/WorkflowBuilder/WorkflowBuilderPreviewComposer';
import AgentAskComposer from '../AgentAskComposer';

type PendingInterruptDockProps = {
  cards: readonly DockInteractiveCard[];
  activeInterruptId: string;
  onSelectInterruptId: (interruptId: string) => void;
  onCollapse: () => void;
  submittingIds: ReadonlySet<string>;
  isCancelling: boolean;
  /** 被高优先级欠费暂停（priority=0）接管时置为 true：保持挂载保活草稿，但禁止提交或取消操作。 */
  isSuspended?: boolean;
  hideAgentAskOptionDescription?: boolean;
  onSubmitCard: (answer: WorkflowInterruptAnswerItem) => Promise<void> | void;
  onSubmitAgentAsk: (
    card: Extract<ClientInteractiveCard, { type: 'agentAsk' }>,
    questions: AgentAskQuestion[],
    answers: string[]
  ) => void;
  onCancelAll?: () => Promise<void> | void;
};

const DockIconButton = ({
  label,
  iconName,
  color,
  isDisabled = false,
  onClick
}: {
  label: string;
  iconName: 'core/chat/chevronDown' | 'common/closeLight';
  color?: string;
  isDisabled?: boolean;
  onClick: () => void;
}) => (
  <MyTooltip label={label}>
    <Button
      type={'button'}
      variant={'unstyled'}
      display={'flex'}
      alignItems={'center'}
      justifyContent={'center'}
      w={6}
      h={6}
      minW={6}
      maxW={6}
      minH={6}
      maxH={6}
      p={0}
      borderRadius={'full'}
      color={color}
      isDisabled={isDisabled}
      _hover={isDisabled ? undefined : { bg: 'myGray.50' }}
      _focusVisible={{ bg: 'myGray.50', boxShadow: 'none', outline: 'none' }}
      _active={{ transform: 'none' }}
      aria-label={label}
      onClick={onClick}
    >
      <MyIcon name={iconName} w={'14px'} h={'14px'} />
    </Button>
  </MyTooltip>
);

const DockFormCard = React.memo(function DockFormCard({
  card,
  isActive,
  isSubmitting,
  isCancelling,
  isSuspended,
  onSubmitSingle
}: {
  card: Extract<DockInteractiveCard, { type: 'userInput' }>;
  isActive: boolean;
  isSubmitting: boolean;
  isCancelling: boolean;
  isSuspended: boolean;
  onSubmitSingle: (interruptId: string, payload: Record<string, unknown>) => void;
}) {
  const { t } = useSafeTranslation();

  const defaultValues = useMemo(
    () => buildUserInputFormDefaultValues({ inputForm: card.params.inputForm }),
    [card.params.inputForm]
  );

  return (
    <Box display={isActive ? 'block' : 'none'}>
      <FormInputComponent
        interactiveParams={card.params}
        defaultValues={defaultValues}
        isDisabled={isSubmitting || isCancelling || isSuspended}
        SubmitButton={({ onSubmit, isFileUploading, hasFileError }) => (
          <Button
            type={'button'}
            size={'sm'}
            isLoading={isSubmitting}
            isDisabled={
              isSubmitting || isCancelling || isSuspended || isFileUploading || hasFileError
            }
            onClick={onSubmit((data) => {
              if (isSuspended) return;
              onSubmitSingle(card.interruptId, data);
            })}
          >
            {t('common:Submit')}
          </Button>
        )}
      />
    </Box>
  );
});

/**
 * 底部待处理交互区（PendingInterruptDock）：
 * - 对齐 AgentAskComposer 极简视觉语言，承接 `userInput` / `userSelect` 等需逐卡响应的待办；
 * - 单张 `agentAsk` / `workflowBuilderPreview` 保持其原生独立外观，零额外包裹；
 * - 多卡并行时提供轻量 `< 1 / N >` 翻页与一键收起（由父级隐藏显隐以保活未提交草稿）。
 */
const PendingInterruptDock = React.memo(function PendingInterruptDock({
  cards,
  activeInterruptId,
  onSelectInterruptId,
  onCollapse,
  submittingIds,
  isCancelling,
  isSuspended = false,
  hideAgentAskOptionDescription = false,
  onSubmitCard,
  onSubmitAgentAsk,
  onCancelAll
}: PendingInterruptDockProps) {
  const { t } = useSafeTranslation();
  const darkMode = useColorMode().colorMode === 'dark';
  const { openConfirm: openCancelConfirm, ConfirmModal: CancelConfirmModal } = useConfirm({
    type: 'delete',
    title: t('chat:interactive.dock.cancel_confirm_title'),
    content: t('chat:interactive.dock.cancel_confirm_content')
  });

  const handleRequestCancelAll = useCallback(() => {
    if (!onCancelAll || isCancelling || isSuspended) return;
    openCancelConfirm({ onConfirm: () => onCancelAll() })();
  }, [isCancelling, isSuspended, onCancelAll, openCancelConfirm]);

  const handleSubmitSingleForm = useCallback(
    (interruptId: string, payload: Record<string, unknown>) => {
      if (isSuspended) return;
      void onSubmitCard({ interruptId, payload });
    },
    [isSuspended, onSubmitCard]
  );

  const activeIndex = useMemo(() => {
    const idx = cards.findIndex((card) => card.interruptId === activeInterruptId);
    return idx >= 0 ? idx : 0;
  }, [activeInterruptId, cards]);

  const activeCard = cards[activeIndex];

  const formCards = useMemo(
    () =>
      cards.filter(
        (card): card is Extract<DockInteractiveCard, { type: 'userInput' }> =>
          card.type === 'userInput'
      ),
    [cards]
  );

  if (!activeCard) return null;

  // 单张 query 模式交互卡直接还原原生独立外观，不套 Dock 外框也不额外增加外部取消按钮。
  if (cards.length === 1 && activeCard.type === 'agentAsk') {
    const parsedAsk = parseAgentAskArguments(activeCard.params.arguments);
    if (!parsedAsk) return null;
    return (
      <AgentAskComposer
        key={activeCard.interruptId}
        questions={parsedAsk.questions}
        showOptionValue={!hideAgentAskOptionDescription}
        onSubmit={(answers) => {
          if (isSuspended) return;
          onSubmitAgentAsk(activeCard, parsedAsk.questions, answers);
        }}
      />
    );
  }

  if (cards.length === 1 && activeCard.type === 'workflowBuilderPreview') {
    return <WorkflowBuilderPreviewComposer key={activeCard.interruptId} interactive={activeCard} />;
  }

  const activeCardLabel =
    activeCard.nodeName?.trim() || t(getInteractiveFallbackLabelKey(activeCard.type));
  const isActiveSubmitting = submittingIds.has(activeCard.interruptId);
  const hasMultipleCards = cards.length > 1;
  const canCollapse = canCollapseInterruptDock(cards);

  return (
    <>
      <Flex
        w={'100%'}
        border={'1px solid'}
        borderColor={'myGray.250'}
        borderRadius={'20px'}
        bg={'white'}
        boxShadow={'0px 5px 10px rgba(19, 51, 107, 0.13)'}
        direction={'column'}
        minH={0}
        overflow={'hidden'}
      >
        <Flex
          alignItems={'center'}
          justifyContent={'space-between'}
          gap={3}
          px={4}
          pt={4}
          pb={2.5}
          flexShrink={0}
        >
          <MyTooltip label={activeCardLabel} showOnlyWhenOverflow>
            <Box
              minW={0}
              flex={1}
              color={'myGray.900'}
              fontSize={'md'}
              fontWeight={500}
              lineHeight={6}
              noOfLines={1}
            >
              {activeCardLabel}
            </Box>
          </MyTooltip>

          <Flex alignItems={'center'} gap={2} flexShrink={0}>
            {hasMultipleCards && (
              <Flex alignItems={'center'} gap={2} mr={1}>
                <Button
                  type={'button'}
                  variant={'pagination'}
                  style={{ minWidth: '24px' }}
                  w={6}
                  h={6}
                  minW={6}
                  maxW={6}
                  minH={6}
                  maxH={6}
                  borderRadius={'full'}
                  p={0}
                  bg={'myGray.150'}
                  _hover={{ bg: 'myGray.150' }}
                  _disabled={{ opacity: 0.5, bg: 'myGray.150' }}
                  isDisabled={activeIndex <= 0}
                  onClick={() => {
                    const prevCard = cards[activeIndex - 1];
                    if (prevCard) onSelectInterruptId(prevCard.interruptId);
                  }}
                  aria-label={t('chat:Previous')}
                >
                  <MyIcon
                    name={'common/leftArrowLight'}
                    w={'6px'}
                    color={darkMode ? undefined : '#262A32'}
                  />
                </Button>
                <Box color={'myGray.500'} fontSize={'sm'} fontWeight={500} whiteSpace={'nowrap'}>
                  {activeIndex + 1}
                  <Box as={'span'} mx={1}>
                    /
                  </Box>
                  <Box as={'span'} color={'myGray.900'}>
                    {cards.length}
                  </Box>
                </Box>
                <Button
                  type={'button'}
                  variant={'pagination'}
                  style={{ minWidth: '24px' }}
                  w={6}
                  h={6}
                  minW={6}
                  maxW={6}
                  minH={6}
                  maxH={6}
                  borderRadius={'full'}
                  p={0}
                  bg={'myGray.150'}
                  _hover={{ bg: 'myGray.150' }}
                  _disabled={{ opacity: 0.5, bg: 'myGray.150' }}
                  isDisabled={activeIndex >= cards.length - 1}
                  onClick={() => {
                    const nextCard = cards[activeIndex + 1];
                    if (nextCard) onSelectInterruptId(nextCard.interruptId);
                  }}
                  aria-label={t('chat:Next')}
                >
                  <MyIcon
                    name={'common/rightArrow'}
                    w={'6px'}
                    color={darkMode ? undefined : '#262A32'}
                  />
                </Button>
              </Flex>
            )}

            {canCollapse && (
              <DockIconButton
                label={t('chat:interactive.dock.collapse')}
                iconName={'core/chat/chevronDown'}
                color={'myGray.600'}
                onClick={onCollapse}
              />
            )}
            {onCancelAll && (
              <DockIconButton
                label={t('chat:interactive.dock.cancel')}
                iconName={'common/closeLight'}
                isDisabled={isCancelling || isSuspended}
                onClick={handleRequestCancelAll}
              />
            )}
          </Flex>
        </Flex>

        <Box px={4} pt={1.5} pb={4} minH={0} maxH={'45vh'} overflowY={'auto'} overflowX={'hidden'}>
          {formCards.map((card) => (
            <DockFormCard
              key={card.interruptId}
              card={card}
              isActive={activeCard.interruptId === card.interruptId}
              isSubmitting={submittingIds.has(card.interruptId)}
              isCancelling={isCancelling}
              isSuspended={isSuspended}
              onSubmitSingle={handleSubmitSingleForm}
            />
          ))}

          {activeCard.type === 'userSelect' && (
            <SelectOptionsComponent
              key={activeCard.interruptId}
              interactiveParams={activeCard.params}
              isDisabled={isActiveSubmitting || isCancelling || isSuspended}
              onSelect={(value) => {
                if (isSuspended) return;
                void onSubmitCard({ interruptId: activeCard.interruptId, payload: value });
              }}
            />
          )}

          {activeCard.type === 'agentAsk' &&
            (() => {
              const parsedAsk = parseAgentAskArguments(activeCard.params.arguments);
              if (!parsedAsk) return null;
              return (
                <AgentAskComposer
                  key={activeCard.interruptId}
                  questions={parsedAsk.questions}
                  showOptionValue={!hideAgentAskOptionDescription}
                  onSubmit={(answers) => {
                    if (isSuspended) return;
                    onSubmitAgentAsk(activeCard, parsedAsk.questions, answers);
                  }}
                />
              );
            })()}

          {activeCard.type === 'workflowBuilderPreview' && (
            <WorkflowBuilderPreviewComposer key={activeCard.interruptId} interactive={activeCard} />
          )}
        </Box>
      </Flex>
      <CancelConfirmModal />
    </>
  );
});

export default PendingInterruptDock;
