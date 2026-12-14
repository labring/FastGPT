import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  GetUsersBodySchema,
  UpdateUserBodySchema,
  UserItemSchema
} from '@fastgpt/global/openapi/admin/user/api';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { AdminUserStatusFilterSchema } from '@fastgpt/global/support/user/type';

describe('admin user API enum contracts', () => {
  it('degrades unknown user status on read while preserving valid statuses', () => {
    const base = {
      _id: '68ad85a7463006c963799a05',
      username: 'user@example.com',
      teams: [],
      createTime: new Date('2026-01-01T00:00:00.000Z'),
      isSsoUser: false
    };

    expect(UserItemSchema.parse({ ...base, status: UserStatusEnum.active }).status).toBe(
      UserStatusEnum.active
    );
    expect(UserItemSchema.parse({ ...base, status: 'suspended_v2' }).status).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect(UserItemSchema.safeParse(base).success).toBe(false);
    expect(UserItemSchema.safeParse({ ...base, status: '' }).success).toBe(false);
  });

  it('rejects unknown status filter and unknown write status (fail-closed)', () => {
    expect(AdminUserStatusFilterSchema.safeParse('cancelled').success).toBe(true);
    expect(AdminUserStatusFilterSchema.safeParse('suspended_v2').success).toBe(false);
    expect(
      GetUsersBodySchema.safeParse({
        pageNum: 1,
        pageSize: 20,
        statuses: ['suspended_v2']
      }).success
    ).toBe(false);
    expect(
      UpdateUserBodySchema.safeParse({
        _id: '68ad85a7463006c963799a05',
        status: UNKNOWN_ENUM_VALUE
      }).success
    ).toBe(false);
  });
});
