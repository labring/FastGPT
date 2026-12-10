import { SessionLifecycleSchema } from '../../../../../support/user/session/type';
import { z } from 'zod';
import { OAuthEnum } from '../../../../../support/user/constant';
import { LanguageSchema } from '../../../../../common/i18n/type';
import { strictEnum } from '../../../../../common/zod/enum';
import { UserSchema } from '../../../../../support/user/type';
import { TeamTmbItemSchema } from '../../../../../support/user/team/type';
import {
  AccountLoginUsernameSchema,
  AccountContactChannelReadSchema,
  AccountContactChannelSchema,
  AccountContactUsernameSchema,
  AccountKindReadSchema,
  AccountPasswordSchema,
  AccountVerificationUnsupportedReasonReadSchema,
  ExternalAuthStringSchema,
  ShortAuthStringSchema
} from '../../../../../support/user/account/verification/type';
import { PublicAuthTrackRegisterParamsSchema } from '../common';
import { OpenObjectOpenApiMeta } from '../../../../../common/zod/openapi';

const OpenAPITeamTmbItemSchema = TeamTmbItemSchema.omit({
  permission: true
}).extend({
  permission: z.any().meta({
    ...OpenObjectOpenApiMeta,
    description: '团队权限实例。具体权限字段取决于团队角色配置。'
  })
});

export const OpenAPIUserSchema = UserSchema.omit({
  team: true,
  permission: true
}).extend({
  team: OpenAPITeamTmbItemSchema,
  permission: z.any().meta({
    ...OpenObjectOpenApiMeta,
    description: '用户权限实例。具体权限字段取决于团队角色配置。'
  })
});
export type OpenAPIUserType = z.infer<typeof OpenAPIUserSchema>;

export const LoginSuccessResponseSchema = z.object({
  user: OpenAPIUserSchema.meta({
    description: '用户详情'
  }),
  token: z.string().meta({
    example: 'at.68ad85a7463006c963799a05:device.1.1.exampleAccessTokenSecretValue12345678901',
    description: '短期 Access Token'
  }),
  session: SessionLifecycleSchema,
  refreshToken: z
    .string()
    .optional()
    .meta({ description: '仅显式 Header 传输的原生客户端获得；浏览器仅通过 HttpOnly Cookie 接收' })
});
export type LoginSuccessResponseType = z.infer<typeof LoginSuccessResponseSchema>;

export const LoginVerificationRequiredResponseSchema = z
  .object({
    status: z.literal('verificationRequired').meta({ description: '密码正确，需要二次验证' }),
    challenge: z.string().trim().min(1).max(128).meta({
      description: '登录二次验证 Challenge，仅在内存中短期使用',
      example: 'login-challenge-token'
    }),
    method: z.literal('code').meta({ description: '二次验证方式', example: 'code' }),
    channel: AccountContactChannelReadSchema,
    maskedTarget: z.string().meta({
      description: '验证码接收目标的脱敏值',
      example: 'us***@example.com'
    }),
    expiredAt: z.iso.datetime({ offset: true }).meta({
      description: 'Challenge 过期时间',
      example: '2026-01-02T00:05:00.000Z'
    })
  })
  .strict();
export type LoginVerificationRequiredResponseType = z.infer<
  typeof LoginVerificationRequiredResponseSchema
>;

export const LoginByPasswordResponseSchema = z.union([
  LoginSuccessResponseSchema,
  LoginVerificationRequiredResponseSchema
]);
export type LoginByPasswordResponseType = z.infer<typeof LoginByPasswordResponseSchema>;

/* ============================================================================
 * API: 登录二次验证内部协议
 * Routes: GET /api/support/user/account/session/login/verification/config
 *         POST /api/support/user/account/session/login/verification/resolve
 *         POST /api/support/user/account/session/login/verification/captcha
 *         POST /api/support/user/account/session/login/verification/sendCode
 * Description: FastGPT app 与 Pro 之间的登录二次验证能力协议，仅供服务端调用。
 * Tags: ['User Login', 'Account Verification']
 * ============================================================================ */

/** Pro 登录二次验证部署开关；内部接口只返回这一项，不暴露投递配置。 */
export const LoginVerificationConfigResponseSchema = z
  .object({
    enabled: z.boolean().meta({ description: 'Pro 是否启用登录二次验证', example: true })
  })
  .strict();
export type LoginVerificationConfigResponseType = z.infer<
  typeof LoginVerificationConfigResponseSchema
>;

export const LoginVerificationResolveBodySchema = z
  .object({
    username: AccountLoginUsernameSchema.meta({
      description: '登录用户名',
      example: 'user@example.com'
    })
  })
  .strict();
export type LoginVerificationResolveBodyType = z.infer<typeof LoginVerificationResolveBodySchema>;

export const LoginVerificationResolveResponseSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('supported').meta({ description: '账号具备登录二次验证能力' }),
      // 能被支持的账号类型就是可投递验证码的联系方式，取值与 channel 完全一致，因此复用同一份声明
      accountKind: AccountContactChannelSchema.meta({
        description: '账号类型，登录二次验证只支持邮箱和手机号账号',
        example: 'email'
      }),
      method: z.literal('code').meta({ description: '二次验证方式', example: 'code' }),
      channel: AccountContactChannelSchema,
      target: AccountContactUsernameSchema.meta({
        description: '验证码实际接收目标',
        example: 'user@example.com'
      })
    })
    .strict(),
  z
    .object({
      status: z.literal('unsupported').meta({
        description: '账号当前不具备登录二次验证能力，主服务回退密码登录'
      }),
      accountKind: AccountKindReadSchema.meta({
        description: '账号类型识别结果',
        example: 'email'
      }),
      unsupportedReason: AccountVerificationUnsupportedReasonReadSchema.meta({
        description: '不支持二次验证的原因',
        example: 'no_available_verification_method'
      })
    })
    .strict()
]);
export type LoginVerificationResolveResponseType = z.infer<
  typeof LoginVerificationResolveResponseSchema
>;

export const LoginVerificationChallengeBodySchema = z
  .object({
    challenge: z.string().trim().min(1).max(128).meta({
      description: '登录二次验证 Challenge',
      example: 'login-challenge-token'
    })
  })
  .strict();
export type LoginVerificationChallengeBodyType = z.infer<
  typeof LoginVerificationChallengeBodySchema
>;

export const LoginVerificationSendCodeBodySchema = LoginVerificationChallengeBodySchema.extend({
  captcha: ShortAuthStringSchema.max(64).meta({
    description: '图片验证码答案',
    example: 'A1B2C3'
  })
});
export type LoginVerificationSendCodeBodyType = z.infer<typeof LoginVerificationSendCodeBodySchema>;

export const LoginVerificationVerifyBodySchema = LoginVerificationChallengeBodySchema.extend({
  code: ShortAuthStringSchema.meta({
    description: '邮箱或手机验证码',
    example: '123456'
  })
});
export type LoginVerificationVerifyBodyType = z.infer<typeof LoginVerificationVerifyBodySchema>;

export const LoginVerificationCaptchaBodySchema = z
  .object({
    challengeHash: z
      .string()
      .length(64)
      .regex(/^[a-f0-9]+$/)
      .meta({
        description: 'Challenge 的 SHA-256 摘要',
        example: 'a'.repeat(64)
      })
  })
  .strict();
export type LoginVerificationCaptchaBodyType = z.infer<typeof LoginVerificationCaptchaBodySchema>;

export const LoginVerificationSendCodeInternalBodySchema =
  LoginVerificationCaptchaBodySchema.extend({
    target: AccountContactUsernameSchema.meta({
      description: '验证码接收目标，由主服务从 Challenge 材料解析',
      example: 'user@example.com'
    }),
    channel: AccountContactChannelSchema,
    captcha: ShortAuthStringSchema.max(64).meta({
      description: '图片验证码答案',
      example: 'A1B2C3'
    }),
    lang: LanguageSchema.meta({
      description: '验证码消息语言',
      example: 'zh-CN'
    })
  });
export type LoginVerificationSendCodeInternalBodyType = z.infer<
  typeof LoginVerificationSendCodeInternalBodySchema
>;

export const LoginVerificationCaptchaResponseSchema = z.object({
  captchaImage: z.string().meta({
    description: 'Base64 编码的图片验证码',
    example: 'data:image/png;base64,...'
  })
});
export type LoginVerificationCaptchaResponseType = z.infer<
  typeof LoginVerificationCaptchaResponseSchema
>;

export const LoginVerificationSendCodeResponseSchema = z.object({
  message: z.string().meta({ description: '发送结果说明', example: '发送验证码成功' })
});
export type LoginVerificationSendCodeResponseType = z.infer<
  typeof LoginVerificationSendCodeResponseSchema
>;

export const WxLoginExpiredResponseSchema = z.object({
  expired: z.literal(true).meta({
    description: '微信登录二维码是否已过期'
  })
});
export const WxLoginPendingResponseSchema = z.null().meta({
  description: '二维码仍在等待扫码'
});
export const WxLoginResultResponseSchema = z.union([
  LoginSuccessResponseSchema,
  WxLoginExpiredResponseSchema,
  WxLoginPendingResponseSchema
]);
export type WxLoginResultResponseType = z.infer<typeof WxLoginResultResponseSchema>;

/* ============================================================================
 * API: 获取预登录验证码
 * Route: GET /api/support/user/account/session/preLogin
 * Method: GET
 * Description: 获取密码登录所需的验证码，30 秒内有效；同一用户名重新获取会覆盖旧验证码
 * Tags: ['User Login']
 * ============================================================================ */
export const PreLoginQuerySchema = z.object({
  username: AccountLoginUsernameSchema.meta({
    example: 'admin',
    description: '用户名'
  })
});
export type PreLoginQueryType = z.infer<typeof PreLoginQuerySchema>;

export const PreLoginResponseSchema = z
  .object({
    code: z.string().meta({
      example: 'a1b2c3',
      description: '预登录验证码，30 秒内有效；同一用户名重新获取会覆盖旧验证码'
    })
  })
  .meta({
    example: {
      code: 'a1b2c3'
    }
  });
export type PreLoginResponseType = z.infer<typeof PreLoginResponseSchema>;

/* ============================================================================
 * API: 用户密码登录
 * Route: POST /api/support/user/account/session/loginByPassword
 * Method: POST
 * Description: 使用预登录验证码和经一次 SHA-256 哈希的原始密码登录
 * Tags: ['User Login']
 * ============================================================================ */
export const LoginByPasswordBodySchema = PublicAuthTrackRegisterParamsSchema.extend({
  username: AccountLoginUsernameSchema.meta({
    example: 'admin',
    description: '用户名'
  }),
  password: AccountPasswordSchema.meta({
    example: 'a4b7fbda9179055ba005b83fe1d9d558c85e5f6afc2ce4071439ecdab864b98e',
    description:
      '将原始密码按 UTF-8 编码后计算一次 SHA-256，传入 64 位小写十六进制结果；不要直接传原始密码或重复哈希。示例为 example-password 的 SHA-256；Apifox 前置脚本见接口说明。'
  }),
  code: ShortAuthStringSchema.meta({
    example: '123456',
    description: 'preLogin 返回的验证码，30 秒内有效'
  }),
  language: LanguageSchema.optional().default('zh-CN').meta({
    example: 'zh-CN',
    description: '用户语言偏好'
  })
}).meta({
  example: {
    username: 'admin',
    password: 'a4b7fbda9179055ba005b83fe1d9d558c85e5f6afc2ce4071439ecdab864b98e',
    code: '123456',
    language: 'zh-CN'
  }
});
export type LoginByPasswordBodyType = z.infer<typeof LoginByPasswordBodySchema>;

/* ============================================================================
 * API: 用户验证码登录
 * Route: POST /api/proApi/support/user/account/session/login/code
 * Method: POST
 * Description: 使用邮箱或手机号验证码登录，未注册用户自动创建空密码账号
 * Tags: ['User Login']
 * ============================================================================ */
export const LoginByCodeBodySchema = PublicAuthTrackRegisterParamsSchema.extend({
  username: AccountContactUsernameSchema.meta({
    example: 'user@example.com',
    description: '用户名（邮箱或手机号）'
  }),
  code: ShortAuthStringSchema.meta({
    example: '123456',
    description: '邮箱或手机登录验证码'
  }),
  language: LanguageSchema.optional().default('zh-CN').meta({
    example: 'zh-CN',
    description: '用户语言偏好'
  })
}).meta({
  example: {
    username: 'user@example.com',
    code: '123456',
    language: 'zh-CN'
  }
});
export type LoginByCodeBodyType = z.infer<typeof LoginByCodeBodySchema>;
export type LoginByCodeRequestBodyType = z.input<typeof LoginByCodeBodySchema>;

/* ============================================================================
 * API: 获取企业微信登录跳转地址
 * Route: POST /api/proApi/support/user/account/session/login/wecom/getRedirectUrl
 * Method: POST
 * Description: 根据登录回调地址和当前终端环境生成企业微信 OAuth 跳转地址。
 * Tags: ['用户账号', 'Write']
 * ============================================================================ */

export const WecomGetRedirectURLBodySchema = z
  .object({
    redirectUri: ExternalAuthStringSchema.meta({
      example: 'https://fastgpt.example.com/login/provider',
      description: '企业微信登录完成后的回调地址'
    }),
    state: ShortAuthStringSchema.meta({
      example: 'a1b2c3d4',
      description: '登录流程状态值，用于校验回调请求'
    }),
    isWecomWorkTerminal: z.boolean().meta({
      example: false,
      description: '当前是否为企业微信工作台环境'
    })
  })
  .meta({
    example: {
      redirectUri: 'https://fastgpt.example.com/login/provider',
      state: 'a1b2c3d4',
      isWecomWorkTerminal: false
    }
  });
export const WecomGetRedirectURLResponseSchema = z.string().meta({
  example: 'https://open.weixin.qq.com/connect/oauth2/authorize?...',
  description: '企业微信 OAuth 授权跳转地址'
});
export type WecomGetRedirectURLBodyType = z.infer<typeof WecomGetRedirectURLBodySchema>;
export type WecomGetRedirectURLResponseType = z.infer<typeof WecomGetRedirectURLResponseSchema>;

/* ===== SSO Authorization URL ===== */
export const SsoGetAuthorizationURLBodySchema = z.object({
  redirectUri: ExternalAuthStringSchema.meta({
    example: 'https://fastgpt.example.com/login',
    description: 'SSO 登录完成后的回调地址'
  }),
  isWecomWorkTerminal: z.boolean().meta({
    example: false,
    description: '当前是否为企业微信工作台环境'
  })
});
export const SsoGetAuthorizationURLResponseSchema = z.string().meta({
  example: 'https://sso.example.com/oauth/authorize',
  description: 'SSO 授权跳转地址'
});
export type SsoGetAuthorizationURLBodyType = z.infer<typeof SsoGetAuthorizationURLBodySchema>;
export type SsoGetAuthorizationURLResponseType = z.infer<
  typeof SsoGetAuthorizationURLResponseSchema
>;

// ===== OAuth Login =====
export const OauthLoginBodySchema = PublicAuthTrackRegisterParamsSchema.extend({
  type: strictEnum(OAuthEnum, {
    reason: 'OAuth 登录写路径 provider 类型强校验，未知值直接拒绝'
  }).meta({ description: 'OAuth 登录类型' }),
  callbackUrl: ExternalAuthStringSchema.meta({ description: '回调 URL' }),
  props: z
    .record(ExternalAuthStringSchema, ExternalAuthStringSchema)
    .meta({ description: '附加属性' }),
  language: LanguageSchema.optional().meta({ description: '语言' })
});
export type OauthLoginBodyType = z.infer<typeof OauthLoginBodySchema>;

// ===== Fast Login =====
export const FastLoginBodySchema = PublicAuthTrackRegisterParamsSchema.extend({
  token: ExternalAuthStringSchema.meta({ description: 'Token' }),
  code: ExternalAuthStringSchema.meta({ description: '外部快速登录配置键' }),
  language: LanguageSchema.optional().meta({ description: '语言' })
});
export type FastLoginBodyType = z.infer<typeof FastLoginBodySchema>;

// ===== WeChat Login Result =====
export const WxLoginBodySchema = PublicAuthTrackRegisterParamsSchema.extend({
  code: ShortAuthStringSchema.meta({ description: '微信登录 Code' }),
  language: LanguageSchema.optional().meta({ description: '语言' })
});
export type WxLoginBodyType = z.infer<typeof WxLoginBodySchema>;
export const GetWXLoginQRResponseSchema = z.object({
  code: z.string().meta({ description: '微信登录 Code' }),
  codeUrl: z.string().meta({ description: '微信登录二维码 URL' })
});
export type GetWXLoginQRResponseType = z.infer<typeof GetWXLoginQRResponseSchema>;
