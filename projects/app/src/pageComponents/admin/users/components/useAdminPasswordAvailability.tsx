import { Box } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import type { PasswordAvailabilityReason } from '@fastgpt/global/support/user/account/password/type';
import {
  isSsoPasswordPolicyEnabled,
  resolvePasswordAvailabilityForUsername,
  type SsoPasswordPolicyConfig
} from '@fastgpt/global/support/user/account/password/utils';

export type AdminEditPasswordAvailabilityInput = {
  existingUsername?: string;
  watchedUsername?: string;
  isSsoUser?: boolean;
  passwordAvailability?: PasswordAvailabilityReason;
};

/**
 * 解析管理端「编辑用户」弹窗的平台密码可用性原因：
 * - 优先消费服务端基于 `user_external_accounts` 返回的权威 `passwordAvailability`（消除自建 wecom- SSO 与带连字符非 SSO 账号的前后端错位）；
 * - 兼容滚动升级窗口内尚未返回 `passwordAvailability` 的旧版 Pro，按 `isSsoUser` 与历史前缀降级；
 * - 仅当管理员在弹窗内修改用户名时，额外按新用户名预检是否落入受限命名空间，与 `updateUser.ts` 保持同口径。
 */
export const resolveAdminEditPasswordAvailability = ({
  existingUsername,
  watchedUsername,
  isSsoUser,
  passwordAvailability,
  sso
}: AdminEditPasswordAvailabilityInput & {
  sso?: SsoPasswordPolicyConfig;
}): PasswordAvailabilityReason => {
  if (passwordAvailability !== undefined) {
    if (passwordAvailability !== 'available') {
      return passwordAvailability;
    }
  } else {
    if (isSsoUser && isSsoPasswordPolicyEnabled(sso)) {
      return 'sso';
    }
    if (isSsoUser !== true && existingUsername?.trim().startsWith('wecom-')) {
      return 'wecom';
    }
  }

  if (watchedUsername !== undefined && watchedUsername !== existingUsername) {
    return resolvePasswordAvailabilityForUsername(watchedUsername, sso);
  }
  return 'available';
};

/** 管理端新增用户弹窗：用户名尚未入库，按用户名规则实时预判密码可用性。 */
export const useAdminAddPasswordAvailability = (
  username: string | undefined
): PasswordAvailabilityReason => {
  const { feConfigs } = useSystemStore();
  return resolvePasswordAvailabilityForUsername(username, feConfigs?.sso);
};

/** 管理端编辑用户弹窗：消费服务端绑定表权威判定，并在改名时联动预检目标用户名。 */
export const useAdminEditPasswordAvailability = (
  input: AdminEditPasswordAvailabilityInput
): PasswordAvailabilityReason => {
  const { feConfigs } = useSystemStore();
  return resolveAdminEditPasswordAvailability({
    ...input,
    sso: feConfigs?.sso
  });
};

/** 策略命中时的说明文案，替代被禁用的密码输入框，避免管理员提交后才收到后端报错。 */
export const SsoPasswordUnavailableTip = ({
  reason = 'sso'
}: {
  reason?: Exclude<PasswordAvailabilityReason, 'available'>;
}) => {
  const { t } = useTranslation();
  return (
    <Box fontSize="sm" color="myGray.500" lineHeight="20px">
      {reason === 'wecom'
        ? t('admin:password_unavailable_wecom_tip')
        : t('admin:password_unavailable_sso_tip')}
    </Box>
  );
};
