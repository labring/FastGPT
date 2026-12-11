import { putGroupChangeOwner } from '@/web/support/user/team/group/api';
import { Box, Flex, HStack, Input, Button, useDisclosure, Checkbox } from '@chakra-ui/react';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import React, { useState } from 'react';
import { type MemberGroupListItemType } from '@fastgpt/global/support/permission/memberGroup/type';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { type Omit } from '@fastgpt/web/components/common/DndDrag';
import { getTeamMembers, type TeamMemberReadItemType } from '@/web/support/user/team/api';
import { type PaginationResponse } from '@fastgpt/global/openapi/api';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';

export function ChangeOwnerModal({
  group,
  onSuccess,
  onClose
}: {
  group: MemberGroupListItemType<true>;
  onSuccess: () => void;
  onClose: () => void;
}) {
  const { t } = useSafeTranslation();

  const [searchKey, setSearchKey] = React.useState('');

  const { data: members = [], ScrollData: MemberScrollData } = useScrollPagination<
    any,
    PaginationResponse<TeamMemberReadItemType<{ withGroupRole: true }>>
  >(getTeamMembers, {
    pageSize: 20,
    params: {
      status: TeamMemberStatusEnum.active,
      searchKey
    },
    refreshDeps: [searchKey],
    debounceWait: 200,
    throttleWait: 500
  });
  const activeMembers = members.filter((item) => item.status === TeamMemberStatusEnum.active);

  const {
    isOpen: isOpenMemberListMenu,
    onClose: onCloseMemberListMenu,
    onOpen: onOpenMemberListMenu
  } = useDisclosure();

  const [selectedMember, setSelectedMember] = useState<Omit<
    TeamMemberReadItemType,
    'permission' | 'teamId'
  > | null>(null);

  const [keepAdmin, setKeepAdmin] = useState(true);

  const { runAsync: onTransfer, loading } = useRequest(
    (tmbId: string) => putGroupChangeOwner(group._id, tmbId),
    {
      onSuccess: () => Promise.all([onClose(), onSuccess()]),
      successToast: t('common:permission.change_owner_success'),
      errorToast: t('common:permission.change_owner_failed')
    }
  );

  const onConfirm = async () => {
    if (!selectedMember) {
      return;
    }
    await onTransfer(selectedMember.tmbId);
  };

  return (
    <MyModal
      isOpen
      onClose={onClose}
      title={t('common:permission.change_owner')}
      footer={
        <>
          <Button onClick={onClose} variant={'whiteBase'}>
            {t('common:Cancel')}
          </Button>
          <Button isLoading={loading} isDisabled={!selectedMember} onClick={onConfirm}>
            {t('common:Confirm')}
          </Button>
        </>
      }
    >
      <HStack>
        <Avatar src={group?.avatar} w={'1.75rem'} borderRadius={'md'} />
        <Box>{group?.name}</Box>
      </HStack>
      <Flex mt={4} justify="start" flexDirection="column">
        <Box fontSize="14px" fontWeight="500" color="myGray.900">
          {t('common:permission.change_owner_to')}
        </Box>
        <Flex mt="4" alignItems="center" position={'relative'}>
          {selectedMember && (
            <Avatar
              src={selectedMember.avatar}
              w={'20px'}
              borderRadius={'md'}
              position="absolute"
              left={3}
            />
          )}
          <Input
            placeholder={t('common:permission.change_owner_placeholder')}
            value={searchKey}
            onChange={(e) => {
              setSearchKey(e.target.value);
              setSelectedMember(null);
            }}
            onFocus={() => {
              onOpenMemberListMenu();
              setSelectedMember(null);
            }}
            {...(selectedMember && { pl: '10' })}
          />
        </Flex>
        {isOpenMemberListMenu && activeMembers.length > 0 && (
          <Flex
            mt={2}
            w={'100%'}
            flexDirection={'column'}
            gap={2}
            p={1}
            boxShadow="lg"
            bg="white"
            borderRadius="md"
            zIndex={10}
            maxH={'300px'}
            overflow={'auto'}
          >
            <MemberScrollData>
              {activeMembers.map((item) => (
                <Box
                  key={item.tmbId}
                  p="2"
                  _hover={{ bg: 'myGray.100' }}
                  mx="1"
                  borderRadius="md"
                  cursor={'pointer'}
                  onClickCapture={() => {
                    setSearchKey(item.memberName);
                    setSelectedMember(item);
                    onCloseMemberListMenu();
                  }}
                >
                  <Flex align="center">
                    <Avatar src={item.avatar} w="1.25rem" />
                    <Box ml="2">{item.memberName}</Box>
                  </Flex>
                </Box>
              ))}
            </MemberScrollData>
          </Flex>
        )}

        <Box mt="4">
          <Checkbox
            isChecked={keepAdmin}
            onChange={(e) => {
              setKeepAdmin(e.target.checked);
            }}
          >
            {t('account_team:retain_admin_permissions')}
          </Checkbox>
        </Box>
      </Flex>
    </MyModal>
  );
}

export default ChangeOwnerModal;
