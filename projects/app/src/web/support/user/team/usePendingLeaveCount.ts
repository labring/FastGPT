import { useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useUserStore } from '@/web/support/user/useUserStore';
import { getTeamMembers } from './api';

const getPendingLeaveCountQueryKey = (teamId?: string) => ['getPendingLeaveCount', teamId] as const;

/**
 * 读取当前激活团队待交接离职成员数（仅商业版且具备团队管理权限时启用）。
 * 侧边栏红点、二级菜单红点与成员页横幅共用同一 React Query 缓存键。
 */
export const usePendingLeaveCount = () => {
  const { userInfo } = useUserStore();
  const { feConfigs } = useSystemStore();

  const teamId = userInfo?.team?.teamId;
  const enabled = Boolean(
    userInfo && feConfigs?.isPlus && teamId && userInfo.team?.permission?.hasManagePer
  );

  const { data: pendingLeaveCount = 0 } = useQuery(
    getPendingLeaveCountQueryKey(teamId),
    async () => {
      const res = await getTeamMembers({
        status: TeamMemberStatusEnum.pendingLeave,
        offset: 0,
        pageSize: 1
      });
      return res.total;
    },
    {
      enabled,
      refetchInterval: 30_000,
      staleTime: 10_000
    }
  );

  return enabled ? pendingLeaveCount : 0;
};

/** 更新或失效当前团队待交接成员数缓存（仅交接与成员管理页写操作使用）。 */
export const usePendingLeaveCountActions = () => {
  const { userInfo } = useUserStore();
  const queryClient = useQueryClient();
  const teamId = userInfo?.team?.teamId;

  const setPendingLeaveCount = useCallback(
    (count: number) => {
      if (!teamId) return;
      queryClient.setQueryData<number>(getPendingLeaveCountQueryKey(teamId), count);
    },
    [queryClient, teamId]
  );

  const invalidatePendingLeaveCount = useCallback(() => {
    if (!teamId) return Promise.resolve();
    return queryClient.invalidateQueries(getPendingLeaveCountQueryKey(teamId));
  }, [queryClient, teamId]);

  return {
    setPendingLeaveCount,
    invalidatePendingLeaveCount
  };
};
