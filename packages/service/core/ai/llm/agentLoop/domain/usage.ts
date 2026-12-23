import type { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';

type AgentModelCall = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  totalPoints: number;
};

/** Agent Loop 只描述执行用量，由调用方的适配层转换为工作流账单。 */
export type AgentLoopUsage = AgentModelCall & {
  calls?: AgentModelCall[];
  itemType?: UsageItemTypeEnum;
  moduleName: string;
  modelId?: string;
  toolId?: string;
  appId?: string;
  summaryId?: string;
  multipleModels?: true;
  datasetId?: string;
  pages?: number;
};

/** 过滤 provider 或工具返回的空 usage，统一 Agent Loop 内部的数组处理。 */
export const normalizeAgentLoopUsages = (usages?: Array<AgentLoopUsage | undefined>) =>
  usages?.filter((usage): usage is AgentLoopUsage => !!usage) ?? [];

/** Agent Loop 内部计费项的稳定展示名称。 */
export const AgentUsageModuleName = {
  agentCall: i18nT('account_usage:agent_call'),
  contextCompress: i18nT('account_usage:compress_llm_messages'),
  toolResponseCompress: i18nT('account_usage:tool_response_compress')
} as const;
