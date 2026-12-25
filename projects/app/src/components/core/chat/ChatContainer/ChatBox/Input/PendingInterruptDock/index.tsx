import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Box, Button, Flex, useColorMode } from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { parseAgentAskArguments } from '@fastgpt/global/core/ai/agent/utils';
import type { AgentAskQuestion } from '@fastgpt/global/core/ai/agent/type';
import type { WorkflowInterruptAnswerItem } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import Markdown from '@/components/Markdown';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import {
  getInteractiveFallbackLabelKey,
  isWorkflowInteractiveCard,
  type DockInteractiveCard,
  type WorkflowInteractiveCard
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
  submittingIds: ReadonlySet<string>;
  isCancelling: boolean;
  /** 被高优先级欠费暂停（priority=0）接管时置为 true：保持挂载保活草稿，但禁止提交或终止操作。 */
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

type FormFileState = { isFileUploading: boolean; hasFileError: boolean };
const DEFAULT_FORM_FILE_STATE: FormFileState = { isFileUploading: false, hasFileError: false };

const PagerNavButton = ({
  iconName,
  label,
  isDisabled,
  darkMode,
  onClick
}: {
  iconName: 'common/leftArrowLight' | 'common/rightArrow';
  label: string;
  isDisabled: boolean;
  darkMode: boolean;
  onClick: () => void;
}) => (
  <Button
    type={'button'}
    variant={'unstyled'}
    display={'inline-flex'}
    alignItems={'center'}
    justifyContent={'center'}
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
    isDisabled={isDisabled}
    onClick={onClick}
    aria-label={label}
  >
    <MyIcon name={iconName} w={'6px'} color={darkMode ? undefined : 'myGray.800'} />
  </Button>
);

const DockFormCard = React.memo(function DockFormCard({
  card,
  formId,
  isActive,
  isDisabled,
  onSubmitSingle,
  onFileStateChange
}: {
  card: Extract<WorkflowInteractiveCard, { type: 'userInput' }>;
  formId: string;
  isActive: boolean;
  isDisabled: boolean;
  onSubmitSingle: (interruptId: string, payload: Record<string, unknown>) => void;
  onFileStateChange: (interruptId: string, state: FormFileState) => void;
}) {
  const defaultValues = useMemo(
    () => buildUserInputFormDefaultValues({ inputForm: card.params.inputForm }),
    [card.params.inputForm]
  );
  const handleSubmitForm = useCallback(
    (data: Record<string, unknown>) => onSubmitSingle(card.interruptId, data),
    [card.interruptId, onSubmitSingle]
  );
  const handleFileStateChange = useCallback(
    (state: FormFileState) => onFileStateChange(card.interruptId, state),
    [card.interruptId, onFileStateChange]
  );

  return (
    <Box display={isActive ? 'block' : 'none'}>
      <FormInputComponent
        interactiveParams={card.params}
        defaultValues={defaultValues}
        isDisabled={isDisabled}
        hideDescription
        formId={formId}
        onSubmitForm={handleSubmitForm}
        onFileStateChange={handleFileStateChange}
      />
    </Box>
  );
});

/**
 * 底部待处理交互区（PendingInterruptDock）：
 * - Priority 2（`agentAsk` / `workflowBuilderPreview`）直接独立透传原生 Composer，零外层包裹、绝不嵌套分页器；
 * - Priority 1（`userInput` / `userSelect`）采用固定 Header（标题 + 说明 + 分页器 + 终止对话）、可滚 Body 与吸底提交 Footer 三段式布局。
 */
const PendingInterruptDock = React.memo(function PendingInterruptDock({
  cards,
  activeInterruptId,
  onSelectInterruptId,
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
  const formIdPrefix = useId();
  const [formFileStates, setFormFileStates] = useState<Record<string, FormFileState>>({});
  const scrollBodyRef = useRef<HTMLDivElement>(null);
  const submittingSelectIdsRef = useRef<Set<string>>(new Set());

  const handleRequestCancelAll = useCallback(() => {
    if (!onCancelAll || isCancelling || isSuspended) return;
    void onCancelAll();
  }, [isCancelling, isSuspended, onCancelAll]);

  const handleSubmitSingleForm = useCallback(
    (interruptId: string, payload: Record<string, unknown>) => {
      if (!isSuspended) void onSubmitCard({ interruptId, payload });
    },
    [isSuspended, onSubmitCard]
  );

  const handleFormFileStateChange = useCallback((interruptId: string, state: FormFileState) => {
    setFormFileStates((prev) => {
      const current = prev[interruptId];
      if (
        current?.isFileUploading === state.isFileUploading &&
        current?.hasFileError === state.hasFileError
      ) {
        return prev;
      }
      return { ...prev, [interruptId]: state };
    });
  }, []);

  const workflowCards = useMemo(() => cards.filter(isWorkflowInteractiveCard), [cards]);
  const activeIndex = useMemo(() => {
    const idx = workflowCards.findIndex((card) => card.interruptId === activeInterruptId);
    return idx >= 0 ? idx : 0;
  }, [activeInterruptId, workflowCards]);
  const activeWorkflowCard = workflowCards[activeIndex];
  const activeWorkflowInterruptId = activeWorkflowCard?.interruptId ?? '';

  // 切卡时将唯一内容滚动容器归零，避免上一张长表单的 scrollTop 残留在下一张卡片底部。
  useEffect(() => {
    if (scrollBodyRef.current) {
      scrollBodyRef.current.scrollTop = 0;
    }
  }, [activeWorkflowInterruptId]);

  useEffect(() => {
    for (const id of submittingSelectIdsRef.current) {
      if (!submittingIds.has(id)) {
        submittingSelectIdsRef.current.delete(id);
      }
    }
  }, [submittingIds]);

  const formCards = useMemo(
    () =>
      workflowCards.filter(
        (card): card is Extract<WorkflowInteractiveCard, { type: 'userInput' }> =>
          card.type === 'userInput'
      ),
    [workflowCards]
  );

  const firstCard = cards[0];
  if (!firstCard) return null;

  // Priority 2（query 模式）直接还原原生独立外观，零 Dock 外框且绝不出现分页器嵌套。
  if (workflowCards.length === 0) {
    if (firstCard.type === 'agentAsk') {
      const parsedAsk = parseAgentAskArguments(firstCard.params.arguments);
      if (!parsedAsk) return null;
      return (
        <AgentAskComposer
          key={firstCard.interruptId}
          questions={parsedAsk.questions}
          showOptionValue={!hideAgentAskOptionDescription}
          onSubmit={(answers) => {
            if (!isSuspended) onSubmitAgentAsk(firstCard, parsedAsk.questions, answers);
          }}
        />
      );
    }
    if (firstCard.type === 'workflowBuilderPreview') {
      return <WorkflowBuilderPreviewComposer key={firstCard.interruptId} interactive={firstCard} />;
    }
    return null;
  }

  const activeCard = workflowCards[activeIndex];
  if (!activeCard) return null;

  const activeCardLabel =
    activeCard.nodeName?.trim() || t(getInteractiveFallbackLabelKey(activeCard.type));
  const activeDescription = activeCard.params.description?.trim() || '';
  const isActiveSubmitting = submittingIds.has(activeCard.interruptId);
  const activeFormFileState = formFileStates[activeCard.interruptId] ?? DEFAULT_FORM_FILE_STATE;

  return (
    <Flex
      w={'100%'}
      maxH={'min(420px, 45vh)'}
      border={'1px solid'}
      borderColor={'myGray.250'}
      borderRadius={'20px'}
      bg={'white'}
      boxShadow={'0px 5px 10px rgba(19, 51, 107, 0.13)'}
      direction={'column'}
      minH={0}
      p={4}
      overflow={'hidden'}
    >
      <Flex
        alignItems={'center'}
        justifyContent={'space-between'}
        flexWrap={'wrap'}
        columnGap={3}
        rowGap={2}
        px={1}
        flexShrink={0}
      >
        <MyTooltip label={activeCardLabel} showOnlyWhenOverflow>
          <Box
            flex={'1 1 160px'}
            minW={0}
            color={'myGray.900'}
            fontSize={'md'}
            fontWeight={500}
            lineHeight={'24px'}
            overflow={'hidden'}
            textOverflow={'ellipsis'}
            whiteSpace={'nowrap'}
          >
            {activeCardLabel}
          </Box>
        </MyTooltip>

        <Flex alignItems={'center'} gap={2} flexShrink={0} ml={'auto'} minH={'24px'}>
          {workflowCards.length > 1 && (
            <Flex alignItems={'center'} gap={2}>
              <PagerNavButton
                iconName={'common/leftArrowLight'}
                label={t('chat:Previous')}
                isDisabled={activeIndex <= 0}
                darkMode={darkMode}
                onClick={() => {
                  const prevCard = workflowCards[activeIndex - 1];
                  if (prevCard) onSelectInterruptId(prevCard.interruptId);
                }}
              />
              <Box color={'myGray.500'} fontSize={'sm'} fontWeight={500} whiteSpace={'nowrap'}>
                {activeIndex + 1}
                <Box as={'span'} mx={1}>
                  /
                </Box>
                <Box as={'span'} color={'myGray.900'}>
                  {workflowCards.length}
                </Box>
              </Box>
              <PagerNavButton
                iconName={'common/rightArrow'}
                label={t('chat:Next')}
                isDisabled={activeIndex >= workflowCards.length - 1}
                darkMode={darkMode}
                onClick={() => {
                  const nextCard = workflowCards[activeIndex + 1];
                  if (nextCard) onSelectInterruptId(nextCard.interruptId);
                }}
              />
            </Flex>
          )}

          {onCancelAll && (
            <Button
              type={'button'}
              variant={'unstyled'}
              display={'inline-flex'}
              alignItems={'center'}
              justifyContent={'center'}
              gap={1.5}
              h={'32px'}
              minH={'32px'}
              minW={'auto'}
              p={2}
              borderRadius={'full'}
              bg={'transparent'}
              color={'myGray.600'}
              fontSize={'xs'}
              fontWeight={500}
              lineHeight={'16px'}
              letterSpacing={'0.5px'}
              whiteSpace={'nowrap'}
              isLoading={isCancelling}
              isDisabled={isCancelling || isSuspended}
              _hover={
                isCancelling || isSuspended ? undefined : { bg: 'myGray.05', color: 'red.500' }
              }
              _focusVisible={{
                bg: 'myGray.05',
                color: 'red.500',
                boxShadow: 'none',
                outline: 'none'
              }}
              _active={{ transform: 'none' }}
              onClick={handleRequestCancelAll}
            >
              <MyIcon name={'core/chat/sidebar/logout'} w={'16px'} h={'16px'} flexShrink={0} />
              <Box as={'span'}>{t('chat:interactive.dock.terminate')}</Box>
            </Button>
          )}
        </Flex>
      </Flex>

      <Box
        ref={scrollBodyRef}
        flex={1}
        minH={0}
        px={1}
        pt={activeDescription ? 2 : 4}
        overflowY={'auto'}
        overflowX={'hidden'}
      >
        {activeDescription && (
          <Box mb={3} fontSize={'sm'} lineHeight={'20px'} color={'myGray.500'}>
            <Markdown source={activeDescription} />
          </Box>
        )}

        {formCards.map((card) => (
          <DockFormCard
            key={card.interruptId}
            card={card}
            formId={`${formIdPrefix}-${card.interruptId}`}
            isActive={activeCard.interruptId === card.interruptId}
            isDisabled={submittingIds.has(card.interruptId) || isCancelling || isSuspended}
            onSubmitSingle={handleSubmitSingleForm}
            onFileStateChange={handleFormFileStateChange}
          />
        ))}

        {activeCard.type === 'userSelect' && (
          <SelectOptionsComponent
            key={activeCard.interruptId}
            interactiveParams={activeCard.params}
            hideDescription
            isDisabled={isActiveSubmitting || isCancelling || isSuspended}
            onSelect={(value) => {
              if (
                isSuspended ||
                isCancelling ||
                isActiveSubmitting ||
                submittingSelectIdsRef.current.has(activeCard.interruptId)
              ) {
                return;
              }
              submittingSelectIdsRef.current.add(activeCard.interruptId);
              const pendingSubmit = onSubmitCard({
                interruptId: activeCard.interruptId,
                payload: value
              });
              void Promise.resolve(pendingSubmit)
                .catch(() => undefined)
                .finally(() => {
                  if (!submittingIds.has(activeCard.interruptId)) {
                    submittingSelectIdsRef.current.delete(activeCard.interruptId);
                  }
                });
            }}
          />
        )}
      </Box>

      {activeCard.type === 'userInput' && !isSuspended && (
        <Flex justifyContent={'flex-end'} pt={4} px={1} flexShrink={0}>
          <Button
            type={'submit'}
            form={`${formIdPrefix}-${activeCard.interruptId}`}
            size={'md'}
            px={5}
            isLoading={isActiveSubmitting}
            isDisabled={
              isActiveSubmitting ||
              isCancelling ||
              activeFormFileState.isFileUploading ||
              activeFormFileState.hasFileError
            }
          >
            {t('common:Submit')}
          </Button>
        </Flex>
      )}
    </Flex>
  );
});

export default PendingInterruptDock;
