import { Box, Flex } from '@chakra-ui/react';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { getFlatAppResponses } from '@fastgpt/global/core/chat/utils';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import React, { useMemo } from 'react';
import { buildUserInputFormDefaultValues } from '../FormInputResult';
import { FormInputComponent } from '../Interactive/InteractiveComponents';
import InteractiveCard from './InteractiveCard';

/**
 * 在整棵 `responseData` 响应树（含 `childrenResponses` 及历史 `*Detail` 子树）中提取唯一可归属的 `formInputResult`。
 *
 * 仅当全树恰好存在 1 条 `formInputResult` 时才返回供缺值旧历史兜底；
 * 只要存在多张同层或父子嵌套表单，均返回 `undefined`，避免省略可选字段时跨卡串值。
 */
const getUniqueFormInputResult = (
  responseData?: ChatHistoryItemResType[]
): Record<string, unknown> | undefined => {
  if (!responseData?.length) return undefined;

  let matched: Record<string, unknown> | undefined;
  for (const item of getFlatAppResponses(responseData)) {
    if (!isPlainRecord(item.formInputResult)) continue;
    if (matched) return undefined;
    matched = item.formInputResult;
  }
  return matched;
};

type RenderUserFormInteractiveProps = {
  interactive: Extract<ClientInteractiveCard, { type: 'userInput' }>;
  responseData?: ChatHistoryItemResType[];
  hideTitle?: boolean;
};

/**
 * 渲染只读的 `userInput` 历史表单回执（待填报操作统一由底部 `PendingInterruptDock` 承接）。
 *
 * 优先使用 `inputForm[].value` 持久化值（保留显式空串/数组）；仅对已提交且缺值的旧历史卡片，
 * 在整棵 `responseData` 中恰好存在唯一 `formInputResult` 时做只读回填。
 */
const RenderUserFormInteractive = React.memo(function RenderUserFormInteractive({
  interactive,
  responseData,
  hideTitle = false
}: RenderUserFormInteractiveProps) {
  const defaultValues = useMemo(
    () =>
      buildUserInputFormDefaultValues({
        inputForm: interactive.params.inputForm,
        fallbackResult:
          interactive.status === 'submitted' ? getUniqueFormInputResult(responseData) : undefined
      }),
    [interactive, responseData]
  );

  return (
    <InteractiveCard>
      <Flex flexDirection={'column'} gap={2}>
        {!hideTitle && interactive.nodeName && (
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
        )}
        <FormInputComponent
          key={interactive.interruptId}
          interactiveParams={interactive.params}
          isDisabled
          defaultValues={defaultValues}
        />
      </Flex>
    </InteractiveCard>
  );
});

export default RenderUserFormInteractive;
