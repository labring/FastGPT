import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  AccountCancellationReminderSchema,
  AccountCancellationStatusSchema,
  AccountCancellationSummarySchema,
  AccountCancellationUnavailableReasonReadSchema,
  AccountCancellationUnavailableReasonSchema,
  isActiveAccountCancellationStatus,
  TeamAccountCancellationStatusReadSchema,
  TeamAccountCancellationStatusSchema
} from '@fastgpt/global/support/user/account/cancellation/type';
import {
  AccountCancellationReminder,
  AccountCancellationStatus,
  AccountCancellationUnavailableReason
} from '@fastgpt/global/support/user/account/cancellation/constants';
import { AccountExternalVerificationMethodSchema } from '@fastgpt/global/support/user/account/verification/type';
import { accountExternalVerificationMethods } from '@fastgpt/global/support/user/account/verification/constants';
import { SessionDeviceInfoSchema } from '@fastgpt/global/support/user/session/type';

describe('account cancellation schemas', () => {
  it('accepts and rejects cancellation statuses', () => {
    expect(
      AccountCancellationStatusSchema.safeParse(AccountCancellationStatus.pending).success
    ).toBe(true);
    expect(
      AccountCancellationStatusSchema.safeParse(AccountCancellationStatus.finalizing).success
    ).toBe(true);
    expect(
      AccountCancellationStatusSchema.safeParse(AccountCancellationStatus.completed).success
    ).toBe(true);
    expect(AccountCancellationStatusSchema.safeParse('unknown').success).toBe(false);
    expect(
      TeamAccountCancellationStatusSchema.safeParse(AccountCancellationStatus.completed).success
    ).toBe(false);
    expect(TeamAccountCancellationStatusReadSchema.parse('future_phase')).toBe(UNKNOWN_ENUM_VALUE);
    expect(AccountCancellationSummarySchema.parse({ status: 'future_phase' }).status).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect(isActiveAccountCancellationStatus(AccountCancellationStatus.pending)).toBe(true);
    expect(isActiveAccountCancellationStatus(AccountCancellationStatus.finalizing)).toBe(true);
    expect(isActiveAccountCancellationStatus(UNKNOWN_ENUM_VALUE)).toBe(true);
    expect(isActiveAccountCancellationStatus(undefined)).toBe(false);
    expect(isActiveAccountCancellationStatus(null)).toBe(false);
  });

  it('covers reminders, unavailable reasons, allowed methods, and session device fallback', () => {
    expect(
      Object.values(AccountCancellationReminder).every(
        (value) => AccountCancellationReminderSchema.safeParse(value).success
      )
    ).toBe(true);
    expect(
      Object.values(AccountCancellationUnavailableReason).every(
        (value) => AccountCancellationUnavailableReasonSchema.safeParse(value).success
      )
    ).toBe(true);
    expect(AccountCancellationUnavailableReasonSchema.safeParse('future_reason').success).toBe(
      false
    );
    expect(AccountCancellationUnavailableReasonReadSchema.parse('future_reason')).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect(
      accountExternalVerificationMethods.every(
        (value) => AccountExternalVerificationMethodSchema.safeParse(value).success
      )
    ).toBe(true);
    expect(AccountExternalVerificationMethodSchema.safeParse('oauth/unknown').success).toBe(false);
    expect(
      SessionDeviceInfoSchema.parse({
        clientType: 'future_client',
        deviceKind: 'wearable'
      })
    ).toEqual({
      clientType: 'unknown',
      deviceKind: 'unknown'
    });
  });
});
