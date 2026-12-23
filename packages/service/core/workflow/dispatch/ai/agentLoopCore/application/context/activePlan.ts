import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  AgentPlanReadSchema,
  type AgentPlanType,
  type AgentStepItemType
} from '@fastgpt/global/core/ai/agent/type';
import { hasUnfinishedAgentPlan } from '@fastgpt/global/core/ai/agent/utils';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';

/**
 * 从完整聊天历史中读取最后一条 plan 状态。
 * 未完成计划会恢复为运行时 activePlan；完成计划、含未知跨版本步骤状态的计划或 null 终止标记都会停止继续向前查找。
 */
export const readAgentLoopCoreActivePlan = ({
  histories
}: {
  histories: ChatItemMiniType[];
}): AgentPlanType | undefined => {
  for (let historyIndex = histories.length - 1; historyIndex >= 0; historyIndex--) {
    const history = histories[historyIndex];
    if (history.obj !== ChatRoleEnum.AI) continue;

    for (let valueIndex = history.value.length - 1; valueIndex >= 0; valueIndex--) {
      const value = history.value[valueIndex];
      if (value.displayOnly || value.plan === undefined) continue;
      if (value.plan === null) return;

      const parsedPlan = AgentPlanReadSchema.safeParse(value.plan);
      if (!parsedPlan.success) return;

      // Fail-closed: 含未知跨版本步骤状态的计划禁止恢复为活跃执行计划，避免被误判为未完成并驱动续跑。
      const activeSteps: AgentStepItemType[] = [];
      for (const step of parsedPlan.data.steps) {
        if (step.status === UNKNOWN_ENUM_VALUE) {
          return undefined;
        }
        activeSteps.push({
          ...step,
          status: step.status
        });
      }

      const activePlan: AgentPlanType = {
        ...parsedPlan.data,
        steps: activeSteps
      };
      return hasUnfinishedAgentPlan(activePlan) ? activePlan : undefined;
    }
  }
};
