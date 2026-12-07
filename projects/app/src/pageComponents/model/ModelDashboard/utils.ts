import { type ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { calculateModelPrice, resolveTTSPricing } from '@fastgpt/global/core/ai/model/pricing';
import type { ModelPricingType } from '@fastgpt/global/core/ai/model/schema';
import type { ChannelDashboardSummary } from '@fastgpt/global/openapi/core/ai/model/channel/api';

export type DashboardModelPricing = {
  pricing?: ModelPricingType;
  scope?: ModelScopeEnum;
  type?: ModelTypeEnum;
};

/**
 * 渠道监控聚合项统一计价入口：将 AIProxy dashboardv2 统计口径映射到 calculateModelPrice，
 * 保证图表与明细表对 LLM/TTS（按字符或按 Tokens）等模型类型使用同一计价口径。
 */
export const calcDashboardSummaryPoints = ({
  modelPricing,
  summary
}: {
  modelPricing?: DashboardModelPricing;
  summary: Pick<
    ChannelDashboardSummary,
    'input_tokens' | 'output_tokens' | 'cached_tokens' | 'cache_creation_tokens'
  >;
}): number => {
  if (!modelPricing) return 0;

  const inputTokens = summary.input_tokens || 0;
  const outputTokens = summary.output_tokens || 0;
  const ttsUsage =
    modelPricing.type === ModelTypeEnum.tts
      ? resolveTTSPricing(modelPricing.pricing).type === 'tokens'
        ? ({ type: 'tokens', inputTokens, outputTokens } as const)
        : ({ type: 'characters', charsLength: inputTokens } as const)
      : undefined;

  return calculateModelPrice({
    config: modelPricing,
    inputTokens,
    outputTokens,
    cacheReadTokens: summary.cached_tokens,
    cacheCreationTokens: summary.cache_creation_tokens,
    ttsUsage
  }).totalPoints;
};

/**
 * 按端到端耗时计算平均输出速度（output_tokens / total_time_s），保留两位小数。
 * 输出 token 或总耗时非正时返回 0。
 */
export const calcAvgTps = (outputTokens: number, totalTimeMs: number): number => {
  if (outputTokens <= 0 || totalTimeMs <= 0) {
    return 0;
  }

  return Math.round((outputTokens / (totalTimeMs / 1000)) * 100) / 100;
};

export type SortDirection = 'asc' | 'desc' | null;

export type SortState<TField extends string> = {
  field: TField | null;
  direction: SortDirection;
};

/**
 * 表格列三态排序流转：未排序 -> 降序 -> 升序 -> 未排序。
 * 切换到新列时默认从降序开始。
 */
export const getNextSortState = <TField extends string>(
  current: SortState<TField>,
  targetField: TField
): SortState<TField> => {
  if (current.field !== targetField || current.direction === null) {
    return { field: targetField, direction: 'desc' };
  }
  if (current.direction === 'desc') {
    return { field: targetField, direction: 'asc' };
  }
  return { field: null, direction: null };
};
