import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import {
  Box,
  Button,
  FormControl,
  FormLabel,
  HStack,
  Input,
  Radio,
  RadioGroup,
  useDisclosure
} from '@chakra-ui/react';
import React from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { deleteUser, updateUser } from '@/web/admin/user/api';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { useToast } from '@fastgpt/web/hooks/useToast';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { checkPasswordRule } from '@fastgpt/global/common/string/password';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { isAccountCancellationAnonymizedUsername } from '@fastgpt/global/support/user/account/cancellation/utils';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';
import {
  SsoPasswordUnavailableTip,
  useAdminEditPasswordAvailability
} from './useAdminPasswordAvailability';
import { ADMIN_USER_EDIT_STATUS_OPTIONS, normalizeAdminUserEditStatus } from '../utils';

type TFormData = {
  username: string;
  password: string;
  status: string;
};

export default function UserEditModal(props: { data: any; getData: any }) {
  const { t } = useSafeTranslation();
  const { isOpen, onOpen, onClose } = useDisclosure();
  const { data, getData } = props;
  const { toast } = useToast();

  const { register, handleSubmit, reset, control } = useForm<TFormData>({
    defaultValues: {
      ...data,
      status: normalizeAdminUserEditStatus(data?.status) ?? '',
      password: ''
    }
  });
  // 优先消费服务端基于绑定表计算的 passwordAvailability / isSsoUser，改名时同步预检目标用户名，
  // 避免前端可填但服务端 updateUser 拒绝的错位。
  // 用 useWatch 而非 watch()，避开 react-hooks/incompatible-library 的缓存告警。
  const watchedUsername = useWatch({ control, name: 'username' });
  const passwordAvailability = useAdminEditPasswordAvailability({
    existingUsername: data.username,
    watchedUsername,
    isSsoUser: data.isSsoUser,
    passwordAvailability: data.passwordAvailability
  });
  const passwordAvailable = passwordAvailability === 'available';
  // 受限账号（SSO 禁用密码或 SaaS 企微）无法通过平台密码完成激活，不允许新进入 inactive；已有状态可原样保留。
  const canMarkInactive = passwordAvailable || data.status === UserStatusEnum.inactive;

  const { runAsync: onSubmit, loading } = useRequest(
    async (formData: TFormData) => {
      return updateUser({
        _id: data._id,
        username: formData.username,
        status: normalizeAdminUserEditStatus(formData.status),
        password: formData.password ? hashStr(formData.password) : undefined
      });
    },
    {
      successToast: '更新成功',
      onSuccess() {
        getData();
        onClose();
      }
    }
  );
  const onSubmitErr = (err: Record<string, any>) => {
    const val = Object.values(err)[0];
    if (!val) return;
    if (val.message) {
      toast({
        status: 'warning',
        title: val.message,
        duration: 3000,
        isClosable: true
      });
    }
  };

  const { runAsync: onDeleteUser } = useRequest(
    () =>
      deleteUser({
        username: data.username
      }),
    {
      successToast: '账号已注销',
      onSuccess() {
        onClose();
        getData();
      }
    }
  );

  return (
    <>
      <Button
        variant={'whiteBase'}
        size={'sm'}
        onClick={() => {
          onOpen();
          reset({
            ...data,
            status: normalizeAdminUserEditStatus(data?.status) ?? '',
            password: ''
          });
        }}
      >
        {t('admin:edit')}
      </Button>

      <MyModal
        isOpen={isOpen}
        onClose={onClose}
        title={'编辑用户'}
        maxW={['90vw', '700px']}
        footer={
          <>
            <Box flex={'1'}>
              {!isAccountCancellationAnonymizedUsername(data.username) && (
                <PopoverConfirm
                  content={`确认注销该账号？会将该用户下关键资源删除，并将用户名修改为 ${data.username}-随机数-delete`}
                  type="delete"
                  onConfirm={onDeleteUser}
                  Trigger={
                    <Button alignSelf={'flex-start'} variant={'dangerFill'}>
                      {t('admin:cancel_account')}
                    </Button>
                  }
                />
              )}
            </Box>
            <Button variant={'whiteBase'} onClick={onClose}>
              {t('admin:close')}
            </Button>
            <Button
              isLoading={loading}
              variant={'primary'}
              onClick={handleSubmit(onSubmit, onSubmitErr)}
            >
              {t('admin:ok')}
            </Button>
          </>
        }
      >
        <FormControl mt={4}>
          <FormLabel htmlFor="username" fontWeight="bold">
            {t('admin:username')}
          </FormLabel>
          <Input {...register('username')} id="username" variant="outline" placeholder="" />
        </FormControl>
        <FormControl mt={4}>
          <FormLabel htmlFor="password" fontWeight="bold">
            {t('admin:password')}
          </FormLabel>
          {passwordAvailable ? (
            <Input
              {...register('password', {
                validate: (val) => {
                  if (!val) return true;
                  if (!checkPasswordRule(val)) {
                    return '密码至少 8 位，且至少包含两种组合：数字、字母或特殊字符';
                  }
                  return true;
                }
              })}
              variant="outline"
              placeholder={t('admin:password_must_be_at_least_8_characters_with_at_least_two_of')}
            />
          ) : (
            <SsoPasswordUnavailableTip reason={passwordAvailability} />
          )}
        </FormControl>
        <FormControl mt={4}>
          <FormLabel mb={0} fontWeight="bold">
            {t('admin:user_status_2')}
          </FormLabel>
          <RadioGroup defaultValue={normalizeAdminUserEditStatus(data?.status) ?? ''}>
            <HStack spacing={6} mt={2}>
              {ADMIN_USER_EDIT_STATUS_OPTIONS.map((option) => (
                <Radio
                  key={option.value}
                  {...register('status')}
                  value={option.value}
                  size="lg"
                  isDisabled={option.value === UserStatusEnum.inactive && !canMarkInactive}
                >
                  {t(option.labelKey)}
                </Radio>
              ))}
            </HStack>
          </RadioGroup>
        </FormControl>
      </MyModal>
    </>
  );
}
