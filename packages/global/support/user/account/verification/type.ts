import { z } from 'zod';
import { fallbackEnum, strictEnum } from '../../../../common/zod/enum';
import {
  accountExternalVerificationMethods,
  accountVerificationMethods,
  oauthAccountVerificationMethods,
  oauthAccountVerificationProviders,
  recognizedAccountKinds,
  VerificationCodeTypeEnum
} from './constants';
import type { LangEnum } from '../../../../common/i18n/type';
import type { FastGPTSemType } from '../../../marketing/type';

export const ACCOUNT_VERIFICATION_PURPOSES = [
  'login',
  'register',
  'forgetPassword',
  'changePassword',
  'unsubscribe',
  'bindNotification'
] as const;
export const AccountVerificationPurposeSchema = strictEnum(ACCOUNT_VERIFICATION_PURPOSES, {
  reason: '账号验证场景用于安全鉴权与验证码用途强绑定，禁止未知场景降级绕过'
});
export type AccountVerificationPurpose = z.infer<typeof AccountVerificationPurposeSchema>;

export const VerificationTtlSeconds = {
  short: 30,
  medium: 5 * 60,
  long: 60 * 60
} as const;

export type VerificationTtlPreset = keyof typeof VerificationTtlSeconds;

/**
 * Temporary verification material types and the scenes in which each material is valid.
 * Keeping this map in the shared package prevents the service and Pro package from
 * independently declaring incompatible scene unions.
 */
export const VERIFICATION_TYPES = [
  'password',
  'code',
  'captcha',
  'puzzle',
  'wechat',
  'oauth',
  'loginChallenge'
] as const;
export type VerificationType = (typeof VERIFICATION_TYPES)[number];

export const VERIFICATION_SCENES_BY_TYPE = {
  password: ['login', 'changePassword'],
  code: [
    'login',
    'register',
    'forgetPassword',
    'changePassword',
    'unsubscribe',
    'bindNotification'
  ],
  captcha: [
    'login',
    'register',
    'forgetPassword',
    'changePassword',
    'unsubscribe',
    'bindNotification'
  ],
  puzzle: ACCOUNT_VERIFICATION_PURPOSES,
  // The callback adapter discovers the scene from all active QR materials.
  wechat: ACCOUNT_VERIFICATION_PURPOSES,
  oauth: ['login'],
  loginChallenge: ['login']
} as const satisfies Record<VerificationType, readonly AccountVerificationPurpose[]>;

// Compatibility exports point at the shared scene map; they do not redeclare purpose values.
export const CODE_VERIFICATION_PURPOSES = VERIFICATION_SCENES_BY_TYPE.code;
export const CAPTCHA_VERIFICATION_PURPOSES = VERIFICATION_SCENES_BY_TYPE.captcha;

export type VerificationScene<T extends VerificationType = VerificationType> =
  T extends VerificationType ? (typeof VERIFICATION_SCENES_BY_TYPE)[T][number] : never;

export type VerificationMaterialByType = {
  password: {
    preLoginCode: string;
  };
  code: {
    code: string;
    /** Distinguishes different issuances when the same numeric code is generated again. */
    issueId?: string;
  };
  captcha: {
    code: string;
  };
  puzzle: {
    scopeKey: string;
    angle: number;
    createdAt: number;
    attempts: number;
  };
  wechat: {
    openId?: string;
  } | null;
  oauth: {
    provider?: string;
    state?: string;
    redirectUri?: string;
    transactionId?: string;
  };
  loginChallenge: {
    userId: string;
    username: string;
    method: 'code';
    channel: AccountContactChannel;
    target: string;
    language: `${LangEnum}`;
    fastgpt_sem?: FastGPTSemType;
  };
};

export type VerificationMaterial<T extends VerificationType> = VerificationMaterialByType[T];

/** DB-agnostic predicate checking whether a verification material field exists. */
export type VerificationFieldExistsPredicate = {
  exists: boolean;
};

/** Match values may be a stored value or a DB-agnostic field existence predicate. */
export type VerificationMaterialMatch<T extends VerificationType> = Partial<{
  [K in keyof NonNullable<VerificationMaterial<T>>]:
    | NonNullable<VerificationMaterial<T>>[K]
    | VerificationFieldExistsPredicate;
}>;

export const VERIFICATION_CODE_TYPES = [
  VerificationCodeTypeEnum.findPassword,
  VerificationCodeTypeEnum.passwordChange,
  VerificationCodeTypeEnum.unsubscribe,
  VerificationCodeTypeEnum.bindNotification,
  VerificationCodeTypeEnum.login
] as const;
export const VerificationCodeTypeSchema = strictEnum(VERIFICATION_CODE_TYPES, {
  reason: '验证码业务模板类型与安全场景一一对应，写路径必须强校验'
});
export type VerificationCodeType = z.infer<typeof VerificationCodeTypeSchema>;

export const CodeVerificationPurposeSchema = AccountVerificationPurposeSchema.extract(
  VERIFICATION_SCENES_BY_TYPE.code
);
export type CodeVerificationPurpose = z.infer<typeof CodeVerificationPurposeSchema>;

/** Each verification code type has exactly one account-verification purpose. */
export const VERIFICATION_CODE_PURPOSES_BY_TYPE = {
  [VerificationCodeTypeEnum.findPassword]: 'forgetPassword',
  [VerificationCodeTypeEnum.passwordChange]: 'changePassword',
  [VerificationCodeTypeEnum.unsubscribe]: 'unsubscribe',
  [VerificationCodeTypeEnum.bindNotification]: 'bindNotification',
  [VerificationCodeTypeEnum.login]: 'login'
} as const satisfies Record<VerificationCodeType, CodeVerificationPurpose>;

/** Backwards-compatible singular alias for callers that use the map as a lookup. */
export const VERIFICATION_CODE_PURPOSE_BY_TYPE = VERIFICATION_CODE_PURPOSES_BY_TYPE;

export type VerificationCodePurposeForType<T extends VerificationCodeType> =
  (typeof VERIFICATION_CODE_PURPOSES_BY_TYPE)[T];

/** Correlates the code template discriminator with its only valid purpose. */
export type VerificationCodeRequest = {
  [T in VerificationCodeType]: {
    type: T;
    purpose: VerificationCodePurposeForType<T>;
  };
}[VerificationCodeType];

// Captcha and code materials intentionally share the same purpose set.
export const CaptchaVerificationPurposeSchema = AccountVerificationPurposeSchema.extract(
  VERIFICATION_SCENES_BY_TYPE.captcha
);
export type CaptchaVerificationPurpose = z.infer<typeof CaptchaVerificationPurposeSchema>;

export const PasswordVerificationPurposeSchema = AccountVerificationPurposeSchema.extract(
  VERIFICATION_SCENES_BY_TYPE.password
);
export type PasswordVerificationPurpose = z.infer<typeof PasswordVerificationPurposeSchema>;

export const WechatPurposeSchema = AccountVerificationPurposeSchema.extract([
  'login',
  'changePassword',
  'unsubscribe'
]);
export type WechatPurpose = z.infer<typeof WechatPurposeSchema>;

export const ShortAuthStringSchema = z.string().trim().min(1).max(100);
export const ExternalAuthStringSchema = z.string().trim().min(1);
export const AccountUsernameSchema = z.string().trim().min(1).max(100);
export const AccountPasswordSchema = z.string().trim().min(1).max(100);
export const AccountEmailUsernameSchema = z.string().trim().min(1).max(256).pipe(z.email());
export const AccountPhoneUsernameSchema = z
  .string()
  .trim()
  .min(1)
  .regex(/^1[3456789]\d{9}$/);
export const AccountContactUsernameSchema = z.union([
  AccountEmailUsernameSchema,
  AccountPhoneUsernameSchema
]);
export const AccountLoginUsernameSchema = z.union([
  AccountContactUsernameSchema,
  AccountUsernameSchema
]);

export const AccountExternalVerificationMethodSchema = strictEnum(
  accountExternalVerificationMethods,
  {
    reason:
      '外部身份验证方式写侧强校验；对外响应由 ReadSchema 归一化且调用方对 unknown 执行 fail-closed'
  }
);
export type AccountExternalVerificationMethod = z.infer<
  typeof AccountExternalVerificationMethodSchema
>;
export const AccountExternalVerificationMethodReadSchema = fallbackEnum(
  accountExternalVerificationMethods
);

export const AccountVerificationMethodSchema = strictEnum(accountVerificationMethods, {
  reason: '账号验证方式写侧强校验；对外响应由 ReadSchema 归一化且调用方对 unknown 执行 fail-closed'
});
export type AccountVerificationMethod = z.infer<typeof AccountVerificationMethodSchema>;
export const AccountVerificationMethodReadSchema = fallbackEnum(accountVerificationMethods);

export const OAuthAccountVerificationProviderSchema = strictEnum(
  oauthAccountVerificationProviders,
  {
    reason: 'OAuth 身份验证 Provider 写侧与回调路由强校验，防止非法 provider 拼接'
  }
);
export type OAuthAccountVerificationProvider = z.infer<
  typeof OAuthAccountVerificationProviderSchema
>;

export const OAuthAccountVerificationMethodSchema = strictEnum(oauthAccountVerificationMethods, {
  reason: 'OAuth 身份验证方法写侧与回调路由强校验，防止非法 method 提交'
});
export type OAuthAccountVerificationMethod = z.infer<typeof OAuthAccountVerificationMethodSchema>;

export const AccountVerificationCapabilitiesSchema = z.object({
  emailCode: z.boolean(),
  phoneCode: z.boolean(),
  wechat: z.boolean(),
  oauth: z.object({
    github: z.boolean(),
    google: z.boolean(),
    microsoft: z.boolean(),
    wecom: z.boolean(),
    sso: z.boolean()
  })
});
export type AccountVerificationCapabilities = z.infer<typeof AccountVerificationCapabilitiesSchema>;

export const RecognizedAccountKindSchema = strictEnum(recognizedAccountKinds, {
  reason: '账号类型识别枚举用于安全验证路由与 extract 派生，内部写侧强校验'
});
export type RecognizedAccountKind = z.infer<typeof RecognizedAccountKindSchema>;

export const AccountKindSchema = z.union([RecognizedAccountKindSchema, z.literal('invalid')]);
export type AccountKind = z.infer<typeof AccountKindSchema>;
export const AccountKindReadSchema = fallbackEnum([...recognizedAccountKinds, 'invalid'] as const);

/**
 * 可接收验证码的账号联系方式渠道，取值来自账号类型中的邮箱和手机号。
 * 登录 Challenge 材料、主服务与 Pro 之间的登录二次验证接口都复用这一份声明，
 * 渠道集合只需在此处调整；从账号类型枚举 extract 而非重新字面量声明，保证两处取值不会漂移。
 */
export const AccountContactChannelSchema = RecognizedAccountKindSchema.extract([
  'email',
  'phone'
]).meta({ description: '验证码投递渠道', example: 'email' });
export type AccountContactChannel = z.infer<typeof AccountContactChannelSchema>;
export const AccountContactChannelReadSchema = fallbackEnum(['email', 'phone'] as const).meta({
  description: '验证码投递渠道',
  example: 'email'
});

export const AccountVerificationUnsupportedReasonSchema = strictEnum(
  ['empty_username', 'no_available_verification_method'],
  {
    reason: '内部账号验证能力解析枚举写侧强校验，对外响应读取由 ReadSchema 归一化'
  }
);
export type AccountVerificationUnsupportedReason = z.infer<
  typeof AccountVerificationUnsupportedReasonSchema
>;
export const AccountVerificationUnsupportedReasonReadSchema = fallbackEnum([
  'empty_username',
  'no_available_verification_method'
] as const);

export const AccountVerificationResolutionSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('supported'),
    accountKind: RecognizedAccountKindSchema,
    method: AccountVerificationMethodSchema,
    unsupportedReason: z.undefined().optional()
  }),
  z.object({
    status: z.literal('unsupported'),
    accountKind: AccountKindSchema,
    method: z.undefined().optional(),
    unsupportedReason: AccountVerificationUnsupportedReasonSchema
  })
]);
export type AccountVerificationResolution = z.infer<typeof AccountVerificationResolutionSchema>;

export type AccountVerificationPasswordPolicy =
  | {
      allowPasswordFallback: false;
      oldPasswordAvailable?: never;
    }
  | {
      allowPasswordFallback: true;
      oldPasswordAvailable: boolean;
    };
