import { z } from 'zod';
import { strictEnum } from '../../../../common/zod/enum';
import {
  AccountCancellationStatus as AccountCancellationStatusValues,
  AccountCancellationReminder as AccountCancellationReminderValues,
  AccountCancellationUnavailableReason as AccountCancellationUnavailableReasonValues
} from './constants';
import type {
  AccountExternalVerificationMethod,
  OAuthAccountVerificationProvider
} from '../verification/type';

export const AccountCancellationStatusSchema = strictEnum(AccountCancellationStatusValues, {
  reason: '账号注销生命周期状态机强校验，且供 exclude 派生团队侧子集'
});
export type AccountCancellationStatus = z.infer<typeof AccountCancellationStatusSchema>;

export const TeamAccountCancellationStatusSchema = AccountCancellationStatusSchema.exclude([
  AccountCancellationStatusValues.completed
]);
export type TeamAccountCancellationStatus = z.infer<typeof TeamAccountCancellationStatusSchema>;

export const AccountCancellationSummarySchema = z.object({
  status: TeamAccountCancellationStatusSchema,
  scheduledCancelAt: z.union([z.date(), z.iso.datetime({ offset: true })]).optional()
});
export type AccountCancellationSummary = z.infer<typeof AccountCancellationSummarySchema>;

export const AccountCancellationReminderSchema = strictEnum(AccountCancellationReminderValues, {
  reason: '账号注销提醒节点协议强校验'
});
export type AccountCancellationReminder = z.infer<typeof AccountCancellationReminderSchema>;

export const AccountCancellationUnavailableReasonSchema = strictEnum(
  AccountCancellationUnavailableReasonValues,
  { reason: '账号注销阻断原因枚举强校验' }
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
