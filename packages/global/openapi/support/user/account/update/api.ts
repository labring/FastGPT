import { z } from 'zod';
import { BoolSchema } from '../../../../../common/zod';
import { LanguageSchema } from '../../../../../common/i18n/type';
import {
  AccountContactUsernameSchema,
  ShortAuthStringSchema
} from '../../../../../support/user/account/verification/type';

/* ============================================================================
 * API: 更新用户账号信息
 * Route: PUT /api/support/user/account/update
 * Method: PUT
 * Description: 更新当前用户的头像、时区或语言偏好
 * Tags: ['用户账号', 'Write']
 * ============================================================================ */

export const UpdateUserAccountBodySchema = z.object({
  avatar: z.string().optional().meta({
    example: 'https://fastgpt.example.com/api/common/file/read/avatar.png?token=xxx',
    description: '用户头像地址；同时更新当前团队成员头像'
  }),
  timezone: z.string().optional().meta({
    example: 'Asia/Shanghai',
    description: '用户时区'
  }),
  language: LanguageSchema.optional().meta({
    example: 'zh-CN',
    description: '用户语言偏好'
  }),
  balance: z.number().optional().meta({
    example: 0,
    description: '已废弃的用户余额字段，仅为兼容旧客户端保留',
    deprecated: true
  })
});
export type UpdateUserAccountBody = z.infer<typeof UpdateUserAccountBodySchema>;

export const UpdateUserAccountResponseSchema = z.object({}).meta({
  example: {},
  description: '用户账号信息更新成功'
});
export type UpdateUserAccountResponse = z.infer<typeof UpdateUserAccountResponseSchema>;

/* ============================================================================
 * API: 更新个人通知联系方式
 * Route: PUT /api/proApi/support/user/account/updateContact
 * Method: PUT
 * Description: 使用验证码绑定或更换个人通知联系方式，传入 null 仅解绑个人通知，不影响登录和团队通知。
 * Tags: ['用户账号', 'Write']
 * ============================================================================ */

const returnChanges = BoolSchema.optional().meta({
  example: true,
  description: '设为 true 时返回更新结果，省略或传 false 时返回 null'
});

export const UpdateContactBodySchema = z.union([
  z.object({
    returnChanges,
    contact: AccountContactUsernameSchema.meta({
      example: 'user@example.com',
      description: '新的个人通知联系方式，支持邮箱或手机号'
    }),
    verifyCode: ShortAuthStringSchema.meta({
      example: '123456',
      description: '发送到新联系方式的验证码'
    })
  }),
  z.object({
    returnChanges,
    contact: z.null().meta({ description: '解绑个人通知联系方式', example: null })
  })
]);
export type UpdateContactBodyType = z.infer<typeof UpdateContactBodySchema>;

export const UpdateContactResponseSchema = z
  .object({
    contact: z
      .string()
      .meta({ example: 'user@example.com', description: '个人通知账号，空串表示已解绑' }),
    notificationAccount: z
      .string()
      .optional()
      .meta({ example: 'user@example.com', description: '同步补填的当前团队通知账号' })
  })
  .nullish();
export type UpdateContactResponseType = z.infer<typeof UpdateContactResponseSchema>;
