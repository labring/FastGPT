import type { AccountVerificationResolution } from '../verification/type';
import {
  resolveAccountVerificationByBindings,
  resolveAccountVerificationByUsername
} from '../verification/utils';
import type { AccountCancellationResolveResult, AccountCancellationResolverInput } from './type';

const narrowVerificationResolutionToCancellation = (
  result: AccountVerificationResolution
): AccountCancellationResolveResult => {
  if (result.status === 'unsupported') {
    return {
      status: 'unsupported',
      accountKind: result.accountKind,
      unsupportedReason:
        result.unsupportedReason === 'empty_username'
          ? 'empty_username'
          : 'verification_unavailable'
    };
  }

  if (result.method === 'oldPassword') {
    return {
      status: 'unsupported',
      accountKind: result.accountKind,
      unsupportedReason: 'password_verification_not_allowed'
    };
  }

  return {
    status: 'supported',
    accountKind: result.accountKind,
    method: result.method
  };
};

/** 将统一 resolver 的结果收窄为注销允许的非密码验证方式（兼容未迁入绑定表的纯 username 调用）。 */
export const resolveAccountCancellationByUsername = ({
  username,
  capabilities
}: AccountCancellationResolverInput): AccountCancellationResolveResult =>
  narrowVerificationResolutionToCancellation(
    resolveAccountVerificationByUsername({
      username: username ?? '',
      capabilities,
      // 注销不实际使用密码；这里保留 fallback 仅用于将该分类收窄为既有注销错误。
      allowPasswordFallback: true,
      oldPasswordAvailable: true
    })
  );

/** 优先依据外部身份绑定记录推导注销可用的非密码验证方式，无绑定记录时平滑回退旧 username 规则。 */
export const resolveAccountCancellationByBindings = ({
  externalAccountTypes,
  username,
  capabilities
}: AccountCancellationResolverInput & {
  externalAccountTypes?: readonly string[];
}): AccountCancellationResolveResult =>
  narrowVerificationResolutionToCancellation(
    resolveAccountVerificationByBindings({
      externalAccountTypes,
      username: username ?? '',
      capabilities,
      allowPasswordFallback: true,
      oldPasswordAvailable: true
    })
  );
