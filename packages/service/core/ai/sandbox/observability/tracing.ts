/**
 * Agent Sandbox 轻量 OTel Span 封装（`tracerName: 'fastgpt.sandbox'`）。
 *
 * - 排除预期业务 `UserError` 与非阻塞并发/锁让路异常，避免正常 409 与 Cron 让路污染 APM 错误率；
 * - 仅向 Span 写入脱敏诊断摘要与低基数属性，绝不向 `recordException` 透传含 `CommandExecutionError.command` 或 `rawBody` 的裸异常。
 */
import type { Span } from '@opentelemetry/api';
import { RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import { RedisLeaseWaitTimeoutError } from '@fastgpt/dal/redis/caches/lease';
import { isUserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import type { SandboxEventOperation } from '@fastgpt/global/core/ai/sandbox/type';
import { setSpanError, withActiveSpan } from '../../../../common/tracing/client';
import {
  SandboxLifecycleStateError,
  SandboxOperationConflictError
} from '../application/lifecycle/error';
import { extractSandboxErrorDiagnostic, type SandboxDiagnosticStage } from './diagnostic';
import { getSandboxRuntimeLabel, toUpstreamStatusBucket } from './metrics';

export const SANDBOX_TRACER_NAME = 'fastgpt.sandbox';

export type SandboxSpanOptions = {
  name: string;
  operation?: SandboxEventOperation;
  phase?: string;
  stage?: SandboxDiagnosticStage;
  attributes?: Record<string, string | number | boolean | undefined>;
};

/** 默认仅将不可恢复的系统故障标红到 Span，排除业务 `UserError` 与正常并发让路异常。 */
export const shouldRecordSandboxSpanError = (error: unknown): boolean =>
  !(error instanceof UserError) &&
  !isUserConfigError(error) &&
  !(error instanceof RedisLeaseUnavailableError) &&
  !(error instanceof RedisLeaseWaitTimeoutError) &&
  !(error instanceof SandboxOperationConflictError) &&
  !(error instanceof SandboxLifecycleStateError);

/** 在 `fastgpt.sandbox` Tracer 下执行异步操作，异常时仅记录脱敏诊断信息并原样重抛原异常。 */
export async function withSandboxSpan<T>(
  options: SandboxSpanOptions,
  fn: (span: Span) => Promise<T> | T
): Promise<T> {
  const initialAttributes: Record<string, string | number | boolean | undefined> = {
    'sandbox.runtime': getSandboxRuntimeLabel(),
    ...(options.operation ? { 'sandbox.operation': options.operation } : {}),
    ...(options.phase ? { 'sandbox.phase': options.phase } : {}),
    ...(options.stage ? { 'sandbox.stage': options.stage } : {}),
    ...options.attributes
  };

  return withActiveSpan(
    {
      name: options.name,
      tracerName: SANDBOX_TRACER_NAME,
      attributes: initialAttributes,
      // 关闭底层 withActiveSpan 的原始异常上报，改由下方统一写入脱敏诊断，杜绝 command/rawBody 泄露。
      shouldRecordError: () => false
    },
    async (span) => {
      try {
        return await fn(span);
      } catch (error) {
        if (shouldRecordSandboxSpanError(error)) {
          const diagnostic = extractSandboxErrorDiagnostic(error, { stage: options.stage });
          if (!diagnostic.shouldIgnoreEvent) {
            span.setAttribute('sandbox.error_category', diagnostic.errorCategory);
            span.setAttribute(
              'sandbox.upstream_status',
              toUpstreamStatusBucket(diagnostic.upstreamStatus)
            );
            const sanitizedError = new Error(diagnostic.message);
            sanitizedError.name = diagnostic.errorCategory;
            setSpanError({
              span,
              error: sanitizedError,
              extraStatus: { message: diagnostic.message }
            });
          }
        }
        throw error;
      }
    }
  );
}
