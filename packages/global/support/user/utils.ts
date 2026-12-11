import { UserStatusEnum } from './constant';
import type { UserStatusReadType } from './type';

export const getRandomUserAvatar = () => {
  const defaultAvatars = [
    '/imgs/avatar/RoyalBlueAvatar.svg',
    '/imgs/avatar/PurpleAvatar.svg',
    '/imgs/avatar/AdoraAvatar.svg',
    '/imgs/avatar/OrangeAvatar.svg',
    '/imgs/avatar/RedAvatar.svg',
    '/imgs/avatar/GrayModernAvatar.svg',
    '/imgs/avatar/TealAvatar.svg',
    '/imgs/avatar/GreenAvatar.svg',
    '/imgs/avatar/BrightBlueAvatar.svg',
    '/imgs/avatar/BlueAvatar.svg'
  ];

  return defaultAvatars[Math.floor(Math.random() * defaultAvatars.length)];
};

/** 历史缺失、null 和空字符串都表示用户尚未设置本地密码。 */
export const hasStoredPassword = (password: unknown): password is string =>
  typeof password === 'string' && password.length > 0;

/** 允许登录、维持会话与发起密码变更的显式用户状态白名单（认证与改密守卫共享单一事实源）。 */
export const ALLOWED_AUTH_USER_STATUSES = [UserStatusEnum.active, UserStatusEnum.inactive] as const;

const ALLOWED_AUTH_USER_STATUS_SET = new Set<string>(ALLOWED_AUTH_USER_STATUSES);

/**
 * 判断用户状态是否允许登录、维持会话或发起密码变更：
 * - 允许 `ALLOWED_AUTH_USER_STATUSES`（`active`、`inactive`）及历史缺省 `undefined`（沿用历史默认 `active`）；
 * - 拒绝 `forbidden` 与跨版本未知状态 `'unknown'` / `null`（fail-closed，防止旧实例放行新版本冻结或锁定账号）。
 */
export const isUserStatusAllowedForAuth = (status?: UserStatusReadType | null): boolean =>
  status === undefined || (typeof status === 'string' && ALLOWED_AUTH_USER_STATUS_SET.has(status));
