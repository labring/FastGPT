import { publishFormStyles, requiredTextRules } from '@/web/core/app/constants';
import React from 'react';
import { Flex, Box, Button, Input, Link } from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import type { DingtalkAppType, OutLinkEditType } from '@fastgpt/global/support/outLink/type';
import { useTranslation } from 'next-i18next';
import { useForm } from 'react-hook-form';
import { createShareChat, updateShareChat } from '@/web/support/outLink/api';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import BasicInfo from '../components/BasicInfo';
import { getDocPath } from '@/web/common/system/doc';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import MyIcon from '@fastgpt/web/components/common/Icon';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';

const DingTalkEditModal = ({
  appId,
  defaultData,
  onClose,
  onCreate,
  onEdit,
  isEdit = false
}: {
  appId: string;
  defaultData: OutLinkEditType<DingtalkAppType>;
  onClose: () => void;
  onCreate: (id: string) => void;
  onEdit: () => void;
  isEdit?: boolean;
}) => {
  const { t } = useTranslation();
  const {
    control,
    register,
    setValue,
    formState: { errors },
    handleSubmit: submitShareChat
  } = useForm({
    defaultValues: defaultData
  });

  const { runAsync: onclickCreate, loading: creating } = useRequest(
    (e: Omit<OutLinkEditType<DingtalkAppType>, 'appId' | 'type'>) =>
      createShareChat({
        ...e,
        appId,
        type: PublishChannelEnum.dingtalk,
        app: {
          clientId: e?.app?.clientId?.trim() ?? '',
          clientSecret: e.app?.clientSecret?.trim() ?? ''
        }
      }),
    {
      errorToast: t('common:create_failed'),
      successToast: t('common:create_success'),
      onSuccess: onCreate
    }
  );

  const { runAsync: onclickUpdate, loading: updating } = useRequest(
    (e) =>
      updateShareChat(
        {
          ...e,
          app: {
            clientId: e?.app?.clientId?.trim() ?? '',
            clientSecret: e.app?.clientSecret?.trim() ?? ''
          }
        },
        defaultData.limit
      ),
    {
      errorToast: t('common:update_failed'),
      successToast: t('common:update_success'),
      onSuccess: onEdit
    }
  );

  const { feConfigs } = useSystemStore();

  return (
    <MyModal
      title={
        isEdit ? t('publish:dingtalk.edit_modal_title') : t('publish:dingtalk.create_modal_title')
      }
      size="lg"
      onClose={onClose}
      sx={publishFormStyles}
      footer={
        <>
          <Button variant={'whiteBase'} onClick={onClose}>
            {t('common:Close')}
          </Button>
          <Button
            isLoading={creating || updating}
            onClick={submitShareChat((data) =>
              isEdit ? onclickUpdate(data) : onclickCreate(data)
            )}
          >
            {t('common:Confirm')}
          </Button>
        </>
      }
    >
      <Flex direction={['column', 'row']} gap={6}>
        <Box flex={1} minW={0} pr={[0, 6]} borderRight={['none', 'base']}>
          <BasicInfo
            control={control}
            errors={errors}
            register={register}
            setValue={setValue}
            defaultData={defaultData}
          />
        </Box>
        <Flex flex={1} minW={0} flexDirection="column" gap={6}>
          <Flex alignItems="center">
            <Box color="myGray.600">{t('publish:dingtalk.api')}</Box>
            {feConfigs?.docUrl && (
              <Link
                href={getDocPath('/guide/build/publish/dingtalk')}
                target={'_blank'}
                ml={2}
                color={'primary.500'}
                fontSize={'sm'}
              >
                <Flex alignItems={'center'}>
                  <MyIcon w={'17px'} h={'17px'} name="book" mr="1" />
                  {t('common:read_doc')}
                </Flex>
              </Link>
            )}
          </Flex>
          <Flex alignItems={'center'}>
            <FormLabel flex={'0 0 6.25rem'} required>
              Client ID
            </FormLabel>
            <Input
              isInvalid={!!errors.app?.clientId}
              placeholder={'Client ID'}
              {...register('app.clientId', requiredTextRules)}
            />
          </Flex>
          <Flex alignItems={'center'}>
            <FormLabel flex={'0 0 6.25rem'} required>
              Client Secret
            </FormLabel>
            <Input
              isInvalid={!!errors.app?.clientSecret}
              placeholder={'Client Secret'}
              {...register('app.clientSecret', requiredTextRules)}
            />
          </Flex>
        </Flex>
      </Flex>
    </MyModal>
  );
};

export default DingTalkEditModal;
