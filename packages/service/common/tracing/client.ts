import { getErrText, isUserConfigError } from '@fastgpt/global/common/error/utils';
import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  configureTracing as configureOtelTracing,
  createTracingOptionsFromEnv,
  disposeTracing,
  getCurrentSpanContext,
  getTracer
} from '@fastgpt-sdk/otel/tracing';
import { serviceEnv } from '../../env';

type SpanAttributeValue = string | number | boolean;
type SpanStatusLike = {
  code?: number;
  message?: string;
};
type TracerLike = ReturnType<typeof getTracer>;
type SpanLike = ReturnType<TracerLike['startSpan']>;

export type TraceLogContext = {
  traceId: string;
  spanId: string;
};

export type TraceContextCarrier = {
  traceparent?: string;
  tracestate?: string;
};

const W3C_TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

export type ActiveSpanOptions = {
  name: string;
  tracer?: TracerLike;
  tracerName?: string;
  attributes?: Record<string, unknown>;
  shouldRecordError?: (error: unknown) => boolean;
};

const DEFAULT_PRODUCTION_TRACING_SAMPLE_RATIO = 0.01;
const DEFAULT_NON_PRODUCTION_TRACING_SAMPLE_RATIO = 1;

function getDefaultTracingSampleRatio() {
  if (typeof serviceEnv.TRACING_OTEL_SAMPLE_RATIO === 'number') {
    return serviceEnv.TRACING_OTEL_SAMPLE_RATIO;
  }

  return process.env.NODE_ENV === 'production'
    ? DEFAULT_PRODUCTION_TRACING_SAMPLE_RATIO
    : DEFAULT_NON_PRODUCTION_TRACING_SAMPLE_RATIO;
}

function normalizeAttributes(attributes?: Record<string, unknown>) {
  if (!attributes) return;

  const normalized: Record<string, SpanAttributeValue> = {};

  Object.entries(attributes).forEach(([key, value]) => {
    if (value === undefined || value === null) return;

    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      normalized[key] = value satisfies SpanAttributeValue;
      return;
    }
  });

  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** 根据 service 环境配置 OTel tracing，仅在 tracing 启用时注册 Langfuse processor。 */
export async function configureTracing() {
  const tracingOptions = createTracingOptionsFromEnv({
    env: serviceEnv,
    defaultServiceName: 'fastgpt-client',
    defaultTracerName: 'fastgpt-client',
    defaultSampleRatio: getDefaultTracingSampleRatio()
  });

  if (tracingOptions.tracing !== false) {
    const { initLangfuseTracing } = await import('../langfuse');
    await initLangfuseTracing();
  }

  await configureOtelTracing(tracingOptions);
}

export function getTraceLogContext(): TraceLogContext | undefined {
  const spanContext = getCurrentSpanContext();
  if (!spanContext) return;

  return {
    traceId: spanContext.traceId,
    spanId: spanContext.spanId
  };
}

/**
 * 提取当前活跃 OTel 上下文的 W3C `traceparent`/`tracestate` 透传头，供跨进程 BullMQ 作业继承父 Span。
 */
export function extractCurrentTraceCarrier(): TraceContextCarrier {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);

  let traceparent =
    typeof carrier.traceparent === 'string' && carrier.traceparent
      ? carrier.traceparent
      : undefined;
  const tracestate =
    typeof carrier.tracestate === 'string' && carrier.tracestate ? carrier.tracestate : undefined;

  if (!traceparent) {
    const spanContext = getCurrentSpanContext();
    if (spanContext?.traceId && spanContext?.spanId) {
      const flagsHex = (spanContext.traceFlags ?? 1).toString(16).padStart(2, '0');
      traceparent = `00-${spanContext.traceId}-${spanContext.spanId}-${flagsHex}`;
    }
  }

  return {
    ...(traceparent ? { traceparent } : {}),
    ...(tracestate ? { tracestate } : {})
  };
}

/**
 * 在 Worker 进程中基于跨进程透传的 W3C `traceparent`/`tracestate` 恢复上游父上下文执行回调。
 */
export function runWithTraceCarrier<T>(carrier: TraceContextCarrier | undefined, fn: () => T): T {
  if (!carrier?.traceparent) {
    return fn();
  }

  let parentContext = propagation.extract(context.active(), carrier);
  if (!trace.getSpanContext(parentContext)) {
    const matched = W3C_TRACEPARENT_PATTERN.exec(carrier.traceparent.trim().toLowerCase());
    if (matched) {
      const [, traceId, spanId, flagsHex] = matched;
      const traceFlags = Number.parseInt(flagsHex, 16);
      if (traceId !== '0'.repeat(32) && spanId !== '0'.repeat(16)) {
        parentContext = trace.setSpanContext(parentContext, {
          traceId,
          spanId,
          traceFlags: Number.isFinite(traceFlags) ? traceFlags : 1,
          isRemote: true
        });
      }
    }
  }

  return context.with(parentContext, fn);
}

export function setSpanError({
  span,
  error,
  extraStatus
}: {
  span: SpanLike;
  error: unknown;
  extraStatus?: Partial<SpanStatusLike>;
}) {
  span.recordException(error instanceof Error ? error : new Error(getErrText(error)));
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: extraStatus?.message ?? getErrText(error)
  });
}

export async function withActiveSpan<T>(
  options: ActiveSpanOptions,
  callback: (span: SpanLike) => Promise<T> | T
): Promise<T> {
  const tracer = options.tracer ?? getTracer(options.tracerName);

  return tracer.startActiveSpan(
    options.name,
    {
      attributes: normalizeAttributes(options.attributes)
    },
    async (span: SpanLike) => {
      try {
        return await callback(span);
      } catch (error) {
        // 用户配置错误不写入 OTel 异常事件与 ERROR 状态，保留原异常向外传播。
        if (options.shouldRecordError?.(error) ?? !isUserConfigError(error)) {
          setSpanError({ span, error });
        }
        throw error;
      } finally {
        span.end();
      }
    }
  );
}

export { disposeTracing, getCurrentSpanContext, getTracer };
