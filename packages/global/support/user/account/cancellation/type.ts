import { z } from 'zod';
import { fallbackEnum, strictEnum, UNKNOWN_ENUM_VALUE } from '../../../../common/zod/enum';
import {
  accountCancellationActiveStatuses,
  AccountCancellationStatus as AccountCancellationStatusValues,
  AccountCancellationReminder as AccountCancellationReminderValues,
  AccountCancellationUnavailableReason as AccountCancellationUnavailableReasonValues
} from './constants';
import type {
  AccountExternalVerificationMethod,
  OAuthAccountVerificationProvider
} from '../verification/type';

export const AccountCancellationStatusSchema = strictEnum(AccountCancellationStatusValues, {
  reason: '账号注销状态机驱动定时清理与不可逆匿名化，读写均须 fail-closed 强校验'
});
export type AccountCancellationStatus = z.infer<typeof AccountCancellationStatusSchema>;

export const TeamAccountCancellationStatusSchema = AccountCancellationStatusSchema.exclude([
  AccountCancellationStatusValues.completed
]);
export type TeamAccountCancellationStatus = z.infer<typeof TeamAccountCancellationStatusSchema>;

export const TeamAccountCancellationStatusReadSchema = fallbackEnum(
  TeamAccountCancellationStatusSchema.enum
);
export type TeamAccountCancellationStatusRead = z.infer<
  typeof TeamAccountCancellationStatusReadSchema
>;

/** 判断读路径注销摘要状态是否处于活跃冻结态；未知跨版本状态按 fail-closed 视为冻结中。 */
export const isActiveAccountCancellationStatus = (
  status?: TeamAccountCancellationStatusRead | null
): boolean =>
  status === UNKNOWN_ENUM_VALUE ||
  (status !== undefined &&
    status !== null &&
    accountCancellationActiveStatuses.includes(
      status as (typeof accountCancellationActiveStatuses)[number]
    ));

export const AccountCancellationSummarySchema = z.object({
  status: TeamAccountCancellationStatusReadSchema,
  scheduledCancelAt: z.union([z.date(), z.iso.datetime({ offset: true })]).optional()
});
export type AccountCancellationSummary = z.infer<typeof AccountCancellationSummarySchema>;

export const AccountCancellationReminderSchema = strictEnum(AccountCancellationReminderValues, {
  reason: '账号注销提醒类型用于内部调度位标记控制，禁止未知值静默降级'
});
export type AccountCancellationReminder = z.infer<typeof AccountCancellationReminderSchema>;

export const AccountCancellationUnavailableReasonSchema = strictEnum(
  AccountCancellationUnavailableReasonValues,
  {
    reason: '账号注销不可申请原因写侧强校验，对外响应读取由 ReadSchema 归一化'
  }
);
export const AccountCancellationUnavailableReasonReadSchema = fallbackEnum(
  AccountCancellationUnavailableReasonValues
);

export type AccountCancellationSchedule = {
  requestedAt: Date;
  waitEndsAt: Date;
  cleanupDate: string;
  sevenDayReminderAt: Date;
  oneDayReminderAt: Date;
  finalNoticeAt: Date;
  scheduledCancelAt: Date;
};
export type TeamAccountCancellationSummary = {
  status: TeamAccountCancellationStatus;
  scheduledCancelAt?: Date | string;
};

export type AccountCancellationVerificationCapabilities = {
  emailCode: boolean;
  phoneCode: boolean;
  accountCancellation?: boolean;
  wechat: boolean;
  oauth: Record<OAuthAccountVerificationProvider, boolean>;
};

export type AccountCancellationResolverInput = {
  username?: string | null;
  capabilities: AccountCancellationVerificationCapabilities;
};

export type AccountCancellationResolveResult =
  | {
      status: 'supported';
      method: AccountExternalVerificationMethod;
      accountKind: string;
      unsupportedReason?: undefined;
    }
  | {
      status: 'unsupported';
      method?: undefined;
      accountKind: 'invalid' | string;
      unsupportedReason:
        | 'empty_username'
        | 'password_verification_not_allowed'
        | 'verification_unavailable';
    };
