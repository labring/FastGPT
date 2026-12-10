import { useEffect } from 'react';
import z from 'zod';
import { fallbackEnum, UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useUserStore } from '@/web/support/user/useUserStore';

const INVITATION_RESULT_TOAST_KEY = 'fastgpt:invitation-result-toast';
const InvitationResultToastSchema = z.object({
  userId: z.string().min(1),
  teamId: z.string().min(1),
  status: fallbackEnum(['info', 'success'])
});
type SaveInvitationResultToastInput = {
  userId: string;
  teamId: string;
  status: 'info' | 'success';
};

/** 暂存邀请处理结果，供目标团队页面初始化后展示；存储不可用时不阻断团队切换。 */
export const saveInvitationResultToast = (result: SaveInvitationResultToastInput) => {
  try {
    window.sessionStorage.setItem(INVITATION_RESULT_TOAST_KEY, JSON.stringify(result));
  } catch (error) {
    console.error('[Team invitation] Failed to save invitation result:', error);
  }
};

/**
 * 等登录信息就绪后一次性消费邀请结果，保证 toast 的展示时长从目标页面开始计算。
 * 先删除再展示，避免重渲染或再次刷新重复提示；不同用户或团队的历史结果直接丢弃。
 */
export const useInvitationResultToast = () => {
  const { userInfo } = useUserStore();
  const { toast } = useToast();
  const { t } = useSafeTranslation();
  const userId = userInfo?._id;
  const teamId = userInfo?.team?.teamId;

  useEffect(() => {
    if (!userId || !teamId) return;

    try {
      const raw = window.sessionStorage.getItem(INVITATION_RESULT_TOAST_KEY);
      if (!raw) return;
      window.sessionStorage.removeItem(INVITATION_RESULT_TOAST_KEY);

      const result = InvitationResultToastSchema.safeParse(JSON.parse(raw));
      if (
        !result.success ||
        result.data.status === UNKNOWN_ENUM_VALUE ||
        result.data.userId !== userId ||
        result.data.teamId !== teamId
      ) {
        return;
      }

      toast({
        status: result.data.status,
        title:
          result.data.status === 'info'
            ? t('account_team:already_joined')
            : t('account_team:join_team_success'),
        duration: 3000
      });
    } catch (error) {
      console.error('[Team invitation] Failed to read invitation result:', error);
    }
  }, [t, teamId, toast, userId]);
};
