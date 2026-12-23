import { resolveSTTPricing, resolveTTSPricing } from '@fastgpt/global/core/ai/model/pricing';
import type { ModelPricingType } from '@fastgpt/global/core/ai/model/schema';
import type {
  STTBillableUsageType,
  STTUpstreamUsageType,
  TTSBillableUsageType,
  TTSUpstreamUsageType
} from '@fastgpt/global/core/ai/audio/type';

/**
 * 仅按模型价格口径提取上游用量。缺失、负数和非有限值记 0；
 * 不使用客户端时长，不跨字段兜底，不强制最少一秒，也不从识别文字估算 Tokens。
 */
export const getSTTBillableUsage = ({
  pricing,
  usage
}: {
  pricing?: ModelPricingType;
  usage?: STTUpstreamUsageType;
}): STTBillableUsageType => {
  const resolved = resolveSTTPricing(pricing);
  if (resolved.type === 'duration') {
    const seconds = usage?.seconds;
    return {
      type: 'duration',
      seconds: typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? seconds : 0
    };
  }

  // 部分网关在 duration 响应中兼容填充 total_tokens=seconds，这不是真实 Tokens。
  /** 仅接受上游分别报告的安全整数；兼容时长响应不包含可计费 Tokens。 */
  const getTokens = (value: unknown) =>
    usage?.type !== 'duration' &&
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0
      ? value
      : 0;
  return {
    type: 'tokens',
    inputTokens: getTokens(usage?.input_tokens),
    outputTokens: getTokens(usage?.output_tokens)
  };
};

/**
 * 仅按模型价格口径提取 TTS 计费用量。
 * - characters：按输入字符数计费（安全非负整数）。
 * - tokens：逐项优先采用上游标准字段（input_tokens / output_tokens，保留显式 0），
 *   仅在标准字段缺省（undefined）时兼容回退 prompt_tokens / completion_tokens；
 *   缺失或非法记 0，不从输入字符数或 total_tokens 估算。
 */
export const getTTSBillableUsage = ({
  pricing,
  charsLength,
  usage
}: {
  pricing?: ModelPricingType;
  charsLength?: number;
  usage?: TTSUpstreamUsageType;
}): TTSBillableUsageType => {
  const resolved = resolveTTSPricing(pricing);
  if (resolved.type === 'characters') {
    return {
      type: 'characters',
      charsLength:
        typeof charsLength === 'number' && Number.isSafeInteger(charsLength) && charsLength >= 0
          ? charsLength
          : 0
    };
  }

  const getTokenCount = (primary: unknown, fallback: unknown) => {
    const value = primary !== undefined ? primary : fallback;
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  };

  return {
    type: 'tokens',
    inputTokens: getTokenCount(usage?.input_tokens, usage?.prompt_tokens),
    outputTokens: getTokenCount(usage?.output_tokens, usage?.completion_tokens)
  };
};

/** 统计原始返回量，避免把计费适配时为缺项补的 0 写入明细。 */
export const getAudioTokens = (usage?: STTUpstreamUsageType & TTSUpstreamUsageType) => {
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const inputTokens = count(
    usage?.input_tokens === undefined ? usage?.prompt_tokens : usage.input_tokens
  );
  const outputTokens = count(
    usage?.output_tokens === undefined ? usage?.completion_tokens : usage.output_tokens
  );
  if (inputTokens !== undefined || outputTokens !== undefined) return { inputTokens, outputTokens };
  return { totalTokens: count(usage?.total_tokens) };
};
