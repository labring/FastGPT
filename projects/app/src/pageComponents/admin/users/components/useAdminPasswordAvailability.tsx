import { Box } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import type { PasswordAvailabilityReason } from '@fastgpt/global/support/user/account/password/type';
import {
  isSsoPasswordPolicyEnabled,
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
 * - 仅消费服务端基于 `user_external_accounts` 返回的权威 `passwordAvailability`（或滚动升级窗口内未返回该字段时的 `isSsoUser`）；
 * - 不再依据 `username` 前缀预判外部来源或企业微信归属。
 */
export const resolveAdminEditPasswordAvailability = ({
  isSsoUser,
  passwordAvailability,
  sso
}: AdminEditPasswordAvailabilityInput & {
  sso?: SsoPasswordPolicyConfig;
}): PasswordAvailabilityReason => {
  if (passwordAvailability !== undefined) {
    return passwordAvailability;
  }
  if (isSsoUser && isSsoPasswordPolicyEnabled(sso)) {
    return 'sso';
  }
  return 'available';
};

/** 管理端新增用户弹窗：新建账号尚无外部身份绑定，统一按可用处理，不再按 username 前缀预判。 */
export const useAdminAddPasswordAvailability = (
  _username: string | undefined
): PasswordAvailabilityReason => 'available';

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
