import React, { useCallback, useEffect, useState } from 'react';
import { Box, Button, Flex, Input, Text } from '@chakra-ui/react';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import Loading from '@fastgpt/web/components/common/MyLoading';
import {
  formatOAuthUserCode,
  isValidNormalizedOAuthUserCode,
  normalizeOAuthUserCode
} from '@fastgpt/global/support/user/oauth/utils';
import { OAUTH_USER_CODE_LENGTH } from '@fastgpt/global/support/user/oauth/constants';
import type { GetOAuthDeviceResponse } from '@fastgpt/global/openapi/support/user/account/oauth/api';
import type { OAuthUserSummary } from '@fastgpt/global/support/user/oauth/type';
import { approveOAuthDevice, getOAuthDeviceContext } from '@/web/support/user/oauth/api';
import { getTokenLogin } from '@/web/support/user/api';
import { useUserStore } from '@/web/support/user/useUserStore';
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

type VerifySnapshot = {
  code: string;
  context: GetOAuthDeviceResponse | null;
  failed: boolean;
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
  const { switchingAccount, handleSwitchAccount, isAuthRedirecting } =
    useOAuthConsentLifecycle('/oauth/device');

  const [currentUser, setCurrentUser] = useState<OAuthUserSummary | null>(null);
  const [userLoadFailed, setUserLoadFailed] = useState(false);
  const [userEditedCode, setUserEditedCode] = useState<string | null>(null);
  const [verifySnapshot, setVerifySnapshot] = useState<VerifySnapshot | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [approvedClientName, setApprovedClientName] = useState<string | null>(null);

  const queryCode = router.isReady
    ? formatOAuthUserCode(readSingleQueryParam(router.query.user_code) ?? '')
    : '';
  const isPrefilledFromLink = userEditedCode === null && Boolean(queryCode);
  const codeInput = userEditedCode ?? queryCode;
  const normalizedCode = normalizeOAuthUserCode(codeInput);
  const isCompleteLength = normalizedCode.length === OAUTH_USER_CODE_LENGTH;
  const isAlphabetValid = isValidNormalizedOAuthUserCode(normalizedCode);

  // 进入页面先确认登录态；401 由全局 AUTH_ERROR_EVENT 接管跳转，非 401 异常展示错误页而非误跳登录。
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
        if (cancelled || isAuthRedirecting()) return;
        setUserLoadFailed(true);
      });

    return () => {
      cancelled = true;
    };
  }, [isAuthRedirecting, router.isReady, setUserInfo]);

  // 输满合法 8 位或从 query 自动回填后调用后端校验客户端信息。
  useEffect(() => {
    if (!currentUser || approvedClientName || !isCompleteLength || !isAlphabetValid) return;
    let cancelled = false;

    void getOAuthDeviceContext(normalizedCode)
      .then((res) => {
        if (cancelled) return;
        setVerifySnapshot({ code: normalizedCode, context: res, failed: false });
      })
      .catch(() => {
        if (cancelled || isAuthRedirecting()) return;
        setVerifySnapshot({ code: normalizedCode, context: null, failed: true });
      });

    return () => {
      cancelled = true;
    };
  }, [
    approvedClientName,
    currentUser,
    isAlphabetValid,
    isAuthRedirecting,
    isCompleteLength,
    normalizedCode
  ]);

  const verifiedContext =
    isCompleteLength && isAlphabetValid && verifySnapshot?.code === normalizedCode
      ? verifySnapshot.context
      : null;
  const hasCodeError =
    isCompleteLength &&
    (!isAlphabetValid || (verifySnapshot?.code === normalizedCode && verifySnapshot.failed));
  const codeError = hasCodeError ? t('login:oauth_device_code_invalid') : '';
  const verifying =
    Boolean(currentUser) &&
    !approvedClientName &&
    isCompleteLength &&
    isAlphabetValid &&
    verifySnapshot?.code !== normalizedCode;

  const handleCodeChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const normalized = normalizeOAuthUserCode(e.target.value).slice(0, OAUTH_USER_CODE_LENGTH);
    setUserEditedCode(formatOAuthUserCode(normalized));
    if (normalized.length < OAUTH_USER_CODE_LENGTH) {
      setVerifySnapshot(null);
    }
  }, []);

  const onSwitchAccount = useCallback(
    () => handleSwitchAccount({ blocked: submitting }),
    [handleSwitchAccount, submitting]
  );

  const handleApprove = useCallback(async () => {
    if (!verifiedContext || submitting) return;
    setSubmitting(true);
    try {
      await approveOAuthDevice({ user_code: verifiedContext.user_code });
      setApprovedClientName(verifiedContext.client.name);
    } catch {
      if (isAuthRedirecting()) return;
      setVerifySnapshot({ code: normalizedCode, context: null, failed: true });
    } finally {
      setSubmitting(false);
    }
  }, [isAuthRedirecting, normalizedCode, submitting, verifiedContext]);

  if (userLoadFailed) {
    return <OAuthErrorCard />;
  }

  if (!currentUser) {
    return <OAuthLoadingCard />;
  }

  if (approvedClientName) {
    return <OAuthSuccessCard clientName={approvedClientName} />;
  }

  const isHighlighted = Boolean(verifiedContext) || (isCompleteLength && !hasCodeError);

  return (
    <OAuthShell>
      <Text fontSize={'24px'} fontWeight={500} color={'#000000'} lineHeight={'32px'}>
        {t('login:oauth_device_title')}
      </Text>

      <OAuthAccountRow
        username={currentUser.username}
        avatar={currentUser.avatar}
        disabled={submitting || switchingAccount}
        onSwitchAccount={onSwitchAccount}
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
            maxLength={32}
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
            <Box
              position={'absolute'}
              right={'14px'}
              top={'50%'}
              transform={'translateY(-50%)'}
              w={'20px'}
              h={'20px'}
              pointerEvents={'none'}
            >
              <Loading fixed={false} size={'sm'} bg={'transparent'} />
            </Box>
          )}
        </Box>

        {codeError ? (
          <Text fontSize={'12px'} color={'#DC2626'} lineHeight={'18px'}>
            {codeError}
          </Text>
        ) : (
          <Text fontSize={'12px'} color={'#667085'} lineHeight={'18px'}>
            {isPrefilledFromLink
              ? t('login:oauth_device_verify_hint')
              : t('login:oauth_device_input_hint')}
          </Text>
        )}
      </Flex>

      {verifiedContext && <OAuthClientAccessBlock clientName={verifiedContext.client.name} />}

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
    </OAuthShell>
  );
};

export default OAuthDevicePage;
