import React, { useCallback } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { Box, Button, Flex, Input } from '@chakra-ui/react';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import Avatar from '@fastgpt/web/components/common/Avatar';
import { postCreateTeam, putUpdateTeam } from '@/web/support/user/team/api';
import type { CreateTeamBodyType } from '@fastgpt/global/openapi/support/user/team/api';
import { DEFAULT_TEAM_AVATAR } from '@fastgpt/global/common/system/constants';
import { useUploadAvatar } from '@fastgpt/web/common/file/hooks/useUploadAvatar';
import { getUploadAvatarPresignedUrl } from '@/web/common/file/api';

export type EditTeamFormDataType = Pick<CreateTeamBodyType, 'name' | 'avatar'> & {
  id?: string;
};

export const defaultForm = {
  name: '',
  avatar: DEFAULT_TEAM_AVATAR
};

function EditModal({
  defaultData = defaultForm,
  onClose,
  onSuccess
}: {
  defaultData?: EditTeamFormDataType;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const { t } = useSafeTranslation();

  const { register, setValue, handleSubmit, control } = useForm<EditTeamFormDataType>({
    defaultValues: defaultData
  });
  const avatar = useWatch({ control, name: 'avatar' });

  const { runAsync: onclickCreate, loading: creating } = useRequest(
    async (data: EditTeamFormDataType) => {
      return postCreateTeam({
        name: data.name,
        ...(data.avatar !== undefined ? { avatar: data.avatar } : {})
      });
    },
    {
      onSuccess() {
        onSuccess();
        onClose();
      },
      successToast: t('common:create_success'),
      errorToast: t('common:create_failed')
    }
  );

  const { runAsync: onclickUpdate, loading: updating } = useRequest(
    async (data: EditTeamFormDataType) => {
      if (!data.id) return Promise.resolve('');
      return putUpdateTeam({
        name: data.name,
        avatar: data.avatar
      });
    },
    {
      onSuccess() {
        onSuccess();
        onClose();
      },
      successToast: t('common:update_success'),
      errorToast: t('common:update_failed')
    }
  );

  const afterUploadAvatar = useCallback(
    (avatar: string) => {
      setValue('avatar', avatar);
    },
    [setValue]
  );
  const { Component: AvatarUploader, handleFileSelectorOpen } = useUploadAvatar(
    getUploadAvatarPresignedUrl,
    {
      onSuccess: afterUploadAvatar
    }
  );

  return (
    <MyModal
      isOpen
      onClose={onClose}
      title={defaultData.id ? t('user:team.Update Team') : t('user:team.Create Team')}
      footer={
        !!defaultData.id ? (
          <>
            <Button variant={'whiteBase'} onClick={onClose}>
              {t('common:Close')}
            </Button>
            <Button isLoading={updating} onClick={handleSubmit((data) => onclickUpdate(data))}>
              {t('common:Confirm')}
            </Button>
          </>
        ) : (
          <Button
            w={'100%'}
            isLoading={creating}
            onClick={handleSubmit((data) => onclickCreate(data))}
          >
            {t('common:comfirn_create')}
          </Button>
        )
      }
    >
      <Box color={'myGray.800'} fontWeight={'bold'}>
        {t('common:avatar_and_name')}
      </Box>
      <AvatarUploader />
      <Flex mt={3} alignItems={'center'}>
        <MyTooltip label={t('common:set_avatar')}>
          <Avatar
            flexShrink={0}
            src={avatar}
            w={['28px', '32px']}
            h={['28px', '32px']}
            cursor={'pointer'}
            borderRadius={'md'}
            onClick={handleFileSelectorOpen}
          />
        </MyTooltip>
        <Input
          flex={1}
          ml={4}
          autoFocus
          bg={'myWhite.600'}
          maxLength={100}
          placeholder={t('user:team.Team Name')}
          {...register('name', {
            required: t('common:please_input_name')
          })}
        />
      </Flex>
    </MyModal>
  );
}

export default React.memo(EditModal);
