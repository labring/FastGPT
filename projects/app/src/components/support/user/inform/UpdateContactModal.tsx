import React, { useState } from 'react';
import { Box, Flex, Input, Button } from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useTranslation } from 'next-i18next';
import { useForm, useWatch } from 'react-hook-form';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { updateContact, updateNotificationAccount } from '@/web/support/user/api';
import { useSendCode } from '@/web/support/user/hooks/useSendCode';
import { useUserStore } from '@/web/support/user/useUserStore';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { VerificationCodeTypeEnum } from '@fastgpt/global/support/user/account/verification/constants';

type FormType = {
  contact: string;
  verifyCode: string;
};

const UpdateContactModal = ({
  onClose,
  mode
}: {
  onClose: () => void;
  mode: 'contact' | 'notification_account';
}) => {
  const { t } = useTranslation();
  const { userInfo, initUserInfo } = useUserStore();
  const { feConfigs } = useSystemStore();
  const isTeam = mode === 'notification_account';
  const boundAccount = isTeam ? userInfo?.team.notificationAccount : userInfo?.contact;
  const canBind = !!feConfigs.bind_notification_method?.length;

  const { register, handleSubmit, control } = useForm<FormType>({
    defaultValues: {
      contact: '',
      verifyCode: ''
    }
  });

  const [account, verifyCode] = useWatch({ control, name: ['contact', 'verifyCode'] });

  const { runAsync: onSubmit, loading: isLoading } = useRequest(
    async (data: FormType) => {
      if (mode === 'contact') {
        await updateContact(data);
      } else {
        await updateNotificationAccount({
          account: data.contact,
          verifyCode: data.verifyCode
        });
      }
      await initUserInfo();
    },
    {
      onSuccess: onClose,
      successToast: t('common:support.user.info.bind_notification_success'),
      errorToast: t('common:support.user.info.bind_notification_error')
    }
  );

  const [confirmingUnbind, setConfirmingUnbind] = useState(false);
  const { run: unbind, loading: unbinding } = useRequest(
    async () => {
      if (isTeam) {
        await updateNotificationAccount({ account: null });
      } else {
        await updateContact({ contact: null });
      }
      await initUserInfo();
    },
    {
      onSuccess: onClose,
      successToast: t('account_info:notification_unbound_success')
    }
  );
  const { SendCodeBox } = useSendCode({
    type: VerificationCodeTypeEnum.bindNotification,
    purpose: 'bindNotification'
  });

  if (confirmingUnbind && boundAccount) {
    const cancelUnbind = () => setConfirmingUnbind(false);
    return (
      <MyModal
        isOpen
        isCentered
        onClose={unbinding ? undefined : cancelUnbind}
        title={
          isTeam ? t('account_info:unbind_team_title') : t('account_info:unbind_personal_title')
        }
        borderRadius="10px"
        footer={
          <>
            <Button size="sm" variant="whiteBase" isDisabled={unbinding} onClick={cancelUnbind}>
              {t('common:Cancel')}
            </Button>
            <Button size="sm" variant="dangerFill" isLoading={unbinding} onClick={() => unbind()}>
              {t('account_info:notification_unbind')}
            </Button>
          </>
        }
      >
        <Box overflowWrap="anywhere">
          {isTeam
            ? t('account_info:unbind_team_hint', { account: boundAccount })
            : t('account_info:unbind_personal_hint', { account: boundAccount })}
        </Box>
      </MyModal>
    );
  }

  const placeholder = feConfigs?.bind_notification_method
    ?.map((item) => {
      switch (item) {
        case 'email':
          return t('common:support.user.login.Email');
        case 'phone':
          return t('common:support.user.login.Phone number');
      }
    })
    .join('/');

  const accountLabel = boundAccount
    ? t('account_info:new_notification_contact')
    : isTeam
      ? t('common:user.Account')
      : t('common:contact_way');

  return (
    <MyModal
      isOpen
      isCentered
      onClose={onClose}
      title={
        isTeam ? t('account_team:team_notifications') : t('account_info:personal_notifications')
      }
      borderRadius="10px"
      footer={
        <>
          <Button variant="whiteBase" size="sm" onClick={onClose}>
            {canBind ? t('common:Cancel') : t('common:Close')}
          </Button>
          {canBind && (
            <Button
              variant="primary"
              size="sm"
              isLoading={isLoading}
              isDisabled={!account || !verifyCode}
              onClick={handleSubmit((data) => onSubmit(data))}
            >
              {t('common:Confirm')}
            </Button>
          )}
        </>
      }
    >
      {boundAccount ? (
        <Flex align="center" gap={3} px={3} py={2.5} bg="myGray.50" borderRadius="md">
          <Box flex={1} minW={0}>
            <Box fontSize="xs" color="myGray.500" mb={0.5}>
              {t('account_info:current_notification_contact')}
            </Box>
            <Box overflowWrap="anywhere" fontWeight={500}>
              {boundAccount}
            </Box>
          </Box>
          <Button
            variant="link"
            size="sm"
            color="red.600"
            px={0}
            isDisabled={isLoading}
            onClick={() => setConfirmingUnbind(true)}
          >
            {t('account_info:notification_unbind')}
          </Button>
        </Flex>
      ) : (
        <Box color="myGray.500" fontSize="sm">
          {t('common:support.user.info.bind_notification_hint')}
        </Box>
      )}
      {canBind && (
        <Flex direction="column" gap={4} mt={5}>
          <Box>
            <Box as="label" htmlFor="notification-contact" display="block" mb={2} fontWeight={500}>
              {accountLabel}
            </Box>
            <Input
              id="notification-contact"
              size="sm"
              {...register('contact', { required: true })}
              placeholder={placeholder}
            />
          </Box>
          <Box>
            <Box as="label" htmlFor="notification-code" display="block" mb={2} fontWeight={500}>
              {t('common:support.user.info.verification_code')}
            </Box>
            <Box position="relative">
              <Input
                id="notification-code"
                size="sm"
                pr="100px"
                {...register('verifyCode', { required: true })}
                placeholder={t('common:support.user.captcha_placeholder')}
              />
              <SendCodeBox username={account} top="50%" transform="translateY(-50%)" />
            </Box>
          </Box>
        </Flex>
      )}
    </MyModal>
  );
};

export default UpdateContactModal;
