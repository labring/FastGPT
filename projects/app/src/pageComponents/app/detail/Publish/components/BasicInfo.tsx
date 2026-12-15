import {
  maxUsagePointsRules,
  parseRequiredLimitNumber,
  requiredTextRules
} from '@/web/core/app/constants';
import LimitNumberInput from '@/components/support/outLink/LimitNumberInput';
import React from 'react';
import { Box, Flex, Input } from '@chakra-ui/react';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import dayjs from 'dayjs';
import { useTranslation } from 'next-i18next';
import {
  type Control,
  type FieldErrors,
  type UseFormRegister,
  type UseFormSetValue
} from 'react-hook-form';
import { type OutLinkEditType } from '@fastgpt/global/support/outLink/type';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import { qpmRules } from '../utils';

type BasicInfoFields = Pick<OutLinkEditType, 'name' | 'limit'>;

function BasicInfo({
  control,
  register,
  errors,
  setValue,
  defaultData
}: {
  control: Control<BasicInfoFields>;
  errors: FieldErrors<BasicInfoFields>;
  register: UseFormRegister<BasicInfoFields>;
  setValue: UseFormSetValue<BasicInfoFields>;
  defaultData: BasicInfoFields;
}) {
  const { t } = useTranslation();
  return (
    <Flex flexDirection="column" gap={6}>
      <Box color="myGray.600">{t('publish:basic_info')}</Box>
      <Flex alignItems={'center'}>
        <FormLabel required flex={'0 0 6.25rem'}>
          {t('common:Name')}
        </FormLabel>
        <Input
          isInvalid={!!errors.name}
          placeholder={t('publish:publish_name')}
          maxLength={100}
          {...register('name', requiredTextRules)}
        />
      </Flex>
      <Flex alignItems={'center'}>
        <FormLabel flex={'0 0 6.25rem'} alignItems={'center'}>
          QPM
          <QuestionTip ml={1} label={t('publish:qpm_tips')}></QuestionTip>
        </FormLabel>
        <LimitNumberInput
          control={control}
          name="limit.QPM"
          min={qpmRules.min}
          max={1000}
          step={1}
          parseValue={parseRequiredLimitNumber}
          rules={{
            ...qpmRules,
            max: 1000,
            required: t('publish:qpm_is_empty')
          }}
        />
      </Flex>
      <Flex alignItems={'center'}>
        <FormLabel flex={'0 0 6.25rem'} alignItems={'center'}>
          {t('common:support.outlink.Max usage points')}
          <QuestionTip
            ml={1}
            label={t('common:support.outlink.Max usage points tip')}
          ></QuestionTip>
        </FormLabel>
        <LimitNumberInput
          control={control}
          name="limit.maxUsagePoints"
          min={-1}
          max={10000000}
          rules={maxUsagePointsRules}
        />
      </Flex>
      <Flex alignItems={'center'}>
        <FormLabel flex={'0 0 6.25rem'} alignItems={'center'}>
          {t('common:expired_time')}
        </FormLabel>
        <Input
          type="datetime-local"
          defaultValue={
            defaultData.limit?.expiredTime
              ? dayjs(defaultData.limit?.expiredTime).format('YYYY-MM-DDTHH:mm')
              : ''
          }
          onChange={(e) => {
            setValue('limit.expiredTime', new Date(e.target.value));
          }}
        />
      </Flex>
    </Flex>
  );
}

export default BasicInfo;
