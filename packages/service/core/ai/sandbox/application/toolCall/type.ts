/**
 * 沙盒业务层：定义 sandbox tool 的内部注册结构。
 *
 * 只描述工具 schema 与执行函数类型，不负责运行态准备或对外接口导出。
 */
import type { z } from 'zod';
import type { SandboxClient } from '../runtime/client';
import type { ChatCompletionToolMessageContentPart } from '@fastgpt/global/core/ai/llm/type';
import {
  checkDockerSandboxDiskQuota,
  formatAgentDiskExpandedNotice,
  formatAgentDiskQuotaNotice
} from '../quota';
import { enqueueSandboxDiskCheck } from '../diskCheck';
import { expandSandboxPvcOnDiskFull } from '../pvcResize/service';
import {
  isSandboxDiskFullError,
  SandboxOutcomeUnknownError
} from '../../infrastructure/opensandbox/errors';
import { recordSandboxDiskQuotaEvent } from '../../observability/events';

/** 工具执行前的业务校验；返回拒绝原因时不访问沙箱。 */
export type SandboxToolCallValidator = (params: {
  toolName: string;
  args: string;
}) => string | undefined;

type ToolExecuteContext<P> = {
  sandboxInstance: SandboxClient;
  params: P;
  signal?: AbortSignal;
};

/**
 * sandbox 工具的声明式定义。
 *
 * zodSchema 负责约束 LLM 工具参数，execute 只接收已校验的 params 和运行态 SandboxClient。
 * 工具可返回结构化 content（text / image_url parts）作为下一轮模型的视觉输入。
 */
export type ToolDefinition<
  S extends z.ZodType<Record<string, unknown>> = z.ZodType<Record<string, unknown>>
> = {
  zodSchema: S;
  /** 如 `exec()` 已内建 ensureAvailable + 降级契约的工具可跳过外层前置激活。 */
  skipEnsureAvailable?: boolean;
  /** 写/改工具启用：Docker 写前软限检查与 K8s `ENOSPC` 自动扩容兜底（AI 工具绝不自动重放，交由模型决定是否重试）。 */
  requiresWritableDisk?: boolean;
  /** 非幂等工具遭遇 `SandboxOutcomeUnknownError` 时构造面向 Agent 的状态核验响应。 */
  onOutcomeUnknown?: (ctx: { params: z.infer<S>; error: SandboxOutcomeUnknownError }) => {
    response: string;
    content?: ChatCompletionToolMessageContentPart[];
  };
  execute: (
    ctx: ToolExecuteContext<z.infer<S>>
  ) => Promise<{ response: string; content?: ChatCompletionToolMessageContentPart[] }>;
};

export type ToolRunResult =
  | { success: false; error: string }
  | {
      success: true;
      input: Record<string, unknown>;
      response: string;
      content?: ChatCompletionToolMessageContentPart[];
    };

/**
 * 保留工具定义的泛型推导。
 */
export const defineTool = <S extends z.ZodType<Record<string, unknown>>>(
  def: ToolDefinition<S>
): ToolDefinition<S> => def;

/** 把带具体参数类型的工具擦除为统一 runner，统一负责参数解析、容器就绪恢复与磁盘容量治理。 */
export const createToolRunner =
  <S extends z.ZodType<Record<string, unknown>>>(definition: ToolDefinition<S>) =>
  async (params: {
    sandboxInstance: SandboxClient;
    input: Record<string, unknown> | undefined;
    signal?: AbortSignal;
  }): Promise<ToolRunResult> => {
    if (params.signal?.aborted) {
      return { success: false, error: 'Command execution aborted' };
    }
    const parsed = definition.zodSchema.safeParse(params.input);
    if (!parsed.success) return { success: false, error: parsed.error.message };

    const recoveryOptions =
      definition.skipEnsureAvailable || params.signal
        ? {
            ...(definition.skipEnsureAvailable ? { skipEnsureAvailable: true } : {}),
            ...(params.signal ? { signal: params.signal } : {})
          }
        : undefined;

    const outcomePromise = params.sandboxInstance.runWithRecovery(async () => {
      const quota = definition.requiresWritableDisk
        ? await checkDockerSandboxDiskQuota(params.sandboxInstance.opensandbox)
        : undefined;
      if (quota?.exceeded) {
        recordSandboxDiskQuotaEvent({
          ...params.sandboxInstance.getEventContext(),
          usedBytes: quota.usedBytes,
          limitBytes: quota.limitBytes
        });
        return { quotaExceededNotice: formatAgentDiskQuotaNotice(quota, 'write') };
      }

      try {
        const toolResult = await definition.execute({
          sandboxInstance: params.sandboxInstance,
          params: parsed.data,
          signal: params.signal
        });
        return { toolResult };
      } catch (error) {
        if (definition.requiresWritableDisk && isSandboxDiskFullError(error)) {
          // 所有 AI 写工具撞 ENOSPC 均不自动重放：K8s 在线扩容后交回模型自行决定是否重试。
          if (
            !quota?.enabled &&
            (await expandSandboxPvcOnDiskFull({
              sandbox: params.sandboxInstance.opensandbox,
              signal: params.signal
            }))
          ) {
            return { quotaExceededNotice: formatAgentDiskExpandedNotice() };
          }
          recordSandboxDiskQuotaEvent({
            error,
            ...params.sandboxInstance.getEventContext()
          });
          return { quotaExceededNotice: formatAgentDiskQuotaNotice(undefined, 'write') };
        }
        throw error;
      } finally {
        if (definition.requiresWritableDisk) {
          enqueueSandboxDiskCheck(params.sandboxInstance.opensandbox);
        }
      }
    }, recoveryOptions);
    const outcome = await outcomePromise.catch((error) => {
      if (error instanceof SandboxOutcomeUnknownError && definition.onOutcomeUnknown) {
        return { toolResult: definition.onOutcomeUnknown({ params: parsed.data, error }) };
      }
      throw error;
    });

    if ('quotaExceededNotice' in outcome && outcome.quotaExceededNotice !== undefined) {
      return {
        success: false,
        error: outcome.quotaExceededNotice
      };
    }

    return {
      success: true,
      input: parsed.data,
      response: outcome.toolResult.response,
      ...(outcome.toolResult.content?.length ? { content: outcome.toolResult.content } : {})
    };
  };
