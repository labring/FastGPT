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
const userMocks = vi.hoisted(() => ({ getTokenLogin: vi.fn(), putUserInfo: vi.fn() }));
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

  it.each([false, true])(
    'rolls back profile updates only for the same identity (denied=%s)',
    async (denied) => {
      const { setUserInfo, updateUserInfo, loadUserInfo } = useUserStore.getState();
      setUserInfo(buildUser('en'));
      const pending = Promise.withResolvers<void>();
      userMocks.putUserInfo.mockReturnValueOnce(pending.promise);
      const update = updateUserInfo({ language: 'zh-CN' });
      expect(useUserStore.getState().userInfo?.language).toBe('zh-CN');
      if (denied) {
        userMocks.getTokenLogin.mockRejectedValueOnce(ERROR_RESPONSE[TeamErrEnum.unAuthTeam]);
        await expect(loadUserInfo()).rejects.toBe(ERROR_RESPONSE[TeamErrEnum.unAuthTeam]);
      }
      const failure = new Error('update failed');
      pending.reject(failure);
      await expect(update).rejects.toBe(failure);
      if (denied) expect(useUserStore.getState().userInfo).toBeNull();
      else expect(useUserStore.getState().userInfo?.language).toBe('en');
    }
  );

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
