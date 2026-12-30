import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { useUserStore as useUserStoreType } from '@/web/support/user/useUserStore';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import type { UserType } from '@fastgpt/global/support/user/type';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';

const i18nMocks = vi.hoisted(() => ({
  setLangToStorage: vi.fn(),
  getLangMapping: vi.fn((lang: string) => lang)
}));
const userMocks = vi.hoisted(() => ({
  getTokenLogin: vi.fn(),
  putUserInfo: vi.fn(),
  updateContact: vi.fn(),
  updateNotificationAccount: vi.fn()
}));
vi.mock('@/web/support/user/api', () => userMocks);
const planMocks = vi.hoisted(() => ({ getTeamPlanStatus: vi.fn() }));
vi.mock('@/web/support/user/team/api', () => ({
  getTeamPlanStatus: planMocks.getTeamPlanStatus
}));

const localStorageMock = vi.hoisted(() => {
  let store: Record<string, string> = {};

  return {
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store[key] = value;
    }),
    removeItem: vi.fn((key: string) => {
      delete store[key];
    }),
    clear: vi.fn(() => {
      store = {};
    }),
    key: vi.fn((index: number) => Object.keys(store)[index] ?? null),
    get length() {
      return Object.keys(store).length;
    }
  };
});

vi.mock('@fastgpt/web/i18n/utils', () => ({
  setLangToStorage: i18nMocks.setLangToStorage,
  getLangMapping: i18nMocks.getLangMapping
}));

let useUserStore: typeof useUserStoreType;

const buildUser = (language: UserType['language']): UserType => ({
  _id: 'user-id',
  username: 'user@example.com',
  status: UserStatusEnum.active,
  hasPassword: true,
  avatar: '',
  timezone: 'Asia/Shanghai',
  language,
  team: {
    userId: 'user-id',
    tmbId: 'tmb-id',
    teamId: 'team-id',
    teamName: 'Team',
    memberName: 'Member',
    avatar: '',
    role: TeamMemberRoleEnum.owner,
    isSetMemberName: true,
    status: TeamMemberStatusEnum.active,
    permission: new TeamPermission({ isOwner: true })
  },
  permission: new TeamPermission({ isOwner: true }),
  tags: []
});

describe('useUserStore', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    userMocks.getTokenLogin.mockReset();
    planMocks.getTeamPlanStatus.mockResolvedValue(null);
    localStorageMock.clear();
    vi.stubGlobal('localStorage', localStorageMock);
    useUserStore = (await import('@/web/support/user/useUserStore')).useUserStore;

    useUserStore.setState({
      userInfo: null,
      isTeamAdmin: false
    });
  });

  it.each([TeamErrEnum.unAuthTeam, UserErrEnum.notUser])(
    'invalidates the old identity on %s until a successful reload',
    async (reason) => {
      const { getCurrentAuthTmbId } = await import('@/web/support/user/currentAuthTmbId');
      const { loadUserInfo, initUserInfo } = useUserStore.getState();
      const user = buildUser('en');
      const unavailable = { code: 500, statusText: 'error' };
      const denied = ERROR_RESPONSE[reason];
      userMocks.getTokenLogin.mockResolvedValue(user);

      await loadUserInfo();
      userMocks.getTokenLogin.mockRejectedValueOnce(unavailable);
      await expect(loadUserInfo()).rejects.toBe(unavailable);
      expect(useUserStore.getState()).toMatchObject({
        userInfo: { _id: user._id },
        isTeamAdmin: true
      });
      expect(getCurrentAuthTmbId()).toBe(user.team.tmbId);

      userMocks.getTokenLogin.mockRejectedValueOnce(denied).mockRejectedValueOnce(unavailable);
      await expect(loadUserInfo()).rejects.toBe(denied);
      expect(useUserStore.getState()).toMatchObject({ userInfo: null, isTeamAdmin: false });
      expect(getCurrentAuthTmbId()).toBe('');
      await expect(initUserInfo()).resolves.toBeNull();
      expect(useUserStore.getState().userInfo).toBeNull();

      await loadUserInfo();
      expect(useUserStore.getState().userInfo?._id).toBe(user._id);
    }
  );

  it.each(['contact', 'notification_account'] as const)(
    'keeps the saved %s unbind if session reads fail without repeating the write',
    async (mode) => {
      const user = buildUser('en');
      user.contact = 'personal@example.com';
      user.team.notificationAccount = 'team@example.com';
      const { setUserInfo, saveNotificationBinding } = useUserStore.getState();
      setUserInfo(user);
      userMocks.getTokenLogin.mockRejectedValue(new Error('offline'));

      await expect(saveNotificationBinding(mode, { contact: null })).resolves.toEqual({
        refreshed: false
      });
      expect(userMocks.getTokenLogin).toHaveBeenCalledTimes(2);
      expect(userMocks.updateContact).toHaveBeenCalledTimes(mode === 'contact' ? 1 : 0);
      expect(userMocks.updateNotificationAccount).toHaveBeenCalledTimes(mode === 'contact' ? 0 : 1);
      expect(useUserStore.getState().userInfo).toMatchObject({
        contact: mode === 'contact' ? '' : user.contact,
        team: { notificationAccount: mode === 'contact' ? user.team.notificationAccount : '' }
      });
    }
  );

  it('retries only the read and keeps the server profile when changing a team notification address', async () => {
    const { setUserInfo, saveNotificationBinding } = useUserStore.getState();
    setUserInfo(buildUser('en'));
    const account = 'team@example.com';
    const refreshed = buildUser('en');
    refreshed.contact = account;
    refreshed.team.notificationAccount = account;
    userMocks.getTokenLogin
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(refreshed);

    await expect(
      saveNotificationBinding('notification_account', { contact: account, verifyCode: '123456' })
    ).resolves.toEqual({ refreshed: true });
    expect(userMocks.updateNotificationAccount).toHaveBeenCalledExactlyOnceWith({
      account,
      verifyCode: '123456'
    });
    expect(useUserStore.getState().userInfo).toEqual(refreshed);
  });

  it('does not retry or restore a rejected identity after saving notifications', async () => {
    const { setUserInfo, saveNotificationBinding } = useUserStore.getState();
    setUserInfo(buildUser('en'));
    userMocks.getTokenLogin.mockRejectedValueOnce(ERROR_RESPONSE[TeamErrEnum.unAuthTeam]);
    await saveNotificationBinding('contact', { contact: null });
    expect(userMocks.getTokenLogin).toHaveBeenCalledTimes(1);
    expect(useUserStore.getState().userInfo).toBeNull();
  });

  const startTimezoneEdit = (timezone: string) => {
    const pending = Promise.withResolvers<void>();
    userMocks.putUserInfo.mockReturnValueOnce(pending.promise);
    const update = useUserStore.getState().updateUserInfo({ timezone });
    expect(useUserStore.getState().userInfo?.timezone).toBe(timezone);
    return async () => {
      const error = new Error('timezone update failed');
      pending.reject(error);
      await expect(update).rejects.toBe(error);
    };
  };

  it('does not restore a rejected identity or overwrite a reloaded profile', async () => {
    const { setUserInfo, loadUserInfo } = useUserStore.getState();
    setUserInfo(buildUser('en'));
    const failBeforeDenial = startTimezoneEdit('Asia/Tokyo');
    userMocks.getTokenLogin.mockRejectedValueOnce(ERROR_RESPONSE[TeamErrEnum.unAuthTeam]);
    await expect(loadUserInfo()).rejects.toBe(ERROR_RESPONSE[TeamErrEnum.unAuthTeam]);
    await failBeforeDenial();
    expect(useUserStore.getState().userInfo).toBeNull();

    setUserInfo(buildUser('en'));
    const failBeforeReload = startTimezoneEdit('Asia/Tokyo');
    const reloaded = { ...buildUser('zh-CN'), timezone: 'Asia/Tokyo' };
    setUserInfo(reloaded);
    await failBeforeReload();
    expect(useUserStore.getState().userInfo).toEqual(reloaded);
  });

  it.each([
    { saved: { language: 'zh-CN' }, timezone: 'Asia/Shanghai', language: 'zh-CN' },
    { saved: { timezone: 'UTC' }, timezone: 'UTC', language: 'en' }
  ] as const)(
    'preserves a later successful edit ($saved) on rollback',
    async ({ saved, timezone, language }) => {
      const { setUserInfo, updateUserInfo } = useUserStore.getState();
      setUserInfo(buildUser('en'));
      const fail = startTimezoneEdit('Asia/Tokyo');
      await updateUserInfo(saved);
      await fail();
      expect(useUserStore.getState().userInfo).toMatchObject({ timezone, language });
    }
  );

  it('does not restore a failed edit when two overlapping timezone saves fail', async () => {
    useUserStore.getState().setUserInfo(buildUser('en'));
    const failFirst = startTimezoneEdit('Asia/Tokyo');
    const failSecond = startTimezoneEdit('UTC');
    await failFirst();
    expect(useUserStore.getState().userInfo?.timezone).toBe('UTC');
    await failSecond();
    expect(useUserStore.getState().userInfo?.timezone).toBe('Asia/Shanghai');
  });

  it('does not persist backend language when setting user info', () => {
    useUserStore.getState().setUserInfo(buildUser('en'));

    expect(useUserStore.getState().userInfo?.language).toBe('en');
    expect(i18nMocks.getLangMapping).not.toHaveBeenCalled();
    expect(i18nMocks.setLangToStorage).not.toHaveBeenCalled();
  });

  it.each([null, undefined])(
    'normalizes an empty plan response (%s) to an unknown state',
    async (status) => {
      planMocks.getTeamPlanStatus.mockResolvedValueOnce(status);
      await expect(useUserStore.getState().initTeamPlanStatus()).resolves.toBe(status);
      expect(useUserStore.getState().teamPlanStatus).toBeNull();
    }
  );

  it('retains the returned entitlement data when the plan query succeeds', async () => {
    const status = { standard: { canHideShareBrand: true } };
    planMocks.getTeamPlanStatus.mockResolvedValueOnce(status);
    await expect(useUserStore.getState().initTeamPlanStatus()).resolves.toEqual(status);
    expect(useUserStore.getState().teamPlanStatus).toEqual(status);
  });
});
