import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import {
  COMPRESSION_MIN_TOKEN_LIMIT,
  MESSAGE_THRESHOLD_RATIO,
  TOOL_RESPONSE_DIRECT_RETURN_CONTEXT_RATIO,
  getCompressionTokenLimit
} from './constants';

/** 启用外置快照后单条工具输出直出比例与绝对 token 硬上限（防超大上下文窗口被单条工具撑胖）。 */
export const TOOL_RESPONSE_SPILL_DIRECT_RETURN_CONTEXT_RATIO = 0.15;
export const TOOL_RESPONSE_SPILL_HARD_CAP_TOKENS = 16000;

/** L2 滞回剪枝目标水位比例（占有效触发阈值比例，约对应总窗口 55%~60%）。 */
export const L2_HYSTERESIS_TARGET_RATIO = 0.68;

/** L3 滚动分段摘要逐字保留的近期尾部预算比例（占有效触发阈值比例，约对应总窗口 16%~20%）。 */
export const L3_RETAIN_TAIL_RATIO = 0.2;

/** L3 摘要请求自身的输入硬上限比例，防止摘要模型请求二次溢出。 */
export const L3_SUMMARY_INPUT_HARD_CAP_RATIO = 0.85;

/**
 * 多模态媒体的独立预算启发式权重。
 * 底层 `countGptMessagesTokens` 仅把图片/音视频记为 `[image]`（~3 tokens）以保持快速与计费兼容；
 * 上下文预算层单独补充媒体权重，确保 L2 卸载旧媒体后预算估算真实回落。
 */
export const MEDIA_HEURISTIC_TOKENS = {
  image_url: 1000,
  input_audio: 1500,
  video_url: 3000
} as const;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export type ContextCompressionBudget = {
  maxContext: number;
  reservedOutputTokens: number;
  headroomTokens: number;
  effectiveInputLimit: number;
  l2TriggerTokens: number;
  l2TargetTokens: number;
  l3RetainTailTokens: number;
  l3SummaryInputHardCap: number;
  toolSpillDirectReturnLimit: number;
};

/**
 * 统一计算上下文治理各层级的权威 token 预算。
 * 显式扣减模型真实输出上限（`maxTokens` / `maxResponse`）与安全余量，
 * 并对单条工具直出引入“比例 + 绝对值”双封顶。
 */
export const calculateContextBudget = ({
  maxContext,
  maxTokens,
  maxResponse
}: {
  maxContext: number;
  maxTokens?: number;
  maxResponse?: number;
}): ContextCompressionBudget => {
  const safeMaxContext = Math.max(COMPRESSION_MIN_TOKEN_LIMIT, Math.floor(maxContext));
  const rawReservedOutput = maxTokens ?? maxResponse ?? Math.floor(safeMaxContext * 0.1);
  const reservedOutputTokens = clamp(
    Math.floor(rawReservedOutput),
    Math.min(1024, Math.floor(safeMaxContext * 0.2)),
    Math.floor(safeMaxContext * 0.35)
  );
  const headroomTokens = Math.min(8192, Math.floor(safeMaxContext * 0.05));
  const ratioLimit = getCompressionTokenLimit(safeMaxContext, MESSAGE_THRESHOLD_RATIO);
  const availableAfterOutput = Math.max(
    Math.min(COMPRESSION_MIN_TOKEN_LIMIT, safeMaxContext),
    safeMaxContext - reservedOutputTokens - headroomTokens
  );
  const effectiveInputLimit = Math.min(ratioLimit, availableAfterOutput);

  const l2TriggerTokens = effectiveInputLimit;
  const l2TargetTokens = Math.max(
    Math.floor(effectiveInputLimit * 0.5),
    Math.floor(effectiveInputLimit * L2_HYSTERESIS_TARGET_RATIO)
  );
  const l3RetainTailTokens = Math.max(
    Math.min(2048, Math.floor(effectiveInputLimit * 0.25)),
    Math.floor(effectiveInputLimit * L3_RETAIN_TAIL_RATIO)
  );
  const l3SummaryInputHardCap = Math.max(
    Math.min(COMPRESSION_MIN_TOKEN_LIMIT, effectiveInputLimit),
    Math.floor(effectiveInputLimit * L3_SUMMARY_INPUT_HARD_CAP_RATIO)
  );

  const ratioToolLimit = getCompressionTokenLimit(
    safeMaxContext,
    TOOL_RESPONSE_SPILL_DIRECT_RETURN_CONTEXT_RATIO
  );
  const legacyDirectLimit = getCompressionTokenLimit(
    safeMaxContext,
    TOOL_RESPONSE_DIRECT_RETURN_CONTEXT_RATIO
  );
  const toolSpillDirectReturnLimit = Math.min(
    legacyDirectLimit,
    ratioToolLimit,
    TOOL_RESPONSE_SPILL_HARD_CAP_TOKENS
  );

  return {
    maxContext: safeMaxContext,
    reservedOutputTokens,
    headroomTokens,
    effectiveInputLimit,
    l2TriggerTokens,
    l2TargetTokens,
    l3RetainTailTokens,
    l3SummaryInputHardCap,
    toolSpillDirectReturnLimit
  };
};

/**
 * 统计消息列表中多模态媒体 part 的额外启发式 token 权重（不含文本部分）。
 */
export const estimateMediaHeuristicTokens = (messages: ChatCompletionMessageParam[]): number => {
  let total = 0;
  for (const message of messages) {
    if (!('content' in message) || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'image_url') {
        total += MEDIA_HEURISTIC_TOKENS.image_url;
      } else if (part.type === 'input_audio') {
        total += MEDIA_HEURISTIC_TOKENS.input_audio;
      } else if (part.type === 'video_url') {
        total += MEDIA_HEURISTIC_TOKENS.video_url;
      }
    }
  }
  return total;
};

/**
 * 判断消息列表中是否包含图片/音视频多模态 part。
 */
export const hasMultimodalMediaParts = (messages: ChatCompletionMessageParam[]): boolean =>
  estimateMediaHeuristicTokens(messages) > 0;

export type TokenCalibrationTracker = {
  getRatio: () => number;
  estimateEffectiveTokens: (params: {
    localTextTokens: number;
    mediaHeuristicTokens: number;
  }) => number;
  recordUpstreamUsage: (params: {
    rawPromptTokens?: number;
    localTextTokens?: number;
    hadContinuations?: boolean;
    hadMedia?: boolean;
  }) => void;
  reset: () => void;
};

/**
 * 受保护的上游 `prompt_tokens` 动态校准器：
 * 仅在纯文本、无续写累加且上游返回真实 `rawPromptTokens > 0` 时平滑更新校准系数，
 * 避免媒体轮次或回退计数污染后续纯文本估算；每次 L2/L3 改写消息后由调用方重置。
 */
export const createTokenCalibrationTracker = (): TokenCalibrationTracker => {
  let ratio = 1;

  return {
    getRatio: () => ratio,
    estimateEffectiveTokens: ({ localTextTokens, mediaHeuristicTokens }) =>
      Math.ceil(localTextTokens * ratio) + mediaHeuristicTokens,
    recordUpstreamUsage: ({ rawPromptTokens, localTextTokens, hadContinuations, hadMedia }) => {
      if (
        !rawPromptTokens ||
        rawPromptTokens <= 0 ||
        !localTextTokens ||
        localTextTokens < 256 ||
        hadContinuations ||
        hadMedia
      ) {
        return;
      }
      const observed = clamp(rawPromptTokens / localTextTokens, 0.7, 1.8);
      // 指数移动平均抑制单次抖动，同时快速收敛跨厂商分词差异。
      ratio = Number((ratio * 0.4 + observed * 0.6).toFixed(3));
    },
    reset: () => {
      ratio = 1;
    }
  };
};
