import { isSsoExternalAccountType, WECOM_SAAS_EXTERNAL_ACCOUNT_TYPE } from '../externalAccount';
import {
  AccountEmailUsernameSchema,
  AccountPhoneUsernameSchema,
  type AccountKind,
  type AccountVerificationCapabilities,
  type AccountVerificationMethod,
  type AccountVerificationPasswordPolicy,
  type AccountVerificationResolution,
  type RecognizedAccountKind
} from './type';

type ExternalVerificationMethod = Exclude<AccountVerificationMethod, 'oldPassword'>;

type VerificationCandidate = {
  accountKind: RecognizedAccountKind;
  methods: readonly ExternalVerificationMethod[];
};

const BUILT_IN_EXTERNAL_ACCOUNT_VERIFICATION_MAP: ReadonlyMap<string, VerificationCandidate> =
  new Map([
    ['wechat', { accountKind: 'wechat', methods: ['wechat'] }],
    ['github', { accountKind: 'github', methods: ['oauth/github'] }],
    ['google', { accountKind: 'google', methods: ['oauth/google'] }],
    ['microsoft', { accountKind: 'microsoft', methods: ['oauth/microsoft'] }],
    // SaaS 企业微信使用独立 type='wecom-saas' 严格走 oauth/wecom；私有化企微 SSO 的 type='wecom' 走 oauth/sso。
    [WECOM_SAAS_EXTERNAL_ACCOUNT_TYPE, { accountKind: 'wecom', methods: ['oauth/wecom'] }]
  ]);

const resolveVerificationCandidateByType = (type: string): VerificationCandidate | undefined => {
  const builtIn = BUILT_IN_EXTERNAL_ACCOUNT_VERIFICATION_MAP.get(type);
  if (builtIn) return builtIn;
  if (isSsoExternalAccountType(type)) {
    return { accountKind: 'sso', methods: ['oauth/sso'] };
  }
  return undefined;
};

const isExternalVerificationMethodAvailable = ({
  method,
  accountKind,
  capabilities
}: {
  method: ExternalVerificationMethod;
  accountKind: RecognizedAccountKind;
  capabilities: AccountVerificationCapabilities;
}) => {
  switch (method) {
    case 'code':
      return accountKind === 'email' ? capabilities.emailCode : capabilities.phoneCode;
    case 'wechat':
      return capabilities.wechat;
    case 'oauth/github':
      return capabilities.oauth.github;
    case 'oauth/google':
      return capabilities.oauth.google;
    case 'oauth/microsoft':
      return capabilities.oauth.microsoft;
    case 'oauth/wecom':
      return capabilities.oauth.wecom;
    case 'oauth/sso':
      return capabilities.oauth.sso;
    default: {
      const exhaustiveMethod: never = method;
      return exhaustiveMethod;
    }
  }
};

/**
 * 根据持久化 username 识别本地账号类型（仅区分邮箱、手机号与普通本地账号）。
 * 外部身份来源（WeChat / GitHub / Google / Microsoft / WeCom / SSO）统一以 `user_external_accounts` 为准，不再解析 username 前缀。
 */
export const resolveAccountKindByUsername = ({ username }: { username: string }): AccountKind => {
  const normalizedUsername = username.trim();
  if (!normalizedUsername) return 'invalid';

  if (AccountEmailUsernameSchema.safeParse(normalizedUsername).success) return 'email';
  if (AccountPhoneUsernameSchema.safeParse(normalizedUsername).success) return 'phone';
  return 'local';
};

/**
 * 根据持久化 username 和部署能力推导本地账号（邮箱 / 手机号 / 本地）的唯一验证方式。
 * 外部身份账号必须通过 `resolveAccountVerificationByBindings` 基于绑定表解析，不回退前缀猜测。
 */
export const resolveAccountVerificationByUsername = ({
  username,
  capabilities,
  allowPasswordFallback,
  oldPasswordAvailable
}: {
  username: string;
  capabilities: AccountVerificationCapabilities;
} & AccountVerificationPasswordPolicy): AccountVerificationResolution => {
  const accountKind = resolveAccountKindByUsername({ username });
  if (accountKind === 'invalid') {
    return {
      status: 'unsupported',
      accountKind: 'invalid',
      unsupportedReason: 'empty_username'
    };
  }

  const candidateMethods: readonly ExternalVerificationMethod[] =
    accountKind === 'email' || accountKind === 'phone' ? ['code'] : [];

  const method = candidateMethods.find((candidate) =>
    isExternalVerificationMethodAvailable({
      method: candidate,
      accountKind,
      capabilities
    })
  );
  if (method) {
    return {
      status: 'supported',
      accountKind,
      method
    };
  }

  if (allowPasswordFallback && oldPasswordAvailable) {
    return {
      status: 'supported',
      accountKind,
      method: 'oldPassword'
    };
  }

  return {
    status: 'unsupported',
    accountKind,
    unsupportedReason: 'no_available_verification_method'
  };
};

/**
 * 依据外部身份绑定表（user_external_accounts）中的 type 列表推导唯一验证方式：
 * - 存在绑定记录时，严格按绑定类型映射：内置第三方源（含 `wecom-saas` → `oauth/wecom`）走对应方式，其余 SSO type（含私有化 `wecom` / `feishu` / `dingtalk` / `sso`）统一走 `oauth/sso`；
 * - 无绑定记录时视为本地账号（邮箱 / 手机号 / 普通本地账号），不做 username 前缀推断。
 */
export const resolveAccountVerificationByBindings = ({
  externalAccountTypes,
  username,
  capabilities,
  allowPasswordFallback,
  oldPasswordAvailable
}: {
  externalAccountTypes?: readonly string[];
  username: string;
  capabilities: AccountVerificationCapabilities;
} & AccountVerificationPasswordPolicy): AccountVerificationResolution => {
  if (!externalAccountTypes || externalAccountTypes.length === 0) {
    return resolveAccountVerificationByUsername(
      allowPasswordFallback
        ? {
            username,
            capabilities,
            allowPasswordFallback: true,
            oldPasswordAvailable
          }
        : {
            username,
            capabilities,
            allowPasswordFallback: false
          }
    );
  }

  const candidates = externalAccountTypes
    .map((type) => resolveVerificationCandidateByType(type))
    .filter((item): item is VerificationCandidate => item !== undefined);

  for (const candidate of candidates) {
    const matchedMethod = candidate.methods.find((method) =>
      isExternalVerificationMethodAvailable({
        method,
        accountKind: candidate.accountKind,
        capabilities
      })
    );
    if (matchedMethod) {
      return {
        status: 'supported',
        accountKind: candidate.accountKind,
        method: matchedMethod
      };
    }
  }

  const accountKind: RecognizedAccountKind = candidates[0]?.accountKind ?? 'sso';
  if (allowPasswordFallback && oldPasswordAvailable) {
    return {
      status: 'supported',
      accountKind,
      method: 'oldPassword'
    };
  }

  return {
    status: 'unsupported',
    accountKind,
    unsupportedReason: 'no_available_verification_method'
  };
};
