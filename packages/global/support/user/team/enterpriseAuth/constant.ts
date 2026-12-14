import type z from 'zod';
import { fallbackEnum } from '../../../../common/zod/enum';

export const EnterpriseAuthMaxTimes = 3;
export const EnterpriseAuthTrialDays = 15;
export const EnterpriseAuthTaskExpireHours = 24;
export const EnterpriseAuthAmountMaxErrorTimes = 3;

export const TeamEnterpriseAuthStatusEnum = {
  unverified: 'unverified',
  verifying: 'verifying',
  verified: 'verified',
  failed: 'failed'
} as const;
export type TeamEnterpriseAuthStatusEnum =
  (typeof TeamEnterpriseAuthStatusEnum)[keyof typeof TeamEnterpriseAuthStatusEnum];
export const TeamEnterpriseAuthStatusReadSchema = fallbackEnum(TeamEnterpriseAuthStatusEnum);
export type TeamEnterpriseAuthStatusReadType = z.infer<typeof TeamEnterpriseAuthStatusReadSchema>;

export const TeamEnterpriseAuthTaskStatusEnum = {
  starting: 'starting',
  info_failed: 'info_failed',
  pending_amount: 'pending_amount',
  amount_failed: 'amount_failed',
  /**
   * 事务内临时态：仅用于金额验证成功后防止并发重复发放权益。
   * 不允许作为长期业务状态存在，也不参与 pending 任务恢复或统一社会信用代码锁。
   */
  granting: 'granting',
  canceled: 'canceled',
  expired: 'expired',
  failed: 'failed',
  verified: 'verified',
  service_failed: 'service_failed'
} as const;
export type TeamEnterpriseAuthTaskStatusEnum =
  (typeof TeamEnterpriseAuthTaskStatusEnum)[keyof typeof TeamEnterpriseAuthTaskStatusEnum];
export const TeamEnterpriseAuthTaskStatusReadSchema = fallbackEnum(
  TeamEnterpriseAuthTaskStatusEnum
);
export type TeamEnterpriseAuthTaskStatusReadType = z.infer<
  typeof TeamEnterpriseAuthTaskStatusReadSchema
>;

export const EnterpriseAuthPendingTaskStatuses = [
  TeamEnterpriseAuthTaskStatusEnum.starting,
  TeamEnterpriseAuthTaskStatusEnum.pending_amount,
  TeamEnterpriseAuthTaskStatusEnum.amount_failed
] as const;

export const EnterpriseAuthLockedTaskStatuses = [
  TeamEnterpriseAuthTaskStatusEnum.starting,
  TeamEnterpriseAuthTaskStatusEnum.pending_amount,
  TeamEnterpriseAuthTaskStatusEnum.amount_failed,
  TeamEnterpriseAuthTaskStatusEnum.verified
] as const;

export const EnterpriseAuthErrEnum = {
  disabled: 'enterpriseAuthDisabled',
  serviceNotConfigured: 'enterpriseAuthServiceNotConfigured',
  noRemainingTimes: 'enterpriseAuthNoRemainingTimes',
  alreadyVerified: 'enterpriseAuthAlreadyVerified',
  enterpriseOccupied: 'enterpriseAuthEnterpriseOccupied',
  tooFrequent: 'enterpriseAuthTooFrequent',
  serviceError: 'enterpriseAuthServiceError',
  serviceTimeout: 'enterpriseAuthServiceTimeout',
  infoFailed: 'enterpriseAuthInfoFailed',
  taskNotFound: 'enterpriseAuthTaskNotFound',
  taskExpired: 'enterpriseAuthTaskExpired',
  amountError: 'enterpriseAuthAmountError',
  amountFailed: 'enterpriseAuthAmountFailed',
  processing: 'enterpriseAuthProcessing'
} as const;
export type EnterpriseAuthErrEnum =
  (typeof EnterpriseAuthErrEnum)[keyof typeof EnterpriseAuthErrEnum];
