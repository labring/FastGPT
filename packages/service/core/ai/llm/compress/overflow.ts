import type { AgentPlanType } from '@fastgpt/global/core/ai/agent/type';
import { classifyModelUpstreamError } from '../../error';
import {
  ACTIVE_PLAN_END_TAG,
  ACTIVE_PLAN_START_TAG,
  ACTIVE_TOOL_OUTPUT_REFS_END_TAG,
  ACTIVE_TOOL_OUTPUT_REFS_START_TAG,
  CONTEXT_CHECKPOINT_END_TAG,
  CONTEXT_CHECKPOINT_START_TAG
} from './constants';
import type { AgentToolOutputSpillMetadata } from '../agentLoop/domain/systemTool/toolOutput/store';

/**
 * 判定异常是否属于上游真实上下文窗口溢出（供 L4 静默自愈使用）。
 *
 * 复用统一上游错误分类器 `classifyModelUpstreamError`：
 * - 显式排除 HTTP 429 / TPM / RPM 速率限制、鉴权与输出参数错误；
 * - 命中 OpenAI / Anthropic（含 `prompt is too long`）/ Gemini / DeepSeek / 通义 / vLLM 等超长信号时返回 true。
 */
export const isContextOverflowError = (error: unknown): boolean => {
  if (!error) return false;

  const classification = classifyModelUpstreamError(error);
  if (classification.category !== 'inputTooLong') {
    return false;
  }

  // 防御性排除 429 限流与显式 max_tokens 参数配置越界，避免将输出参数非法误判为输入过长。
  if (classification.upstreamStatus === 429) {
    return false;
  }

  const rawText =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : typeof error === 'object' && error !== null && 'message' in error
          ? String((error as { message?: unknown }).message ?? '')
          : '';
  if (
    /\bmax_tokens\b.*\b(exceed|greater|invalid|must be|at most)\b/i.test(rawText) ||
    /\b(tokens?\s+per\s+min|tpm|rate[_\s-]?limit)\b/i.test(rawText)
  ) {
    return false;
  }

  return true;
};

/**
 * 格式化活跃工具输出快照引用块，供确定性注入 checkpoint 前部。
 */
export const formatActiveToolOutputRefsBlock = (
  activeSpillRefs?: readonly AgentToolOutputSpillMetadata[]
): string => {
  if (!activeSpillRefs?.length) return '';

  const payload = activeSpillRefs.map((ref) => ({
    spillId: ref.spillId,
    toolName: ref.toolName,
    format: ref.format,
    bytes: ref.byteLength
  }));
  const serialized = JSON.stringify(payload).replaceAll(
    ACTIVE_TOOL_OUTPUT_REFS_END_TAG,
    '<\\/active_tool_output_refs>'
  );

  return [ACTIVE_TOOL_OUTPUT_REFS_START_TAG, serialized, ACTIVE_TOOL_OUTPUT_REFS_END_TAG].join(
    '\n'
  );
};

/**
 * L4 极端溢出时的确定性紧急兜底 checkpoint。
 * 当摘要模型调用自身也发生超长或异常时，用零 LLM 成本构造最小可续跑上下文，确保 L4 必定收敛。
 */
export const buildEmergencyFallbackCheckpoint = ({
  activePlan,
  activeSpillRefs,
  existingCheckpoint,
  checkpointContext,
  latestUserText
}: {
  activePlan?: AgentPlanType;
  activeSpillRefs?: readonly AgentToolOutputSpillMetadata[];
  existingCheckpoint?: string;
  checkpointContext?: string;
  latestUserText?: string;
}): string => {
  const parts: string[] = [];

  if (activePlan) {
    const serializedPlan = JSON.stringify(activePlan, null, 2).replaceAll(
      ACTIVE_PLAN_END_TAG,
      '<\\/active_plan>'
    );
    parts.push([ACTIVE_PLAN_START_TAG, serializedPlan, ACTIVE_PLAN_END_TAG].join('\n'));
  }

  const spillRefsBlock = formatActiveToolOutputRefsBlock(activeSpillRefs);
  if (spillRefsBlock) {
    parts.push(spillRefsBlock);
  }

  const checkpointBodyLines = [
    '# Context Checkpoint (Emergency Context Recovery)',
    'Earlier conversation history was truncated deterministically to recover from a context window overflow.'
  ];
  if (existingCheckpoint) {
    const trimmedPrior = existingCheckpoint
      .replace(CONTEXT_CHECKPOINT_START_TAG, '')
      .replace(CONTEXT_CHECKPOINT_END_TAG, '')
      .trim()
      .slice(0, 4000);
    if (trimmedPrior) {
      checkpointBodyLines.push('', '## Previous Checkpoint Summary', trimmedPrior);
    }
  }
  if (latestUserText?.trim()) {
    checkpointBodyLines.push('', '## Latest User Request', latestUserText.trim().slice(0, 2000));
  }
  if (activeSpillRefs?.length) {
    checkpointBodyLines.push(
      '',
      '## Available Tool Output Snapshots',
      'Use read_tool_output with any spillId listed in <active_tool_output_refs> if exact details are needed.'
    );
  }

  parts.push(
    [CONTEXT_CHECKPOINT_START_TAG, checkpointBodyLines.join('\n'), CONTEXT_CHECKPOINT_END_TAG].join(
      '\n'
    )
  );

  if (checkpointContext?.trim()) {
    parts.push(checkpointContext.trim());
  }

  return parts.join('\n\n');
};
