import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import Avatar from '@fastgpt/web/components/common/Avatar';
import {
  Box,
  Button,
  Flex,
  HStack,
  IconButton,
  Table,
  Tbody,
  Td,
  Th,
  Thead,
  Tr,
  useDisclosure,
  VStack
} from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useUserStore } from '@/web/support/user/useUserStore';
import {
  delLeaveTeam,
  delRemoveMember,
  getTeamMembers,
  type TeamMemberReadItemType,
  postForbidMember,
  postRestoreMember,
  putUpdateMemberNameByManager
} from '@/web/support/user/team/api';
import Tag from '@fastgpt/web/components/common/Tag';
import { useContextSelector } from 'use-context-selector';
import { TeamContext } from './context';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import MyIcon from '@fastgpt/web/components/common/Icon';
import dynamic from 'next/dynamic';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { postSyncMembers } from '@/web/support/user/api';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { format } from 'date-fns/format';
import OrgTags from '@/components/support/user/team/OrgTags';
import SearchInput from '@fastgpt/web/components/common/Input/SearchInput';
import { useCallback, useState, useMemo } from 'react';
import { downloadFetch, getIsMemberSyncMode } from '@/web/common/system/utils';
import { useToast } from '@fastgpt/web/hooks/useToast';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { getInactiveTeamMemberStatusBadge } from '@fastgpt/web/support/user/team/status';
import { type PaginationResponse } from '@fastgpt/global/openapi/api';
import { SingleSelectFilter } from '@fastgpt/web/components/common/TagFilter';
import { useEditTitle } from '@/web/common/hooks/useEditTitle';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';
import MyIconButton from '@fastgpt/web/components/common/Icon/button';
import {
  usePendingLeaveCount,
  usePendingLeaveCountActions
} from '@/web/support/user/team/usePendingLeaveCount';
import type { MemberTransferTarget } from './MemberTransferLeaveModal';

const InviteModal = dynamic(() => import('./Invite/InviteModal'));
const TransferOwnershipModal = dynamic(() => import('./TransferOwnershipModal'));
const MemberTransferLeaveModal = dynamic(() => import('./MemberTransferLeaveModal'));
const PendingLeaveHandoverModal = dynamic(() => import('./PendingLeaveHandoverModal'));

function MemberTable({ Tabs }: { Tabs: React.ReactNode }) {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const { userInfo, initUserInfo } = useUserStore();
  const { feConfigs } = useSystemStore();
  const isSyncMode = getIsMemberSyncMode(feConfigs);

  const { myTeams, onSwitchTeam, refetchTeamSize } = useContextSelector(TeamContext, (v) => v);
  const pendingLeaveCount = usePendingLeaveCount();
  const { invalidatePendingLeaveCount } = usePendingLeaveCountActions();

  const [status, setStatus] = useState<string | undefined>(TeamMemberStatusEnum.active);

  const statusOptions = [
    { label: t('common:All'), value: undefined },
    { label: t('common:user.team.member.active'), value: TeamMemberStatusEnum.active },
    { label: t('account_team:leave'), value: TeamMemberStatusEnum.leave },
    ...(isSyncMode
      ? [{ label: t('account_team:forbidden'), value: TeamMemberStatusEnum.forbidden }]
      : [])
  ];

  const isWecomTeam = useMemo(() => {
    return !!userInfo?.team?.isWecomTeam;
  }, [userInfo?.team?.isWecomTeam]);

  const {
    isOpen: isOpenTransferModal,
    onOpen: onOpenTransferModal,
    onClose: onCloseTransferModal
  } = useDisclosure();

  const {
    isOpen: isOpenHandoverModal,
    onOpen: onOpenHandoverModal,
    onClose: onCloseHandoverModal
  } = useDisclosure();

  // member action
  const [searchKey, setSearchKey] = useState<string>('');
  const statusQueryParams = useMemo(() => {
    // 成员列表不再单列待交接状态，筛选「离开」时合并查询 pendingLeave 与 leave。
    if (status === TeamMemberStatusEnum.leave) {
      return {
        statuses: [TeamMemberStatusEnum.pendingLeave, TeamMemberStatusEnum.leave]
      };
    }
    return { status };
  }, [status]);
  const {
    data: members = [],
    isInitialLoading: loadingMembers,
    refreshList: refetchMemberList,
    ScrollData: MemberScrollData
  } = useScrollPagination<
    any,
    PaginationResponse<TeamMemberReadItemType<{ withOrgs: true; withPermission: true }>>
  >(getTeamMembers, {
    pageSize: 20,
    params: {
      ...statusQueryParams,
      withPermission: true,
      withOrgs: true,
      searchKey
    },
    refreshDeps: [searchKey, status],
    throttleWait: 500,
    debounceWait: 200
  });

  const onRefreshMembers = useCallback(() => {
    refetchMemberList();
    refetchTeamSize();
    void invalidatePendingLeaveCount();
  }, [invalidatePendingLeaveCount, refetchMemberList, refetchTeamSize]);

  const { isOpen: isOpenInvite, onOpen: onOpenInvite, onClose: onCloseInvite } = useDisclosure();
  const [transferLeaveState, setTransferLeaveState] = useState<{
    mode: 'leave' | 'remove';
    member: MemberTransferTarget;
  } | null>(null);

  const { runAsync: onSyncMember, loading: isSyncing } = useRequest(postSyncMembers, {
    onSuccess: onRefreshMembers,
    successToast: t('account_team:sync_member_success'),
    errorToast: t('account_team:sync_member_failed')
  });

  const { runAsync: onLeaveTeam } = useRequest(delLeaveTeam, {
    onSuccess() {
      toast({
        status: 'success',
        title: t('account_team:leave_team_success')
      });
      const nextTeam = myTeams.find((item) => item.teamId !== userInfo?.team.teamId) ?? myTeams[0];
      if (nextTeam) {
        onSwitchTeam(nextTeam.teamId);
      }
    },
    errorToast: t('account_team:user_team_leave_team_failed')
  });

  const { runAsync: onRemoveMember } = useRequest(delRemoveMember, {
    onSuccess() {
      toast({
        status: 'success',
        title: t('account_team:remove_member_success')
      });
      onRefreshMembers();
    },
    onError(err: any) {
      if (err?.statusText === TeamErrEnum.memberStatusChanged) {
        setTransferLeaveState(null);
        onRefreshMembers();
      }
    },
    errorToast: t('common:request_error')
  });

  const { runAsync: onForbidMember } = useRequest(postForbidMember, {
    onSuccess() {
      toast({
        status: 'success',
        title: t('account_team:forbid_success')
      });
      onRefreshMembers();
    },
    onError(err: any) {
      if (err?.statusText === TeamErrEnum.memberStatusChanged) {
        onRefreshMembers();
      }
    },
    errorToast: t('common:request_error')
  });

  const { runAsync: onRestore } = useRequest(postRestoreMember, {
    onSuccess: onRefreshMembers,
    successToast: t('common:Success'),
    errorToast: t('common:user.team.invite.Reject')
  });

  const isLoading = loadingMembers || isSyncing;

  const { EditModal: EditMemberNameModal, onOpenModal: openEditMemberName } = useEditTitle({
    title: t('account_team:edit_member'),
    tip: t('account_team:edit_member_tip'),
    canEmpty: false
  });
  const handleEditMemberName = (tmbId: string, memberName: string) => {
    openEditMemberName({
      defaultVal: memberName,
      onSuccess: (newName: string) => {
        return putUpdateMemberNameByManager(tmbId, newName).then(() => {
          onRefreshMembers();
          if (tmbId === userInfo?.team.tmbId) {
            void initUserInfo();
          }
        });
      },
      onError: (_err) => {
        toast({
          title: '',
          status: 'error'
        });
      }
    });
  };

  return (
    <>
      <Flex
        px={6}
        justify={'space-between'}
        align={['stretch', 'center']}
        flexDirection={['column', 'row']}
        pb={'1rem'}
      >
        <Box w={['100%', 'auto']}>{Tabs}</Box>
        <Flex
          mt={[3, 0]}
          w={['100%', 'auto']}
          flexDirection={['column', 'row']}
          alignItems={['stretch', 'center']}
          gap={2}
        >
          <Flex
            w={['100%', 'auto']}
            flexDirection={['column', 'row']}
            alignItems={'stretch'}
            gap={2}
          >
            <Box w={['100%', '200px']}>
              <SearchInput
                bg={'white'}
                placeholder={t('account_team:search_member')}
                onChange={(e) => setSearchKey(e.target.value)}
              />
            </Box>
            <Box w={['100%', 'auto']}>
              <SingleSelectFilter
                title={t('common:Status')}
                value={status}
                options={statusOptions}
                onChange={setStatus}
              />
            </Box>
          </Flex>
          {userInfo?.team.permission.hasManagePer && isSyncMode && (
            <Button
              w={['100%', 'auto']}
              variant={'primary'}
              size="md"
              borderRadius={'md'}
              leftIcon={<MyIcon name="common/retryLight" w={'16px'} color={'white'} />}
              onClick={() => {
                onSyncMember();
              }}
            >
              {t('account_team:sync_immediately')}
            </Button>
          )}
          {((userInfo?.team.permission.isOwner && !isSyncMode && feConfigs?.teamMode === 'multi') ||
            (userInfo?.team.permission.hasManagePer && !isSyncMode && !isWecomTeam)) && (
            <HStack w={['100%', 'auto']} gap={2}>
              {userInfo?.team.permission.isOwner &&
                !isSyncMode &&
                feConfigs?.teamMode === 'multi' && (
                  <Button
                    w={['100%', 'auto']}
                    flex={['1 1 0', 'initial']}
                    variant={'whitePrimary'}
                    size="md"
                    borderRadius={'md'}
                    onClick={onOpenTransferModal}
                  >
                    {t('account_team:transfer_team_ownership')}
                  </Button>
                )}
              {userInfo?.team.permission.hasManagePer && !isSyncMode && !isWecomTeam && (
                <Button
                  w={['100%', 'auto']}
                  flex={['1 1 0', 'initial']}
                  variant={'primary'}
                  size="md"
                  borderRadius={'md'}
                  leftIcon={<MyIcon name="common/inviteLight" w={'16px'} color={'white'} />}
                  onClick={onOpenInvite}
                >
                  {t('account_team:user_team_invite_member')}
                </Button>
              )}
            </HStack>
          )}
          {userInfo?.team.permission.isOwner && isSyncMode && (
            <Button
              w={['100%', 'auto']}
              variant={'whitePrimary'}
              size="md"
              borderRadius={'md'}
              leftIcon={<MyIcon name="export" w={'16px'} />}
              onClick={() => {
                downloadFetch({
                  url: '/api/proApi/support/user/team/member/export',
                  filename: `${userInfo.team.teamName}-${format(new Date(), 'yyyyMMddHHmmss')}.xlsx`
                });
              }}
            >
              {t('account_team:export_members')}
            </Button>
          )}
          {!userInfo?.team.permission.isOwner && !isSyncMode && !isWecomTeam && (
            <Box w={['100%', 'auto']}>
              <Button
                w={'100%'}
                variant={'whitePrimary'}
                size="md"
                borderRadius={'md'}
                leftIcon={<MyIcon name={'support/account/loginoutLight'} w={'14px'} />}
                onClick={() => {
                  if (!userInfo?.team) return;
                  setTransferLeaveState({
                    mode: 'leave',
                    member: {
                      tmbId: userInfo.team.tmbId,
                      memberName: userInfo.team.memberName,
                      avatar: userInfo.team.avatar
                    }
                  });
                }}
              >
                {t('account_team:user_team_leave_team')}
              </Button>
            </Box>
          )}
        </Flex>
      </Flex>

      {pendingLeaveCount > 0 && (
        <Box px={6} pb={3}>
          <Flex
            bg="primary.50"
            borderRadius="xs"
            px={1}
            py="2px"
            minH="28px"
            alignItems="center"
            gap={1}
            data-testid="pending-leave-banner"
          >
            <Flex w="24px" h="24px" alignItems="center" justifyContent="center" flexShrink={0}>
              <MyIcon name="infoRounded" w="16px" color="myGray.500" />
            </Flex>
            <Box fontSize="14px" fontWeight={500} lineHeight="20px" color="myGray.900">
              {t('account_team:pending_leave_handover_banner', { count: pendingLeaveCount })}
            </Box>
            <Box
              as="button"
              type="button"
              fontSize="14px"
              fontWeight={500}
              lineHeight="20px"
              color="primary.700"
              textDecoration="underline"
              cursor="pointer"
              _hover={{ color: 'primary.600' }}
              onClick={onOpenHandoverModal}
            >
              {t('account_team:go_to_handle')}
            </Box>
          </Flex>
        </Box>
      )}

      <MyBox isLoading={isLoading} flex={['0 0 auto', '1 0 0']} h={['auto', 0]} minH={0}>
        <FixedTableContainer
          scrollContainer={MemberScrollData}
          maxH="none"
          minH={0}
          px={4}
          h={['60dvh', '100%']}
          fontSize={'sm'}
        >
          <Table overflow={'unset'}>
            <Thead>
              <Tr bgColor={'white !important'}>
                <Th borderLeftRadius="6px" bgColor="myGray.100">
                  {t('account_team:user_name')}
                </Th>
                <Th bgColor="myGray.100">{t('common:contact_way')}</Th>
                <Th bgColor="myGray.100" pl={9}>
                  {t('account_team:org')}
                </Th>
                <Th bgColor="myGray.100">{t('account_team:join_update_time')}</Th>
                <Th borderRightRadius="6px" bgColor="myGray.100">
                  {t('common:Action')}
                </Th>
              </Tr>
            </Thead>
            <Tbody>
              {members.map((member) => (
                <Tr key={member.tmbId} overflow={'unset'}>
                  <Td>
                    <HStack>
                      <Avatar src={member.avatar} w={['18px', '22px']} borderRadius={'50%'} />
                      <Box className={'textEllipsis'}>
                        {member.memberName}
                        {(() => {
                          const statusBadge = getInactiveTeamMemberStatusBadge(member.status);
                          if (!statusBadge) return null;
                          return (
                            <Tag ml="2" colorSchema="gray" bg={'myGray.100'} color={'myGray.700'}>
                              {t(statusBadge.labelKey)}
                            </Tag>
                          );
                        })()}
                      </Box>
                    </HStack>
                  </Td>
                  <Td maxW={'300px'}>{member.contact || '-'}</Td>
                  <Td maxWidth="300px">
                    {(() => {
                      return <OrgTags orgs={member.orgs || undefined} type="tag" />;
                    })()}
                  </Td>
                  <Td maxW={'300px'}>
                    <VStack gap={0} align="start">
                      <Box>{format(new Date(member.createTime), 'yyyy-MM-dd HH:mm:ss')}</Box>
                      <Box>
                        {member.updateTime
                          ? format(new Date(member.updateTime), 'yyyy-MM-dd HH:mm:ss')
                          : '-'}
                      </Box>
                    </VStack>
                  </Td>
                  <Td>
                    {(() => {
                      if (!userInfo?.team.permission.hasManagePer) return null;

                      const isSelf = member.tmbId === userInfo?.team.tmbId;
                      const isOwnerMember = member.role === TeamMemberRoleEnum.owner;
                      const isTargetRoot = member.username === 'root';
                      const canEditMemberName =
                        !isSyncMode &&
                        member.status === TeamMemberStatusEnum.active &&
                        (isSelf ||
                          userInfo?.username === 'root' ||
                          (!isOwnerMember && !isTargetRoot));
                      const canManageLifecycle = !isOwnerMember && !isSelf;
                      const canRemoveOrForbid =
                        canManageLifecycle &&
                        member.status === TeamMemberStatusEnum.active &&
                        (!member.permission?.hasManagePer || userInfo?.team.permission.isOwner);
                      const canRestore =
                        canManageLifecycle &&
                        isSyncMode &&
                        member.status === TeamMemberStatusEnum.forbidden;

                      if (canEditMemberName || canRemoveOrForbid) {
                        return (
                          <HStack>
                            {canEditMemberName && (
                              <IconButton
                                aria-label={t('account_team:change_member_name')}
                                icon={<MyIcon name={'edit'} w="1rem" h="1rem" />}
                                variant="ghost"
                                size="xs"
                                minW="auto"
                                h="auto"
                                p={1}
                                color="myGray.500"
                                _hover={{ bg: 'myGray.05', color: 'blue.500' }}
                                _focusVisible={{
                                  outline: '2px solid',
                                  outlineColor: 'primary.500',
                                  outlineOffset: '1px'
                                }}
                                onClick={() =>
                                  handleEditMemberName(member.tmbId, member.memberName)
                                }
                              />
                            )}
                            {canRemoveOrForbid &&
                              (isSyncMode ? (
                                <PopoverConfirm
                                  Trigger={
                                    <Box>
                                      <MyIconButton
                                        icon={'common/trash'}
                                        hoverColor={'red.500'}
                                        hoverBg="red.50"
                                        size={'1rem'}
                                      />
                                    </Box>
                                  }
                                  type="delete"
                                  content={t('account_team:forbidden_tip', {
                                    username: member.memberName
                                  })}
                                  onConfirm={() => onForbidMember(member.tmbId)}
                                />
                              ) : (
                                <MyIconButton
                                  icon={'common/trash'}
                                  hoverColor={'red.500'}
                                  hoverBg="red.50"
                                  size={'1rem'}
                                  onClick={() =>
                                    setTransferLeaveState({
                                      mode: 'remove',
                                      member: {
                                        tmbId: member.tmbId,
                                        memberName: member.memberName,
                                        avatar: member.avatar
                                      }
                                    })
                                  }
                                />
                              ))}
                          </HStack>
                        );
                      }

                      if (canRestore) {
                        return (
                          <PopoverConfirm
                            Trigger={
                              <Box display={'inline-block'}>
                                <MyIconButton
                                  icon={'common/confirm/restoreTip'}
                                  size={'1rem'}
                                  hoverColor={'primary.500'}
                                />
                              </Box>
                            }
                            type="info"
                            content={t('account_team:restore_tip', {
                              username: member.memberName
                            })}
                            onConfirm={() => onRestore(member.tmbId)}
                          />
                        );
                      }

                      return null;
                    })()}
                  </Td>
                </Tr>
              ))}
            </Tbody>
          </Table>
          <EditMemberNameModal size="sm" maxLength={20} />
        </FixedTableContainer>
      </MyBox>

      {isOpenInvite && userInfo?.team?.teamId && <InviteModal onClose={onCloseInvite} />}
      {isOpenTransferModal && (
        <TransferOwnershipModal
          onClose={onCloseTransferModal}
          onSuccess={() => {
            onCloseTransferModal();
            initUserInfo();
            refetchMemberList();
          }}
        />
      )}
      {transferLeaveState && (
        <MemberTransferLeaveModal
          mode={transferLeaveState.mode}
          member={transferLeaveState.member}
          onConfirm={(transferTmbId) =>
            transferLeaveState.mode === 'leave'
              ? onLeaveTeam(transferTmbId)
              : onRemoveMember({
                  tmbId: transferLeaveState.member.tmbId,
                  transferTmbId,
                  action: 'remove'
                })
          }
          onClose={() => setTransferLeaveState(null)}
        />
      )}
      {isOpenHandoverModal && (
        <PendingLeaveHandoverModal
          onClose={onCloseHandoverModal}
          onHandoverComplete={onRefreshMembers}
        />
      )}
    </>
  );
}

export default MemberTable;
