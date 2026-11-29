import React, { useMemo, useRef, useState } from 'react';
import { Box, Button, Flex, HStack, Input, useDisclosure, useOutsideClick } from '@chakra-ui/react';
import type { PaginationResponse } from '@fastgpt/global/openapi/api';
import { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';
import type { TeamMemberItemType } from '@fastgpt/global/support/user/team/type';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { getTeamMembers } from '@/web/support/user/team/api';

export type MemberTransferTarget = {
  tmbId: string;
  memberName: string;
  avatar?: string | null;
};

type TransferSelection =
  | {
      type: 'defaultOwner';
    }
  | {
      type: 'member';
      member: TeamMemberItemType;
    };

export type MemberTransferLeaveModalProps = {
  mode: 'leave' | 'remove' | 'confirmLeave';
  member: MemberTransferTarget;
  /** 缺省（undefined）表示沿用后端默认语义，交接给当前团队所有者。 */
  onConfirm: (transferTmbId?: string) => Promise<unknown>;
  onClose: () => void;
};

/** 成员主动离开团队或被移出团队时选择资源与权限接收人的弹窗，默认交给团队所有者。 */
export function MemberTransferLeaveModal({
  mode,
  member,
  onConfirm,
  onClose
}: MemberTransferLeaveModalProps) {
  const { t } = useSafeTranslation();
  const defaultOwnerLabel = t('account_team:default_transfer_to_team_owner');

  const [selectedTarget, setSelectedTarget] = useState<TransferSelection | null>({
    type: 'defaultOwner'
  });
  const [lastCommittedTarget, setLastCommittedTarget] = useState<TransferSelection>({
    type: 'defaultOwner'
  });
  const [inputValue, setInputValue] = useState('');
  const [searchKey, setSearchKey] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const dropdownContainerRef = useRef<HTMLDivElement>(null);

  const getSelectionLabel = (selection: TransferSelection) =>
    selection.type === 'defaultOwner' ? defaultOwnerLabel : selection.member.memberName;
  const displayInputValue = selectedTarget ? getSelectionLabel(selectedTarget) : inputValue;

  const {
    data: members = [],
    isInitialLoading,
    ScrollData: MemberScrollData
  } = useScrollPagination<any, PaginationResponse<TeamMemberItemType>>(getTeamMembers, {
    pageSize: 20,
    params: {
      status: 'active',
      searchKey
    },
    refreshDeps: [searchKey],
    debounceWait: 200,
    throttleWait: 500
  });

  const filteredMembers = useMemo(
    () => members.filter((item) => item.tmbId !== member.tmbId),
    [members, member.tmbId]
  );

  const {
    isOpen: isOpenMemberListMenu,
    onClose: onCloseMemberListMenu,
    onOpen: onOpenMemberListMenu
  } = useDisclosure();

  useOutsideClick({
    ref: dropdownContainerRef,
    handler: () => {
      onCloseMemberListMenu();
      const restored = selectedTarget ?? lastCommittedTarget;
      setSelectedTarget(restored);
      setInputValue('');
      setSearchKey('');
    }
  });

  const modalTitle =
    mode === 'leave'
      ? t('account_team:user_team_leave_team')
      : mode === 'confirmLeave'
        ? t('account_team:confirm_leave')
        : t('account_team:delete_from_team');

  const confirmButtonText =
    mode === 'leave'
      ? t('account_team:user_team_leave_team')
      : mode === 'confirmLeave'
        ? t('account_team:confirm_leave')
        : t('common:Confirm');

  const transferTip =
    mode === 'leave'
      ? t('account_team:leave_team_transfer_tip')
      : mode === 'confirmLeave'
        ? t('account_team:confirm_leave_member_transfer_tip', { username: member.memberName })
        : t('account_team:remove_member_transfer_tip', { username: member.memberName });

  const handleSelectTarget = (selection: TransferSelection) => {
    setSelectedTarget(selection);
    setLastCommittedTarget(selection);
    setInputValue('');
    setSearchKey('');
    onCloseMemberListMenu();
  };

  const handleConfirm = async () => {
    if (!selectedTarget || isSubmitting) return;
    setIsSubmitting(true);
    try {
      await onConfirm(selectedTarget.type === 'member' ? selectedTarget.member.tmbId : undefined);
      onClose();
    } catch {
      // 调用方已通过 useRequest 统一提示错误，这里保留弹窗供用户修正选择。
    } finally {
      setIsSubmitting(false);
    }
  };

  const selectedMember = selectedTarget?.type === 'member' ? selectedTarget.member : null;
  const showDefaultOwnerOption = !searchKey.trim();

  return (
    <MyModal
      isOpen
      onClose={onClose}
      title={modalTitle}
      isCentered
      footer={
        <HStack spacing={3}>
          <Button onClick={onClose} variant={'whiteBase'}>
            {t('common:Cancel')}
          </Button>
          <Button
            onClick={handleConfirm}
            colorScheme="red"
            isDisabled={!selectedTarget}
            isLoading={isSubmitting}
          >
            {confirmButtonText}
          </Button>
        </HStack>
      }
    >
      <HStack minW={0}>
        <Avatar src={member.avatar ?? undefined} w={'1.75rem'} borderRadius={'md'} flexShrink={0} />
        <MyTooltip label={member.memberName} showOnlyWhenOverflow>
          <Box
            flex="1"
            minW={0}
            fontWeight={500}
            color={'myGray.900'}
            overflow={'hidden'}
            textOverflow={'ellipsis'}
            whiteSpace={'nowrap'}
          >
            {member.memberName}
          </Box>
        </MyTooltip>
      </HStack>

      <Flex ref={dropdownContainerRef} mt={4} justify="start" flexDirection="column">
        <Box fontSize="14px" fontWeight="500" color="myGray.900">
          {t('account_team:transfer_member_resources_to')}
        </Box>
        <Flex mt={3} alignItems="center" position={'relative'}>
          {selectedMember && (
            <Avatar
              src={selectedMember.avatar}
              w={'20px'}
              borderRadius={'md'}
              position="absolute"
              left={3}
              zIndex={1}
            />
          )}
          <Input
            placeholder={t('account_team:search_member')}
            value={displayInputValue}
            onChange={(e) => {
              const nextValue = e.target.value;
              setInputValue(nextValue);
              setSearchKey(nextValue);
              setSelectedTarget(null);
              onOpenMemberListMenu();
            }}
            onFocus={(e) => {
              e.currentTarget.select();
              onOpenMemberListMenu();
            }}
            {...(selectedMember && { pl: '10' })}
          />
        </Flex>

        {isOpenMemberListMenu && (
          <Flex
            mt={2}
            w={'100%'}
            flexDirection={'column'}
            gap={1}
            p={1}
            boxShadow="lg"
            bg="white"
            borderRadius="md"
            border={'1px solid'}
            borderColor={'myGray.200'}
            zIndex={10}
            maxH={'240px'}
            overflow={'auto'}
          >
            {showDefaultOwnerOption && (
              <Box
                p="2"
                mx="1"
                borderRadius="md"
                cursor={'pointer'}
                bg={selectedTarget?.type === 'defaultOwner' ? 'primary.50' : undefined}
                _hover={{
                  bg: selectedTarget?.type === 'defaultOwner' ? 'primary.50' : 'myGray.100'
                }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handleSelectTarget({ type: 'defaultOwner' })}
              >
                <Flex align="center" gap={2} minW={0}>
                  <MyIcon name="support/user/userLight" w="1.25rem" flexShrink={0} />
                  <MyTooltip label={defaultOwnerLabel} showOnlyWhenOverflow>
                    <Box
                      flex="1"
                      minW={0}
                      overflow={'hidden'}
                      textOverflow={'ellipsis'}
                      whiteSpace={'nowrap'}
                    >
                      {defaultOwnerLabel}
                    </Box>
                  </MyTooltip>
                  <MyTag colorSchema="gray" flexShrink={0}>
                    {t('account_team:owner')}
                  </MyTag>
                </Flex>
              </Box>
            )}
            {filteredMembers.length > 0 ? (
              <MemberScrollData>
                {filteredMembers.map((item) => {
                  const isSelected = selectedMember?.tmbId === item.tmbId;
                  return (
                    <Box
                      key={item.tmbId}
                      p="2"
                      mx="1"
                      borderRadius="md"
                      cursor={'pointer'}
                      bg={isSelected ? 'primary.50' : undefined}
                      _hover={{ bg: isSelected ? 'primary.50' : 'myGray.100' }}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleSelectTarget({ type: 'member', member: item })}
                    >
                      <Flex align="center" gap={2} minW={0}>
                        <Avatar src={item.avatar} w="1.25rem" flexShrink={0} />
                        <MyTooltip label={item.memberName} showOnlyWhenOverflow>
                          <Box
                            flex="1"
                            minW={0}
                            overflow={'hidden'}
                            textOverflow={'ellipsis'}
                            whiteSpace={'nowrap'}
                          >
                            {item.memberName}
                          </Box>
                        </MyTooltip>
                        {item.role === TeamMemberRoleEnum.owner && (
                          <MyTag colorSchema="gray" flexShrink={0}>
                            {t('account_team:owner')}
                          </MyTag>
                        )}
                      </Flex>
                    </Box>
                  );
                })}
              </MemberScrollData>
            ) : (
              !isInitialLoading &&
              !showDefaultOwnerOption && (
                <Box py={3} textAlign="center" fontSize="sm" color="myGray.500">
                  {t('account_team:no_transfer_member_found')}
                </Box>
              )
            )}
          </Flex>
        )}

        <MyTag mt={4} colorSchema="blue" alignItems="flex-start" py={2} whiteSpace="normal">
          <MyIcon name="common/info" w="1rem" mt="2px" flexShrink={0} />
          <Box ml={2} lineHeight="1.5">
            {transferTip}
          </Box>
        </MyTag>
      </Flex>
    </MyModal>
  );
}

export default MemberTransferLeaveModal;
