import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Flex, HStack, VStack } from '@chakra-ui/react';
import { format } from 'date-fns/format';
import type { PaginationResponse } from '@fastgpt/global/openapi/api';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import type { TeamMemberItemType } from '@fastgpt/global/support/user/team/type';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useOverflowCount } from '@fastgpt/web/hooks/useOverflowCount';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { delRemoveMember, getTeamMembers } from '@/web/support/user/team/api';
import { usePendingLeaveCountActions } from '@/web/support/user/team/usePendingLeaveCount';
import MemberTransfereeSelect, { type MemberTransfereeOption } from './MemberTransfereeSelect';

export type HandoverMemberItem = TeamMemberItemType<{ withOrgs: true }>;

type CompletedHandoverItem = {
  member: HandoverMemberItem;
  transferee: MemberTransfereeOption;
};

export type PendingLeaveHandoverModalProps = {
  onClose: () => void;
  onHandoverComplete: () => void;
};

/** 拆解部门路径为行内末端部门名与 Tooltip 完整路径（过滤空段），供离职交接卡片展示。 */
export const parseOrgDisplay = (orgs?: string[]): { leafNames: string[]; fullPaths: string[] } => {
  const segmentsList = (orgs ?? [])
    .map((org) =>
      org
        .split('/')
        .map((segment) => segment.trim())
        .filter(Boolean)
    )
    .filter((segments) => segments.length > 0);
  return {
    leafNames: segmentsList.map((segments) => segments[segments.length - 1]),
    fullPaths: segmentsList.map((segments) => segments.join(' / '))
  };
};

const HANDOVER_ORG_MAX_WIDTH = 240;

const OrgOverflowBadge = ({ count, isMeasure = false }: { count: number; isMeasure?: boolean }) => (
  <Box
    as="span"
    flexShrink={0}
    px={1.5}
    py={0.5}
    fontSize="12px"
    lineHeight="16px"
    fontWeight="500"
    color="myGray.600"
    bg="myGray.100"
    borderRadius="xs"
    {...(isMeasure
      ? { 'data-overflow-badge': 'true' }
      : { 'data-testid': 'handover-member-orgs-overflow' })}
  >
    +{count}
  </Box>
);

/** 离职交接卡片部门行：复用通用溢出测量 Hook，多部门超宽时折叠为 `+N`，悬停/聚焦展示完整部门路径。 */
const HandoverOrgSummary = ({
  leafNames,
  fullPaths
}: {
  leafNames: string[];
  fullPaths: string[];
}) => {
  const leafKey = leafNames.join('\0');
  const { measureRef, visibleCount } = useOverflowCount({
    itemKey: leafKey,
    itemCount: leafNames.length,
    gapPx: 0,
    overflowGapPx: 4,
    minVisible: 1,
    maxWidth: HANDOVER_ORG_MAX_WIDTH
  });

  const hiddenCount = Math.max(0, leafNames.length - visibleCount);
  const displayedText = leafNames.slice(0, visibleCount).join(', ');
  // 仅单一顶级部门且无折叠、行内文案与完整路径完全相同时，才按溢出控制提示；否则悬停/聚焦始终展示完整路径。
  const showTooltipOnlyWhenOverflow =
    hiddenCount === 0 && fullPaths.length === 1 && fullPaths[0] === leafNames[0];

  const triggerProps = {
    tabIndex: 0,
    maxW: `${HANDOVER_ORG_MAX_WIDTH}px`,
    minW: 0,
    _focusVisible: {
      outline: '2px solid',
      outlineColor: 'primary.500',
      borderRadius: 'xs'
    },
    'data-testid': 'handover-member-orgs'
  } as const;

  return (
    <Box position="relative" maxW={`${HANDOVER_ORG_MAX_WIDTH}px`} minW={0}>
      <MyTooltip
        shouldWrapChildren={false}
        showOnlyWhenOverflow={showTooltipOnlyWhenOverflow}
        label={
          <VStack gap={1} alignItems="start">
            {fullPaths.map((path, index) => (
              <Box key={`${path}-${index}`} fontSize="sm" color="myGray.500" maxW="300px">
                {path}
              </Box>
            ))}
          </VStack>
        }
      >
        {hiddenCount > 0 ? (
          <Flex {...triggerProps} alignItems="center" gap={1}>
            <Box minW={0} overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">
              {displayedText}
            </Box>
            <OrgOverflowBadge count={hiddenCount} />
          </Flex>
        ) : (
          <Box {...triggerProps} overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">
            {displayedText}
          </Box>
        )}
      </MyTooltip>

      {leafNames.length > 1 && (
        <Flex
          ref={measureRef}
          aria-hidden="true"
          position="fixed"
          visibility="hidden"
          pointerEvents="none"
          whiteSpace="pre"
        >
          {leafNames.map((name, index) => (
            <Box as="span" key={`${name}-${index}`} data-overflow-item="true">
              {index > 0 ? `, ${name}` : name}
            </Box>
          ))}
          <OrgOverflowBadge count={leafNames.length} isMeasure />
        </Flex>
      )}
    </Box>
  );
};

const formatLeaveDate = (updateTime?: Date | string): string => {
  if (!updateTime) return '';
  const date = new Date(updateTime);
  return Number.isNaN(date.getTime()) ? '' : format(date, 'yyyy-MM-dd');
};

const isMemberStatusChangedError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'statusText' in error &&
  error.statusText === TeamErrEnum.memberStatusChanged;

/**
 * 管理员离职交接弹窗：以卡片形式分页列出当前团队待交接（pendingLeave）成员。
 * 选中接收人经二次确认后提交交接，成功后沉底变为只读；全部交接完成后自动关闭并清零角标。
 */
export function PendingLeaveHandoverModal({
  onClose,
  onHandoverComplete
}: PendingLeaveHandoverModalProps) {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const { setPendingLeaveCount } = usePendingLeaveCountActions();

  const [selectedMap, setSelectedMap] = useState<Record<string, MemberTransfereeOption | null>>({});
  const [completedItems, setCompletedItems] = useState<CompletedHandoverItem[]>([]);
  const [submittingTmbId, setSubmittingTmbId] = useState<string | null>(null);
  const hasClosedRef = useRef(false);

  const closeOnce = useCallback(() => {
    if (hasClosedRef.current) return;
    hasClosedRef.current = true;
    onClose();
  }, [onClose]);

  const {
    data: rawPendingMembers = [],
    total,
    isEmpty,
    error,
    isInitialLoading,
    setData: setPendingMembers,
    setTotal: setPendingTotal,
    refreshList: refreshPendingList,
    ScrollData: PendingScrollData
  } = useScrollPagination<
    Parameters<typeof getTeamMembers>[0],
    PaginationResponse<HandoverMemberItem>
  >(getTeamMembers, {
    pageSize: 20,
    showNoMoreTip: false,
    params: {
      status: TeamMemberStatusEnum.pendingLeave,
      withOrgs: true
    }
  });

  const completedIdSet = useMemo(
    () => new Set(completedItems.map((item) => item.member.tmbId)),
    [completedItems]
  );
  const pendingMembers = useMemo(
    () => rawPendingMembers.filter((item) => !completedIdSet.has(item.tmbId)),
    [completedIdSet, rawPendingMembers]
  );

  // 列表成功加载且确认为空（含初始打开为空或补页返回为空）时，统一归零角标并幂等关闭弹窗。
  useEffect(() => {
    if (isEmpty && !error) {
      setPendingLeaveCount(0);
      closeOnce();
    }
  }, [closeOnce, error, isEmpty, setPendingLeaveCount]);

  const isSubmitting = submittingTmbId !== null;
  const handleClose = () => {
    if (!isSubmitting) closeOnce();
  };

  const settlePendingMember = (
    member: HandoverMemberItem,
    completedTransferee?: MemberTransfereeOption
  ) => {
    const nextTotal = Math.max(0, total - 1);
    const remainingLoaded = rawPendingMembers.filter((item) => item.tmbId !== member.tmbId);
    setPendingMembers(remainingLoaded);
    setPendingTotal(nextTotal);
    setSelectedMap((prev) => {
      const next = { ...prev };
      delete next[member.tmbId];
      return next;
    });
    setPendingLeaveCount(nextTotal);
    // 由父组件 onHandoverComplete 统一刷新列表与待交接计数，避免同一交接操作触发重复计数请求。
    onHandoverComplete();

    if (nextTotal === 0) {
      closeOnce();
      return;
    }
    if (completedTransferee) {
      setCompletedItems((prev) => [...prev, { member, transferee: completedTransferee }]);
    }
    if (remainingLoaded.every((item) => completedIdSet.has(item.tmbId))) {
      refreshPendingList();
    }
  };

  const handleConfirmHandover = async (
    member: HandoverMemberItem,
    transferee: MemberTransfereeOption
  ) => {
    if (submittingTmbId) return;
    setSubmittingTmbId(member.tmbId);
    try {
      await delRemoveMember({
        tmbId: member.tmbId,
        transferTmbId: transferee.tmbId,
        action: 'confirmLeave'
      });
      toast({
        status: 'success',
        title: t('account_team:handover_success')
      });
      settlePendingMember(member, transferee);
    } catch (err: unknown) {
      toast({
        status: 'error',
        title: getErrText(err, t('common:request_error'))
      });
      if (isMemberStatusChangedError(err)) {
        settlePendingMember(member);
      }
    } finally {
      setSubmittingTmbId(null);
    }
  };

  const renderMemberIdentity = (avatar: string | undefined, memberName: string) => (
    <HStack spacing={2} flex="1" minW={0}>
      <Avatar src={avatar} w="24px" h="24px" borderRadius="full" flexShrink={0} />
      <MyTooltip label={memberName} showOnlyWhenOverflow>
        <Box
          flex="1"
          minW={0}
          fontSize="14px"
          lineHeight="20px"
          color="myGray.900"
          overflow="hidden"
          textOverflow="ellipsis"
          whiteSpace="nowrap"
        >
          {memberName}
        </Box>
      </MyTooltip>
    </HStack>
  );

  const renderCard = ({
    member,
    testId,
    transfereeRow
  }: {
    member: HandoverMemberItem;
    testId: string;
    transfereeRow: React.ReactNode;
  }) => {
    const { leafNames, fullPaths } = parseOrgDisplay(member.orgs);
    const leaveDate = formatLeaveDate(member.updateTime);

    return (
      <Box
        key={testId}
        bg="white"
        border="1px solid"
        borderColor="myGray.200"
        borderRadius="10px"
        p={4}
        data-testid={testId}
      >
        <Flex flexDirection="column" gap={2} w="100%">
          {renderMemberIdentity(member.avatar, member.memberName)}

          {(fullPaths.length > 0 || leaveDate) && (
            <Flex
              gap={2}
              alignItems="center"
              fontSize="14px"
              lineHeight="20px"
              color="myGray.900"
              minW={0}
            >
              {fullPaths.length > 0 && (
                <HandoverOrgSummary leafNames={leafNames} fullPaths={fullPaths} />
              )}
              {leaveDate && (
                <Box flexShrink={0} data-testid="handover-member-leave-time">
                  {t('account_team:leave_time', { time: leaveDate })}
                </Box>
              )}
            </Flex>
          )}

          <Flex gap={2} minH="40px" alignItems="center" w="100%" minW={0}>
            <Box
              fontSize="14px"
              lineHeight="20px"
              color="myGray.900"
              flexShrink={0}
              whiteSpace="nowrap"
            >
              {t('account_team:transfer_member_resources_to')}
            </Box>
            {transfereeRow}
          </Flex>
        </Flex>
      </Box>
    );
  };

  return (
    <MyModal
      isOpen
      size="md"
      maxH="80vh"
      isCentered
      isLoading={isInitialLoading}
      title={t('account_team:resignation_handover')}
      onClose={handleClose}
      closeOnOverlayClick={!isSubmitting}
      closeOnEsc={!isSubmitting}
      bodyStyles={{
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
        overflow: 'hidden',
        minH: 0
      }}
    >
      <Flex
        bg="primary.50"
        borderRadius="md"
        px={3}
        py={1}
        gap={2}
        alignItems="center"
        flexShrink={0}
      >
        <MyIcon name="common/help" w="16px" color="primary.600" flexShrink={0} />
        <Box fontSize="14px" fontWeight={500} lineHeight="20px" color="primary.600">
          {t('account_team:handover_modal_tip')}
        </Box>
      </Flex>

      <PendingScrollData flex="1 1 auto" minH={0} overflowY="auto">
        <Flex flexDirection="column" gap={3}>
          {pendingMembers.map((member) => {
            const selected = selectedMap[member.tmbId] ?? null;
            const isCardSubmitting = submittingTmbId === member.tmbId;
            const submitButton = (
              <Button
                variant="primary"
                size="sm"
                h="32px"
                px="14px"
                fontSize="12px"
                flexShrink={0}
                isLoading={isCardSubmitting}
                isDisabled={isSubmitting && !isCardSubmitting}
              >
                {t('account_team:handover_submit')}
              </Button>
            );

            return renderCard({
              member,
              testId: `handover-card-pending-${member.tmbId}`,
              transfereeRow: (
                <>
                  <Box flex="1" minW={0}>
                    <MemberTransfereeSelect
                      value={selected}
                      onChange={(next) =>
                        setSelectedMap((prev) => ({ ...prev, [member.tmbId]: next }))
                      }
                      excludeTmbId={member.tmbId}
                      clearable
                      isDisabled={isCardSubmitting}
                    />
                  </Box>
                  {selected &&
                    (isSubmitting ? (
                      submitButton
                    ) : (
                      <PopoverConfirm
                        type="delete"
                        placement="bottom-end"
                        content={t('account_team:confirm_handover_popover_tip')}
                        onConfirm={() => {
                          // 立即返回让二次确认气泡关闭，由卡片按钮展示交接请求中的 loading 态。
                          void handleConfirmHandover(member, selected);
                        }}
                        Trigger={submitButton}
                      />
                    ))}
                </>
              )
            });
          })}

          {completedItems.map(({ member, transferee }) =>
            renderCard({
              member,
              testId: `handover-card-completed-${member.tmbId}`,
              transfereeRow: renderMemberIdentity(transferee.avatar, transferee.memberName)
            })
          )}
        </Flex>
      </PendingScrollData>
    </MyModal>
  );
}

export default PendingLeaveHandoverModal;
