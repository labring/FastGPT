import { RemainingPoints } from '@/components/support/wallet/ResourceAmount';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { getStandardPlanLabel } from '@fastgpt/global/support/wallet/sub/utils';
import { useUserStore } from '@/web/support/user/useUserStore';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { useLocalStorageState } from 'ahooks';
import { useCallback, useEffect, useState } from 'react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { Box, Button, Flex } from '@chakra-ui/react';
import { useRouter } from 'next/router';
import { webPushTrack } from '@/web/common/middle/tracks/utils';

const TeamPlanStatusCard = () => {
  const { t } = useSafeTranslation();
  const { teamPlanStatus, userInfo } = useUserStore();
  const { operationalAd, loadOperationalAd, feConfigs, subPlans } = useSystemStore();
  const router = useRouter();

  // Load data
  useEffect(() => {
    if (!operationalAd && feConfigs?.isPlus) {
      loadOperationalAd();
    }
    if (operationalAd?.id) {
      const currentKey = `logout-operational-${operationalAd.id}`;
      Object.keys(localStorage).forEach((key) => {
        if (key.startsWith('logout-operational-') && key !== currentKey) {
          localStorage.removeItem(key);
        }
      });
    }
  }, [operationalAd, loadOperationalAd, feConfigs?.isPlus]);

  const [hiddenUntil, setHiddenUntil] = useLocalStorageState<number | undefined>(
    `logout-operational-${operationalAd?.id}`,
    {
      defaultValue: undefined
    }
  );

  const isWecomTeam = userInfo?.team.isWecomTeam;

  const standardLevel = teamPlanStatus?.standard?.currentSubLevel;
  const planName = !standardLevel
    ? ''
    : isWecomTeam && standardLevel === StandardSubLevelEnum.free
      ? i18nT('common:support.wallet.subscription.standardSubLevel.trial')
      : getStandardPlanLabel(standardLevel, subPlans?.standard);
  const [currentTime, setCurrentTime] = useState<number>();
  useEffect(() => {
    if (!hiddenUntil) return;

    const updateCurrentTime = () => setCurrentTime(Date.now());
    const initialTimer = window.setTimeout(updateCurrentTime, 0);
    const expirationTimer = window.setTimeout(
      updateCurrentTime,
      Math.max(0, hiddenUntil - Date.now())
    );

    return () => {
      window.clearTimeout(initialTimer);
      window.clearTimeout(expirationTimer);
    };
  }, [hiddenUntil]);
  const shouldHide = Boolean(
    hiddenUntil && (currentTime === undefined || currentTime < hiddenUntil)
  );

  const handleClose = useCallback(() => {
    if (operationalAd?.id) {
      webPushTrack.closeOperationalAd({
        adId: operationalAd.id
      });
    }

    const hideUntilTime = Date.now() + 24 * 60 * 60 * 1000;
    setHiddenUntil(hideUntilTime);
  }, [setHiddenUntil, operationalAd]);

  if (!teamPlanStatus?.standard) return null;

  return (
    <Box
      p={2}
      borderRadius={'md'}
      border={'1px solid'}
      borderColor={'myGray.200'}
      fontSize={'xs'}
      fontWeight={'medium'}
    >
      {!shouldHide && operationalAd?.operationalAdImage && (
        <Flex mb={2} position={'relative'}>
          <Box
            position="relative"
            width="100%"
            aspectRatio="2 / 1"
            overflow="hidden"
            rounded="sm"
            cursor="pointer"
            onClick={() => {
              if (operationalAd?.operationalAdLink) {
                webPushTrack.clickOperationalAd({
                  adId: operationalAd.id,
                  adLink: operationalAd.operationalAdLink
                });
                window.open(operationalAd.operationalAdLink, '_blank');
              }
            }}
          >
            <Box
              as="img"
              src={operationalAd.operationalAdImage}
              alt="operational advertisement"
              width="100%"
              height="100%"
              objectFit="cover"
              style={{
                display: 'block',
                width: '100%',
                height: '100%'
              }}
            />
          </Box>
          <Box
            bg={'rgba(23, 23, 23, 0.05)'}
            rounded={'full'}
            position={'absolute'}
            w={4}
            h={4}
            top={0.5}
            right={0.5}
            display={'flex'}
            justifyContent={'center'}
            alignItems={'center'}
            cursor={'pointer'}
            _hover={{
              bg: 'rgba(23, 23, 23, 0.1)'
            }}
            onClick={(e) => {
              e.stopPropagation();
              handleClose();
            }}
          >
            <MyIcon name={'common/closeLight'} w={3} />
          </Box>
        </Flex>
      )}

      <Flex flexDirection={'column'} gap={1}>
        <Flex color="myGray.600" wrap="wrap" gap={2}>
          <Box>{t('account_info:remaining_points')}</Box>
          <RemainingPoints status={teamPlanStatus} />
        </Flex>
        <Flex>
          <Box color={'myGray.500'}> {t('app:current_package')}</Box>
          <Box
            color={'primary.400'}
            cursor={'pointer'}
            onClick={() => {
              router.push('/price');
            }}
          >
            {t(planName)}
          </Box>
        </Flex>
        <Button
          borderRadius={'6px'}
          bg={'linear-gradient(90deg, #64C2DB 0%, #7476ED 29.42%, #C994DF 57.87%, #E56F8C 95.82%)'}
          color={'white'}
          w={'full'}
          leftIcon={<MyIcon name={'common/rocket'} w={4} />}
          onClick={() => {
            router.push('/price');
          }}
        >
          {t('app:recharge')}
        </Button>
      </Flex>
    </Box>
  );
};

export default TeamPlanStatusCard;
