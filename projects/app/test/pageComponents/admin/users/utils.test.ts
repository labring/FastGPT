import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  ADMIN_USER_EDIT_STATUS_OPTIONS,
  ADMIN_USER_STATUS_FILTER_OPTIONS,
  normalizeAdminUserEditStatus,
  resolveAdminUserStatusTag
} from '@/pageComponents/admin/users/utils';

describe('admin user status utils', () => {
  it('resolves known, anonymized cancelled, and unknown user statuses safely', () => {
    expect(resolveAdminUserStatusTag({ username: 'alice', status: UserStatusEnum.active })).toEqual(
      {
        colorSchema: 'green',
        labelKey: 'admin:user_status_active'
      }
    );
    expect(
      resolveAdminUserStatusTag({ username: 'alice', status: UserStatusEnum.inactive })
    ).toEqual({
      colorSchema: 'yellow',
      labelKey: 'admin:user_status_inactive'
    });
    expect(
      resolveAdminUserStatusTag({ username: 'alice', status: UserStatusEnum.forbidden })
    ).toEqual({
      colorSchema: 'red',
      labelKey: 'admin:user_status_forbidden'
    });
    expect(
      resolveAdminUserStatusTag({
        username: `deleted-${'a'.repeat(32)}`,
        status: UserStatusEnum.forbidden
      })
    ).toEqual({
      colorSchema: 'gray',
      labelKey: 'admin:user_status_cancelled'
    });
    expect(resolveAdminUserStatusTag({ username: 'alice', status: UNKNOWN_ENUM_VALUE })).toEqual({
      colorSchema: 'gray',
      labelKey: 'common:UnKnow'
    });
  });

  it('derives edit and filter status options from the same i18n label source', () => {
    expect(ADMIN_USER_EDIT_STATUS_OPTIONS).toEqual([
      { value: UserStatusEnum.active, labelKey: 'admin:user_status_active' },
      { value: UserStatusEnum.forbidden, labelKey: 'admin:user_status_forbidden' },
      { value: UserStatusEnum.inactive, labelKey: 'admin:user_status_inactive' }
    ]);
    expect(
      ADMIN_USER_EDIT_STATUS_OPTIONS.every(
        (option) => normalizeAdminUserEditStatus(option.value) === option.value
      )
    ).toBe(true);
    expect(ADMIN_USER_STATUS_FILTER_OPTIONS).toEqual([
      { value: UserStatusEnum.active, labelKey: 'admin:user_status_active' },
      { value: UserStatusEnum.inactive, labelKey: 'admin:user_status_inactive' },
      { value: UserStatusEnum.forbidden, labelKey: 'admin:user_status_forbidden' },
      { value: 'cancelled', labelKey: 'admin:user_status_cancelled' }
    ]);
  });

  it('omits unknown status on admin user edit submission while preserving valid statuses', () => {
    expect(normalizeAdminUserEditStatus(UserStatusEnum.active)).toBe(UserStatusEnum.active);
    expect(normalizeAdminUserEditStatus(UserStatusEnum.inactive)).toBe(UserStatusEnum.inactive);
    expect(normalizeAdminUserEditStatus(UNKNOWN_ENUM_VALUE)).toBeUndefined();
    expect(normalizeAdminUserEditStatus('')).toBeUndefined();
  });
});
