import React, { useMemo } from 'react';
import { Box, Button, Grid, Switch, useDisclosure } from '@chakra-ui/react';
import dynamic from 'next/dynamic';
import { getSecretPlainValue, getSecretCipherValue } from '@fastgpt/global/common/secret/utils';
import { formatTime2YMDHMS, formatToISOWithTimezone } from '@fastgpt/global/common/string/time';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  StoredSelectedDatasetSchema,
  type SelectedDatasetType
} from '@fastgpt/global/core/workflow/type/io';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyNumberInput from '@fastgpt/web/components/common/Input/NumberInput';
import MySelect from '@fastgpt/web/components/common/MySelect';
import MultipleSelect from '@fastgpt/web/components/common/MySelect/MultipleSelect';
import JSONEditor from '@fastgpt/web/components/common/Textarea/JsonEditor';
import PromptEditor from '@fastgpt/web/components/common/Textarea/PromptEditor';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import AIModelSelector from '../../../Select/AIModelSelector';
import DatasetCard from '../DatasetCard';
import FileSelector from '../FileSelector/index';
import { InputTypeEnum } from './constant';
import TimeInput from './TimeInput';
import SecretValueInput from '@/components/common/secret/SecretValueInput';
import type { InputRenderProps } from './type';
import { getFileSelectRenderProps } from './utils';

const DatasetSelectModal = dynamic(() => import('@/components/core/app/DatasetSelectModal'));

const DatasetPickerInput = ({
  value,
  onChange,
  isDisabled
}: {
  value: unknown;
  onChange?: (val: SelectedDatasetType[]) => void;
  isDisabled?: boolean;
}) => {
  const { t } = useSafeTranslation();
  const { isOpen, onOpen, onClose } = useDisclosure();

  const selectedDatasets = useMemo<SelectedDatasetType[]>(() => {
    if (!Array.isArray(value)) return [];
    const items: SelectedDatasetType[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        const datasetId = item.trim();
        if (datasetId) {
          items.push({ datasetId, name: datasetId, avatar: '', vectorModel: { model: '' } });
        }
        continue;
      }
      const parsed = StoredSelectedDatasetSchema.safeParse(item);
      if (!parsed.success) continue;
      const datasetId = parsed.data.datasetId.trim();
      if (!datasetId) continue;
      const error =
        typeof item === 'object' &&
        item !== null &&
        'error' in item &&
        typeof item.error === 'string'
          ? item.error
          : undefined;
      items.push({
        datasetId,
        name: parsed.data.name ?? datasetId,
        avatar: parsed.data.avatar ?? '',
        vectorModel: {
          modelId: parsed.data.vectorModel?.modelId,
          model: parsed.data.vectorModel?.model ?? ''
        },
        ...(error !== undefined ? { error } : {})
      });
    }
    return items;
  }, [value]);

  const onDelete = (datasetId: string) => {
    onChange?.(selectedDatasets.filter((dataset) => dataset.datasetId !== datasetId));
  };

  return (
    <>
      <Grid gridTemplateColumns={'repeat(2, minmax(0, 1fr))'} gridGap={3} w={'100%'}>
        <Button
          h={10}
          leftIcon={<MyIcon name={'common/selectLight'} w={'14px'} />}
          isDisabled={isDisabled}
          onClick={onOpen}
        >
          {t('common:Choose')}
        </Button>
        {selectedDatasets.map((dataset) => (
          <DatasetCard
            key={dataset.datasetId}
            dataset={dataset}
            onDelete={isDisabled ? undefined : onDelete}
          />
        ))}
      </Grid>
      {isOpen && (
        <DatasetSelectModal
          defaultSelectedDatasets={selectedDatasets.map((item) => ({
            datasetId: item.datasetId,
            name: item.name,
            avatar: item.avatar,
            vectorModel: item.vectorModel,
            error: item.error
          }))}
          onChange={(nextDatasets) => onChange?.(nextDatasets)}
          onClose={onClose}
        />
      )}
    </>
  );
};

const InputRender = (props: InputRenderProps) => {
  const {
    inputType,
    customRender,
    value,
    onChange,
    isDisabled,
    isInvalid,
    placeholder,
    bg = 'white'
  } = props;

  const { t } = useSafeTranslation();

  const multipleSelectList = useMemo(() => {
    if (inputType !== InputTypeEnum.multipleSelect) return [];
    return (
      props.list ?? props.enums?.map((item) => ({ label: item.value, value: item.value })) ?? []
    );
  }, [inputType, props.list, props.enums]);

  const commonProps = useMemoEnhance(
    () => ({
      value,
      onChange,
      isDisabled,
      isInvalid,
      placeholder: t(placeholder as any),
      bg
    }),
    [bg, isDisabled, isInvalid, onChange, placeholder, t, value]
  );

  if (customRender) {
    return <>{customRender(props)}</>;
  }

  if (inputType === InputTypeEnum.input) {
    return (
      <PromptEditor
        {...commonProps}
        variables={props.variables}
        variableLabels={props.variableLabels}
        title={props.title}
        maxLength={props.maxLength}
        minH={40}
        maxH={120}
        isRichText={props.isRichText}
      />
    );
  }

  if (inputType === InputTypeEnum.textarea) {
    return (
      <PromptEditor
        {...commonProps}
        isRichText={props.isRichText}
        variables={props.variables}
        variableLabels={props.variableLabels}
        title={props.title}
        maxLength={props.maxLength}
        minH={100}
        maxH={300}
        ExtensionPopover={props.ExtensionPopover}
      />
    );
  }

  if (inputType === InputTypeEnum.password) {
    return (
      <SecretValueInput
        {...commonProps}
        value={getSecretPlainValue(value) ?? ''}
        isConfigured={!!getSecretCipherValue(value)}
        onChange={(value) => onChange?.({ value })}
      />
    );
  }

  if (inputType === InputTypeEnum.numberInput) {
    return (
      <MyNumberInput
        {...commonProps}
        value={value ?? ''}
        min={props.min}
        max={props.max}
        bg={undefined}
        inputFieldProps={{ bg: bg, px: 3 }}
      />
    );
  }

  if (inputType === InputTypeEnum.switch) {
    return (
      <Switch
        isChecked={value}
        onChange={(e) => onChange?.(e.target.checked)}
        isDisabled={isDisabled}
      />
    );
  }

  if (inputType === InputTypeEnum.select) {
    const rawList: { label: string; value: string; icon?: string; description?: string }[] =
      props.list || props.enums?.map((item) => ({ label: item.value, value: item.value })) || [];
    const list = rawList.map((item) => ({
      ...item,
      label: typeof item.label === 'string' ? t(item.label as any) : item.label,
      description:
        typeof item.description === 'string' ? t(item.description as any) : item.description
    }));
    return (
      <MySelect
        {...commonProps}
        list={list}
        h={10}
        isSearch={list.length > 10}
        menuPlacement={props.menuPlacement}
      />
    );
  }

  if (inputType === InputTypeEnum.multipleSelect) {
    return (
      <MultipleSelect<string>
        {...commonProps}
        h={10}
        list={multipleSelectList}
        value={value}
        onSelect={(e) => onChange?.(e)}
        isSearch={multipleSelectList.length > 10}
        showSelectAll={multipleSelectList.length >= 5}
        itemWrap
      />
    );
  }

  if (inputType === InputTypeEnum.JSONEditor) {
    return <JSONEditor {...commonProps} path={props.path} variables={props.variables} resize />;
  }

  if (inputType === InputTypeEnum.selectLLMModel) {
    return (
      <AIModelSelector
        {...commonProps}
        modelType={ModelTypeEnum.llm}
        appId={props.appId}
        outLinkAuthData={props.outLinkAuthData}
      />
    );
  }

  if (inputType === InputTypeEnum.fileSelect) {
    const files = Array.isArray(value) ? value : [];
    const fileSelectProps = getFileSelectRenderProps(props);
    return (
      <FileSelector
        value={files}
        onChange={onChange}
        isDisabled={isDisabled}
        isInvalid={isInvalid}
        maxFiles={fileSelectProps.maxFiles}
        canSelectFile={fileSelectProps.canSelectFile}
        canSelectImg={fileSelectProps.canSelectImg}
        canSelectVideo={fileSelectProps.canSelectVideo}
        canSelectAudio={fileSelectProps.canSelectAudio}
        canSelectCustomFileExtension={fileSelectProps.canSelectCustomFileExtension}
        customFileExtensionList={fileSelectProps.customFileExtensionList}
        canLocalUpload={fileSelectProps.canLocalUpload}
        canUrlUpload={fileSelectProps.canUrlUpload}
        onFileErrorChange={props.onFileErrorChange}
        retainPreviewUrl={props.retainPreviewUrl}
      />
    );
  }

  if (inputType === InputTypeEnum.selectDataset) {
    if (props.datasetOptions === undefined) {
      return <DatasetPickerInput value={value} onChange={onChange} isDisabled={isDisabled} />;
    }

    const list = props.datasetOptions?.map((item: SelectedDatasetType) => ({
      label: item.name,
      value: item.datasetId,
      icon: item.avatar,
      iconSize: '1.5rem'
    }));

    const selectedValues = Array.isArray(value)
      ? value.map((item: SelectedDatasetType) => item.datasetId)
      : [];

    return (
      <MultipleSelect<string>
        {...commonProps}
        h={10}
        list={list ?? []}
        value={selectedValues}
        onSelect={(selectedVals) => {
          onChange?.(
            selectedVals.map((val) => {
              const selectedItem = list?.find((item) => item.value === val);
              return {
                name: selectedItem?.label || '',
                datasetId: selectedItem?.value || '',
                icon: selectedItem?.icon
              };
            })
          );
        }}
        isSelectAll={selectedValues.length === list?.length && list?.length > 0}
        itemWrap
      />
    );
  }

  if (inputType === InputTypeEnum.timePointSelect) {
    const { timeRangeStart, timeRangeEnd, defaultValue } = props;
    const val = value || defaultValue;
    return (
      <TimeInput
        value={val ? new Date(val) : undefined}
        onDateTimeChange={(date) => onChange?.(date ? formatToISOWithTimezone(date) : undefined)}
        timeGranularity={props.timeGranularity}
        minDate={timeRangeStart ? new Date(timeRangeStart) : undefined}
        maxDate={timeRangeEnd ? new Date(timeRangeEnd) : undefined}
        isDisabled={isDisabled}
      />
    );
  }

  if (inputType === InputTypeEnum.timeRangeSelect) {
    const { timeRangeStart, timeRangeEnd } = props;
    const rangeArray = Array.isArray(value) ? value : [null, null];
    const [startDate, endDate] = rangeArray;
    return (
      <Box>
        <Box mb={2}>
          <Box fontSize="12px" color="myGray.500" mb={1}>
            {t('app:time_range_start')}
          </Box>
          <TimeInput
            value={startDate ? new Date(formatTime2YMDHMS(startDate)) : undefined}
            onDateTimeChange={(date) => {
              const newArray = [...rangeArray];
              newArray[0] = date ? formatToISOWithTimezone(date) : undefined;
              onChange?.(newArray);
            }}
            timeGranularity={props.timeGranularity}
            maxDate={
              endDate ? new Date(endDate) : timeRangeEnd ? new Date(timeRangeEnd) : undefined
            }
            minDate={timeRangeStart ? new Date(timeRangeStart) : undefined}
            isDisabled={isDisabled}
          />
        </Box>
        <Box>
          <Box fontSize="12px" color="myGray.500" mb={1}>
            {t('app:time_range_end')}
          </Box>
          <TimeInput
            value={endDate ? new Date(formatTime2YMDHMS(endDate)) : undefined}
            onDateTimeChange={(date) => {
              const newArray = [...rangeArray];
              newArray[1] = date ? formatToISOWithTimezone(date) : undefined;
              onChange?.(newArray);
            }}
            timeGranularity={props.timeGranularity}
            minDate={
              startDate
                ? new Date(startDate)
                : timeRangeStart
                  ? new Date(timeRangeStart)
                  : undefined
            }
            maxDate={timeRangeEnd ? new Date(timeRangeEnd) : undefined}
            isDisabled={isDisabled}
          />
        </Box>
      </Box>
    );
  }

  return null;
};

export default InputRender;
