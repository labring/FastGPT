import { publishFormStyles, requiredTextRules } from '@/web/core/app/constants';
import React from 'react';
import { Flex, Box, Button, Input, Link } from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import type { FeishuAppType, OutLinkEditType } from '@fastgpt/global/support/outLink/type';
import { useTranslation } from 'next-i18next';
import { useForm } from 'react-hook-form';
import { createShareChat, updateShareChat } from '@/web/support/outLink/api';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import BasicInfo from '../components/BasicInfo';
import { getDocPath } from '@/web/common/system/doc';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import MyIcon from '@fastgpt/web/components/common/Icon';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';

const FeiShuEditModal = ({
  appId,
  defaultData,
  onClose,
  onCreate,
  onEdit,
  isEdit = false
}: {
  appId: string;
  defaultData: OutLinkEditType<FeishuAppType>;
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
    (e: Omit<OutLinkEditType<FeishuAppType>, 'appId' | 'type'>) =>
      createShareChat({
        ...e,
        appId,
        type: PublishChannelEnum.feishu,
        app: {
          appId: e?.app?.appId?.trim() ?? '',
          appSecret: e.app?.appSecret?.trim() ?? '',
          encryptKey: e.app?.encryptKey?.trim()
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
            appId: e?.app?.appId?.trim() ?? '',
            appSecret: e.app?.appSecret?.trim() ?? '',
            encryptKey: e.app?.encryptKey?.trim()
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
      title={isEdit ? t('publish:edit_feishu_bot') : t('publish:new_feishu_bot')}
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
            <Box color="myGray.600">{t('publish:feishu_api')}</Box>
            {feConfigs?.docUrl && (
              <Link
                href={getDocPath('/guide/build/publish/feishu')}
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
              App ID
            </FormLabel>
            <Input
              isInvalid={!!errors.app?.appId}
              placeholder={t('common:core.module.http.AppId')}
              {...register('app.appId', requiredTextRules)}
            />
          </Flex>
          <Flex alignItems={'center'}>
            <FormLabel flex={'0 0 6.25rem'} required>
              App Secret
            </FormLabel>
            <Input
              isInvalid={!!errors.app?.appSecret}
              placeholder={'App Secret'}
              {...register('app.appSecret', requiredTextRules)}
            />
          </Flex>
          <Flex alignItems={'center'}>
            <FormLabel flex={'0 0 6.25rem'}>Encrypt Key</FormLabel>
            <Input placeholder="Encrypt Key" {...register('app.encryptKey')} />
          </Flex>
        </Flex>
      </Flex>
    </MyModal>
  );
};

export default FeiShuEditModal;
