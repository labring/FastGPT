import { getTokenCount } from '@fastgpt/global/support/wallet/usage/tools';
import { resolveSTTPricing, resolveTTSPricing } from '@fastgpt/global/core/ai/model/pricing';
import type { ModelPricingType } from '@fastgpt/global/core/ai/model/schema';
import type {
  STTBillableUsageType,
  STTUpstreamUsageType,
  TTSBillableUsageType,
  TTSUpstreamUsageType
} from '@fastgpt/global/core/ai/audio/type';

/** 只接受上游返回的有效秒数，允许亚秒和显式 0。 */
export const getSTTSeconds = (seconds: unknown) =>
  typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;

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
    return { type: 'duration', seconds: getSTTSeconds(usage?.seconds) ?? 0 };
  }

  // STT 计费只接受标准分项，不使用 TTS 的兼容别名。
  const { inputTokens, outputTokens } = getAudioTokens({
    type: usage?.type,
    input_tokens: usage?.input_tokens,
    output_tokens: usage?.output_tokens
  });
  return {
    type: 'tokens',
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0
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

  const { inputTokens, outputTokens } = getAudioTokens(usage);
  return { type: 'tokens', inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 };
};

/** 统计原始返回量，避免把计费适配时为缺项补的 0 写入明细。 */
export const getAudioTokens = (usage?: STTUpstreamUsageType & TTSUpstreamUsageType) => {
  // duration 响应的 Token 字段可能是网关用秒数填充的占位值，不能用于计费或统计。
  if (usage?.type === 'duration') return {};
  const inputTokens = getTokenCount(
    usage?.input_tokens === undefined ? usage?.prompt_tokens : usage.input_tokens
  );
  const outputTokens = getTokenCount(
    usage?.output_tokens === undefined ? usage?.completion_tokens : usage.output_tokens
  );
  return { inputTokens, outputTokens, totalTokens: getTokenCount(usage?.total_tokens) };
};
