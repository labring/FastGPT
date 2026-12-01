import React, { useState } from 'react';
import { Box, Button, Flex, HStack } from '@chakra-ui/react';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MemberTransfereeSelect, { type MemberTransfereeOption } from './MemberTransfereeSelect';

export type MemberTransferTarget = {
  tmbId: string;
  memberName: string;
  avatar?: string | null;
};

export type MemberTransferLeaveModalProps = {
  mode: 'leave' | 'remove';
  member: MemberTransferTarget;
  onConfirm: (transferTmbId: string) => Promise<unknown>;
  onClose: () => void;
};

/** 成员主动离开团队或管理员移除活跃成员时指定资源接收人的弹窗。 */
export function MemberTransferLeaveModal({
  mode,
  member,
  onConfirm,
  onClose
}: MemberTransferLeaveModalProps) {
  const { t } = useSafeTranslation();
  const [selectedMember, setSelectedMember] = useState<MemberTransfereeOption | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const isLeaveMode = mode === 'leave';
  const modalTitle = isLeaveMode
    ? t('account_team:user_team_leave_team')
    : t('account_team:kick_out_team');
  const confirmButtonText = isLeaveMode
    ? t('account_team:user_team_leave_team')
    : t('account_team:kick_out_team');
  const transferTip = isLeaveMode
    ? t('account_team:leave_team_transfer_tip')
    : t('account_team:remove_member_transfer_tip');

  const handleClose = () => {
    if (isSubmitting) return;
    onClose();
  };

  const handleConfirm = async () => {
    if (!selectedMember || isSubmitting) return;
    setIsSubmitting(true);
    try {
      await onConfirm(selectedMember.tmbId);
      onClose();
    } catch {
      // 调用方通过 useRequest 提示错误；此处保留弹窗并恢复可操作态供用户重试。
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <MyModal
      isOpen
      size="sm"
      onClose={handleClose}
      closeOnOverlayClick={!isSubmitting}
      closeOnEsc={!isSubmitting}
      showCloseButton={!isSubmitting}
      title={modalTitle}
      isCentered
      footer={
        <HStack spacing={3}>
          <Button onClick={handleClose} variant={'whiteBase'} isDisabled={isSubmitting}>
            {t('common:Cancel')}
          </Button>
          <Button
            onClick={handleConfirm}
            variant="dangerFill"
            isDisabled={!selectedMember}
            isLoading={isSubmitting}
          >
            {confirmButtonText}
          </Button>
        </HStack>
      }
    >
      <Flex flexDirection="column" gap={4}>
        {!isLeaveMode && (
          <HStack spacing={2} minW={0}>
            <Avatar
              src={member.avatar ?? undefined}
              w={'24px'}
              h={'24px'}
              borderRadius={'full'}
              flexShrink={0}
            />
            <MyTooltip label={member.memberName} showOnlyWhenOverflow>
              <Box
                flex="1"
                minW={0}
                fontSize={'14px'}
                lineHeight={'20px'}
                color={'myGray.900'}
                overflow={'hidden'}
                textOverflow={'ellipsis'}
                whiteSpace={'nowrap'}
              >
                {member.memberName}
              </Box>
            </MyTooltip>
          </HStack>
        )}

        <Flex bg={'primary.50'} borderRadius={'lg'} px={3} py={2} gap={2} alignItems={'center'}>
          <MyIcon name="common/help" w="16px" color="primary.600" flexShrink={0} />
          <Box fontSize={'14px'} fontWeight={500} lineHeight={'20px'} color={'primary.600'}>
            {transferTip}
          </Box>
        </Flex>

        <Flex flexDirection="column" gap={2}>
          <Box fontSize="14px" fontWeight={500} lineHeight="20px" color="myGray.900">
            {t('account_team:transfer_member_resources_to')}
          </Box>
          <MemberTransfereeSelect
            value={selectedMember}
            onChange={setSelectedMember}
            excludeTmbId={member.tmbId}
            isDisabled={isSubmitting}
            showChevron
          />
        </Flex>
      </Flex>
    </MyModal>
  );
}

export default MemberTransferLeaveModal;
