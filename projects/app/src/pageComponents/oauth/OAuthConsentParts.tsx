import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Flex, Image, Text } from '@chakra-ui/react';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import Loading from '@fastgpt/web/components/common/MyLoading';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { getWebReqUrl } from '@fastgpt/web/common/system/utils';
import I18nLngSelector from '@/components/Select/I18nLngSelector';
import AuthPageShell from '@/pageComponents/login/AuthPageShell';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { AUTH_ERROR_EVENT_NAME } from '@/web/common/api/request';
import { clearToken } from '@/web/support/user/auth';
import { useUserStore } from '@/web/support/user/useUserStore';
import { safeEncodeURIComponent } from '@/web/common/utils/uri';
import { useToast } from '@fastgpt/web/hooks/useToast';

export const readSingleQueryParam = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/**
 * OAuth 授权页公共生命周期 Hook：
 * 1. 监听全局 AUTH_ERROR_EVENT_NAME，以无 subRoute 前缀的 router.asPath 统一跳转登录页，
 *    避免子路径部署下双前缀 404 以及 401 时闪烁红错卡片；
 * 2. 提供稳定的切换账号逻辑，按 beginLogout -> loginOut 顺序避免并发 401 竞态。
 */
export const useOAuthConsentLifecycle = (fallbackPath: string) => {
  const router = useRouter();
  const { t } = useTranslation();
  const { toast } = useToast();
  const { setUserInfo } = useUserStore();
  const [switchingAccount, setSwitchingAccount] = useState(false);

  const routerRef = useRef(router);
  const authRedirectingRef = useRef(false);

  useEffect(() => {
    routerRef.current = router;
  }, [router]);

  const redirectToLogin = useCallback(() => {
    const returnPath = routerRef.current.asPath || fallbackPath;
    void routerRef.current.replace(`/login?lastRoute=${safeEncodeURIComponent(returnPath)}`);
  }, [fallbackPath]);

  useEffect(() => {
    const handleAuthError = (event: Event) => {
      if (event instanceof CustomEvent && event.detail && typeof event.detail === 'object') {
        Object.assign(event.detail, { skipRedirect: true, skipClearToken: true });
      }
      if (authRedirectingRef.current) return;
      authRedirectingRef.current = true;
      clearToken();
      setUserInfo(null);
      toast({
        status: 'warning',
        title: t('common:support.user.Need to login')
      });
      redirectToLogin();
    };

    window.addEventListener(AUTH_ERROR_EVENT_NAME, handleAuthError);
    return () => {
      window.removeEventListener(AUTH_ERROR_EVENT_NAME, handleAuthError);
    };
  }, [redirectToLogin, setUserInfo, t, toast]);

  const handleSwitchAccount = useCallback(
    async ({ blocked }: { blocked: boolean }) => {
      if (switchingAccount || blocked) return;
      setSwitchingAccount(true);
      authRedirectingRef.current = true;
      setUserInfo(null);
      try {
        await clearToken({ revoke: true });
      } catch {
        // 忽略网络异常，仍继续跳转重新登录。
      } finally {
        redirectToLogin();
      }
    },
    [redirectToLogin, setUserInfo, switchingAccount]
  );

  const isAuthRedirecting = useCallback(() => authRedirectingRef.current, []);

  return {
    switchingAccount,
    handleSwitchAccount,
    isAuthRedirecting
  };
};

/** OAuth 独立授权卡片外壳，复用登录页 AuthPageShell 与统一品牌抬头。 */
export const OAuthShell = ({
  children,
  compact = false
}: {
  children: React.ReactNode;
  compact?: boolean;
}) => {
  const { isPc } = useSystem();
  const { feConfigs } = useSystemStore();
  const brandTitle = feConfigs?.systemTitle || 'FastGPT';

  return (
    <AuthPageShell
      containerProps={{ px: [0, 6], py: [0, 10] }}
      cardProps={{
        w: ['100%', '580px'],
        px: ['24px', '90px'],
        py: compact ? ['40px', '72px'] : ['40px', '64px'],
        gap: '24px'
      }}
    >
      {!isPc && (
        <Box alignSelf={'flex-start'}>
          <I18nLngSelector />
        </Box>
      )}

      <Flex alignItems={'center'} gap={'10px'}>
        <Flex
          w={'30px'}
          h={'30px'}
          borderRadius={'6px'}
          alignItems={'center'}
          justifyContent={'center'}
          bgGradient={'linear(to-b, rgba(249,249,249,0.4), rgba(233,233,233,0.4))'}
          border={'1px solid rgba(62,68,215,0.08)'}
          flexShrink={0}
        >
          <Image src={getWebReqUrl('/icon/logo.svg')} w={'22px'} h={'22px'} alt={brandTitle} />
        </Flex>
        <Text fontSize={'18px'} fontWeight={600} color={'#000000'} lineHeight={'26px'}>
          {brandTitle}
        </Text>
      </Flex>

      {children}
    </AuthPageShell>
  );
};

export const OAuthLoadingCard = () => (
  <OAuthShell compact>
    <Box position={'relative'} w={'100%'} minH={'160px'}>
      <Loading fixed={false} bg={'transparent'} />
    </Box>
  </OAuthShell>
);

export const OAuthSuccessCard = ({ clientName }: { clientName: string }) => {
  const { t } = useTranslation();
  const { feConfigs } = useSystemStore();
  const systemName = feConfigs?.systemTitle || 'FastGPT';

  return (
    <OAuthShell compact>
      <Text fontSize={'24px'} fontWeight={500} color={'#000000'} lineHeight={'32px'}>
        {t('login:oauth_success_title')}
      </Text>
      <Flex flexDirection={'column'} gap={'8px'}>
        <Text fontSize={'14px'} fontWeight={500} color={'#111824'} lineHeight={'20px'}>
          {t('login:oauth_success_desc', { clientName, systemName })}
        </Text>
        <Text fontSize={'13px'} color={'#667085'} lineHeight={'20px'}>
          {t('login:oauth_close_page_hint')}
        </Text>
      </Flex>
    </OAuthShell>
  );
};

export const OAuthErrorCard = () => {
  const { t } = useTranslation();

  return (
    <OAuthShell compact>
      <Flex alignItems={'center'} gap={'10px'}>
        <Box as={'span'} w={'24px'} h={'24px'} flexShrink={0} display={'inline-flex'}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="10" fill="#FEF2F2" stroke="#DC2626" strokeWidth="1.75" />
            <path d="M12 7.5V12.5" stroke="#DC2626" strokeWidth="2" strokeLinecap="round" />
            <circle cx="12" cy="16" r="1.15" fill="#DC2626" />
          </svg>
        </Box>
        <Text fontSize={'24px'} fontWeight={500} color={'#000000'} lineHeight={'32px'}>
          {t('login:oauth_failed_title')}
        </Text>
      </Flex>

      <Flex flexDirection={'column'} gap={'8px'}>
        <Text fontSize={'14px'} fontWeight={500} color={'#111824'} lineHeight={'20px'}>
          {t('login:oauth_invalid_or_expired_link')}
        </Text>
        <Text fontSize={'13px'} color={'#667085'} lineHeight={'20px'}>
          {t('login:oauth_retry_cli_hint')}
        </Text>
      </Flex>

      <Box
        w={'100%'}
        px={'14px'}
        py={'10px'}
        borderRadius={'6px'}
        bg={'#F4F6FA'}
        border={'1px solid #E2E8F0'}
        fontFamily={'mono'}
        fontSize={'13px'}
        fontWeight={500}
        color={'#334155'}
      >
        $ fastgpt login
      </Box>
    </OAuthShell>
  );
};

export const OAuthClientAccessBlock = ({ clientName }: { clientName: string }) => {
  const { t } = useTranslation();
  const { feConfigs } = useSystemStore();
  const systemName = feConfigs?.systemTitle || 'FastGPT';

  return (
    <Flex flexDirection={'column'} gap={'6px'}>
      <Text fontSize={'14px'} fontWeight={600} color={'#111824'} lineHeight={'20px'}>
        {clientName}
      </Text>
      <Text fontSize={'14px'} fontWeight={500} color={'#111824'} lineHeight={'20px'}>
        {t('login:oauth_request_access_desc', { systemName })}
      </Text>
    </Flex>
  );
};
