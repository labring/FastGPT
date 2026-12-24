import React, { useCallback, useMemo, useEffect } from 'react';
import { Flex, Stack } from '@chakra-ui/react';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import { useForm } from 'react-hook-form';
import MyModal from '@fastgpt/web/components/common/MyModal';
import { useTranslation } from 'next-i18next';
import { useToast } from '@fastgpt/web/hooks/useToast';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import InputTypeConfig from '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/NodePluginIO/InputTypeConfig';
import { workflowSystemVariables } from '@fastgpt/global/core/workflow/node/constant';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import InputTypeSelector from '@fastgpt/web/components/common/InputTypeSelector';
import { getVariableInputTypeList } from '@fastgpt/web/components/common/InputTypeSelector/configs';
import { addVariable } from '../VariableEdit';
import { useValidateFieldName, useSubmitErrorHandler } from '../utils/formValidation';
import {
  getDisplayedVariableInputType,
  getVariableDefaultValueType,
  normalizeVariableForEdit,
  snapTextInputValueType
} from './utils';

const VariableEditModal = ({
  onClose,
  variable,
  variables,
  onChange
}: {
  onClose: () => void;
  variable: VariableItemType;
  variables: VariableItemType[];
  onChange: (variables: VariableItemType[]) => void;
}) => {
  const { t } = useTranslation();
  const { toast } = useToast();
  const validateFieldName = useValidateFieldName();
  const onSubmitError = useSubmitErrorHandler();

  const initialVariable = useMemo(() => normalizeVariableForEdit(variable), [variable]);

  const form = useForm<VariableItemType>({
    defaultValues: initialVariable
  });
  const { setValue, reset, watch, getValues } = form;
  const type = watch('type');
  useEffect(() => {
    reset(initialVariable);
    if (initialVariable?.type === VariableInputEnum.input) {
      const snap = snapTextInputValueType(initialVariable.valueType);
      if (snap.resetDefault) {
        setValue('valueType', snap.valueType);
        setValue('defaultValue', '');
      }
    }
  }, [initialVariable, reset, setValue]);

  const inputTypeList = useMemo(() => getVariableInputTypeList(), []);
  const selectedType = getDisplayedVariableInputType(type);
  const defaultValueType = getVariableDefaultValueType(type);

  const handleTypeChange = useCallback(
    (newType: string) => {
      const typeEnum = newType as VariableInputEnum;
      const value = getValues();
      // 点击当前已回显高亮的类型（含历史 textarea 回显为「文本输入框」）不视为切换类型，保留原 type。
      if (typeEnum === getDisplayedVariableInputType(value.type)) return;
      const defaultValIsNumber =
        typeof value.defaultValue !== 'object' && !isNaN(Number(value.defaultValue));

      // 只清空与目标类型不兼容的默认值，保留兼容默认值及单多选间可复用的选项配置。
      if (typeEnum === VariableInputEnum.multipleSelect) {
        setValue('defaultValue', []);
      } else if (
        typeEnum === VariableInputEnum.select ||
        typeEnum === VariableInputEnum.file ||
        value.type === VariableInputEnum.multipleSelect ||
        (typeEnum === VariableInputEnum.numberInput && !defaultValIsNumber)
      ) {
        setValue('defaultValue', '');
      }
      if (
        (typeEnum === VariableInputEnum.select || typeEnum === VariableInputEnum.multipleSelect) &&
        !value.list?.length
      ) {
        setValue('list', [{ label: '', value: '' }]);
      } else if (
        typeEnum !== VariableInputEnum.select &&
        typeEnum !== VariableInputEnum.multipleSelect
      ) {
        setValue('list', undefined);
      }
      if (typeEnum === VariableInputEnum.datasetSelect && !value.datasetOptions) {
        setValue('datasetOptions', []);
      }
      if (typeEnum === VariableInputEnum.file) {
        setValue('canLocalUpload', true);
      }
      if (typeEnum === VariableInputEnum.input) {
        const snap = snapTextInputValueType(value.valueType);
        if (snap.resetDefault) {
          setValue('valueType', snap.valueType);
          setValue('defaultValue', '');
        }
      }

      setValue('type', typeEnum);
    },
    [setValue, getValues]
  );

  const onSubmitSuccess = useCallback(
    (data: VariableItemType, action: 'confirm' | 'continue') => {
      data.label = data?.label?.trim();

      const otherVariables = variables.filter((v) => v.key !== data.key);
      const isValid = validateFieldName(data.label, {
        existingKeys: otherVariables.flatMap((v) => [v.key, v.label]),
        systemVariables: workflowSystemVariables,
        currentKey: data.key
      });

      if (!isValid) {
        return;
      }

      // custom/internal/input 允许用户自选 valueType，其余强制用模板 defaultValueType
      if (
        ![VariableInputEnum.custom, VariableInputEnum.internal, VariableInputEnum.input].includes(
          data.type
        )
      ) {
        data.valueType = getVariableDefaultValueType(data.type);
      } else if (data.type === VariableInputEnum.input) {
        data.valueType = snapTextInputValueType(data.valueType).valueType;
      }

      // Special types set required = false
      if (
        data.type === VariableInputEnum.custom ||
        data.type === VariableInputEnum.internal ||
        data.type === VariableInputEnum.switch
      ) {
        data.required = false;
      }

      Object.keys(data).forEach((key) => {
        if (data[key as keyof VariableItemType] === undefined) {
          delete data[key as keyof VariableItemType];
        }
      });

      const submittedData = data.key ? data : { ...data, key: getNanoid(8) };

      const updatedVariables =
        submittedData.key && variables.some((v) => v.key === submittedData.key)
          ? variables.map((item) => (item.key === submittedData.key ? submittedData : item))
          : [...variables, submittedData];

      onChange(updatedVariables);

      if (action === 'confirm') {
        onClose();
      } else if (action === 'continue') {
        toast({
          status: 'success',
          title: t('common:add_success')
        });
        reset({
          ...addVariable(),
          defaultValue: ''
        });
      }
    },
    [variables, onChange, reset, onClose, validateFieldName, toast, t]
  );

  return (
    <MyModal
      iconSrc="core/app/simpleMode/variable"
      title={t('common:core.module.Variable Setting')}
      isOpen
      onClose={onClose}
      maxW={['90vw', '1078px']}
      w={'100%'}
      isCentered
    >
      <Flex h={'560px'}>
        <Stack
          p={8}
          flexShrink={0}
          minW={'min(460px, 50%)'}
          maxW={'50%'}
          minH={0}
          overflowY={'auto'}
        >
          <FormLabel color={'myGray.600'} fontWeight={'medium'}>
            {t('workflow:Variable.Variable type')}
          </FormLabel>
          <InputTypeSelector
            inputTypeList={inputTypeList}
            selectedType={selectedType}
            onTypeChange={handleTypeChange}
          />
        </Stack>
        <InputTypeConfig
          form={form}
          type={'variable'}
          isEdit={!!variable?.key}
          inputType={type}
          defaultValueType={defaultValueType}
          onClose={onClose}
          onSubmitSuccess={onSubmitSuccess}
          onSubmitError={onSubmitError}
        />
      </Flex>
    </MyModal>
  );
};

export default VariableEditModal;
