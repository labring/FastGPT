import React, { useCallback, useEffect, useState } from 'react';
import { Box, Button, Flex, Input, Spinner, Text } from '@chakra-ui/react';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import {
  formatOAuthUserCode,
  isValidNormalizedOAuthUserCode,
  normalizeOAuthUserCode
} from '@fastgpt/global/support/user/oauth/utils';
import { OAUTH_USER_CODE_LENGTH } from '@fastgpt/global/support/user/oauth/constants';
import type { GetOAuthDeviceResponse } from '@fastgpt/global/openapi/support/user/account/oauth/api';
import type { OAuthUserSummary } from '@fastgpt/global/support/user/oauth/type';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { approveOAuthDevice, getOAuthDeviceContext } from '@/web/support/user/oauth/api';
import { getTokenLogin, loginOut } from '@/web/support/user/api';
import { clearToken } from '@/web/support/user/auth';
import { useUserStore } from '@/web/support/user/useUserStore';
import { safeEncodeURIComponent } from '@/web/common/utils/uri';
import OAuthPageShell from './OAuthPageShell';
import OAuthAccountRow from './OAuthAccountRow';

type VerifySnapshot = {
  code: string;
  context: GetOAuthDeviceResponse | null;
  error: string;
};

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
 * OAuth Device Code 浏览器授权页（/oauth/device）。
 * 统一承载两种进入态：
 * 1. URL 带 ?user_code= 时自动填入并大号蓝色高亮，自动校验展示客户端信息
 * 2. 无参数时为空输入框，用户输入满 8 位自动校验客户端信息并点亮「同意授权」
 */
const OAuthDevicePage = () => {
  const router = useRouter();
  const { t } = useTranslation();
  const { setUserInfo } = useUserStore();

  const [currentUser, setCurrentUser] = useState<OAuthUserSummary | null>(null);
  const [userEditedCode, setUserEditedCode] = useState<string | null>(null);
  const [verifySnapshot, setVerifySnapshot] = useState<VerifySnapshot | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [approvedClientName, setApprovedClientName] = useState<string | null>(null);
  const [switchingAccount, setSwitchingAccount] = useState(false);

  const queryCode = router.isReady
    ? formatOAuthUserCode(readSingleQueryParam(router.query.user_code) ?? '')
    : '';
  const codeInput = userEditedCode ?? queryCode;
  const normalizedCode = normalizeOAuthUserCode(codeInput);
  const isCompleteLength = normalizedCode.length === OAUTH_USER_CODE_LENGTH;
  const isAlphabetValid = isValidNormalizedOAuthUserCode(normalizedCode);

  const redirectToLogin = useCallback(() => {
    const returnPath = router.asPath || '/oauth/device';
    void router.replace(`/login?lastRoute=${safeEncodeURIComponent(returnPath)}`);
  }, [router]);

  // 进入页面先确认登录态，未登录静默跳登录页并在登录后原路返回。
  useEffect(() => {
    if (!router.isReady) return;
    let cancelled = false;

    void getTokenLogin()
      .then((user) => {
        if (cancelled) return;
        setUserInfo(user);
        setCurrentUser({
          username: user.username,
          ...(user.avatar ? { avatar: user.avatar } : {})
        });
      })
      .catch(() => {
        if (cancelled) return;
        redirectToLogin();
      });

    return () => {
      cancelled = true;
    };
  }, [redirectToLogin, router.isReady, setUserInfo]);

  // 输满合法 8 位或从 query 自动回填后调用后端校验客户端信息。
  useEffect(() => {
    if (!currentUser || approvedClientName || !isCompleteLength || !isAlphabetValid) return;
    let cancelled = false;

    void getOAuthDeviceContext(normalizedCode)
      .then((res) => {
        if (cancelled) return;
        setVerifySnapshot({ code: normalizedCode, context: res, error: '' });
      })
      .catch((error) => {
        if (cancelled) return;
        if (isUnauthenticatedError(error)) {
          redirectToLogin();
          return;
        }
        setVerifySnapshot({
          code: normalizedCode,
          context: null,
          error: t('login:oauth_device_code_invalid')
        });
      });

    return () => {
      cancelled = true;
    };
  }, [
    approvedClientName,
    currentUser,
    isAlphabetValid,
    isCompleteLength,
    normalizedCode,
    redirectToLogin,
    t
  ]);

  const verifiedContext =
    isCompleteLength && isAlphabetValid && verifySnapshot?.code === normalizedCode
      ? verifySnapshot.context
      : null;
  const codeError = isCompleteLength
    ? !isAlphabetValid
      ? t('login:oauth_device_code_invalid')
      : verifySnapshot?.code === normalizedCode
        ? verifySnapshot.error
        : ''
    : '';
  const verifying =
    Boolean(currentUser) &&
    !approvedClientName &&
    isCompleteLength &&
    isAlphabetValid &&
    verifySnapshot?.code !== normalizedCode;

  const handleCodeChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const normalized = normalizeOAuthUserCode(e.target.value).slice(0, OAUTH_USER_CODE_LENGTH);
    setUserEditedCode(formatOAuthUserCode(normalized));
  }, []);

  const handleSwitchAccount = useCallback(async () => {
    if (switchingAccount || submitting) return;
    setSwitchingAccount(true);
    try {
      await loginOut();
    } catch {
      // 忽略网络异常，继续跳转重新登录。
    } finally {
      clearToken();
      setUserInfo(null);
      redirectToLogin();
    }
  }, [redirectToLogin, setUserInfo, submitting, switchingAccount]);

  const handleApprove = useCallback(async () => {
    if (!verifiedContext || submitting) return;
    setSubmitting(true);
    try {
      await approveOAuthDevice({ user_code: verifiedContext.user_code });
      setApprovedClientName(verifiedContext.client.name);
    } catch (error) {
      if (isUnauthenticatedError(error)) {
        redirectToLogin();
        return;
      }
      setVerifySnapshot({
        code: normalizedCode,
        context: null,
        error: t('login:oauth_device_code_invalid')
      });
    } finally {
      setSubmitting(false);
    }
  }, [normalizedCode, redirectToLogin, submitting, t, verifiedContext]);

  if (!currentUser) {
    return (
      <OAuthPageShell compact>
        <Flex alignItems={'center'} justifyContent={'center'} py={'32px'}>
          <Spinner size={'md'} color={'#3370FF'} />
        </Flex>
      </OAuthPageShell>
    );
  }

  if (approvedClientName) {
    return (
      <OAuthPageShell compact>
        <Text fontSize={'24px'} fontWeight={500} color={'#000000'} lineHeight={'32px'}>
          {t('login:oauth_success_title')}
        </Text>
        <Flex flexDirection={'column'} gap={'8px'}>
          <Text fontSize={'14px'} fontWeight={500} color={'#111824'} lineHeight={'20px'}>
            {t('login:oauth_success_desc', { clientName: approvedClientName })}
          </Text>
          <Text fontSize={'13px'} color={'#667085'} lineHeight={'20px'}>
            {t('login:oauth_close_page_hint')}
          </Text>
        </Flex>
      </OAuthPageShell>
    );
  }

  const isHighlighted = Boolean(verifiedContext) || (isCompleteLength && !codeError);

  return (
    <OAuthPageShell>
      <Text fontSize={'24px'} fontWeight={500} color={'#000000'} lineHeight={'32px'}>
        {t('login:oauth_device_title')}
      </Text>

      <OAuthAccountRow
        username={currentUser.username}
        avatar={currentUser.avatar}
        disabled={submitting || switchingAccount}
        onSwitchAccount={handleSwitchAccount}
      />

      <Flex flexDirection={'column'} gap={'8px'} w={'100%'}>
        <Text fontSize={'13px'} fontWeight={500} color={'#485264'} lineHeight={'18px'}>
          {isHighlighted
            ? t('login:oauth_device_verify_label')
            : t('login:oauth_device_input_label')}
        </Text>

        <Box position={'relative'} w={'100%'}>
          <Input
            value={codeInput}
            onChange={handleCodeChange}
            isDisabled={submitting}
            placeholder={t('login:oauth_device_input_placeholder')}
            maxLength={9}
            h={'56px'}
            textAlign={'center'}
            borderRadius={'8px'}
            bg={isHighlighted ? '#F0F5FF' : 'white'}
            borderWidth={'1.5px'}
            borderColor={codeError ? '#DC2626' : isHighlighted ? '#93B8FF' : '#D7DCE5'}
            color={isHighlighted ? '#1D4ED8' : '#111824'}
            fontFamily={codeInput ? 'mono' : 'inherit'}
            fontSize={isHighlighted ? '26px' : codeInput ? '22px' : '16px'}
            fontWeight={isHighlighted ? 700 : 500}
            letterSpacing={codeInput ? '4px' : 'normal'}
            _placeholder={{
              color: '#94A3B8',
              fontSize: '15px',
              fontWeight: 400,
              letterSpacing: 'normal'
            }}
            _focus={{
              borderColor: codeError ? '#DC2626' : '#3370FF',
              boxShadow: '0 0 0 1px #3370FF'
            }}
            autoComplete={'off'}
            spellCheck={false}
          />
          {verifying && (
            <Spinner
              size={'sm'}
              color={'#3370FF'}
              position={'absolute'}
              right={'14px'}
              top={'50%'}
              transform={'translateY(-50%)'}
            />
          )}
        </Box>

        {codeError ? (
          <Text fontSize={'12px'} color={'#DC2626'} lineHeight={'18px'}>
            {codeError}
          </Text>
        ) : (
          <Text fontSize={'12px'} color={'#667085'} lineHeight={'18px'}>
            {isHighlighted
              ? t('login:oauth_device_verify_hint')
              : t('login:oauth_device_input_hint')}
          </Text>
        )}
      </Flex>

      {verifiedContext && (
        <Flex flexDirection={'column'} gap={'6px'}>
          <Text fontSize={'14px'} fontWeight={600} color={'#111824'} lineHeight={'20px'}>
            {verifiedContext.client.name}
          </Text>
          <Text fontSize={'14px'} fontWeight={500} color={'#111824'} lineHeight={'20px'}>
            {t('login:oauth_request_access_desc')}
          </Text>
        </Flex>
      )}

      <Button
        w={'100%'}
        h={'40px'}
        variant={'primary'}
        isLoading={submitting}
        loadingText={t('login:oauth_authorizing')}
        isDisabled={!verifiedContext || verifying || switchingAccount}
        onClick={handleApprove}
      >
        {t('login:oauth_approve_button')}
      </Button>
    </OAuthPageShell>
  );
};

export default OAuthDevicePage;
