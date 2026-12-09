import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Text } from '@chakra-ui/react';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import {
  GetOAuthAuthorizeQuerySchema,
  type GetOAuthAuthorizeResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import { OAUTH_CLI_CLIENT_ID } from '@fastgpt/global/support/user/oauth/constants';
import { approveOAuthAuthorize, getOAuthAuthorizeContext } from '@/web/support/user/oauth/api';
import OAuthAccountRow from './OAuthAccountRow';
import {
  OAuthClientAccessBlock,
  OAuthErrorCard,
  OAuthLoadingCard,
  OAuthShell,
  OAuthSuccessCard,
  readSingleQueryParam,
  useOAuthConsentLifecycle
} from './OAuthConsentParts';

type AsyncStage = 'loading' | 'ready' | 'submitting' | 'success' | 'error';

const isSafeOAuthCallbackRedirect = (redirectTo: string, expectedRedirectUri: string): boolean => {
  try {
    const actual = new URL(redirectTo);
    const expected = new URL(expectedRedirectUri);
    return (
      (actual.protocol === 'http:' || actual.protocol === 'https:') &&
      actual.origin === expected.origin &&
      actual.pathname === expected.pathname
    );
  } catch {
    return false;
  }
};

const withCliCallbackLocaleHash = ({
  redirectTo,
  clientId,
  locale
}: {
  redirectTo: string;
  clientId: string;
  locale?: string;
}): string => {
  if (clientId !== OAUTH_CLI_CLIENT_ID || !locale) return redirectTo;
  const lower = locale.trim().toLowerCase();
  const mappedLang = lower.startsWith('zh') ? 'zh-CN' : lower.startsWith('en') ? 'en' : '';
  if (!mappedLang) return redirectTo;
  try {
    const target = new URL(redirectTo);
    if (!target.hash) {
      target.hash = `lang=${mappedLang}`;
    }
    return target.toString();
  } catch {
    return redirectTo;
  }
};

/**
 * OAuth Loopback + PKCE 浏览器授权页（/oauth/authorize）。
 * 覆盖：授权确认 / 正在授权 / 授权成功 / 授权失败四态，不提供拒绝按钮。
 */
const OAuthAuthorizePage = () => {
  const router = useRouter();
  const { t, i18n } = useTranslation();
  const { switchingAccount, handleSwitchAccount, isAuthRedirecting } =
    useOAuthConsentLifecycle('/oauth/authorize');

  const [asyncState, setAsyncState] = useState<{
    queryKey: string;
    stage: AsyncStage;
    context: GetOAuthAuthorizeResponse | null;
  }>({
    queryKey: '',
    stage: 'loading',
    context: null
  });
  const committedQueryKeyRef = useRef<string | null>(null);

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

  useEffect(() => {
    if (!router.isReady || !parsedQuery) return;
    // 同一次授权已提交或成功后不再因语言切换等路由重渲染重复拉取并重置状态。
    if (committedQueryKeyRef.current === queryKey) return;
    let cancelled = false;

    void getOAuthAuthorizeContext(parsedQuery)
      .then((res) => {
        if (cancelled) return;
        setAsyncState({ queryKey, stage: 'ready', context: res });
      })
      .catch(() => {
        if (cancelled || isAuthRedirecting()) return;
        setAsyncState({ queryKey, stage: 'error', context: null });
      });

    return () => {
      cancelled = true;
    };
  }, [isAuthRedirecting, parsedQuery, queryKey, router.isReady]);

  const stage: AsyncStage = !router.isReady
    ? 'loading'
    : parsedQuery === undefined
      ? 'error'
      : asyncState.queryKey === queryKey
        ? asyncState.stage
        : 'loading';

  const context = asyncState.queryKey === queryKey ? asyncState.context : null;

  const onSwitchAccount = useCallback(
    () => handleSwitchAccount({ blocked: stage === 'submitting' }),
    [handleSwitchAccount, stage]
  );

  const handleApprove = useCallback(async () => {
    if (!parsedQuery || stage !== 'ready' || !context) return;
    committedQueryKeyRef.current = queryKey;
    setAsyncState({ queryKey, stage: 'submitting', context });
    try {
      const { redirectTo } = await approveOAuthAuthorize(parsedQuery);
      if (!isSafeOAuthCallbackRedirect(redirectTo, parsedQuery.redirect_uri)) {
        committedQueryKeyRef.current = null;
        setAsyncState({ queryKey, stage: 'error', context: null });
        return;
      }
      setAsyncState({ queryKey, stage: 'success', context });
      window.location.replace(
        withCliCallbackLocaleHash({
          redirectTo,
          clientId: parsedQuery.client_id,
          locale: i18n.language || router.locale
        })
      );
    } catch {
      if (isAuthRedirecting()) return;
      committedQueryKeyRef.current = null;
      setAsyncState({ queryKey, stage: 'error', context: null });
    }
  }, [context, i18n.language, isAuthRedirecting, parsedQuery, queryKey, router.locale, stage]);

  if (stage === 'loading') {
    return <OAuthLoadingCard />;
  }

  if (stage === 'error') {
    return <OAuthErrorCard />;
  }

  if (stage === 'success' && context) {
    return <OAuthSuccessCard clientName={context.client.name} />;
  }

  if (!context) return null;

  const isSubmitting = stage === 'submitting';

  return (
    <OAuthShell>
      <Text fontSize={'24px'} fontWeight={500} color={'#000000'} lineHeight={'32px'}>
        {t('login:oauth_title')}
      </Text>

      <OAuthAccountRow
        username={context.user.username}
        avatar={context.user.avatar}
        disabled={isSubmitting || switchingAccount}
        onSwitchAccount={onSwitchAccount}
      />

      <OAuthClientAccessBlock clientName={context.client.name} />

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
    </OAuthShell>
  );
};

export default OAuthAuthorizePage;
