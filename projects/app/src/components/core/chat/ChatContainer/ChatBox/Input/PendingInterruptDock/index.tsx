import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Box, Button, Flex, IconButton } from '@chakra-ui/react';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { parseAgentAskArguments } from '@fastgpt/global/core/ai/agent/utils';
import type { AgentAskQuestion } from '@fastgpt/global/core/ai/agent/type';
import type { WorkflowInterruptAnswerItem } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { getInteractiveFallbackLabelKey } from '../../utils/interactiveCard';
import {
  FormInputComponent,
  SelectOptionsComponent
} from '../../../../components/Interactive/InteractiveComponents';
import { WorkflowBuilderPreviewComposer } from '../../../../components/AIResponseBox/WorkflowBuilder/WorkflowBuilderPreviewComposer';
import AgentAskComposer from '../AgentAskComposer';

export type PendingInterruptDockMode = 'bottom' | 'side';

type FormValidator = () => Promise<Record<string, unknown> | null>;

type PendingInterruptDockProps = {
  cards: readonly ClientInteractiveCard[];
  activeInterruptId: string;
  onSelectInterruptId: (interruptId: string) => void;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  dockMode: PendingInterruptDockMode;
  onToggleDockMode?: () => void;
  showDockModeToggle?: boolean;
  submittingIds: ReadonlySet<string>;
  isCancelling: boolean;
  allowBatchSubmit?: boolean;
  hideAgentAskOptionDescription?: boolean;
  onSubmitCards: (answers: WorkflowInterruptAnswerItem[]) => Promise<void> | void;
  onSubmitAgentAsk: (
    card: Extract<ClientInteractiveCard, { type: 'agentAsk' }>,
    questions: AgentAskQuestion[],
    answers: string[]
  ) => void;
  onCancelAll?: () => Promise<void> | void;
};

const DockFormCard = React.memo(function DockFormCard({
  card,
  isActive,
  isSubmitting,
  isCancelling,
  onRegisterValidator,
  onSubmitSingle
}: {
  card: Extract<ClientInteractiveCard, { type: 'userInput' }>;
  isActive: boolean;
  isSubmitting: boolean;
  isCancelling: boolean;
  onRegisterValidator: (interruptId: string, validator: FormValidator | null) => void;
  onSubmitSingle: (interruptId: string, payload: Record<string, unknown>) => void;
}) {
  const { t } = useSafeTranslation();

  const defaultValues = useMemo(
    () =>
      card.params.inputForm.reduce<Record<string, unknown>>((acc, item) => {
        if (item.value !== undefined) {
          acc[item.key] = item.value;
        } else if (item.defaultValue !== undefined) {
          acc[item.key] = item.defaultValue;
        }
        return acc;
      }, {}),
    [card.params.inputForm]
  );

  const handleRegisterValidator = useCallback(
    (validator: FormValidator | null) => {
      onRegisterValidator(card.interruptId, validator);
    },
    [card.interruptId, onRegisterValidator]
  );

  return (
    <Box display={isActive ? 'block' : 'none'}>
      <FormInputComponent
        interactiveParams={card.params}
        defaultValues={defaultValues}
        isDisabled={isSubmitting || isCancelling}
        onRegisterValidateSubmit={handleRegisterValidator}
        SubmitButton={({ onSubmit, isFileUploading, hasFileError }) => (
          <Flex justifyContent="flex-end" mt={3}>
            <Button
              type="button"
              size="sm"
              isLoading={isSubmitting}
              isDisabled={isSubmitting || isCancelling || isFileUploading || hasFileError}
              onClick={onSubmit((data) => {
                onSubmitSingle(card.interruptId, data);
              })}
            >
              {t('common:Submit')}
            </Button>
          </Flex>
        )}
      />
    </Box>
  );
});

/**
 * 统一待处理交互面板（PendingInterruptDock）：
 * - 承接全部活跃 `pending` 交互卡（`userInput` / `userSelect` / `paymentPause` / `agentAsk` / `workflowBuilderPreview`），
 *   与流式气泡解耦，并支持并行多卡 Tab 切换、表单草稿保活、单卡热/冷独立提交与多表单批量提交；
 * - 桌面端支持在底部停靠与右侧分栏间一键切换，窄屏/收起态自动折叠为单行摘要栏。
 */
const PendingInterruptDock = React.memo(function PendingInterruptDock({
  cards,
  activeInterruptId,
  onSelectInterruptId,
  isCollapsed,
  onToggleCollapse,
  dockMode,
  onToggleDockMode,
  showDockModeToggle = false,
  submittingIds,
  isCancelling,
  allowBatchSubmit = true,
  hideAgentAskOptionDescription = false,
  onSubmitCards,
  onSubmitAgentAsk,
  onCancelAll
}: PendingInterruptDockProps) {
  const { t } = useSafeTranslation();
  const formValidatorsRef = useRef<Map<string, FormValidator>>(new Map());
  const [isBatchValidating, setIsBatchValidating] = useState(false);
  const { openConfirm: openCancelConfirm, ConfirmModal: CancelConfirmModal } = useConfirm({
    type: 'delete',
    title: t('chat:interactive.dock.cancel_confirm_title'),
    content: t('chat:interactive.dock.cancel_confirm_content')
  });

  const handleRequestCancelAll = useCallback(() => {
    if (!onCancelAll || isCancelling) return;
    openCancelConfirm({ onConfirm: () => onCancelAll() })();
  }, [isCancelling, onCancelAll, openCancelConfirm]);

  const registerFormValidator = useCallback(
    (interruptId: string, validator: FormValidator | null) => {
      if (validator) {
        formValidatorsRef.current.set(interruptId, validator);
      } else {
        formValidatorsRef.current.delete(interruptId);
      }
    },
    []
  );

  const handleSubmitSingleForm = useCallback(
    (interruptId: string, payload: Record<string, unknown>) => {
      void onSubmitCards([{ interruptId, payload }]);
    },
    [onSubmitCards]
  );

  const activeCard = useMemo(
    () => cards.find((card) => card.interruptId === activeInterruptId) ?? cards[0],
    [activeInterruptId, cards]
  );

  const formCards = useMemo(
    () =>
      cards.filter(
        (card): card is Extract<ClientInteractiveCard, { type: 'userInput' }> =>
          card.type === 'userInput'
      ),
    [cards]
  );

  const anyFormSubmitting = useMemo(
    () => formCards.some((card) => submittingIds.has(card.interruptId)),
    [formCards, submittingIds]
  );

  const handleBatchSubmit = useCallback(async () => {
    if (isBatchValidating || isCancelling || anyFormSubmitting) return;
    setIsBatchValidating(true);
    try {
      const answers: WorkflowInterruptAnswerItem[] = [];
      for (const card of formCards) {
        if (submittingIds.has(card.interruptId)) continue;
        const validator = formValidatorsRef.current.get(card.interruptId);
        if (!validator) {
          onSelectInterruptId(card.interruptId);
          return;
        }
        const payload = await validator();
        if (!payload) {
          // 自动聚焦到首个未通过校验或文件仍在上传的表单 Tab，方便用户直接修正。
          onSelectInterruptId(card.interruptId);
          return;
        }
        answers.push({
          interruptId: card.interruptId,
          payload
        });
      }
      if (answers.length > 0) {
        await onSubmitCards(answers);
      }
    } finally {
      setIsBatchValidating(false);
    }
  }, [
    anyFormSubmitting,
    formCards,
    isBatchValidating,
    isCancelling,
    onSelectInterruptId,
    onSubmitCards,
    submittingIds
  ]);

  if (!activeCard) return null;

  const getCardLabel = (card: ClientInteractiveCard) =>
    card.nodeName?.trim() || t(getInteractiveFallbackLabelKey(card.type));

  // 单张 query 模式交互卡在底部展开态保留原有紧凑外观，避免叠套重复外框。
  const isStandaloneQueryComposer =
    cards.length === 1 &&
    dockMode === 'bottom' &&
    !isCollapsed &&
    (activeCard.type === 'agentAsk' || activeCard.type === 'workflowBuilderPreview');

  if (isStandaloneQueryComposer) {
    if (activeCard.type === 'agentAsk') {
      const parsedAsk = parseAgentAskArguments(activeCard.params.arguments);
      if (!parsedAsk) return null;
      return (
        <Box w="100%">
          {onCancelAll && (
            <Flex justifyContent="flex-end" mb={1.5}>
              <Button
                type="button"
                size="xs"
                variant="whiteBase"
                color="myGray.600"
                _hover={{ color: 'red.600', borderColor: 'red.200', bg: 'red.50' }}
                isLoading={isCancelling}
                onClick={handleRequestCancelAll}
              >
                {t('chat:interactive.dock.cancel')}
              </Button>
            </Flex>
          )}
          <AgentAskComposer
            key={activeCard.interruptId}
            questions={parsedAsk.questions}
            showOptionValue={!hideAgentAskOptionDescription}
            onSubmit={(answers) => onSubmitAgentAsk(activeCard, parsedAsk.questions, answers)}
          />
          <CancelConfirmModal />
        </Box>
      );
    }

    return (
      <Box w="100%">
        {onCancelAll && (
          <Flex justifyContent="flex-end" mb={1.5}>
            <Button
              type="button"
              size="xs"
              variant="whiteBase"
              color="myGray.600"
              _hover={{ color: 'red.600', borderColor: 'red.200', bg: 'red.50' }}
              isLoading={isCancelling}
              onClick={handleRequestCancelAll}
            >
              {t('chat:interactive.dock.cancel')}
            </Button>
          </Flex>
        )}
        <WorkflowBuilderPreviewComposer key={activeCard.interruptId} interactive={activeCard} />
        <CancelConfirmModal />
      </Box>
    );
  }

  const isSideMode = dockMode === 'side';
  const activeCardLabel = getCardLabel(activeCard);
  const isActiveSubmitting = submittingIds.has(activeCard.interruptId);

  return (
    <Box w="100%" h={isSideMode && !isCollapsed ? '100%' : 'auto'}>
      {isCollapsed && (
        <Flex
          alignItems="center"
          justifyContent="space-between"
          gap={3}
          px={3.5}
          py={2.5}
          borderRadius="xl"
          border="1px solid"
          borderColor="primary.200"
          bg="white"
          boxShadow="0 2px 10px rgba(19, 51, 107, 0.08)"
        >
          <Flex alignItems="center" gap={2} minW={0} flex={1}>
            <Box
              px={2}
              py={0.5}
              borderRadius="full"
              bg="primary.50"
              color="primary.700"
              fontSize="xs"
              fontWeight="semibold"
              flexShrink={0}
            >
              {t('chat:interactive.dock.pending_count', { count: cards.length })}
            </Box>
            <MyTooltip label={activeCardLabel} showOnlyWhenOverflow>
              <Box fontSize="sm" fontWeight="medium" color="myGray.800" noOfLines={1} minW={0}>
                {activeCardLabel}
              </Box>
            </MyTooltip>
          </Flex>
          <Flex alignItems="center" gap={1.5} flexShrink={0}>
            {onCancelAll && (
              <Button
                type="button"
                size="xs"
                variant="whiteDanger"
                isLoading={isCancelling}
                onClick={handleRequestCancelAll}
              >
                {t('chat:interactive.dock.cancel')}
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="whiteBase"
              rightIcon={<MyIcon name="core/chat/chevronUp" w="14px" />}
              onClick={onToggleCollapse}
            >
              {t('chat:interactive.dock.expand')}
            </Button>
          </Flex>
        </Flex>
      )}

      {/* 展开态容器使用 display 控制显隐而非卸载，确保收起/展开过程中已填表单草稿与上传文件不丢失。 */}
      <Flex
        display={isCollapsed ? 'none' : 'flex'}
        direction="column"
        h={isSideMode ? '100%' : 'auto'}
        w="100%"
        minH={0}
        bg="white"
        border={isSideMode ? undefined : '1px solid'}
        borderLeft={isSideMode ? '1px solid' : undefined}
        borderColor="myGray.200"
        borderRadius={isSideMode ? 'none' : 'xl'}
        boxShadow={isSideMode ? undefined : '0 4px 16px rgba(19, 51, 107, 0.08)'}
        overflow="hidden"
      >
        {/* Header */}
        <Flex
          alignItems="center"
          justifyContent="space-between"
          gap={2}
          px={4}
          py={2.5}
          borderBottom="1px solid"
          borderColor="myGray.150"
          bg="myGray.25"
          flexShrink={0}
        >
          <Flex alignItems="center" gap={2} minW={0} flex={1}>
            <Box
              px={2}
              py={0.5}
              borderRadius="full"
              bg={activeCard.type === 'paymentPause' ? 'amber.100' : 'primary.50'}
              color={activeCard.type === 'paymentPause' ? 'amber.700' : 'primary.700'}
              fontSize="xs"
              fontWeight="semibold"
              flexShrink={0}
            >
              {t('chat:interactive.dock.pending_count', { count: cards.length })}
            </Box>
            {cards.length === 1 && (
              <MyTooltip label={activeCardLabel} showOnlyWhenOverflow>
                <Box fontSize="sm" fontWeight="semibold" color="myGray.900" noOfLines={1} minW={0}>
                  {activeCardLabel}
                </Box>
              </MyTooltip>
            )}
          </Flex>

          <Flex alignItems="center" gap={1.5} flexShrink={0}>
            {allowBatchSubmit && formCards.length >= 2 && (
              <Button
                type="button"
                size="xs"
                variant="primary"
                isLoading={isBatchValidating || anyFormSubmitting}
                isDisabled={isCancelling || anyFormSubmitting}
                onClick={() => void handleBatchSubmit()}
              >
                {t('chat:interactive.dock.submit_all', { count: formCards.length })}
              </Button>
            )}
            {onCancelAll && (
              <Button
                type="button"
                size="xs"
                variant="whiteBase"
                color="myGray.600"
                _hover={{ color: 'red.600', borderColor: 'red.200', bg: 'red.50' }}
                isLoading={isCancelling}
                onClick={handleRequestCancelAll}
              >
                {t('chat:interactive.dock.cancel')}
              </Button>
            )}
            {showDockModeToggle && onToggleDockMode && (
              <MyTooltip
                label={
                  isSideMode
                    ? t('chat:interactive.dock.dock_bottom')
                    : t('chat:interactive.dock.dock_side')
                }
              >
                <IconButton
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label={
                    isSideMode
                      ? t('chat:interactive.dock.dock_bottom')
                      : t('chat:interactive.dock.dock_side')
                  }
                  icon={
                    <MyIcon
                      name={isSideMode ? 'core/chat/sidebar/fold' : 'core/chat/sidebar/expand'}
                      w="14px"
                    />
                  }
                  onClick={onToggleDockMode}
                />
              </MyTooltip>
            )}
            <MyTooltip label={t('chat:interactive.dock.collapse')}>
              <IconButton
                type="button"
                size="xs"
                variant="ghost"
                aria-label={t('chat:interactive.dock.collapse')}
                icon={<MyIcon name="core/chat/chevronDown" w="14px" />}
                onClick={onToggleCollapse}
              />
            </MyTooltip>
          </Flex>
        </Flex>

        {/* Multi-card Tab Bar */}
        {cards.length > 1 && (
          <Flex
            alignItems="center"
            gap={1.5}
            px={3.5}
            py={2}
            borderBottom="1px solid"
            borderColor="myGray.150"
            overflowX="auto"
            flexShrink={0}
          >
            {cards.map((card) => {
              const isSelected = card.interruptId === activeCard.interruptId;
              const isCardSubmitting = submittingIds.has(card.interruptId);
              const tabLabel = getCardLabel(card);
              return (
                <Button
                  key={card.interruptId}
                  type="button"
                  size="xs"
                  variant="unstyled"
                  display="inline-flex"
                  alignItems="center"
                  gap={1.5}
                  px={2.5}
                  py={1.5}
                  h="auto"
                  maxW="180px"
                  flexShrink={0}
                  borderRadius="md"
                  border="1px solid"
                  borderColor={isSelected ? 'primary.300' : 'myGray.200'}
                  bg={isSelected ? 'primary.50' : 'white'}
                  color={isSelected ? 'primary.700' : 'myGray.700'}
                  _hover={{ bg: isSelected ? 'primary.50' : 'myGray.50' }}
                  onClick={() => onSelectInterruptId(card.interruptId)}
                >
                  <Box
                    w="6px"
                    h="6px"
                    borderRadius="full"
                    flexShrink={0}
                    bg={
                      isCardSubmitting
                        ? 'amber.400'
                        : card.type === 'paymentPause'
                          ? 'amber.500'
                          : 'primary.500'
                    }
                  />
                  <MyTooltip label={tabLabel} showOnlyWhenOverflow>
                    <Box
                      fontSize="xs"
                      fontWeight={isSelected ? 'semibold' : 'medium'}
                      noOfLines={1}
                    >
                      {tabLabel}
                    </Box>
                  </MyTooltip>
                  {isCardSubmitting && (
                    <Box fontSize="11px" color="amber.600" flexShrink={0}>
                      {t('chat:interactive.dock.submitting')}
                    </Box>
                  )}
                </Button>
              );
            })}
          </Flex>
        )}

        {/* Active Card Body (all userInput cards stay mounted so form drafts & uploads survive Tab switches) */}
        <Box
          px={4}
          py={3.5}
          flex={isSideMode ? '1 0 0' : undefined}
          minH={0}
          maxH={isSideMode ? undefined : '45vh'}
          overflowY="auto"
        >
          {formCards.map((card) => (
            <DockFormCard
              key={card.interruptId}
              card={card}
              isActive={activeCard.interruptId === card.interruptId}
              isSubmitting={submittingIds.has(card.interruptId)}
              isCancelling={isCancelling}
              onRegisterValidator={registerFormValidator}
              onSubmitSingle={handleSubmitSingleForm}
            />
          ))}

          {activeCard.type === 'userSelect' && (
            <SelectOptionsComponent
              key={activeCard.interruptId}
              interactiveParams={activeCard.params}
              isDisabled={isActiveSubmitting || isCancelling}
              onSelect={(value) => {
                void onSubmitCards([{ interruptId: activeCard.interruptId, payload: value }]);
              }}
            />
          )}

          {activeCard.type === 'paymentPause' && (
            <Flex direction="column" gap={3}>
              <Box fontSize="sm" color="myGray.700">
                {activeCard.params.description
                  ? t(activeCard.params.description)
                  : t('chat:balance_not_enough_pause')}
              </Box>
              <Flex justifyContent="flex-end">
                <Button
                  type="button"
                  size="sm"
                  isLoading={isActiveSubmitting}
                  isDisabled={isActiveSubmitting || isCancelling}
                  onClick={() => {
                    void onSubmitCards([{ interruptId: activeCard.interruptId }]);
                  }}
                >
                  {t('chat:continue_run')}
                </Button>
              </Flex>
            </Flex>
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
                  onSubmit={(answers) => onSubmitAgentAsk(activeCard, parsedAsk.questions, answers)}
                />
              );
            })()}

          {activeCard.type === 'workflowBuilderPreview' && (
            <WorkflowBuilderPreviewComposer key={activeCard.interruptId} interactive={activeCard} />
          )}
        </Box>
      </Flex>
      <CancelConfirmModal />
    </Box>
  );
});

export default PendingInterruptDock;
