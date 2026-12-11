import type z from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';

/** 平台密码可用性原因枚举值（单一事实来源，供业务判定与 OpenAPI 契约共享）。 */
export const PASSWORD_AVAILABILITY_REASONS = ['available', 'sso', 'wecom'] as const;

export const PasswordAvailabilityReasonSchema = strictEnum(PASSWORD_AVAILABILITY_REASONS, {
  reason: '平台密码可用性原因仅用于内部判定与管理端返回枚举，值域封闭且固定'
});
export type PasswordAvailabilityReason = z.infer<typeof PasswordAvailabilityReasonSchema>;
