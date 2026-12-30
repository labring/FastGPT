import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { Box, Button, Flex, Grid } from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useUserStore } from '@/web/support/user/useUserStore';
import { useSystemStore } from '@/web/common/system/useSystemStore';

const NotificationBinding = ({
  mode,
  onOpen
}: {
  mode: 'contact' | 'notification_account';
  onOpen: () => void;
}) => {
  const { t } = useSafeTranslation();
  const { userInfo } = useUserStore();
  const canBind = useSystemStore((state) => !!state.feConfigs.bind_notification_method?.length);
  const isTeam = mode === 'notification_account';
  const account = isTeam ? userInfo?.team.notificationAccount : userInfo?.contact;
  if (isTeam) {
    if (!account) {
      return canBind ? (
        <Button
          variant="link"
          size="sm"
          px={0}
          color="primary.600"
          leftIcon={<MyIcon name="support/user/informLight" w="16px" />}
          onClick={onOpen}
        >
          {t('account_team:bind_team_notifications')}
        </Button>
      ) : null;
    }

    return (
      <Grid
        templateColumns={['minmax(0, auto) auto', 'auto fit-content(240px) auto']}
        alignItems="center"
        columnGap={[2, 3]}
        maxW={['62%', '58%']}
        flexShrink={0}
        fontSize={['13px', 'sm']}
      >
        <Flex align="center" color="myGray.600" gap={1.5} minW={0}>
          <MyIcon name="support/user/informLight" w="16px" display={['none', 'block']} />
          <MyTooltip label={t('account_team:team_notifications')} showOnlyWhenOverflow>
            <Box isTruncated>{t('account_team:team_notifications')}</Box>
          </MyTooltip>
        </Flex>
        <MyTooltip label={account} showOnlyWhenOverflow>
          <Box
            gridColumn={['1 / -1', 'auto']}
            gridRow={[2, 'auto']}
            justifySelf={['end', 'start']}
            maxW="100%"
            tabIndex={0}
            minW={0}
            isTruncated
            fontSize={['xs', 'sm']}
            color={['myGray.500', 'myGray.900']}
          >
            {account}
          </Box>
        </MyTooltip>
        <Button
          size="sm"
          variant="link"
          fontSize="inherit"
          px={0}
          color="primary.600"
          onClick={onOpen}
        >
          {t('account_info:change')}
        </Button>
      </Grid>
    );
  }

  return (
    <Flex flex={1} minW={0} gap={2} align="center">
      <MyTooltip label={account} showOnlyWhenOverflow>
        <Box flex="1 1 100px" minW={0} isTruncated color={account ? 'myGray.800' : 'myGray.500'}>
          {account || t('account_info:notification_unbound')}
        </Box>
      </MyTooltip>
      {(account || canBind) && (
        <Button size="sm" minW="52px" variant="whitePrimary" onClick={onOpen}>
          {account ? t('account_info:change') : t('account_info:notification_bind')}
        </Button>
      )}
    </Flex>
  );
};

export default NotificationBinding;
