import { useRouter } from 'next/router';
import { useUserStore } from '@/web/support/user/useUserStore';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'next-i18next';
import { Button, Flex } from '@chakra-ui/react';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { getErrResponse } from '@fastgpt/global/common/error/utils';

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

  const { error, isLoading, isFetching, refetch } = useQuery(['initUserInfo'], loadUserInfo, {
    enabled: !isUnAuthPage,
    refetchInterval: 10 * 60 * 1000
  });

  if (isUnAuthPage || userInfo) return children;
  if (isLoading) return null;

  const reason = getErrResponse(error)?.statusText;
  return (
    <Flex minH="100vh" direction="column" align="center" justify="center" gap={4} role="alert">
      {reason === TeamErrEnum.unAuthTeam
        ? t('common:code_error.team_error.un_auth')
        : reason === UserErrEnum.notUser
          ? t('common:code_error.account_not_found')
          : t('common:server_error')}
      <Button isLoading={isFetching} onClick={() => refetch()}>
        {t('common:refresh')}
      </Button>
    </Flex>
  );
};

export default Auth;
