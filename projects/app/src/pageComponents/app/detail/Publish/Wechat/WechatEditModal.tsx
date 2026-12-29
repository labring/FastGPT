import {
  maxUsagePointsRules,
  publishFormStyles,
  requiredTextRules
} from '@/web/core/app/constants';
import LimitNumberInput from '@/components/support/outLink/LimitNumberInput';
import QpmField from '../components/QpmField';
import React from 'react';
import { Button, Flex, Grid, Input } from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import type { OutLinkEditType } from '@fastgpt/global/support/outLink/type';
import { useTranslation } from 'next-i18next';
import { useForm } from 'react-hook-form';
import { createShareChat, updateShareChat } from '@/web/support/outLink/api';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';

const WechatEditModal = ({
  appId,
  defaultData,
  onClose,
  onCreate,
  onEdit,
  isEdit = false
}: {
  appId: string;
  defaultData: Omit<OutLinkEditType, 'app'>;
  onClose: () => void;
  onCreate: () => Promise<unknown>;
  onEdit: () => void;
  isEdit?: boolean;
}) => {
  const { t } = useTranslation();
  const {
    control,
    register,
    handleSubmit,
    formState: { errors }
  } = useForm({
    defaultValues: defaultData
  });

  const { runAsync: onclickCreate, loading: creating } = useRequest(
    (e) =>
      createShareChat({
        ...e,
        appId,
        type: PublishChannelEnum.wechat
      }),
    {
      errorToast: t('common:create_failed'),
      successToast: t('common:create_success'),
      onSuccess: async () => {
        await onCreate();
        onClose();
      }
    }
  );

  const { runAsync: onclickUpdate, loading: updating } = useRequest(
    (e) => updateShareChat(e, defaultData.limit),
    {
      errorToast: t('common:update_failed'),
      successToast: t('common:update_success'),
      onSuccess: () => {
        onEdit();
        onClose();
      }
    }
  );

  return (
    <MyModal
      title={isEdit ? t('publish:wechat.edit') : t('publish:wechat.create')}
      size="md"
      onClose={onClose}
      sx={publishFormStyles}
      footer={
        <>
          <Button variant={'whiteBase'} onClick={onClose}>
            {t('common:Close')}
          </Button>
          <Button
            isLoading={creating || updating}
            onClick={handleSubmit((data) => (isEdit ? onclickUpdate(data) : onclickCreate(data)))}
          >
            {t('common:Confirm')}
          </Button>
        </>
      }
    >
      <Grid gridTemplateColumns={'1fr'} gap={4}>
        <Flex flexDir={'column'} gap={2}>
          <FormLabel required>{t('common:Name')}</FormLabel>
          <Input
            isInvalid={!!errors.name}
            placeholder={t('publish:wechat.name_placeholder')}
            maxLength={100}
            {...register('name', requiredTextRules)}
          />
        </Flex>

        <QpmField initialQpm={defaultData.limit?.QPM}>
          {(props) => <LimitNumberInput control={control} {...props} />}
        </QpmField>
        <Flex flexDir={'column'} gap={2}>
          <FormLabel>
            {t('common:support.outlink.Max usage points')}
            <QuestionTip ml={1} label={t('common:support.outlink.Max usage points tip')} />
          </FormLabel>
          <LimitNumberInput
            control={control}
            name="limit.maxUsagePoints"
            rules={{ ...maxUsagePointsRules, required: false }}
          />
        </Flex>
      </Grid>
    </MyModal>
  );
};

export default WechatEditModal;
