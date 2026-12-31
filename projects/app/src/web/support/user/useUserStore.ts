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
  ) => Promise<void>;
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
        let edits:
          | {
              base: Pick<UserType, keyof UserUpdateParams>;
              changes: Set<UserUpdateParams>;
              pending: number;
            }
          | undefined;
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
            const changes =
              mode === 'contact'
                ? await updateContact(data)
                : await updateNotificationAccount(
                    data.contact === null
                      ? { account: null }
                      : { account: data.contact, verifyCode: data.verifyCode }
                  );

            // 旧版服务返回空响应，仅同步本次提交的字段，不推断另一端是否补填。
            const account = data.contact ?? '';
            const contact = changes?.contact ?? (mode === 'contact' ? account : undefined);
            const notificationAccount =
              changes?.notificationAccount ??
              (mode === 'notification_account' ? account : undefined);
            const current = get().userInfo;
            if (!memberId || current?.team.tmbId !== memberId) return;
            set({
              userInfo: {
                ...current,
                ...(contact !== undefined && { contact }),
                ...(notificationAccount !== undefined &&
                  canManageTeamNotifications(current.team) && {
                    team: { ...current.team, notificationAccount }
                  })
              }
            });
          },
          async updateUserInfo(user: UserUpdateParams) {
            const current = get().userInfo;
            if (!current) {
              await putUserInfo(user);
              return;
            }
            const batch = (edits ??= {
              base: {
                avatar: current.avatar,
                timezone: current.timezone,
                language: current.language
              },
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
                set((state) => {
                  if (state.userInfo) Object.assign(state.userInfo, batch.base, ...batch.changes);
                });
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
