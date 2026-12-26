import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import {
  normalizeAgentLoopUsages,
  type AgentLoopUsage
} from '../../../../../ai/llm/agentLoop/interface';

export const agentLoopUsagesToChatNodeUsages = (usages?: AgentLoopUsage[]): ChatNodeUsageType[] =>
  normalizeAgentLoopUsages(usages);
