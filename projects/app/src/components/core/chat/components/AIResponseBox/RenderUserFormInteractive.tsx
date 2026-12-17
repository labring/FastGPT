import { Box, Flex } from '@chakra-ui/react';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { getFlatAppResponses } from '@fastgpt/global/core/chat/utils';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';
import React, { useMemo } from 'react';
import { resolveFormInputFileValues } from '../FormInputResult';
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
};

/**
 * 渲染只读的 `userInput` 历史表单回执（动静分离后所有待填报操作统一收敛至底部/侧栏 `PendingInterruptDock`）。
 *
 * 优先使用 `inputForm[].value` 持久化值（保留显式空串/数组）；仅对已提交且缺值的旧历史卡片，
 * 在整棵 `responseData` 中恰好存在唯一 `formInputResult` 时做只读回填。
 */
const RenderUserFormInteractive = React.memo(function RenderUserFormInteractive({
  interactive,
  responseData
}: RenderUserFormInteractiveProps) {
  const { t } = useTranslation();

  const defaultValues = useMemo(() => {
    const fallbackResult =
      interactive.status === 'submitted' ? getUniqueFormInputResult(responseData) : undefined;

    return interactive.params.inputForm?.reduce((acc: Record<string, any>, item) => {
      const responseValue = fallbackResult?.[item.key];
      if (item.type === FlowNodeInputTypeEnum.fileSelect) {
        acc[item.key] = resolveFormInputFileValues({
          storedValue: item.value,
          runtimeValue: Array.isArray(item.value) ? undefined : responseValue
        });
        return acc;
      }

      if (item.value !== undefined && item.value !== null) {
        acc[item.key] = item.value;
        return acc;
      }

      if (responseValue !== undefined) {
        acc[item.key] = responseValue;
        return acc;
      }

      acc[item.key] = item.defaultValue;
      return acc;
    }, {});
  }, [interactive, responseData]);

  return (
    <InteractiveCard>
      <Flex flexDirection={'column'} gap={2}>
        {(interactive.nodeName || interactive.status === 'expired') && (
          <Flex alignItems={'center'} justifyContent={'space-between'} gap={2}>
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
