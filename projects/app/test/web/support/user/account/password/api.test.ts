import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { POST } from '@/web/common/api/request';
import {
  authorizePasswordChange,
  createPasswordVerification,
  updatePassword,
  updateRootPassword
} from '@/web/support/user/account/password/api';

vi.mock('@/web/common/api/request', () => ({
  POST: vi.fn()
}));

describe('password account API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates server-bound verification material', async () => {
    const body = { method: 'oldPassword', payload: {} } as const;

    await createPasswordVerification(body);

    expect(POST).toHaveBeenCalledWith({
      url: '/proApi/support/user/account/password/verification/create',
      data: body
    });
  });

  it('starts the password-change verification flow', async () => {
    const body = { source: 'verificationMethod' } as const;

    await authorizePasswordChange(body);

    expect(POST).toHaveBeenCalledWith({
      url: '/proApi/support/user/account/password/authorization',
      data: body
    });
  });

  it('hashes the raw password before submitting the short-lived token', async () => {
    await updatePassword({
      newPassword: 'Strong-password-123',
      passwordChangeSession: 'password-change-session'
    });

    expect(POST).toHaveBeenCalledWith({
      url: '/support/user/account/password/update',
      data: {
        newPsw: hashStr('Strong-password-123'),
        passwordChangeSession: 'password-change-session'
      }
    });
  });

  it('hashes the old and new passwords for the open-source root change flow', async () => {
    await updateRootPassword({
      oldPassword: 'Old-password-123',
      newPassword: 'Strong-password-123'
    });

    expect(POST).toHaveBeenCalledWith({
      url: '/support/user/account/password/updateRoot',
      data: {
        oldPsw: hashStr('Old-password-123'),
        newPsw: hashStr('Strong-password-123')
      }
    });
  });

  it('omits oldPsw when setting the first root password in open-source', async () => {
    await updateRootPassword({ newPassword: 'Strong-password-123' });

    expect(POST).toHaveBeenCalledWith({
      url: '/support/user/account/password/updateRoot',
      data: {
        newPsw: hashStr('Strong-password-123')
      }
    });
  });
});
