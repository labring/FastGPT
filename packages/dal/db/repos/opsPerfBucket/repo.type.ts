import z from 'zod';
import {
  DatasetIndexScaleValues,
  DatasetSearchModeFilterValues,
  isSafeOpsPerfPathKey,
  OpsPerfDomainValues,
  OpsPerfGranularityValues,
  SearchEngineMetricValues,
  type DatasetIndexScale,
  type DatasetSearchModeMetricValue,
  type OpsPerfDomain,
  type OpsPerfGranularity
} from '@fastgpt/global/common/opsPerf/constants';
import { OpsPerfHistogramSchema } from '@fastgpt/global/common/opsPerf/type';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

const nullishEmptyObject = <TSchema extends z.ZodObject<z.ZodRawShape>>(schema: TSchema) =>
  schema.nullish().transform((value): z.output<TSchema> => value ?? schema.parse({}));

const SafePathKeySchema = z.string().refine(isSafeOpsPerfPathKey, {
  message: 'Ops perf path key must match /^[a-zA-Z0-9_]+$/ and exclude prototype keys'
});

/**
 * Zod v4 的 `z.record` 会静默丢弃 JSON 解析产生的自有 `__proto__` 属性而非拒绝；
 * 这里先校验普通对象自身键集合，阻断 `__proto__` 与点路径/原型污染注入。
 */
const hasSafeOwnKeys = (val: unknown): boolean => {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.getOwnPropertyNames(val).every(isSafeOpsPerfPathKey);
};

const createSafePathRecordSchema = <TOut, TIn = TOut>(
  valueSchema: z.ZodType<TOut, TIn>
): z.ZodType<Record<string, TOut>, Record<string, TIn>> => {
  const recordSchema = z.record(SafePathKeySchema, valueSchema);
  return z
    .custom<Record<string, TIn>>(hasSafeOwnKeys, {
      message: 'Ops perf path key must match /^[a-zA-Z0-9_]+$/ and exclude prototype keys'
    })
    .transform((val, ctx): Record<string, TOut> => {
      const parsed = recordSchema.safeParse(val);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({
            code: 'custom',
            path: issue.path,
            message: issue.message
          });
        }
        return z.NEVER;
      }
      return parsed.data;
    });
};

const OpsPerfStageBucketStatsReadSchema = z.object({
  count: nullishToDefault(z.number().nonnegative(), 0),
  errorCount: nullishToDefault(z.number().nonnegative(), 0),
  sumMs: nullishToDefault(z.number().nonnegative(), 0),
  maxMs: nullishToDefault(z.number().nonnegative(), 0),
  hist: optionalNullToUndefined(OpsPerfHistogramSchema)
});

const OpsPerfTotalStatsReadSchema = z
  .object({
    count: nullishToDefault(z.number().nonnegative(), 0),
    errorCount: nullishToDefault(z.number().nonnegative(), 0),
    sumMs: nullishToDefault(z.number().nonnegative(), 0),
    maxMs: nullishToDefault(z.number().nonnegative(), 0),
    hist: nullishToDefault(OpsPerfHistogramSchema, () => ({}))
  })
  .nullish()
  .transform(
    (value) =>
      value ?? {
        count: 0,
        errorCount: 0,
        sumMs: 0,
        maxMs: 0,
        hist: {}
      }
  );

const DatasetSearchDimsReadSchema = z.object({
  searchMode: z.enum(DatasetSearchModeFilterValues).catch('unknown'),
  indexScale: z.enum(DatasetIndexScaleValues).catch('unknown'),
  usingReRank: nullishToDefault(z.boolean(), false),
  usingExtension: nullishToDefault(z.boolean(), false),
  searchEngine: z.enum(SearchEngineMetricValues).catch('unknown')
});

const DatasetSearchBucketStagesReadSchema = z.object({
  queryExtension: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  imageCaption: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  filter: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  embeddingApi: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  vectorRoute: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  vectorLeaseWait: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  vectorRecall: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  vectorHydrate: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  fullTextRecall: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  fullTextHydrate: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  rerank: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  postProcess: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  vectorPipeline: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  fullTextPipeline: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema),
  dbPipeline: optionalNullToUndefined(OpsPerfStageBucketStatsReadSchema)
});

const DatasetSearchMetricsReadSchema = z.object({
  rerankFallbackCount: optionalNullToUndefined(z.number().nonnegative()),
  pgHnswCount: optionalNullToUndefined(z.number().nonnegative()),
  pgExactCount: optionalNullToUndefined(z.number().nonnegative()),
  totalDatasetCount: optionalNullToUndefined(z.number().nonnegative()),
  totalResultCount: optionalNullToUndefined(z.number().nonnegative()),
  totalEmbeddingTokens: optionalNullToUndefined(z.number().nonnegative()),
  totalRerankTokens: optionalNullToUndefined(z.number().nonnegative()),
  droppedEventCount: optionalNullToUndefined(z.number().nonnegative())
});

const DatasetEmbeddingDimsReadSchema = z.object({
  model: nullishToDefault(z.string(), 'unknown')
});

const DatasetEmbeddingMetricsReadSchema = z.object({
  totalInputs: optionalNullToUndefined(z.number().nonnegative()),
  totalTokens: optionalNullToUndefined(z.number().nonnegative())
});

const DatasetRerankDimsReadSchema = z.object({
  model: nullishToDefault(z.string(), 'unknown'),
  hasSynonym: nullishToDefault(z.boolean(), false)
});

const DatasetRerankMetricsReadSchema = z.object({
  fallbackCount: optionalNullToUndefined(z.number().nonnegative()),
  totalCandidates: optionalNullToUndefined(z.number().nonnegative()),
  totalInputTokens: optionalNullToUndefined(z.number().nonnegative())
});

const DatasetQueryExtensionDimsReadSchema = z.object({
  model: nullishToDefault(z.string(), 'unknown')
});

const DatasetQueryExtensionMetricsReadSchema = z.object({
  invalidJsonCount: optionalNullToUndefined(z.number().nonnegative()),
  totalInputTokens: optionalNullToUndefined(z.number().nonnegative()),
  totalOutputTokens: optionalNullToUndefined(z.number().nonnegative()),
  totalEmbeddingTokens: optionalNullToUndefined(z.number().nonnegative()),
  totalGeneratedQueries: optionalNullToUndefined(z.number().nonnegative())
});

const EmptyStagesReadSchema = z.object({});

const OpsPerfBucketBaseReadSchema = z.object({
  _id: EntityIdSchema,
  schemaVersion: nullishToDefault(z.number().int(), 1),
  granularity: nullishToDefault(z.enum(OpsPerfGranularityValues), '1h'),
  bucketTime: PersistedDateSchema,
  expireAt: PersistedDateSchema,
  dimKey: z.string(),
  total: OpsPerfTotalStatsReadSchema
});

/**
 * OpsPerfBucket 读路径归一化基准 Schema（按 domain 判别联合，宽出兼容历史缺失与持久化 null 字段；
 * 日期统一走 `PersistedDateSchema` 拒绝字符串/数值/`Invalid Date`）。
 */
export const OpsPerfBucketDomainReadSchema = z.discriminatedUnion('domain', [
  OpsPerfBucketBaseReadSchema.extend({
    domain: z.literal('dataset.search'),
    dims: nullishEmptyObject(DatasetSearchDimsReadSchema),
    stages: nullishEmptyObject(DatasetSearchBucketStagesReadSchema),
    metrics: nullishEmptyObject(DatasetSearchMetricsReadSchema)
  }),
  OpsPerfBucketBaseReadSchema.extend({
    domain: z.literal('dataset.embedding'),
    dims: nullishEmptyObject(DatasetEmbeddingDimsReadSchema),
    stages: nullishEmptyObject(EmptyStagesReadSchema),
    metrics: nullishEmptyObject(DatasetEmbeddingMetricsReadSchema)
  }),
  OpsPerfBucketBaseReadSchema.extend({
    domain: z.literal('dataset.rerank'),
    dims: nullishEmptyObject(DatasetRerankDimsReadSchema),
    stages: nullishEmptyObject(EmptyStagesReadSchema),
    metrics: nullishEmptyObject(DatasetRerankMetricsReadSchema)
  }),
  OpsPerfBucketBaseReadSchema.extend({
    domain: z.literal('dataset.queryExtension'),
    dims: nullishEmptyObject(DatasetQueryExtensionDimsReadSchema),
    stages: nullishEmptyObject(EmptyStagesReadSchema),
    metrics: nullishEmptyObject(DatasetQueryExtensionMetricsReadSchema)
  })
]);
export type OpsPerfBucketDomainDTO = z.infer<typeof OpsPerfBucketDomainReadSchema>;

const OpsPerfBucketStageWriteSchema = z.object({
  count: z.number().nonnegative().finite(),
  errorCount: z.number().nonnegative().finite(),
  sumMs: z.number().nonnegative().finite(),
  maxMs: z.number().nonnegative().finite(),
  hist: createSafePathRecordSchema(z.number().nonnegative().finite()).default({})
});

/**
 * 小时聚合桶增量合入写契约：
 * - 强制要求合法时间字段（`PersistedDateSchema`）；
 * - 阶段键、直方图桶键与指标键全部校验安全路径字符，阻断路径分隔符与原型污染注入。
 */
export const MergeOpsPerfBucketItemWriteSchema = z.object({
  schemaVersion: z.number().int().default(1),
  domain: z.enum(OpsPerfDomainValues),
  granularity: z.enum(OpsPerfGranularityValues).default('1h'),
  bucketTime: PersistedDateSchema,
  expireAt: PersistedDateSchema,
  dimKey: z.string(),
  dims: z.record(z.string(), z.union([z.string(), z.number().finite(), z.boolean()])),
  total: OpsPerfBucketStageWriteSchema,
  stages: createSafePathRecordSchema(OpsPerfBucketStageWriteSchema).default({}),
  metrics: createSafePathRecordSchema(z.number().finite()).default({})
});
export type MergeOpsPerfBucketItemWriteInput = z.input<typeof MergeOpsPerfBucketItemWriteSchema>;

export type FindOpsPerfBucketsSinceParams<D extends OpsPerfDomain = OpsPerfDomain> = {
  domain: D;
  granularity?: OpsPerfGranularity;
  startTime: Date;
  searchMode?: DatasetSearchModeMetricValue;
  indexScale?: DatasetIndexScale;
  tx?: DbSession;
  useReadReplica?: boolean;
};

export type OpsPerfBucketRepository = {
  mergeBucketIncrements: (params: {
    items: readonly MergeOpsPerfBucketItemWriteInput[];
    tx?: DbSession;
  }) => Promise<void>;
  findByDomainSince: <D extends OpsPerfDomain = OpsPerfDomain>(
    params: FindOpsPerfBucketsSinceParams<D>
  ) => Promise<Extract<OpsPerfBucketDomainDTO, { domain: D }>[]>;
};
