import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Button, Flex, Spinner, Text } from '@chakra-ui/react';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import {
  GetOAuthAuthorizeQuerySchema,
  type GetOAuthAuthorizeResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { approveOAuthAuthorize, getOAuthAuthorizeContext } from '@/web/support/user/oauth/api';
import { loginOut } from '@/web/support/user/api';
import { clearToken } from '@/web/support/user/auth';
import { useUserStore } from '@/web/support/user/useUserStore';
import { safeEncodeURIComponent } from '@/web/common/utils/uri';
import OAuthPageShell from './OAuthPageShell';
import OAuthAccountRow from './OAuthAccountRow';

type AsyncStage = 'loading' | 'ready' | 'submitting' | 'success' | 'error';

const readSingleQueryParam = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

const isUnauthenticatedError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? error.code : undefined;
  const statusText = 'statusText' in error ? error.statusText : undefined;
  return (
    code === 401 ||
    statusText === ERROR_ENUM.unAuthorization ||
    (typeof statusText === 'string' &&
      Object.values(SessionErrEnum).includes(statusText as SessionErrEnum))
  );
};

/**
 * OAuth Loopback + PKCE 浏览器授权页（/oauth/authorize）。
 * 覆盖：授权确认 / 正在授权 / 授权成功 / 授权失败四态，不提供拒绝按钮。
 */
const OAuthAuthorizePage = () => {
  const router = useRouter();
  const { t } = useTranslation();
  const { setUserInfo } = useUserStore();

  const [asyncState, setAsyncState] = useState<{
    queryKey: string;
    stage: AsyncStage;
    context: GetOAuthAuthorizeResponse | null;
  }>({
    queryKey: '',
    stage: 'loading',
    context: null
  });
  const [switchingAccount, setSwitchingAccount] = useState(false);

  const parsedQuery = useMemo(() => {
    if (!router.isReady) return null;
    const raw = {
      client_id: readSingleQueryParam(router.query.client_id),
      redirect_uri: readSingleQueryParam(router.query.redirect_uri),
      response_type: readSingleQueryParam(router.query.response_type),
      state: readSingleQueryParam(router.query.state),
      code_challenge: readSingleQueryParam(router.query.code_challenge),
      code_challenge_method: readSingleQueryParam(router.query.code_challenge_method),
      scope: readSingleQueryParam(router.query.scope)
    };
    const result = GetOAuthAuthorizeQuerySchema.safeParse(raw);
    return result.success ? result.data : undefined;
  }, [router.isReady, router.query]);

  const queryKey = useMemo(() => (parsedQuery ? JSON.stringify(parsedQuery) : ''), [parsedQuery]);

  const redirectToLogin = useCallback(() => {
    const returnPath = router.asPath || '/oauth/authorize';
    void router.replace(`/login?lastRoute=${safeEncodeURIComponent(returnPath)}`);
  }, [router]);

  useEffect(() => {
    if (!router.isReady || !parsedQuery) return;
    let cancelled = false;

    void getOAuthAuthorizeContext(parsedQuery)
      .then((res) => {
        if (cancelled) return;
        setAsyncState({ queryKey, stage: 'ready', context: res });
      })
      .catch((error) => {
        if (cancelled) return;
        if (isUnauthenticatedError(error)) {
          redirectToLogin();
          return;
        }
        setAsyncState({ queryKey, stage: 'error', context: null });
      });

    return () => {
      cancelled = true;
    };
  }, [parsedQuery, queryKey, redirectToLogin, router.isReady]);

  const stage: AsyncStage = !router.isReady
    ? 'loading'
    : parsedQuery === undefined
      ? 'error'
      : asyncState.queryKey === queryKey
        ? asyncState.stage
        : 'loading';

  const context = asyncState.queryKey === queryKey ? asyncState.context : null;

  const handleSwitchAccount = useCallback(async () => {
    if (switchingAccount || stage === 'submitting') return;
    setSwitchingAccount(true);
    try {
      await loginOut();
    } catch {
      // 忽略网络异常，仍清理本机登录态并跳转重新登录。
    } finally {
      clearToken();
      setUserInfo(null);
      redirectToLogin();
    }
  }, [redirectToLogin, setUserInfo, stage, switchingAccount]);

  const handleApprove = useCallback(async () => {
    if (!parsedQuery || stage !== 'ready' || !context) return;
    setAsyncState({ queryKey, stage: 'submitting', context });
    try {
      const { redirectTo } = await approveOAuthAuthorize(parsedQuery);
      setAsyncState({ queryKey, stage: 'success', context });
      window.location.assign(redirectTo);
    } catch (error) {
      if (isUnauthenticatedError(error)) {
        redirectToLogin();
        return;
      }
      setAsyncState({ queryKey, stage: 'error', context: null });
    }
  }, [context, parsedQuery, queryKey, redirectToLogin, stage]);

  if (stage === 'loading') {
    return (
      <OAuthPageShell compact>
        <Flex alignItems={'center'} justifyContent={'center'} py={'32px'}>
          <Spinner size={'md'} color={'#3370FF'} />
        </Flex>
      </OAuthPageShell>
    );
  }

  if (stage === 'error') {
    return (
      <OAuthPageShell compact>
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
      </OAuthPageShell>
    );
  }

  if (stage === 'success' && context) {
    return (
      <OAuthPageShell compact>
        <Text fontSize={'24px'} fontWeight={500} color={'#000000'} lineHeight={'32px'}>
          {t('login:oauth_success_title')}
        </Text>
        <Flex flexDirection={'column'} gap={'8px'}>
          <Text fontSize={'14px'} fontWeight={500} color={'#111824'} lineHeight={'20px'}>
            {t('login:oauth_success_desc', { clientName: context.client.name })}
          </Text>
          <Text fontSize={'13px'} color={'#667085'} lineHeight={'20px'}>
            {t('login:oauth_close_page_hint')}
          </Text>
        </Flex>
      </OAuthPageShell>
    );
  }

  if (!context) return null;

  const isSubmitting = stage === 'submitting';

  return (
    <OAuthPageShell>
      <Text fontSize={'24px'} fontWeight={500} color={'#000000'} lineHeight={'32px'}>
        {t('login:oauth_title')}
      </Text>

      <OAuthAccountRow
        username={context.user.username}
        avatar={context.user.avatar}
        disabled={isSubmitting || switchingAccount}
        onSwitchAccount={handleSwitchAccount}
      />

      <Flex flexDirection={'column'} gap={'6px'}>
        <Text fontSize={'14px'} fontWeight={600} color={'#111824'} lineHeight={'20px'}>
          {context.client.name}
        </Text>
        <Text fontSize={'14px'} fontWeight={500} color={'#111824'} lineHeight={'20px'}>
          {t('login:oauth_request_access_desc')}
        </Text>
      </Flex>

      <Button
        w={'100%'}
        h={'40px'}
        variant={'primary'}
        isLoading={isSubmitting}
        loadingText={t('login:oauth_authorizing')}
        isDisabled={switchingAccount}
        onClick={handleApprove}
      >
        {t('login:oauth_approve_button')}
      </Button>
    </OAuthPageShell>
  );
};

export default OAuthAuthorizePage;
