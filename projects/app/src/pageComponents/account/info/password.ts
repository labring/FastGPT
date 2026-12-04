/** 判断当前账号是否允许从用户信息页进入密码管理。企微与受限 SSO 均由后端 passwordAvailable 统一判定。 */
export const canManagePasswordFromAccountInfo = ({
  username,
  passwordAvailable
}: {
  username?: string;
  passwordAvailable?: boolean;
}) => passwordAvailable !== false && !!username;

/** 仅在用户详情已加载且当前账号允许使用密码时检查密码是否过期。 */
export const shouldCheckPasswordExpiration = ({
  userId,
  passwordAvailable
}: {
  userId?: string;
  passwordAvailable?: boolean;
}) => Boolean(userId) && passwordAvailable !== false;
