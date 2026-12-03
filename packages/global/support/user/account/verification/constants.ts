import type { z } from 'zod';
import type { OAuthAccountVerificationMethod } from './type';

/** 邮件和短信验证码的业务模板类型。 */
export enum VerificationCodeTypeEnum {
  /** @deprecated 旧自助注册已收敛至验证码登录（login），仅保留用于兼容历史迁移数据。 */
  register = 'register',
  findPassword = 'findPassword',
  passwordChange = 'passwordChange',
  unsubscribe = 'unsubscribe',
  bindNotification = 'bindNotification',
  login = 'login'
}

/** 账号身份验证支持的 OAuth provider，微信扫码在验证 method 中单独处理。 */
export const oauthAccountVerificationProviders = [
  'github',
  'google',
  'microsoft',
  'wecom',
  'sso'
] as const;

export const oauthAccountVerificationMethods = [
  'oauth/github',
  'oauth/google',
  'oauth/microsoft',
  'oauth/wecom',
  'oauth/sso'
] as const;

type OAuthVerificationSchemaTuple<Schema extends z.ZodType> = [
  Schema,
  Schema,
  Schema,
  Schema,
  Schema
];

export const createOAuthVerificationSchemaTuple = <Schema extends z.ZodType>(
  createSchema: (method: OAuthAccountVerificationMethod) => Schema
): OAuthVerificationSchemaTuple<Schema> => {
  const [github, google, microsoft, wecom, sso]: readonly [
    OAuthAccountVerificationMethod,
    OAuthAccountVerificationMethod,
    OAuthAccountVerificationMethod,
    OAuthAccountVerificationMethod,
    OAuthAccountVerificationMethod
  ] = oauthAccountVerificationMethods;

  return [
    createSchema(github),
    createSchema(google),
    createSchema(microsoft),
    createSchema(wecom),
    createSchema(sso)
  ];
};

export const accountExternalVerificationMethods = [
  'code',
  'wechat',
  ...oauthAccountVerificationMethods
] as const;

export const accountVerificationMethods = [
  ...accountExternalVerificationMethods,
  'oldPassword'
] as const;

export const recognizedAccountKinds = [
  'email',
  'phone',
  'local',
  'wechat',
  'github',
  'google',
  'microsoft',
  'wecom',
  'sso'
] as const;
