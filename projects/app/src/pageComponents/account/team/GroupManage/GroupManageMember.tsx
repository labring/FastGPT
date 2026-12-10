import { Box, ModalBody, Flex, Button, ModalFooter, Grid, HStack } from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/common/MyModal';
import MyIcon from '@fastgpt/web/components/common/Icon';
import Avatar from '@fastgpt/web/components/common/Avatar';
import Tag from '@fastgpt/web/components/common/Tag';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import React, { useMemo, useState } from 'react';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { putUpdateGroup } from '@/web/support/user/team/group/api';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { type TeamMemberListGroupRoleReadType } from '@fastgpt/global/openapi/support/user/team/member/api';
import { useUserStore } from '@/web/support/user/useUserStore';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { DEFAULT_TEAM_AVATAR } from '@fastgpt/global/common/system/constants';
import SearchInput from '@fastgpt/web/components/common/Input/SearchInput';
import { type MemberGroupListItemType } from '@fastgpt/global/support/permission/memberGroup/type';
import { getTeamMembers, type TeamMemberReadItemType } from '@/web/support/user/team/api';
import { type PaginationResponse } from '@fastgpt/global/openapi/api';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import MemberItemCard from '@/components/support/permission/MemberManager/MemberItemCard';
import TeamMemberEditLoader from '../TeamMemberEditLoader';
import MyBox from '@fastgpt/web/components/common/MyBox';

export type GroupMemberSelectedType = {
  name: string;
  tmbId: string;
  avatar: string;
  role: `${GroupMemberRole}` | typeof UNKNOWN_ENUM_VALUE;
};

/** 检查群组编辑视图中是否存在未识别的跨版本角色；存在时禁止全量替换提交，防止未知角色被静默降级为普通成员。 */
export const hasUnknownGroupMemberRole = (
  members: readonly { groupRole?: TeamMemberListGroupRoleReadType; role?: string }[]
) =>
  members.some((item) => item.groupRole === UNKNOWN_ENUM_VALUE || item.role === UNKNOWN_ENUM_VALUE);

type GroupEditContentProps = {
  group: MemberGroupListItemType<true>;
  initialMembers: TeamMemberReadItemType<{
    withOrgs: true;
    withPermission: true;
    withGroupRole: true;
  }>[];
  onClose: () => void;
  onSuccess: () => void;
};

// 1. Owner can not be deleted, toast
// 2. Owner/Admin can manage members
// 3. Owner can add/remove admins
function GroupEditModalContent({
  group,
  initialMembers,
  onClose,
  onSuccess
}: GroupEditContentProps) {
  const { t } = useSafeTranslation();
  const { userInfo } = useUserStore();
  const { toast } = useToast();

  const [searchKey, setSearchKey] = useState('');
  const [selected, setSelected] = useState<GroupMemberSelectedType[]>(() =>
    initialMembers.map((item) => ({
      name: item.memberName,
      tmbId: item.tmbId,
      avatar: item.avatar,
      role: item.groupRole ?? GroupMemberRole.member
    }))
  );
  const containsUnknownGroupRole = useMemo(
    () => hasUnknownGroupMemberRole(initialMembers) || hasUnknownGroupMemberRole(selected),
    [initialMembers, selected]
  );

  const {
    data: allMembers = [],
    ScrollData: MemberScrollData,
    isInitialLoading
  } = useScrollPagination<
    any,
    PaginationResponse<TeamMemberReadItemType<{ withOrgs: true; withPermission: true }>>
  >(getTeamMembers, {
    pageSize: 20,
    params: {
      status: 'active',
      withOrgs: true,
      searchKey
    },
    throttleWait: 500,
    debounceWait: 200,
    refreshDeps: [searchKey]
  });

  const [hoveredMemberId, setHoveredMemberId] = useState<string>();

  const { runAsync: onUpdate, loading: isLoadingUpdate } = useRequest(
    async () => {
      if (!group._id || containsUnknownGroupRole) return;

      const writableMembers = selected.filter(
        (item): item is GroupMemberSelectedType & { role: `${GroupMemberRole}` } =>
          item.role !== UNKNOWN_ENUM_VALUE
      );
      if (writableMembers.length !== selected.length) return;

      return putUpdateGroup({
        groupId: group._id,
        memberList: writableMembers
      });
    },
    {
      onSuccess: () => Promise.all([onClose(), onSuccess()])
    }
  );

  const isSelected = (memberId: string) => {
    return selected.find((item) => item.tmbId === memberId);
  };

  const myRole = useMemo(() => {
    if (userInfo?.team.permission.hasManagePer) {
      return 'owner';
    }
    return (
      initialMembers.find((item) => item.tmbId === userInfo?.team.tmbId)?.groupRole ?? 'member'
    );
  }, [initialMembers, userInfo]);

  const handleToggleSelect = (memberId: string) => {
    if (selected.find((item) => item.tmbId === memberId)?.role === UNKNOWN_ENUM_VALUE) {
      return;
    }

    if (
      myRole === 'owner' &&
      memberId === initialMembers.find((item) => item.groupRole === 'owner')?.tmbId
    ) {
      toast({
        title: t('user:team.group.toast.can_not_delete_owner'),
        status: 'error'
      });
      return;
    }

    if (
      myRole === 'admin' &&
      selected.find((item) => String(item.tmbId) === memberId)?.role !== 'member'
    ) {
      return;
    }

    if (isSelected(memberId)) {
      setSelected(selected.filter((item) => item.tmbId !== memberId));
    } else {
      const member = allMembers.find((m) => m.tmbId === memberId);
      if (!member) return;
      setSelected([
        ...selected,
        {
          name: member.memberName,
          avatar: member.avatar,
          tmbId: member.tmbId,
          role: 'member'
        }
      ]);
    }
  };

  const handleToggleAdmin = (memberId: string) => {
    if (myRole === 'owner' && isSelected(memberId)) {
      const currentRole = selected.find((item) => item.tmbId === memberId)?.role;
      if (currentRole === UNKNOWN_ENUM_VALUE) return;
      const nextRole = currentRole === 'admin' ? 'member' : 'admin';
      setSelected(
        selected.map((item) => (item.tmbId === memberId ? { ...item, role: nextRole } : item))
      );
    }
  };

  return (
    <>
      <ModalBody flex={1}>
        <Grid
          border="1px solid"
          borderColor="myGray.200"
          borderRadius="0.5rem"
          gridTemplateColumns="1fr 1fr"
          h={'100%'}
        >
          <Flex flexDirection="column" p="4" overflowY={'auto'} overflowX={'hidden'}>
            <SearchInput
              placeholder={t('user:search_user')}
              fontSize="sm"
              bg={'myGray.50'}
              onChange={(e) => {
                setSearchKey(e.target.value);
              }}
            />
            <MyBox
              isLoading={isInitialLoading}
              position={'relative'}
              overflow={'hidden'}
              mt={3}
              flex={1}
              minH={0}
            >
              <MemberScrollData>
                {allMembers.map((member) => {
                  return (
                    <MemberItemCard
                      avatar={member.avatar}
                      key={member.tmbId}
                      name={member.memberName}
                      onChange={() => handleToggleSelect(member.tmbId)}
                      isChecked={!!isSelected(member.tmbId)}
                      orgs={member.orgs}
                    />
                  );
                })}
              </MemberScrollData>
            </MyBox>
          </Flex>
          <Flex borderLeft="1px" borderColor="myGray.200" flexDirection="column" p="4" h={'100%'}>
            <Box mt={2} mb={3}>
              {t('common:chosen') + ': ' + selected.length}
            </Box>
            <Box flex={'1 0 0'} h={0} overflow={'auto'}>
              {selected.map((member) => {
                return (
                  <HStack
                    onMouseEnter={() => setHoveredMemberId(member.tmbId)}
                    onMouseLeave={() => setHoveredMemberId(undefined)}
                    justifyContent="space-between"
                    py="2"
                    px={3}
                    borderRadius={'md'}
                    key={member.tmbId + member.role}
                    _hover={{ bg: 'myGray.50' }}
                    _notLast={{ mb: 2 }}
                  >
                    <HStack>
                      <Avatar src={member.avatar} w="1.5rem" borderRadius={'md'} />
                      <Box>{member.name}</Box>
                    </HStack>
                    <Box mr="auto">
                      {(() => {
                        if (member.role === 'owner') {
                          return (
                            <Tag ml={2} colorSchema="gray">
                              {t('user:team.group.role.owner')}
                            </Tag>
                          );
                        } else if (member.role === 'admin') {
                          return (
                            <Tag ml={2} mr="auto">
                              {t('user:team.group.role.admin')}
                              {myRole === 'owner' && (
                                <MyIcon
                                  ml={1}
                                  name={'common/closeLight'}
                                  w={'1rem'}
                                  cursor={'pointer'}
                                  _hover={{ color: 'red.600' }}
                                  onClick={() => handleToggleAdmin(member.tmbId)}
                                />
                              )}
                            </Tag>
                          );
                        } else if (member.role === UNKNOWN_ENUM_VALUE) {
                          return (
                            <Tag ml={2} colorSchema="gray">
                              {t('common:UnKnow')}
                            </Tag>
                          );
                        } else if (member.role === 'member') {
                          return (
                            myRole === 'owner' &&
                            hoveredMemberId === member.tmbId && (
                              <Tag
                                ml={2}
                                colorSchema="yellow"
                                cursor={'pointer'}
                                onClick={() => handleToggleAdmin(member.tmbId)}
                              >
                                {t('user:team.group.set_as_admin')}
                              </Tag>
                            )
                          );
                        }
                      })()}
                    </Box>
                    {member.role !== UNKNOWN_ENUM_VALUE &&
                      (myRole === 'owner' || (myRole === 'admin' && member.role === 'member')) && (
                        <MyIcon
                          name={'common/closeLight'}
                          w={'1rem'}
                          cursor={'pointer'}
                          _hover={{ color: 'red.600' }}
                          onClick={() => handleToggleSelect(member.tmbId)}
                        />
                      )}
                  </HStack>
                );
              })}
            </Box>
          </Flex>
        </Grid>
      </ModalBody>
      <ModalFooter>
        <Button variant={'whiteBase'} mr={3} onClick={onClose}>
          {t('common:Close')}
        </Button>
        <Button
          isLoading={isLoadingUpdate}
          isDisabled={containsUnknownGroupRole}
          onClick={onUpdate}
        >
          {t('common:Save')}
        </Button>
      </ModalFooter>
    </>
  );
}

function GroupEditModal({
  onClose,
  group,
  onSuccess
}: {
  onClose: () => void;
  group: MemberGroupListItemType<true>;
  onSuccess: () => void;
}) {
  const { t } = useSafeTranslation();
  const groupId = useMemo(() => String(group._id), [group._id]);

  return (
    <MyModal
      onClose={onClose}
      title={t('user:team.group.manage_member')}
      iconSrc={group?.avatar ?? DEFAULT_TEAM_AVATAR}
      iconColor="primary.600"
      minW="800px"
      h={'100%'}
      isCentered
    >
      <TeamMemberEditLoader key={groupId} params={{ groupId }}>
        {(groupMembers) => (
          <GroupEditModalContent
            group={group}
            initialMembers={groupMembers as GroupEditContentProps['initialMembers']}
            onClose={onClose}
            onSuccess={onSuccess}
          />
        )}
      </TeamMemberEditLoader>
    </MyModal>
  );
}

export default GroupEditModal;
