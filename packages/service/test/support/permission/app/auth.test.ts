import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import {
  AppReadChatLogPerVal,
  AppReadChatLogRoleVal
} from '@fastgpt/global/support/permission/app/constant';
import {
  AuthUserTypeEnum,
  ManagePermissionVal,
  OwnerPermissionVal,
  OwnerRoleVal,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { describe, expect, it, vi } from 'vitest';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { createNextHttpContext } from '@test/utils/httpFixture';

const { mockFindActiveById, mockGetTmbInfoByTmbId, mockGetTmbPermission, mockCheckIsAgentUser } =
  vi.hoisted(() => ({
    mockFindActiveById: vi.fn<AppRepository['findActiveById']>(),
    mockGetTmbInfoByTmbId: vi.fn(),
    mockGetTmbPermission: vi.fn(),
    mockCheckIsAgentUser: vi.fn()
  }));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: { findActiveById: mockFindActiveById }
  });
});

vi.mock('@fastgpt/service/support/user/team/controller', () => ({
  getTmbInfoByTmbId: mockGetTmbInfoByTmbId
}));

vi.mock('@fastgpt/service/support/permission/controller', () => ({
  getTmbPermission: mockGetTmbPermission
}));

vi.mock('@fastgpt/service/support/user/systemUser', () => ({
  checkIsAgentUser: mockCheckIsAgentUser
}));

import { authApp, authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';

const appId = '507f1f77bcf86cd799439011';

const mockAppQuery = (app: Record<string, unknown>) => {
  mockFindActiveById.mockResolvedValue(app as any);
};

const setup = () => {
  vi.clearAllMocks();
  mockGetTmbInfoByTmbId.mockResolvedValue({
    teamId: 'team-a',
    permission: { isOwner: false, hasManagePer: false }
  });
  mockCheckIsAgentUser.mockReturnValue(false);
  mockGetTmbPermission.mockResolvedValue(ReadPermissionVal);
  mockAppQuery({
    _id: appId,
    teamId: 'team-a',
    tmbId: 'owner-tmb',
    type: AppTypeEnum.simple,
    favourite: false,
    quick: false
  });
};

describe('authApp', () => {
  it.each([
    { authType: AuthUserTypeEnum.token, apiKeyType: undefined },
    { authType: AuthUserTypeEnum.apikey, apiKeyType: ApiKeyTypeEnum.personal }
  ])('returns the actual string appId for $authType/$apiKeyType', async (certificate) => {
    setup();
    const otherAppId = '507f1f77bcf86cd799439012';
    const requestedAppId = appId.toUpperCase();
    const result = await authApp({
      req: {
        headers: {},
        auth: {
          ...certificate,
          teamId: 'team-a',
          tmbId: 'member-tmb',
          appId: otherAppId
        }
      } as any,
      appId: requestedAppId,
      authToken: true,
      authApiKey: true,
      authAppApiKey: true,
      per: ReadPermissionVal
    });

    expect(result.appId).toBe(appId);
    expect(String(result.app._id)).toBe(result.appId);
    expect(mockFindActiveById).toHaveBeenCalledWith({ id: requestedAppId });
  });

  it('enforces per checks for app API keys: permits read and readChatLog, rejects write/manage/owner', async () => {
    setup();
    const makeReq = () =>
      Object.assign(createNextHttpContext().req, {
        auth: {
          authType: AuthUserTypeEnum.apikey,
          apiKeyType: ApiKeyTypeEnum.app,
          apiKeyId: '507f1f77bcf86cd799439099',
          boundAppId: appId,
          teamId: 'team-a',
          tmbId: 'member-tmb'
        }
      });

    for (const per of [ReadPermissionVal, AppReadChatLogPerVal]) {
      const result = await authApp({
        req: makeReq(),
        authAppApiKey: true,
        per
      });
      expect(result.appId).toBe(appId);
      expect(result.permission.hasReadPer).toBe(true);
      expect(result.permission.hasReadChatLogPer).toBe(true);
      expect(result.permission.hasWritePer).toBe(false);
      expect(result.permission.hasManagePer).toBe(false);
      expect(result.permission.isOwner).toBe(false);
    }

    for (const per of [WritePermissionVal, ManagePermissionVal, OwnerPermissionVal]) {
      await expect(
        authApp({
          req: makeReq(),
          authAppApiKey: true,
          per
        })
      ).rejects.toBe(AppErrEnum.unAuthApp);
    }
  });
});

describe('authAppByTmbId', () => {
  it('uses resource ACL roles for ordinary apps', async () => {
    setup();

    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: ReadPermissionVal })
    ).resolves.toMatchObject({ app: { permission: { hasReadPer: true, isOwner: false } } });
    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: WritePermissionVal })
    ).rejects.toBe(AppErrEnum.unAuthApp);
  });

  it('falls back to the parent ACL for an inherited app', async () => {
    setup();
    mockAppQuery({
      _id: appId,
      teamId: 'team-a',
      tmbId: 'owner-tmb',
      type: AppTypeEnum.simple,
      parentId: 'parent-id',
      inheritPermission: true,
      favourite: false,
      quick: false
    });
    mockGetTmbPermission.mockResolvedValueOnce(ReadPermissionVal).mockResolvedValueOnce(0);

    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: ReadPermissionVal })
    ).resolves.toMatchObject({ app: { permission: { hasReadPer: true } } });
    expect(mockGetTmbPermission).toHaveBeenNthCalledWith(1, {
      teamId: 'team-a',
      tmbId: 'member-tmb',
      resourceId: 'parent-id',
      resourceType: 'app'
    });
  });

  it('does not inherit owner from the parent folder ACL', async () => {
    setup();
    mockAppQuery({
      _id: appId,
      teamId: 'team-a',
      tmbId: 'app-owner',
      type: AppTypeEnum.simple,
      parentId: 'parent-id',
      inheritPermission: true,
      favourite: false,
      quick: false
    });
    mockGetTmbPermission.mockResolvedValueOnce(OwnerRoleVal).mockResolvedValueOnce(0);

    await expect(
      authAppByTmbId({ tmbId: 'folder-owner', appId, per: OwnerPermissionVal })
    ).rejects.toBe(AppErrEnum.unAuthApp);
    mockGetTmbPermission.mockResolvedValueOnce(OwnerRoleVal).mockResolvedValueOnce(0);
    await expect(
      authAppByTmbId({ tmbId: 'folder-owner', appId, per: ManagePermissionVal })
    ).resolves.toMatchObject({ app: { permission: { isOwner: false } } });
  });

  it('grants read access to favourite apps without an ACL row', async () => {
    setup();
    mockGetTmbPermission.mockResolvedValue(0);
    mockAppQuery({
      _id: appId,
      teamId: 'team-a',
      tmbId: 'owner-tmb',
      type: AppTypeEnum.simple,
      favourite: true,
      quick: false
    });

    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: ReadPermissionVal })
    ).resolves.toMatchObject({ app: { permission: { hasReadPer: true } } });
    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: WritePermissionVal })
    ).rejects.toBe(AppErrEnum.unAuthApp);
  });

  it('keeps hidden apps read-only and requires manage for chat logs', async () => {
    setup();
    mockAppQuery({
      _id: appId,
      teamId: 'team-a',
      tmbId: 'owner-tmb',
      type: AppTypeEnum.hidden
    });

    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: ReadPermissionVal })
    ).resolves.toMatchObject({
      app: { permission: { hasReadPer: true, hasReadChatLogPer: false } }
    });
    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: WritePermissionVal })
    ).rejects.toBe(AppErrEnum.unAuthApp);
    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: AppReadChatLogPerVal })
    ).rejects.toBe(AppErrEnum.unAuthApp);

    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: false, hasManagePer: true }
    });
    // 返回权限取决于成员身份，不能因本次只请求 Read 而丢失管理员的日志权限。
    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: ReadPermissionVal })
    ).resolves.toMatchObject({
      app: { permission: { hasReadPer: true, hasReadChatLogPer: true, hasWritePer: false } }
    });
    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: AppReadChatLogPerVal })
    ).resolves.toMatchObject({
      app: { permission: { role: ReadPermissionVal | AppReadChatLogRoleVal } }
    });
    for (const per of [WritePermissionVal, ManagePermissionVal]) {
      await expect(authAppByTmbId({ tmbId: 'member-tmb', appId, per })).rejects.toBe(
        AppErrEnum.unAuthApp
      );
    }
  });

  it('allows root access and rejects cross-team access', async () => {
    setup();
    mockAppQuery({
      _id: appId,
      teamId: 'team-b',
      tmbId: 'owner-tmb',
      type: AppTypeEnum.simple
    });

    await expect(
      authAppByTmbId({ tmbId: 'root-tmb', appId, per: ManagePermissionVal, isRoot: true })
    ).resolves.toMatchObject({ app: { permission: { isOwner: true } } });
    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: ReadPermissionVal })
    ).rejects.toBe(AppErrEnum.unAuthApp);
  });

  it('checks normal permissions for apps created by agent users', async () => {
    setup();
    mockCheckIsAgentUser.mockReturnValue(true);

    await expect(
      authAppByTmbId({ tmbId: 'root-tmb', appId, per: WritePermissionVal, isRoot: true })
    ).rejects.toBe(AppErrEnum.unAuthApp);

    mockGetTmbPermission.mockResolvedValue(WritePermissionVal);
    await expect(
      authAppByTmbId({ tmbId: 'root-tmb', appId, per: WritePermissionVal, isRoot: true })
    ).resolves.toMatchObject({ app: { permission: { isOwner: false } } });
  });

  it('does not grant team owners implicit ownership of agent-created apps', async () => {
    setup();
    mockCheckIsAgentUser.mockReturnValue(true);
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: true, hasManagePer: true }
    });

    await expect(
      authAppByTmbId({ tmbId: 'team-owner-tmb', appId, per: WritePermissionVal })
    ).rejects.toBe(AppErrEnum.unAuthApp);

    mockGetTmbPermission.mockResolvedValue(WritePermissionVal);
    await expect(
      authAppByTmbId({ tmbId: 'team-owner-tmb', appId, per: WritePermissionVal })
    ).resolves.toMatchObject({ app: { permission: { isOwner: false } } });
  });

  it('rejects with unExist when app does not exist or is soft deleted', async () => {
    setup();
    mockFindActiveById.mockResolvedValue(null);

    await expect(
      authAppByTmbId({ tmbId: 'member-tmb', appId, per: ReadPermissionVal })
    ).rejects.toBe(AppErrEnum.unExist);
    expect(mockFindActiveById).toHaveBeenCalledWith({ id: appId });
  });
});
