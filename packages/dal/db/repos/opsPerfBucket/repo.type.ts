import z from 'zod';
import {
  OpsPerfGranularityValues,
  type DatasetIndexScale,
  type DatasetSearchModeMetricValue,
  type OpsPerfDomain,
  type OpsPerfGranularity
} from '@fastgpt/global/common/opsPerf/constants';
import {
  DatasetEmbeddingMetricsSchema,
  DatasetQueryExtensionMetricsSchema,
  DatasetRerankMetricsSchema,
  DatasetSearchBucketStagesSchema,
  DatasetSearchMetricsSchema,
  OpsPerfHistogramSchema
} from '@fastgpt/global/common/opsPerf/type';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';
import {
  createSafePathRecordSchema,
  DatasetEmbeddingDimsReadSchema,
  DatasetEmbeddingDimsWriteSchema,
  DatasetQueryExtensionDimsReadSchema,
  DatasetQueryExtensionDimsWriteSchema,
  DatasetRerankDimsReadSchema,
  DatasetRerankDimsWriteSchema,
  DatasetSearchDimsReadSchema,
  DatasetSearchDimsWriteSchema,
  EmptyObjectReadSchema,
  EmptyObjectWriteSchema,
  toNullishOptionalObjectReadSchema,
  withSafeOwnKeys,
  withStrictSafeWriteObject
} from '../_shared/opsPerf';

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

const DatasetSearchBucketStagesReadSchema = toNullishOptionalObjectReadSchema(
  DatasetSearchBucketStagesSchema,
  OpsPerfStageBucketStatsReadSchema
);

const DatasetSearchMetricsReadSchema = toNullishOptionalObjectReadSchema(
  DatasetSearchMetricsSchema
);
const DatasetEmbeddingMetricsReadSchema = toNullishOptionalObjectReadSchema(
  DatasetEmbeddingMetricsSchema
);
const DatasetRerankMetricsReadSchema = toNullishOptionalObjectReadSchema(
  DatasetRerankMetricsSchema
);
const DatasetQueryExtensionMetricsReadSchema = toNullishOptionalObjectReadSchema(
  DatasetQueryExtensionMetricsSchema
);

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
 * OpsPerfBucket 读路径归一化基准 Schema（按 domain 判别联合，从 `@fastgpt/global` 派生并宽出兼容历史 null/缺省字段；
 * 日期统一走 `PersistedDateSchema` 拒绝字符串/数值/`Invalid Date`）。
 */
export const OpsPerfBucketDomainReadSchema = z.discriminatedUnion('domain', [
  OpsPerfBucketBaseReadSchema.extend({
    domain: z.literal('dataset.search'),
    dims: DatasetSearchDimsReadSchema,
    stages: DatasetSearchBucketStagesReadSchema,
    metrics: DatasetSearchMetricsReadSchema
  }),
  OpsPerfBucketBaseReadSchema.extend({
    domain: z.literal('dataset.embedding'),
    dims: DatasetEmbeddingDimsReadSchema,
    stages: EmptyObjectReadSchema,
    metrics: DatasetEmbeddingMetricsReadSchema
  }),
  OpsPerfBucketBaseReadSchema.extend({
    domain: z.literal('dataset.rerank'),
    dims: DatasetRerankDimsReadSchema,
    stages: EmptyObjectReadSchema,
    metrics: DatasetRerankMetricsReadSchema
  }),
  OpsPerfBucketBaseReadSchema.extend({
    domain: z.literal('dataset.queryExtension'),
    dims: DatasetQueryExtensionDimsReadSchema,
    stages: EmptyObjectReadSchema,
    metrics: DatasetQueryExtensionMetricsReadSchema
  })
]);
export type OpsPerfBucketDomainDTO = z.infer<typeof OpsPerfBucketDomainReadSchema>;

const OpsPerfBucketStageWriteSchema = withSafeOwnKeys(
  z
    .object({
      count: z.number().nonnegative().finite(),
      errorCount: z.number().nonnegative().finite(),
      sumMs: z.number().nonnegative().finite(),
      maxMs: z.number().nonnegative().finite(),
      hist: createSafePathRecordSchema(z.number().nonnegative().finite()).default(() => ({}))
    })
    .strict()
);

const DatasetSearchBucketStagesWriteSchema = withSafeOwnKeys(
  z
    .object({
      queryExtension: OpsPerfBucketStageWriteSchema.optional(),
      imageCaption: OpsPerfBucketStageWriteSchema.optional(),
      filter: OpsPerfBucketStageWriteSchema.optional(),
      embeddingApi: OpsPerfBucketStageWriteSchema.optional(),
      vectorRoute: OpsPerfBucketStageWriteSchema.optional(),
      vectorLeaseWait: OpsPerfBucketStageWriteSchema.optional(),
      vectorRecall: OpsPerfBucketStageWriteSchema.optional(),
      vectorHydrate: OpsPerfBucketStageWriteSchema.optional(),
      fullTextRecall: OpsPerfBucketStageWriteSchema.optional(),
      fullTextHydrate: OpsPerfBucketStageWriteSchema.optional(),
      rerank: OpsPerfBucketStageWriteSchema.optional(),
      postProcess: OpsPerfBucketStageWriteSchema.optional(),
      vectorPipeline: OpsPerfBucketStageWriteSchema.optional(),
      fullTextPipeline: OpsPerfBucketStageWriteSchema.optional(),
      dbPipeline: OpsPerfBucketStageWriteSchema.optional()
    })
    .strict()
);

const DatasetSearchMetricsWriteSchema = withStrictSafeWriteObject(DatasetSearchMetricsSchema);
const DatasetEmbeddingMetricsWriteSchema = withStrictSafeWriteObject(DatasetEmbeddingMetricsSchema);
const DatasetRerankMetricsWriteSchema = withStrictSafeWriteObject(DatasetRerankMetricsSchema);
const DatasetQueryExtensionMetricsWriteSchema = withStrictSafeWriteObject(
  DatasetQueryExtensionMetricsSchema
);

const MergeOpsPerfBucketBaseWriteSchema = z.object({
  schemaVersion: z.number().int().default(1),
  granularity: z.enum(OpsPerfGranularityValues).default('1h'),
  bucketTime: PersistedDateSchema,
  expireAt: PersistedDateSchema,
  dimKey: z.string(),
  total: OpsPerfBucketStageWriteSchema
});

/**
 * 小时聚合桶增量合入写契约（按 `domain` 强分派联合）：
 * - `dims` / `stages` / `metrics` 严格按所属域收窄，禁止跨域串写、未定义字段及原型污染/点路径注入；
 * - 强制要求合法时间字段（`PersistedDateSchema`），直方图桶键校验安全路径字符。
 */
export const MergeOpsPerfBucketItemWriteSchema = z.discriminatedUnion('domain', [
  MergeOpsPerfBucketBaseWriteSchema.extend({
    domain: z.literal('dataset.search'),
    dims: DatasetSearchDimsWriteSchema,
    stages: DatasetSearchBucketStagesWriteSchema.default(() => ({})),
    metrics: DatasetSearchMetricsWriteSchema.default(() => ({}))
  }),
  MergeOpsPerfBucketBaseWriteSchema.extend({
    domain: z.literal('dataset.embedding'),
    dims: DatasetEmbeddingDimsWriteSchema,
    stages: EmptyObjectWriteSchema.default(() => ({})),
    metrics: DatasetEmbeddingMetricsWriteSchema.default(() => ({}))
  }),
  MergeOpsPerfBucketBaseWriteSchema.extend({
    domain: z.literal('dataset.rerank'),
    dims: DatasetRerankDimsWriteSchema,
    stages: EmptyObjectWriteSchema.default(() => ({})),
    metrics: DatasetRerankMetricsWriteSchema.default(() => ({}))
  }),
  MergeOpsPerfBucketBaseWriteSchema.extend({
    domain: z.literal('dataset.queryExtension'),
    dims: DatasetQueryExtensionDimsWriteSchema,
    stages: EmptyObjectWriteSchema.default(() => ({})),
    metrics: DatasetQueryExtensionMetricsWriteSchema.default(() => ({}))
  })
]);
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
