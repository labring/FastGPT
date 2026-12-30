import { create, devtools, persist, immer } from '@fastgpt/web/common/zustand';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { getErrResponse } from '@fastgpt/global/common/error/utils';

import type { UserUpdateParams } from '@/types/user';
import type { UpdateContactBodyType } from '@fastgpt/global/openapi/support/user/account/update/api';
import { canManageTeamNotifications } from '@fastgpt/global/support/user/team/controller';
import {
  getTokenLogin,
  putUserInfo,
  updateContact,
  updateNotificationAccount
} from '@/web/support/user/api';
import type { OrgType } from '@fastgpt/global/support/user/team/org/type';
import type { UserType } from '@fastgpt/global/support/user/type';
import type { ClientTeamPlanStatusType } from '@fastgpt/global/support/wallet/sub/type';
import { getTeamPlanStatus } from './team/api';
import { setCurrentAuthTmbId } from './currentAuthTmbId';

type State = {
  systemMsgReadId: string;
  setSysMsgReadId: (id: string) => void;
  enterpriseAuthNoticeReadTeamIds: string[];
  setEnterpriseAuthNoticeRead: (teamId: string) => void;

  userInfo: UserType | null;
  isTeamAdmin: boolean;
  loadUserInfo: () => Promise<UserType>;
  initUserInfo: () => Promise<UserType | null>;
  setUserInfo: (user: UserType | null) => void;
  saveNotificationBinding: (
    mode: 'contact' | 'notification_account',
    data: UpdateContactBodyType
  ) => Promise<{ refreshed: boolean }>;
  updateUserInfo: (user: UserUpdateParams) => Promise<void>;

  teamPlanStatus: ClientTeamPlanStatusType | null;
  initTeamPlanStatus: () => ReturnType<typeof getTeamPlanStatus>;

  teamOrgs: OrgType[];
};

export const useUserStore = create<State>()(
  devtools(
    persist(
      immer((set, get) => {
        // 仅在资料保存期间保留首个请求前的快照和按提交顺序排列的修改。
        let edits: { base: UserType; changes: Set<UserUpdateParams>; pending: number } | undefined;
        return {
          systemMsgReadId: '',
          setSysMsgReadId(id: string) {
            set((state) => {
              state.systemMsgReadId = id;
            });
          },
          enterpriseAuthNoticeReadTeamIds: [],
          setEnterpriseAuthNoticeRead(teamId: string) {
            if (!teamId) return;

            set((state) => {
              if (state.enterpriseAuthNoticeReadTeamIds.includes(teamId)) return;
              state.enterpriseAuthNoticeReadTeamIds.push(teamId);
            });
          },

          userInfo: null,
          isTeamAdmin: false,
          // 页面鉴权需要区分加载失败与无权限，其他调用方保持失败返回 null 的约定。
          async loadUserInfo() {
            void get()
              .initTeamPlanStatus()
              .catch(() => {});
            const user = await getTokenLogin().catch((error: unknown) => {
              // 仅明确的身份拒绝使缓存失效。临时查询故障不能改变上一次确认的身份。
              const reason = getErrResponse(error)?.statusText;
              if (reason === TeamErrEnum.unAuthTeam || reason === UserErrEnum.notUser) {
                get().setUserInfo(null);
              }
              throw error;
            });
            get().setUserInfo(user);
            return user;
          },
          initUserInfo: () =>
            get()
              .loadUserInfo()
              .catch(() => null),
          setUserInfo(user: UserType | null) {
            edits = undefined;
            setCurrentAuthTmbId(user?.team?.tmbId);
            set((state) => {
              state.userInfo = user ? user : null;
              state.isTeamAdmin = !!user?.team?.permission?.hasManagePer;
            });
          },
          async saveNotificationBinding(mode, data) {
            const memberId = get().userInfo?.team.tmbId;
            if (mode === 'contact') {
              await updateContact(data);
            } else {
              await updateNotificationAccount(
                data.contact === null
                  ? { account: null }
                  : { account: data.contact, verifyCode: data.verifyCode }
              );
            }

            // 写入已成功，验证码可能已消费。只重试会话读取，切换身份或失去权限后不回填。
            const sameMember = () => !!memberId && get().userInfo?.team.tmbId === memberId;
            for (let attempt = 0; attempt < 2 && sameMember(); attempt++) {
              if (await get().initUserInfo()) return { refreshed: true };
            }
            const current = get().userInfo;
            if (current && sameMember()) {
              const account = data.contact ?? '';
              if (mode === 'contact') {
                set({ userInfo: { ...current, contact: account } });
              } else if (canManageTeamNotifications(current.team)) {
                set({
                  userInfo: { ...current, team: { ...current.team, notificationAccount: account } }
                });
              }
            }
            return { refreshed: false };
          },
          async updateUserInfo(user: UserUpdateParams) {
            const current = get().userInfo;
            if (!current) {
              await putUserInfo(user);
              return;
            }
            const batch = (edits ??= {
              base: current,
              changes: new Set<UserUpdateParams>(),
              pending: 0
            });
            const change = { ...user };
            batch.changes.add(change);
            batch.pending++;
            set({ userInfo: { ...current, ...change } });
            try {
              await putUserInfo(user);
            } catch (error) {
              // 身份清空或重载后丢弃旧回滚。否则只撤销失败的请求，保留后续修改。
              if (edits === batch) {
                batch.changes.delete(change);
                const userInfo = [...batch.changes].reduce<UserType>(
                  (info, patch) => ({ ...info, ...patch }),
                  batch.base
                );
                set({ userInfo });
              }
              throw error;
            } finally {
              batch.pending--;
              if (edits === batch && !batch.pending) edits = undefined;
            }
          },
          // team
          teamPlanStatus: null,
          async initTeamPlanStatus() {
            return getTeamPlanStatus().then((res) => {
              set((state) => {
                state.teamPlanStatus = res ?? null;
              });
              return res;
            });
          },
          teamMemberGroups: [],
          teamOrgs: []
        };
      }),
      {
        name: 'userStore',
        partialize: (state) => ({
          systemMsgReadId: state.systemMsgReadId,
          enterpriseAuthNoticeReadTeamIds: state.enterpriseAuthNoticeReadTeamIds
        })
      }
    )
  )
);
