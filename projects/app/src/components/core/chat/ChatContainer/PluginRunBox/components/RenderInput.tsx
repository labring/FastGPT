import React, { useCallback, useState } from 'react';
import { Controller, type DefaultValues, useForm } from 'react-hook-form';
import { Box, Button, Flex, FormControl, FormErrorMessage } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useContextSelector } from 'use-context-selector';
import { PluginRunContext } from '../context';
import Markdown from '@/components/Markdown';
import MyIcon from '@fastgpt/web/components/common/Icon';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import { type UserChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import { type ChatBoxInputFormType } from '../../ChatBox/type';
import { type FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import InputRender from '@/components/core/app/formRender';
import { InputTypeEnum } from '@/components/core/app/formRender/constant';
import { nodeInputTypeToInputType } from '@/components/core/app/formRender/utils';
import { WorkflowRuntimeContext } from '@/components/core/chat/ChatContainer/context/workflowRuntimeContext';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import { useDeepCompareEffect } from 'ahooks';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';

const parseBooleanPreset = (val: unknown): boolean | undefined => {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') {
    if (val === 1) return true;
    if (val === 0) return false;
    return undefined;
  }
  if (typeof val === 'string') {
    const normalized = val.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return undefined;
};

const isEmptyPresetItem = (val: unknown) => val === undefined || val === null || val === '';

const normalizeTimeRangeTuple = (items: unknown[]): [string, string] => [
  isEmptyPresetItem(items[0]) ? '' : String(items[0]),
  isEmptyPresetItem(items[1]) ? '' : String(items[1])
];

/**
 * 按工具输入声明把分享链接等外部预设值转换为表单控件和运行提交一致的类型。
 * 空值或无法解析的值回退到 `input.defaultValue`。
 */
export const resolvePluginInitialValue = (input: FlowNodeInputItemType, preset: unknown) => {
  if (isEmptyPresetItem(preset)) {
    return input.defaultValue;
  }

  if (Array.isArray(preset) && preset.every(isEmptyPresetItem)) {
    return input.defaultValue;
  }

  const inputType = nodeInputTypeToInputType(input.renderTypeList);
  const valueType = input.valueType;

  // 时间范围按位置区分 [开始, 结束]，不能先过滤空元素，否则只传结束时间会被前移成开始时间。
  if (inputType === InputTypeEnum.timeRangeSelect) {
    if (Array.isArray(preset)) {
      return normalizeTimeRangeTuple(preset);
    }
    if (typeof preset === 'string') {
      const trimmed = preset.trim();
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            return parsed.every(isEmptyPresetItem)
              ? input.defaultValue
              : normalizeTimeRangeTuple(parsed);
          }
        } catch {
          // 非法 JSON 按单个开始时间透传
        }
      }
      return [preset, ''];
    }
    return input.defaultValue;
  }

  const nonEmptyArray = Array.isArray(preset)
    ? preset.filter((item) => !isEmptyPresetItem(item))
    : undefined;

  // 布尔开关/布尔变量：将 URL 字符串 "false"/"true" 转为真实布尔值，避免 Switch 误判为选中并提交字符串。
  if (inputType === InputTypeEnum.switch || valueType === WorkflowIOValueTypeEnum.boolean) {
    const scalar = nonEmptyArray ? nonEmptyArray[nonEmptyArray.length - 1] : preset;
    const parsed = parseBooleanPreset(scalar);
    return parsed !== undefined ? parsed : input.defaultValue;
  }

  // 多选控件仅接受字符串数组：单值 URL 参数包成单元素数组，JSON 数组字符串按数组解析。
  if (inputType === InputTypeEnum.multipleSelect) {
    if (nonEmptyArray) {
      return nonEmptyArray.map(String);
    }
    if (typeof preset === 'string') {
      const trimmed = preset.trim();
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            const items = parsed
              .filter((item) => item !== undefined && item !== null && item !== '')
              .map(String);
            return items.length > 0 ? items : input.defaultValue;
          }
        } catch {
          // 非法 JSON 仍按单个选项值透传
        }
      }
      return [preset];
    }
    return [String(preset)];
  }

  // 数字输入：把有效数字字符串转为 number，非法值回退默认值。
  if (inputType === InputTypeEnum.numberInput || valueType === WorkflowIOValueTypeEnum.number) {
    const scalar = nonEmptyArray ? nonEmptyArray[nonEmptyArray.length - 1] : preset;
    if (typeof scalar === 'number') {
      return Number.isFinite(scalar) ? scalar : input.defaultValue;
    }
    if (typeof scalar === 'string') {
      const trimmed = scalar.trim();
      if (!trimmed) return input.defaultValue;
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : input.defaultValue;
    }
    return input.defaultValue;
  }

  // 密码控件期望 `{ value }` 对象结构。
  if (inputType === InputTypeEnum.password) {
    const scalar = nonEmptyArray ? nonEmptyArray[nonEmptyArray.length - 1] : preset;
    if (typeof scalar === 'string') {
      return { value: scalar };
    }
    return scalar;
  }

  // JSONEditor 接收字符串，非 JSONEditor 的数组型变量（如隐藏 customVariable）转为数组。
  if (inputType !== InputTypeEnum.JSONEditor && valueType?.startsWith('array')) {
    if (nonEmptyArray) return nonEmptyArray;
    if (typeof preset === 'string') {
      const trimmed = preset.trim();
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) return parsed;
        } catch {
          // 解析失败按单元素数组处理
        }
      }
      return [preset];
    }
    return [preset];
  }

  return nonEmptyArray ? nonEmptyArray[nonEmptyArray.length - 1] : preset;
};

const RenderInput = () => {
  const { t } = useTranslation();
  const { toast } = useToast();

  const pluginInputs = useContextSelector(ChatItemContext, (v) => v.chatBoxData?.app?.pluginInputs);

  // 插件入参表单与会话级全局变量表单（ChatItemContext.variablesForm）语义不同：
  // 后者会被 getInitChatInfo、clearChatRecords 及 SSE updateVariables 写入，且跨 Tab 卸载持续存活；
  // 由 RenderInput 独立持有表单实例，既防止运行时变量覆盖已提交入参，也避免跨挂载残留旧值。
  const inputForm = useForm<ChatBoxInputFormType>();

  const hasHistory = useContextSelector(ChatRecordContext, (v) => v.chatRecords.length > 0);
  const isLoadingRecords = useContextSelector(ChatRecordContext, (v) => v.isLoadingRecords);
  const historyInputSnapshot = useContextSelector(ChatRecordContext, (v) => {
    const historyValue = v.chatRecords[0]?.value as UserChatItemValueItemType[] | undefined;
    return Array.isArray(historyValue)
      ? historyValue.find((item) => item.text?.content)?.text?.content
      : undefined;
  });

  const onStartChat = useContextSelector(PluginRunContext, (v) => v.onStartChat);
  const onNewChat = useContextSelector(PluginRunContext, (v) => v.onNewChat);
  const onSubmit = useContextSelector(PluginRunContext, (v) => v.onSubmit);
  const isChatting = useContextSelector(PluginRunContext, (v) => v.isChatting);
  const isReady = useContextSelector(PluginRunContext, (v) => v.isReady ?? true);
  const instruction = useContextSelector(PluginRunContext, (v) => v.instruction);
  const initialVariables = useContextSelector(PluginRunContext, (v) => v.initialVariables);
  const outLinkAuthData = useContextSelector(WorkflowRuntimeContext, (v) => v.outLinkAuthData);

  const { control, handleSubmit, reset } = inputForm;

  const parsedHistoryInputs = useMemoEnhance(() => {
    if (!hasHistory || !historyInputSnapshot) return undefined;
    try {
      const parsed = JSON.parse(historyInputSnapshot);
      return Array.isArray(parsed) ? (parsed as FlowNodeInputItemType[]) : undefined;
    } catch (error) {
      console.error('Failed to parse input value:', error);
      return undefined;
    }
  }, [hasHistory, historyInputSnapshot]);

  // Get plugin input components
  const formatPluginInputs = parsedHistoryInputs ?? pluginInputs;

  const [restartData, setRestartData] = useState<ChatBoxInputFormType>();
  const [fieldResetKeys, setFieldResetKeys] = useState<Record<string, number>>({});
  const onClickNewChat = useCallback(
    (e: ChatBoxInputFormType) => {
      // 上传文件的 key 绑定原会话，即使带有预览 URL 也不能跨会话复用。
      const variables = { ...e.variables };
      let removedFiles = false;
      for (const input of formatPluginInputs) {
        const files = variables[input.key];
        if (
          !input.renderTypeList.includes(FlowNodeInputTypeEnum.fileSelect) ||
          !Array.isArray(files)
        ) {
          continue;
        }
        const reusable = files.filter((file) => !file?.key);
        if (reusable.length !== files.length) {
          variables[input.key] = reusable;
          removedFiles = true;
        }
      }
      setRestartData({ ...e, variables });
      onNewChat?.();
      if (removedFiles) {
        toast({ status: 'info', title: t('chat:restart_reupload_files') });
      }
    },
    [formatPluginInputs, onNewChat, t, toast]
  );

  const resetFormVariables = useCallback(
    (nextValues: DefaultValues<ChatBoxInputFormType>) => {
      const nextVariables = nextValues.variables ?? {};
      reset(nextValues);
      // react-hook-form@7.43.1 的 Controller(useWatch) 在挂载时会把当时的字段值冻结为订阅闭包里的 defaultValue；
      // 仅当 reset 将字段设为 undefined 时，get(..., defaultValue) 会回退到旧值并被 register 写回。
      // 按字段粒度仅重建目标值为 undefined 的 Controller，避免已赋值字段（如附件选择器）被无谓卸载。
      const keysToRemount = formatPluginInputs
        .map((input) => input.key)
        .filter((key) => nextVariables[key] === undefined);

      if (keysToRemount.length > 0) {
        setFieldResetKeys((prev) => {
          const next = { ...prev };
          keysToRemount.forEach((key) => {
            next[key] = (prev[key] ?? 0) + 1;
          });
          return next;
        });
      }
    },
    [formatPluginInputs, reset]
  );

  const onResetDefault = useCallback(() => {
    resetFormVariables({
      variables: formatPluginInputs.reduce(
        (acc, input) => {
          // 分享链接带非空预设参数时按输入声明转换类型后作为表单初值，空值仍回退插件配置的 defaultValue。
          acc[input.key] = resolvePluginInitialValue(input, initialVariables?.[input.key]);
          return acc;
        },
        {} as Record<string, any>
      )
    });
  }, [formatPluginInputs, initialVariables, resetFormVariables]);

  // Reset input value
  useDeepCompareEffect(() => {
    // Set config default value
    if (!hasHistory) {
      if (restartData) {
        resetFormVariables(restartData);
        setRestartData(undefined);
        return;
      }

      onResetDefault();
      return;
    }

    // Set history to default value
    const historyVariables = parsedHistoryInputs?.reduce(
      (acc: Record<string, any>, { key, value }) => ({ ...acc, [key]: value }),
      {}
    );
    resetFormVariables({
      variables: historyVariables
    });
  }, [hasHistory, historyInputSnapshot, formatPluginInputs, initialVariables]);

  const formFileUploading = useContextSelector(WorkflowRuntimeContext, (v) => v.fileUploading);

  const fileUploading = formFileUploading;
  const isDisabledInput = !!hasHistory;

  return (
    <>
      {/* instruction */}
      {instruction && (
        <Box
          border={'1px solid'}
          borderColor={'myGray.250'}
          p={4}
          rounded={'md'}
          fontSize={'sm'}
          color={'myGray.600'}
          mb={4}
        >
          <Markdown source={instruction} />
        </Box>
      )}
      {/* Filed */}
      {formatPluginInputs
        .filter((input) => {
          const inputType = input.renderTypeList[0];
          const isOutLink = outLinkAuthData && Object.keys(outLinkAuthData).length > 0;

          if (isOutLink) {
            return (
              inputType !== FlowNodeInputTypeEnum.customVariable &&
              inputType !== FlowNodeInputTypeEnum.hidden &&
              inputType !== FlowNodeInputTypeEnum.off
            );
          }

          if (
            inputType === FlowNodeInputTypeEnum.hidden ||
            inputType === FlowNodeInputTypeEnum.off
          ) {
            return false;
          }

          return true;
        })
        .map((input) => {
          const inputType = input.renderTypeList[0];
          const inputKey = `variables.${input.key}` as const;
          const isOutLink = outLinkAuthData && Object.keys(outLinkAuthData).length > 0;

          return (
            <Box _notLast={{ mb: 4 }} key={inputKey}>
              <Flex alignItems={'center'} mb={1}>
                {input.required && <Box color={'red.500'}>*</Box>}
                <FormLabel>{input.label}</FormLabel>
                {input.description && <QuestionTip ml={1} label={input.description} />}
                {isOutLink && inputType === FlowNodeInputTypeEnum.customVariable && (
                  <Flex
                    color={'primary.600'}
                    bg={'primary.100'}
                    px={2}
                    py={1}
                    gap={1}
                    ml={2}
                    fontSize={'mini'}
                    rounded={'sm'}
                  >
                    <MyIcon name={'common/info'} color={'primary.600'} w={4} />
                    {t('chat:variable_invisable_in_share')}
                  </Flex>
                )}
              </Flex>
              <Controller
                key={`${inputKey}-${fieldResetKeys[input.key] ?? 0}`}
                control={control}
                name={inputKey}
                rules={{
                  validate: (value) => {
                    if (isDisabledInput) return true;
                    if (
                      input.renderTypeList.includes(FlowNodeInputTypeEnum.password) &&
                      input.minLength
                    ) {
                      if (!value || typeof value !== 'object' || !value.value) return false;
                      if (value.value.length < input.minLength) {
                        return t('common:min_length', { minLenth: input.minLength });
                      }
                      return true;
                    }
                    if (typeof value === 'number' || typeof value === 'boolean') return true;
                    if (!input.required) return true;

                    if (input.renderTypeList.includes(FlowNodeInputTypeEnum.fileSelect)) {
                      if (!value || !Array.isArray(value) || value.length === 0) {
                        return t('common:required');
                      }
                      return true;
                    }

                    return !!value;
                  }
                }}
                render={({ field: { onChange, value }, fieldState: { error } }) => {
                  return (
                    <FormControl isInvalid={!!error}>
                      <InputRender
                        {...input}
                        key={inputKey}
                        value={value}
                        onChange={onChange}
                        isDisabled={isDisabledInput}
                        isInvalid={!!error}
                        inputType={nodeInputTypeToInputType(input.renderTypeList)}
                        form={inputForm}
                        fieldName={inputKey}
                        outLinkAuthData={outLinkAuthData}
                        isRichText={false}
                        canLocalUpload={input.canLocalUpload ?? true}
                      />
                      {error && <FormErrorMessage>{error.message}</FormErrorMessage>}
                    </FormControl>
                  );
                }}
              />
            </Box>
          );
        })}
      {/* Run Button */}
      {onStartChat && onNewChat && (
        <Flex justifyContent={'end'} mt={8} gap={4}>
          <PopoverConfirm
            content={t('chat:confirm_clear_input_value')}
            onConfirm={onResetDefault}
            Trigger={<Button variant={'whiteBase'}>{t('chat:clear_input_value')}</Button>}
          />

          <Button
            isLoading={isChatting}
            isDisabled={fileUploading || isLoadingRecords || !isReady}
            onClick={() => {
              handleSubmit((e) => {
                if (hasHistory) {
                  onClickNewChat(e);
                } else {
                  onSubmit(e);
                }
              })();
            }}
          >
            {hasHistory ? t('common:Restart') : t('common:Run')}
          </Button>
        </Flex>
      )}
    </>
  );
};

export default RenderInput;
