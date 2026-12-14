import z from 'zod';
import { nonNegativeInteger, positiveInteger } from './primitives';

const WorkflowPerformanceConfigSchema = z.strictObject({
  // 旧 env IntSchema 允许 0 且 0 直达消费点：maxRunTimes<=0 立即停止工作流、
  // maxLoopTimes=0 拒绝任何循环输入，属"禁用"语义；放宽以保持迁移前后行为一致
  maxRunTimes: nonNegativeInteger(500),
  maxLoopTimes: nonNegativeInteger(100),
  parallelMaxConcurrency: positiveInteger(10)
});

const ParsePerformanceConfigSchema = z.strictObject({
  fileTimeoutSeconds: z.number().int().min(60).max(6000).default(600),
  xlsxMaxRows: z.number().int().min(1).max(1_048_576).default(100_000),
  xlsxMaxColumns: z.number().int().min(1).max(16_384).default(1000),
  xlsxMaxCells: positiveInteger(1_000_000),
  xlsxMaxMergedCells: positiveInteger(1_000_000),
  // 0 在旧 env 已合法传入 parse worker（表示不做 HTML 截断变换），保持兼容
  maxHtmlTransformChars: nonNegativeInteger(1_000_000)
});

export const DATASET_TRAINING_CONCURRENCY_MAX = 100;

const DatasetTrainingConcurrencySchema = z
  .number()
  .int()
  .min(1)
  .max(DATASET_TRAINING_CONCURRENCY_MAX);

const DatasetPerformanceConfigSchema = z.object({
  documentMaxProcess: DatasetTrainingConcurrencySchema.default(10),
  documentChunkMaxProcess: DatasetTrainingConcurrencySchema.default(2),
  // 保留已弃用字段标记，供历史配置读取与管理 DTO 映射。
  parseMaxProcess: positiveInteger(10).meta({
    deprecated: true,
    description: '旧训练队列并发，文档队列使用 documentMaxProcess'
  }),
  vectorMaxProcess: positiveInteger(10).meta({
    deprecated: true,
    description: '旧训练队列并发，文档队列使用 documentMaxProcess'
  }),
  qaMaxProcess: positiveInteger(10).meta({
    deprecated: true,
    description: '旧训练队列并发，文档队列使用 documentMaxProcess'
  }),
  vlmMaxProcess: positiveInteger(10).meta({
    deprecated: true,
    description: '旧训练队列并发，文档队列使用 documentMaxProcess'
  })
});

const ChatPerformanceConfigSchema = z.strictObject({
  // 消费点 getLimitData 对 falsy qpm 直接放行（if (!qpm) return），0 = 不限流
  maxQpm: nonNegativeInteger(5000)
});

export const LLM_TRACE_RETENTION_MIN_HOURS = 1;
export const LLM_TRACE_RETENTION_MAX_HOURS = 1000;
export const LLM_TRACE_RETENTION_DEFAULT_HOURS = 6;

/** 将历史越界保留时长（如旧版 0 或 >1000）就近收口到合法区间 [1, 1000]。 */
export const clampLlmTraceRetentionHours = (hours: number): number =>
  Math.min(
    LLM_TRACE_RETENTION_MAX_HOURS,
    Math.max(LLM_TRACE_RETENTION_MIN_HOURS, Math.trunc(hours))
  );

const TrackingPerformanceConfigSchema = z.object({
  retentionHours: z
    .number()
    .int()
    .min(LLM_TRACE_RETENTION_MIN_HOURS)
    .max(LLM_TRACE_RETENTION_MAX_HOURS)
    .default(LLM_TRACE_RETENTION_DEFAULT_HOURS)
});

export const PerformanceConfigBaseSchema = z.strictObject({
  workflow: WorkflowPerformanceConfigSchema.prefault({}),
  parse: ParsePerformanceConfigSchema.prefault({}),
  dataset: DatasetPerformanceConfigSchema.prefault({}),
  chat: ChatPerformanceConfigSchema.prefault({}),
  tracking: TrackingPerformanceConfigSchema.prefault({}),
  // BullMQ Worker 要求并发为正整数；0 不表示暂停，避免保存后更新或重建 Worker 失败。
  task: z.strictObject({ evalConcurrency: positiveInteger(3) }).prefault({})
});

export const PerformanceConfigSchema = PerformanceConfigBaseSchema.superRefine(
  (performance, ctx) => {
    // maxLoopTimes=0 表示禁用循环节点，此时并行约束无意义；
    // 不跳过会让"0=禁用"在并行默认值 10 存在时把整个 performance 域判为非法
    if (
      performance.workflow.maxLoopTimes > 0 &&
      performance.workflow.parallelMaxConcurrency > performance.workflow.maxLoopTimes
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['workflow', 'parallelMaxConcurrency'],
        message: 'parallelMaxConcurrency cannot exceed maxLoopTimes'
      });
    }
  }
);
