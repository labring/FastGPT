/**
 * 「禁止 SSO 用户使用平台密码」策略所需的 SSO 配置切片。
 *
 * 服务端先根据 Pro 部署配置派生 enabled，客户端直接消费该能力标志。
 * 策略函数只接收能力与开关，不依赖地址或整个配置对象。
 */
export type SsoPasswordPolicyConfig = {
  enabled?: boolean;
  disablePasswordForSsoUsers?: boolean;
};

/**
 * 判断某个部署是否开启了「禁止 SSO 用户使用平台密码」。
 *
 * 口径：必须**同时**接入 SSO 并显式打开开关。只打开开关但未接入 SSO 时策略不成立；
 * 反过来只接入 SSO 也不应影响任何账号的密码能力。
 */
export const isSsoPasswordPolicyEnabled = (sso?: SsoPasswordPolicyConfig) =>
  sso?.enabled === true && sso?.disablePasswordForSsoUsers === true;
