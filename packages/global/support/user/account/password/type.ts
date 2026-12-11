import z from 'zod';

/** 平台密码可用性原因枚举值（单一事实来源，供业务判定与 OpenAPI 契约共享）。 */
export const PASSWORD_AVAILABILITY_REASONS = ['available', 'sso', 'wecom'] as const;

export const PasswordAvailabilityReasonSchema = z.enum(PASSWORD_AVAILABILITY_REASONS);
export type PasswordAvailabilityReason = z.infer<typeof PasswordAvailabilityReasonSchema>;
