import React from 'react';
import { Box, Flex, FormControl, FormErrorMessage } from '@chakra-ui/react';
import { Controller, useForm, type FieldErrors, type UseFormHandleSubmit } from 'react-hook-form';
import Markdown from '@/components/Markdown';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import type {
  UserInputInteractive,
  UserSelectInteractive,
  UserSelectOptionItemType
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import InputRender from '@/components/core/app/formRender';
import { nodeInputTypeToInputType } from '@/components/core/app/formRender/utils';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import LeftRadio from '@fastgpt/web/components/common/Radio/LeftRadio';
import { useTranslation } from 'next-i18next';
import { useContextSelector } from 'use-context-selector';
import { WorkflowRuntimeContext } from '@/components/core/chat/ChatContainer/context/workflowRuntimeContext';

type FormFileValue = {
  key?: unknown;
  url?: unknown;
  error?: unknown;
};

const isPendingFileValue = (file: unknown) => {
  if (!file || typeof file !== 'object') return false;

  const { key, url, error } = file as FormFileValue;
  return !key && !url && !error;
};

const DescriptionBox = React.memo(function DescriptionBox({
  description
}: {
  description?: string;
}) {
  if (!description) return null;
  return (
    <Box mb={4}>
      <Markdown source={description} />
    </Box>
  );
});

export const SelectOptionsComponent = React.memo(function SelectOptionsComponent({
  interactiveParams,
  isDisabled = false,
  onSelect
}: {
  interactiveParams: UserSelectInteractive['params'];
  isDisabled?: boolean;
  onSelect: (value: string) => void;
}) {
  const { description, userSelectOptions, userSelectedVal } = interactiveParams;

  return (
    <Box maxW={'100%'}>
      <DescriptionBox description={description} />
      <Box w={'250px'}>
        <LeftRadio<string>
          py={3.5}
          gridGap={3}
          align={'center'}
          list={userSelectOptions.map((option: UserSelectOptionItemType) => ({
            title: (
              <Box fontSize={'sm'} whiteSpace={'pre-wrap'} wordBreak={'break-word'}>
                {option.value}
              </Box>
            ),
            value: option.value
          }))}
          value={userSelectedVal || ''}
          defaultBg={'white'}
          activeBg={'white'}
          onChange={(val) => onSelect(val)}
          isDisabled={isDisabled || !!userSelectedVal}
        />
      </Box>
    </Box>
  );
});

const EMPTY_DEFAULT_VALUES: Record<string, any> = {};

export const FormInputComponent = React.memo(function FormInputComponent({
  interactiveParams: { description, inputForm },
  isDisabled = false,
  defaultValues = EMPTY_DEFAULT_VALUES,
  onRegisterValidateSubmit,
  SubmitButton
}: {
  interactiveParams: UserInputInteractive['params'];
  isDisabled?: boolean;
  defaultValues?: Record<string, any>;
  /** 可选：向多卡交互面板注册当前表单的校验与取值回调，用于一键批量提交。 */
  onRegisterValidateSubmit?: (
    validator: (() => Promise<Record<string, unknown> | null>) | null
  ) => void;
  SubmitButton?: (e: {
    onSubmit: UseFormHandleSubmit<Record<string, any>>;
    isFileUploading: boolean;
    hasFileError: boolean;
  }) => React.JSX.Element;
}) {
  const { t } = useTranslation();

  // react-hook-form 会对非 /^\w*$/ 的字段名做路径解析（剥离 " ' | ] 并按 . [ , 拆分），
  // 内部按索引与业务键码点编码为纯 \w 唯一键，既规避路径解析也避免同实例换字段时异名字段共用键名。
  const fieldEntries = React.useMemo(
    () =>
      inputForm.map((input, index) => {
        const encodedKey = Array.from(
          input.key,
          (char) => char.codePointAt(0)?.toString(16) ?? '0'
        ).join('_');
        return {
          input,
          fieldName: `field_${index}_${encodedKey}`
        };
      }),
    [inputForm]
  );

  const mappedDefaultValues = React.useMemo(
    () =>
      Object.fromEntries(
        fieldEntries.map(({ input, fieldName }) => [
          fieldName,
          Object.hasOwn(defaultValues, input.key) ? defaultValues[input.key] : undefined
        ])
      ),
    [fieldEntries, defaultValues]
  );

  const mappedDefaultValuesSignature = React.useMemo(() => {
    try {
      return JSON.stringify(mappedDefaultValues);
    } catch {
      return String(Date.now());
    }
  }, [mappedDefaultValues]);

  const { handleSubmit, control, watch, reset } = useForm({
    defaultValues: mappedDefaultValues
  });

  const runtimeFileUploading = useContextSelector(WorkflowRuntimeContext, (v) => v.fileUploading);
  const outLinkAuthData = useContextSelector(WorkflowRuntimeContext, (v) => v.outLinkAuthData);
  const formValues = watch();
  const [fileErrorKeys, setFileErrorKeys] = React.useState<Set<string>>(() => new Set());
  const lastResetSignatureRef = React.useRef<string>(mappedDefaultValuesSignature);

  // 仅当字段定义或默认值发生真实值变化时才 reset，避免父级流式刷新/兄弟卡提交重解析产生新引用而清空用户输入草稿。
  React.useEffect(() => {
    if (lastResetSignatureRef.current === mappedDefaultValuesSignature) return;
    lastResetSignatureRef.current = mappedDefaultValuesSignature;
    reset(mappedDefaultValues);
  }, [mappedDefaultValues, mappedDefaultValuesSignature, reset]);

  const isFileUploading = React.useMemo(() => {
    if (runtimeFileUploading) return true;

    return fieldEntries.some(({ input, fieldName }) => {
      if (input.type === 'fileSelect') {
        const files = formValues[fieldName];
        if (Array.isArray(files)) {
          return files.some(isPendingFileValue);
        }
      }
      return false;
    });
  }, [fieldEntries, formValues, runtimeFileUploading]);

  const updateFileError = React.useCallback((key: string, hasError: boolean) => {
    setFileErrorKeys((currentKeys) => {
      if (currentKeys.has(key) === hasError) return currentKeys;

      const nextKeys = new Set(currentKeys);
      if (hasError) {
        nextKeys.add(key);
      } else {
        nextKeys.delete(key);
      }
      return nextKeys;
    });
  }, []);

  const wrappedHandleSubmit = React.useCallback<UseFormHandleSubmit<Record<string, any>>>(
    (onValid, onInvalid) =>
      handleSubmit(
        (internalData, event) => {
          const mappedData = Object.fromEntries(
            fieldEntries
              .filter(({ fieldName }) => Object.hasOwn(internalData, fieldName))
              .map(({ input, fieldName }) => [input.key, internalData[fieldName]])
          );
          return onValid(mappedData, event);
        },
        onInvalid
          ? (internalErrors, event) => {
              const mappedErrors: FieldErrors<Record<string, any>> = Object.fromEntries(
                fieldEntries
                  .filter(({ fieldName }) => Object.hasOwn(internalErrors, fieldName))
                  .map(({ input, fieldName }) => {
                    const fieldError = internalErrors[fieldName];
                    if (
                      fieldError &&
                      typeof fieldError === 'object' &&
                      'ref' in fieldError &&
                      fieldError.ref &&
                      typeof fieldError.ref === 'object' &&
                      !('nodeType' in fieldError.ref)
                    ) {
                      return [
                        input.key,
                        {
                          ...fieldError,
                          ref: {
                            ...fieldError.ref,
                            name: input.key
                          }
                        }
                      ];
                    }
                    return [input.key, fieldError];
                  })
              );
              return onInvalid(mappedErrors, event);
            }
          : undefined
      ),
    [fieldEntries, handleSubmit]
  );

  React.useEffect(() => {
    if (!onRegisterValidateSubmit) return;
    if (isDisabled) {
      onRegisterValidateSubmit(null);
      return;
    }
    onRegisterValidateSubmit(
      () =>
        new Promise<Record<string, unknown> | null>((resolve) => {
          if (isFileUploading || fileErrorKeys.size > 0) {
            resolve(null);
            return;
          }
          void wrappedHandleSubmit(
            (data) => resolve(data),
            () => resolve(null)
          )();
        })
    );
    return () => onRegisterValidateSubmit(null);
  }, [
    fileErrorKeys.size,
    isDisabled,
    isFileUploading,
    onRegisterValidateSubmit,
    wrappedHandleSubmit
  ]);

  return (
    <Box>
      <DescriptionBox description={description} />
      <Flex flexDirection={'column'} gap={3}>
        {fieldEntries.map(({ input, fieldName }, index) => {
          const inputType = nodeInputTypeToInputType([input.type]);

          return (
            <Controller
              key={`${index}-${input.key}`}
              control={control}
              name={fieldName}
              rules={{
                required: input.required,
                validate: (value) => {
                  if (input.type === 'password' && input.minLength) {
                    if (!value || typeof value !== 'object' || !value.value) {
                      return t('common:required');
                    }
                    if (value.value.length < input.minLength) {
                      return t('common:min_length', { minLenth: input.minLength });
                    }
                  }
                  if (input.type === 'fileSelect' && input.required) {
                    if (!value || !Array.isArray(value) || value.length === 0) {
                      return t('common:required');
                    }
                  }
                  return true;
                }
              }}
              render={({ field: { onChange, value }, fieldState: { error } }) => {
                return (
                  <FormControl isInvalid={!!error}>
                    <Flex alignItems={'flex-start'} mb={1} minW={0}>
                      {input.required && (
                        <Box color={'red.500'} flexShrink={0}>
                          *
                        </Box>
                      )}
                      <FormLabel
                        minW={0}
                        flexShrink={1}
                        whiteSpace={'pre-wrap'}
                        wordBreak={'break-word'}
                      >
                        {input.label}
                      </FormLabel>
                      {input.description && (
                        <QuestionTip flexShrink={0} ml={1} mt={'2px'} label={input.description} />
                      )}
                    </Flex>
                    <InputRender
                      {...input}
                      inputType={inputType}
                      value={value}
                      onChange={onChange}
                      isDisabled={isDisabled}
                      isInvalid={!!error}
                      isRichText={false}
                      outLinkAuthData={outLinkAuthData}
                      onFileErrorChange={(hasError) => updateFileError(input.key, hasError)}
                    />
                    {error && error.message && <FormErrorMessage>{error.message}</FormErrorMessage>}
                  </FormControl>
                );
              }}
            />
          );
        })}
      </Flex>

      {!isDisabled && SubmitButton && (
        <Flex justifyContent={'flex-end'} mt={4}>
          <SubmitButton
            onSubmit={wrappedHandleSubmit}
            isFileUploading={isFileUploading}
            hasFileError={fileErrorKeys.size > 0}
          />
        </Flex>
      )}
    </Box>
  );
});
