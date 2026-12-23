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

const EXTERNAL_ACCOUNT_TYPE_TO_VERIFICATION: ReadonlyMap<
  string,
  { accountKind: RecognizedAccountKind; method: ExternalVerificationMethod }
> = new Map([
  ['wechat', { accountKind: 'wechat', method: 'wechat' }],
  ['github', { accountKind: 'github', method: 'oauth/github' }],
  ['google', { accountKind: 'google', method: 'oauth/google' }],
  ['microsoft', { accountKind: 'microsoft', method: 'oauth/microsoft' }],
  ['wecom', { accountKind: 'wecom', method: 'oauth/wecom' }],
  ['sso', { accountKind: 'sso', method: 'oauth/sso' }]
]);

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
 * 根据持久化 username 和 SSO 配置状态识别账号类型。
 * 邮箱、手机号和已知第三方前缀优先于通用 SSO 连字符规则。
 */
export const resolveAccountKindByUsername = ({
  username,
  ssoConfigured
}: {
  username: string;
  ssoConfigured: boolean;
}): AccountKind => {
  const normalizedUsername = username.trim();
  if (!normalizedUsername) return 'invalid';

  const firstSeparatorIndex = normalizedUsername.indexOf('-');
  const prefix =
    firstSeparatorIndex > 0 && firstSeparatorIndex < normalizedUsername.length - 1
      ? normalizedUsername.slice(0, firstSeparatorIndex)
      : undefined;

  if (AccountEmailUsernameSchema.safeParse(normalizedUsername).success) return 'email';
  if (AccountPhoneUsernameSchema.safeParse(normalizedUsername).success) return 'phone';
  if (prefix === 'wechat') return 'wechat';
  if (prefix === 'git') return 'github';
  if (prefix === 'google') return 'google';
  if (prefix === 'microsoft') return 'microsoft';
  if (prefix === 'wecom') return 'wecom';
  if (ssoConfigured && prefix) return 'sso';
  return 'local';
};

/**
 * 根据持久化 username 和部署能力推导唯一验证方式。
 * 该纯函数只做分类和降级，不读取运行环境，也不改写传入的 username。
 * 只有调用方显式允许且数据库确认存在密码时，才降级为旧密码验证。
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
  const accountKind = resolveAccountKindByUsername({
    username,
    ssoConfigured: capabilities.oauth.sso
  });
  if (accountKind === 'invalid') {
    return {
      status: 'unsupported',
      accountKind: 'invalid',
      unsupportedReason: 'empty_username'
    };
  }

  const candidateMethods: readonly ExternalVerificationMethod[] = (() => {
    switch (accountKind) {
      case 'email':
      case 'phone':
        return ['code'];
      case 'wechat':
        return ['wechat'];
      case 'github':
        return ['oauth/github'];
      case 'google':
        return ['oauth/google'];
      case 'microsoft':
        return ['oauth/microsoft'];
      case 'wecom':
        return ['oauth/sso', 'oauth/wecom'];
      case 'sso':
        return ['oauth/sso'];
      case 'local':
        return [];
      default: {
        const exhaustiveAccountKind: never = accountKind;
        return exhaustiveAccountKind;
      }
    }
  })();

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
 * 优先依据外部身份绑定表（user_external_accounts）中的 type 列表推导唯一验证方式：
 * - 存在绑定记录时，严格按绑定类型映射（wecom 只走 oauth/wecom、sso 只走 oauth/sso，彻底消除 wecom- 前缀歧义），
 *   不回退 username 前缀推断；
 * - 尚无绑定记录（本地邮箱/手机号账号或存量未迁移外部账号）时，平滑回退至 resolveAccountVerificationByUsername。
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
    .map((type) => EXTERNAL_ACCOUNT_TYPE_TO_VERIFICATION.get(type))
    .filter((item): item is NonNullable<typeof item> => item !== undefined);

  const matched = candidates.find((candidate) =>
    isExternalVerificationMethodAvailable({
      method: candidate.method,
      accountKind: candidate.accountKind,
      capabilities
    })
  );
  if (matched) {
    return {
      status: 'supported',
      accountKind: matched.accountKind,
      method: matched.method
    };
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
