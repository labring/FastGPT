import type { WorkflowRunEntryModerationState } from '@fastgpt/dal/redis/workflow/runPayload';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { UserChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import {
  getModerationBlockErrorMessage,
  ModerationActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import type {
  ModerationRuntimeContext,
  SystemModerationPolicyReadType
} from '@fastgpt/global/core/plugin/moderation/type';
import { workflowSystemVariables } from '@fastgpt/global/core/workflow/node/constant';
import { checkContentByPolicy, isModerationHookEnabled } from './checker';
import { getModerationPolicy } from './service';

type EntryCheckedRoundState = {
  expiresAt: number;
  variablesChecked: boolean;
};

const SYSTEM_VARIABLE_KEYS = new Set<string>(workflowSystemVariables.map((item) => item.key));
const ENTRY_CHECKED_TTL_MS = 60_000;
const entryCheckedRounds = new Map<string, EntryCheckedRoundState>();

const buildEntryRoundKey = ({
  chatId,
  responseChatItemId
}: {
  chatId?: string;
  responseChatItemId?: string;
}) => (chatId && responseChatItemId ? `${chatId}:${responseChatItemId}` : undefined);

/**
 * 标记当前对话轮次已在 preChatRound 完成入口审核，避免后续紧邻的 dispatchWorkFlow 重复调用插件与落库审计记录。
 */
export const markEntryModerationChecked = (params: {
  chatId?: string;
  responseChatItemId?: string;
  variablesChecked?: boolean;
}) => {
  const key = buildEntryRoundKey(params);
  if (!key) return;
  const now = Date.now();
  if (entryCheckedRounds.size > 500) {
    for (const [k, state] of entryCheckedRounds.entries()) {
      if (state.expiresAt <= now) entryCheckedRounds.delete(k);
    }
  }
  entryCheckedRounds.set(key, {
    expiresAt: now + ENTRY_CHECKED_TTL_MS,
    variablesChecked: Boolean(params.variablesChecked)
  });
};

/**
 * 消费一次性的入口已审标记；支持直接传入跨进程透传的 `entryModerationChecked`（取代仅限本进程的 Map），
 * 若未显式传入则兼容回退读取进程内一次性 Map。
 */
export const consumeEntryModerationChecked = (params: {
  chatId?: string;
  responseChatItemId?: string;
  entryModerationChecked?: WorkflowRunEntryModerationState;
}): WorkflowRunEntryModerationState => {
  const key = buildEntryRoundKey(params);
  const inProcessState = key ? entryCheckedRounds.get(key) : undefined;
  if (key && inProcessState !== undefined) {
    entryCheckedRounds.delete(key);
  }

  if (params.entryModerationChecked) {
    return {
      queryChecked: Boolean(params.entryModerationChecked.queryChecked),
      variablesChecked: Boolean(params.entryModerationChecked.variablesChecked)
    };
  }

  if (!inProcessState || inProcessState.expiresAt <= Date.now()) {
    return { queryChecked: false, variablesChecked: false };
  }
  return {
    queryChecked: true,
    variablesChecked: inProcessState.variablesChecked
  };
};

export type CheckEntryModerationParams = {
  /** 本轮用户问题输入 */
  query?: UserChatItemValueItemType[];
  /** 本次注入的全局变量与表单输入 */
  variables?: Record<string, any>;
  /** 全局审核策略（可选） */
  policy?: SystemModerationPolicyReadType;
  /** 业务上下文 */
  context?: ModerationRuntimeContext;
  /** 主动停止信号；触发后立即终止入口审核并抛弃在审内容 */
  signal?: AbortSignal;
};

/**
 * 递归从未知数据结构中提取所有非空字符串列表
 */
export const extractStringsFromUnknown = (val: unknown): string[] => {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(val)) {
    return val.flatMap(extractStringsFromUnknown);
  }
  if (val && typeof val === 'object') {
    return Object.values(val).flatMap(extractStringsFromUnknown);
  }
  return [];
};

/**
 * 锚点 1：信息接入平台（Entry Guard）
 *
 * 审查对象：
 * 1. 本轮用户问题输入（query / userChatInput 中的文本内容）
 * 2. 本次请求注入的全局变量（variables 中的所有字符串值，包括表单输入）
 *
 * 触发效果：
 * - 生效条件：policy.enabled && policy.hooks.userInput
 * - 一旦违规，立即抛出 UserError 阻断，应用完全不开始执行，不消耗 Token，不触发任何工作流节点
 */
export const checkEntryModeration = async ({
  query,
  variables,
  policy: inputPolicy,
  context,
  signal
}: CheckEntryModerationParams): Promise<void> => {
  if (signal?.aborted) return;

  const policy = inputPolicy ?? (await getModerationPolicy());
  if (signal?.aborted) return;

  // 如果总开关未开启或 userInput 环节未勾选，直接放行
  if (!isModerationHookEnabled({ stage: ModerationStageEnum.entry, policy })) {
    return;
  }

  // 1. 审查用户输入 (query)
  if (Array.isArray(query)) {
    for (const item of query) {
      if (signal?.aborted) return;
      if (item?.text?.content && typeof item.text.content === 'string') {
        const text = item.text.content.trim();
        if (text) {
          const result = await checkContentByPolicy({
            text,
            stage: ModerationStageEnum.entry,
            targetField: 'query',
            policy,
            context,
            signal
          });
          if (result.aborted || signal?.aborted) return;

          if (result.action === ModerationActionEnum.block) {
            throw new UserError(getModerationBlockErrorMessage(result.verdict));
          }
        }
      }
    }
  }

  // 2. 审查全局变量与表单输入 (variables，排除运行时系统变量)
  if (variables && typeof variables === 'object') {
    for (const [key, val] of Object.entries(variables)) {
      if (signal?.aborted) return;
      if (SYSTEM_VARIABLE_KEYS.has(key)) continue;
      const strings = extractStringsFromUnknown(val);
      for (const text of strings) {
        if (signal?.aborted) return;
        const result = await checkContentByPolicy({
          text,
          stage: ModerationStageEnum.entry,
          targetField: `variable.${key}`,
          policy,
          context,
          signal
        });
        if (result.aborted || signal?.aborted) return;

        if (result.action === ModerationActionEnum.block) {
          throw new UserError(getModerationBlockErrorMessage(result.verdict));
        }
      }
    }
  }
};
