import { useRouter } from 'next/router';
import { useUserStore } from '@/web/support/user/useUserStore';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'next-i18next';
import { Button, Flex } from '@chakra-ui/react';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';

const unAuthPage: { [key: string]: boolean } = {
  '/': true,
  '/login': true,
  '/login/provider': true,
  '/login/fastlogin': true,
  '/login/sso': true,
  '/oauth/authorize': true,
  '/oauth/device': true,
  '/appStore': true,
  '/chat': true,
  '/chat/share': true,
  '/tools/price': true,
  '/price': true
};

const Auth = ({ children }: { children: JSX.Element | React.ReactNode }) => {
  const { t } = useTranslation();
  const router = useRouter();
  const { userInfo, loadUserInfo } = useUserStore();
  const isUnAuthPage = unAuthPage[router.pathname] === true;

  const { error, isError, isFetching, refetch } = useQuery(['initUserInfo'], loadUserInfo, {
    enabled: !isUnAuthPage,
    refetchInterval: 10 * 60 * 1000
  });

  if (isUnAuthPage) return children;
  const denied =
    error &&
    typeof error === 'object' &&
    'statusText' in error &&
    error.statusText === TeamErrEnum.unAuthTeam;
  if (denied || (!userInfo && isError)) {
    return (
      <Flex minH="100vh" direction="column" align="center" justify="center" gap={4} role="alert">
        {denied ? t('common:code_error.team_error.un_auth') : t('common:server_error')}
        <Button isLoading={isFetching} onClick={() => refetch()}>
          {t('common:refresh')}
        </Button>
      </Flex>
    );
  }

  return userInfo ? children : null;
};

export default Auth;
