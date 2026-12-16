import { serviceEnv } from '../../env';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { trace, type AttributeValue, type SpanContext } from '@opentelemetry/api';
import { addSpanProcessor, type SpanProcessor } from '@fastgpt-sdk/otel/tracing';

type RuntimeConfig = { secretKey: string; publicKey: string; baseUrl?: string };
/** trace：根 workflow span，承载 trace 级属性；observation：节点 span，承载 observation 级属性。 */
type LangfuseSpanKind = 'trace' | 'observation';
type WorkflowRun = { id?: string; resume: boolean };
type SpanView = {
  originalId: string;
  attributes: Record<string, AttributeValue>;
  kind: LangfuseSpanKind;
  context: SpanContext;
  parent?: SpanContext;
  name?: string;
};
type PendingLangfuseSpan = {
  run?: WorkflowRun;
  attributes: Record<string, AttributeValue>;
  consumed: boolean;
  kind: LangfuseSpanKind;
};
type LangfuseTracingState = {
  current: SpanProcessor | null;
  hash: string;
  pending: Promise<void> | null;
  // 仅在 OTel 已启用后创建 processor，未配置完整 ENV 时不创建客户端。
  initialized: boolean;
  initialAttributesStorage: AsyncLocalStorage<PendingLangfuseSpan>;
  // 以原始 OTel ID 跟踪活动调用。未导出的中间 span 只继承最近的工作流祖先。
  spans: Map<string, SpanView>;
};

// instrumentation 与 API 路由会编出两份模块实例，模块级变量互不可见。
const langfuseTracingGlobal = globalThis as typeof globalThis & {
  langfuseTracingState?: LangfuseTracingState;
};
const langfuseTracingState: LangfuseTracingState = (langfuseTracingGlobal.langfuseTracingState ??= {
  current: null,
  hash: '',
  pending: null,
  initialized: false,
  initialAttributesStorage: new AsyncLocalStorage(),
  spans: new Map()
});

// Next 开发服务热更新时可能仍持有旧版的全局对象，旧字段不能导致工作流中断。
langfuseTracingState.spans ??= new Map();

type ProcessorSpan = Parameters<SpanProcessor['onStart']>[0];
type ProcessorReadableSpan = Parameters<SpanProcessor['onEnd']>[0];

/** 为 Langfuse processor 创建私有属性视图，不修改其他 OTEL processor 读取的原始 span。 */
const createLangfuseSpanView = <T extends ProcessorSpan | ProcessorReadableSpan>(
  span: T,
  { attributes, context, parent, name }: SpanView
): T =>
  new Proxy(span, {
    get(target, property) {
      if (property === 'spanContext') return () => context;
      if (property === 'parentSpanContext') return parent;
      if (property === 'name' && name) return name;
      if (property === 'attributes') {
        return { ...target.attributes, ...attributes };
      }
      if (property === 'setAttribute') {
        return (key: string, value: AttributeValue) => {
          attributes[key] = value;
          return span;
        };
      }
      if (property === 'setAttributes') {
        return (values: Record<string, AttributeValue | undefined>) => {
          Object.entries(values).forEach(([key, value]) => {
            if (value !== undefined) attributes[key] = value;
          });
          return span;
        };
      }

      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });

const facade: SpanProcessor = {
  onStart(span, parentContext) {
    const { current, spans, initialAttributesStorage } = langfuseTracingState;
    if (!current) return;
    const pending = initialAttributesStorage.getStore();
    const original = span.spanContext();
    const ancestor = span.parentSpanContext && spans.get(span.parentSpanContext.spanId);
    if (!pending || pending.consumed) {
      // 例如工具调用中的通用 OTEL span，不能让它成为 Langfuse 中不存在的父节点。
      if (ancestor) spans.set(original.spanId, ancestor);
      return;
    }
    pending.consumed = true;
    const { kind, run } = pending;
    const attributes = { ...pending.attributes };
    const context = { ...original };
    let parent: SpanContext | undefined;
    let name: string | undefined;
    if (kind === 'trace') {
      // 交互断点可能在另一请求、另一实例上恢复。首次调用是唯一的根，续跑只追加子 span。
      if (run?.id) {
        const key = [
          attributes['langfuse.trace.metadata.app_id'],
          attributes['langfuse.session.id'],
          run.id
        ];
        const hash = createHash('sha256').update(JSON.stringify(key)).digest('hex');
        context.traceId = hash.slice(0, 32);
        const rootId = hash.slice(32, 48);
        if (run.resume) {
          parent = { ...context, spanId: rootId };
          name = '继续执行';
        } else {
          context.spanId = rootId;
        }
      }
    } else {
      if (!ancestor) return;
      parent = ancestor.context;
      context.traceId = parent.traceId;
      for (const key of ['langfuse.trace.name', 'langfuse.session.id', 'langfuse.user.id']) {
        const value = ancestor.attributes[key];
        if (value !== undefined) attributes[key] = value;
      }
      const label =
        attributes['langfuse.observation.metadata.nodeName'] ??
        attributes['langfuse.observation.metadata.appName'];
      if (typeof label === 'string') name = label;
    }
    const view = { originalId: original.spanId, attributes, kind, context, parent, name };
    spans.set(original.spanId, view);
    current.onStart(createLangfuseSpanView(span, view), parentContext);
    // 续跑时父请求已经结束，SDK 仅凭活动 span 会把它再次标为应用根。
    if (parent) delete attributes['langfuse.internal.is_app_root'];
  },
  onEnd(span) {
    const { spans, current } = langfuseTracingState;
    const spanId = span.spanContext().spanId;
    const view = spans.get(spanId);
    if (!view) return;
    spans.delete(spanId);
    if (!current || view.originalId !== spanId) return;
    current.onEnd(createLangfuseSpanView(span, view));
  },
  forceFlush() {
    return langfuseTracingState.current?.forceFlush() ?? Promise.resolve();
  },
  async shutdown() {
    const processor = langfuseTracingState.current;
    langfuseTracingState.current = null;
    langfuseTracingState.hash = '';
    langfuseTracingState.initialized = false;
    langfuseTracingState.spans.clear();
    await processor?.shutdown();
  }
};

/**
 * 标记当前同步调用链中紧接着创建的 span，仅向 Langfuse processor 暴露这些属性。
 * kind 决定该 span 接受 trace 级还是 observation 级属性：未建 span 的节点不应把
 * observation 属性写到当前 active 的父 span 上。
 */
export const prepareLangfuseSpan = (
  attributes?: Record<string, AttributeValue>,
  { kind, run }: { kind: LangfuseSpanKind; run?: WorkflowRun } = { kind: 'observation' }
) => {
  langfuseTracingState.initialAttributesStorage.enterWith({
    attributes: attributes ?? {},
    consumed: !attributes,
    run,
    kind
  });
};

/** 只允许更新当前工作流自行创建的 span，通用 OTEL span 不接收业务数据。 */
const updateActive = (kind: LangfuseSpanKind, attributes: Record<string, AttributeValue>) => {
  const id = trace.getActiveSpan()?.spanContext().spanId;
  if (!id) return;
  const view = langfuseTracingState.spans.get(id);
  if (view?.kind === kind && view.originalId === id) Object.assign(view.attributes, attributes);
};

export const setActiveLangfuseAttributes = (attributes: Record<string, AttributeValue>) =>
  updateActive('observation', attributes);

export const setActiveLangfuseTraceAttributes = (attributes: Record<string, AttributeValue>) =>
  updateActive('trace', attributes);

const value = (v?: string) => v?.trim() || undefined;

function resolve(): RuntimeConfig | undefined {
  const secretKey = value(serviceEnv.LANGFUSE_SECRET_KEY);
  const publicKey = value(serviceEnv.LANGFUSE_PUBLIC_KEY);
  const baseUrl = value(serviceEnv.LANGFUSE_BASE_URL);
  if (!secretKey || !publicKey) return;
  return { secretKey, publicKey, ...(baseUrl ? { baseUrl } : {}) };
}

/** 判断当前运行时是否存在完整的 Langfuse 凭据。 */
export function isLangfuseEnabled() {
  return !!resolve();
}

/** 在 OTel provider 创建前注册可热替换的 Langfuse processor。 */
export async function initLangfuseTracing() {
  addSpanProcessor(facade);
  langfuseTracingState.initialized = true;
  await refreshLangfuseTracing();
}

/** 根据当前进程 ENV 创建 Langfuse processor，并在重新初始化时释放旧实例。 */
export async function refreshLangfuseTracing() {
  if (!langfuseTracingState.initialized) return;
  if (langfuseTracingState.pending) return langfuseTracingState.pending;
  langfuseTracingState.pending = (async () => {
    const config = resolve();
    const nextHash = JSON.stringify(config || null);
    if (nextHash === langfuseTracingState.hash) return;
    const old = langfuseTracingState.current;
    langfuseTracingState.current = null;
    if (old) await old.shutdown().catch(() => undefined);
    if (config) {
      const { LangfuseSpanProcessor } = await import('@langfuse/otel');
      langfuseTracingState.current = new LangfuseSpanProcessor({
        ...config,
        shouldExportSpan: ({ otelSpan }) =>
          Object.keys(otelSpan.attributes).some((k) => k.startsWith('langfuse.'))
      });
    }
    langfuseTracingState.hash = nextHash;
  })();
  try {
    await langfuseTracingState.pending;
  } finally {
    langfuseTracingState.pending = null;
  }
}
