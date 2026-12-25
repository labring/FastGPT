import { getStandardPlanLabel } from '@fastgpt/global/support/wallet/sub/utils';
import React, { useMemo, useState } from 'react';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { Box, Button, Flex, useDisclosure } from '@chakra-ui/react';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import ExtraPlan from '@/pageComponents/price/ExtraPlan';
import StandardPlan, { BillingModeSwitch } from '@/pageComponents/price/Standard';
import PricePlanTabs from '@/pageComponents/price/PricePlanTabs';
import { RemainingPoints, DatasetUsage } from '../ResourceAmount';
import { useUserStore } from '@/web/support/user/useUserStore';
import { SubModeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { useMount } from 'ahooks';
import { useRouter } from 'next/router';
import { subRoute } from '@fastgpt/web/common/system/utils';

const NotSufficientModal = () => {
  const { t } = useSafeTranslation();
  const router = useRouter();
  const { notSufficientModalType: type, setNotSufficientModalType } = useSystemStore();
  const { isTeamAdmin, userInfo } = useUserStore();

  // Visitor view: share page is open without authentication; recharge controls
  // belong to the team owner, not the visitor.
  const isShareChat = router.pathname === `${subRoute}/chat/share`;
  const isVisitorView = isShareChat || !userInfo;

  const onClose = () => setNotSufficientModalType(undefined);

  const {
    isOpen: isRechargeModalOpen,
    onOpen: onRechargeModalOpen,
    onClose: onRechargeModalClose
  } = useDisclosure();

  const aiPointsText =
    isVisitorView || !isTeamAdmin
      ? t('common:support.wallet.Not_sufficient_contact_admin')
      : t('common:support.wallet.Not sufficient');

  const textMap = {
    [TeamErrEnum.aiPointsNotEnough]: aiPointsText,
    [TeamErrEnum.datasetSizeNotEnough]: t('common:support.wallet.Dataset_not_sufficient'),
    [TeamErrEnum.datasetAmountNotEnough]: t('common:support.wallet.Dataset_amount_not_sufficient'),
    [TeamErrEnum.teamMemberOverSize]: t('common:support.wallet.Team_member_over_size'),
    [TeamErrEnum.appAmountNotEnough]: t('common:support.wallet.App_amount_not_sufficient'),
    [TeamErrEnum.pluginAmountNotEnough]: t('common:support.wallet.App_amount_not_sufficient'),
    [TeamErrEnum.websiteSyncNotEnough]: t('common:code_error.team_error.website_sync_not_enough'),
    [TeamErrEnum.reRankNotEnough]: t('common:code_error.team_error.re_rank_not_enough'),
    [TeamErrEnum.ticketNotAvailable]: t('common:code_error.team_error.ticket_not_available')
  };

  return type ? (
    <>
      <MyModal
        isOpen
        onClose={onClose}
        title={t('common:Warning')}
        w={'420px'}
        footer={
          <>
            <Button variant={'whiteBase'} onClick={onClose}>
              {t('common:Close')}
            </Button>
            {!isVisitorView && isTeamAdmin && (
              <Button
                onClick={() => {
                  onRechargeModalOpen();
                }}
              >
                {t('common:support.wallet.To read plan')}
              </Button>
            )}
          </>
        }
      >
        {textMap[type]}
      </MyModal>

      {isRechargeModalOpen && (
        <RechargeModal onClose={onRechargeModalClose} onPaySuccess={onClose} />
      )}
    </>
  ) : null;
};

export default NotSufficientModal;

export const RechargeModal = ({
  onClose,
  onPaySuccess,
  highlightShareBrand = false,
  title
}: {
  onClose: () => void;
  onPaySuccess: () => void;
  highlightShareBrand?: boolean;
  title?: string;
}) => {
  const { t } = useSafeTranslation();
  const router = useRouter();
  const { userInfo, teamPlanStatus, initTeamPlanStatus } = useUserStore();
  const { subPlans } = useSystemStore();

  useMount(() => {
    initTeamPlanStatus();
  });

  const currentSubLevel = teamPlanStatus?.standard?.currentSubLevel;
  const planName = useMemo(() => {
    if (!currentSubLevel) return '';
    return getStandardPlanLabel(currentSubLevel, subPlans?.standard);
  }, [currentSubLevel, subPlans?.standard]);

  const [tab, setTab] = useState<'standard' | 'extra'>('standard');
  const [shareBrandHighlightActive, setShareBrandHighlightActive] = useState(true);
  const [userSubMode, setUserSubMode] = useState<`${SubModeEnum}`>(SubModeEnum.month);
  const selectSubMode = subPlans?.activityExpirationTime ? SubModeEnum.year : userSubMode;
  const isWecomTeam = !!userInfo?.team?.isWecomTeam;

  return (
    <MyModal
      isOpen
      title={
        <Flex align="center" gap={3} wrap="wrap">
          {title ?? t('account_info:plan_usage')}
          <Button
            size="sm"
            variant="link"
            color="primary.600"
            onClick={() => {
              router.push('/account/usage');
              onClose();
              onPaySuccess();
            }}
          >
            {t('account_info:view_usage_records')}
          </Button>
        </Flex>
      }
      onClose={onClose}
      isCentered
      minW={'90%'}
      maxH={'90%'}
      onClickCapture={() => setShareBrandHighlightActive(false)}
    >
      {teamPlanStatus && (
        <Flex
          mb={6}
          p={[4, 6]}
          gap={5}
          borderWidth="1px"
          borderColor="myGray.200"
          rounded="md"
          direction={['column', 'column', 'row']}
        >
          <Box flex={1}>
            <Box color="myGray.600" fontSize="xs">
              {t('account_info:current_package')}
            </Box>
            <Box fontSize="24px" fontWeight="medium">
              {t(planName)}
            </Box>
          </Box>
          <Box flex={1} borderStartWidth={[0, 0, '1px']} ps={[0, 0, 6]}>
            <Box color="myGray.600" fontSize="xs">
              {t('account_info:remaining_points')}
            </Box>
            <Box fontSize="24px" fontWeight="medium">
              <RemainingPoints status={teamPlanStatus} />
            </Box>
          </Box>
          <Box flex={1} borderStartWidth={[0, 0, '1px']} ps={[0, 0, 6]}>
            <DatasetUsage status={teamPlanStatus} />
          </Box>
        </Flex>
      )}
      <Box
        p={8}
        bg={'myGray.50'}
        border={'1px solid'}
        borderColor={'myGray.200'}
        rounded={'12px'}
        fontSize={'md'}
        lineHeight={'normal'}
        letterSpacing={'normal'}
      >
        <Flex flexDirection={'column'} alignItems={'center'}>
          <PricePlanTabs
            list={[
              {
                label: t('price:support.wallet.subscription.Basic plan tab'),
                value: 'standard'
              },
              {
                label: t('price:support.wallet.subscription.Extra points and dataset tab'),
                value: 'extra'
              }
            ]}
            value={tab}
            onChange={setTab}
          />
          {tab === 'standard' && !isWecomTeam && (
            <Box mt={4}>
              <BillingModeSwitch value={selectSubMode} onChange={setUserSubMode} />
            </Box>
          )}
          {tab === 'extra' && (
            <Box
              mt={4}
              color={'#485264'}
              fontFamily={'Inter, sans-serif'}
              fontSize={'16px'}
              fontWeight={400}
              lineHeight={'24px'}
              textAlign={'center'}
            >
              {t('price:support.wallet.subscription.Extra plan tip')}
            </Box>
          )}
        </Flex>

        <Box mt={8}>
          {tab === 'standard' ? (
            <StandardPlan
              standardPlan={teamPlanStatus?.standard}
              onPaySuccess={onPaySuccess}
              highlightShareBrand={highlightShareBrand}
              shareBrandHighlightActive={shareBrandHighlightActive}
              shareBrandPlacement="first"
              selectSubMode={selectSubMode}
              onSelectSubModeChange={setUserSubMode}
              hideBillingToggle
              responsiveCardLayout
            />
          ) : (
            <ExtraPlan onPaySuccess={onPaySuccess} />
          )}
        </Box>
      </Box>
    </MyModal>
  );
};
