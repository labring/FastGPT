import z from 'zod';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '../zod/enum';
import {
  DatasetIndexScaleValues,
  DatasetSearchModeFilterValues,
  OpsPerfDomainValues,
  OpsPerfErrorCodeValues,
  OpsPerfEventReasonValues,
  OpsPerfEventStatusValues,
  OpsPerfGranularityValues,
  SearchEngineMetricValues
} from './constants';

/* ==================== Shared OpsPerf Enum Contracts ==================== */

export const OpsPerfDomainWriteSchema = strictEnum(OpsPerfDomainValues, {
  reason: '性能分析业务域写与查询判别键强校验，非法域必须显式失败以防跨域串写或误查'
});

export const OpsPerfGranularityWriteSchema = strictEnum(OpsPerfGranularityValues, {
  reason: '聚合桶时间粒度是唯一索引键成员，写与查询入口必须强校验拒绝非法粒度'
});

/** 聚合桶时间粒度读契约：跨版本新增粒度时安全回退为 `'unknown'`，不误归入 `'1h'`。 */
export const OpsPerfGranularityReadSchema = fallbackEnum(OpsPerfGranularityValues);

export const DatasetSearchModeWriteSchema = strictEnum(DatasetSearchModeFilterValues, {
  reason: '知识库检索模式写契约与筛选入参强校验，拒绝非法模式避免脏写或筛选静默放宽'
});

/** 知识库检索模式读契约：历史与跨版本未知模式统一回退为 `'unknown'`。 */
export const DatasetSearchModeReadSchema = fallbackEnum(DatasetSearchModeFilterValues);

export const DatasetIndexScaleWriteSchema = strictEnum(DatasetIndexScaleValues, {
  reason: '知识库索引规模分桶写契约与筛选入参强校验，拒绝非法分桶避免脏写或筛选静默放宽'
});

/** 知识库索引规模分桶读契约：历史与跨版本未知分桶统一回退为 `'unknown'`。 */
export const DatasetIndexScaleReadSchema = fallbackEnum(DatasetIndexScaleValues);

export const SearchEngineMetricWriteSchema = strictEnum(SearchEngineMetricValues, {
  reason: '检索引擎维度写契约强校验，拒绝未声明引擎标识入库'
});

/** 检索引擎维度读契约：跨版本新增或历史引擎标识统一回退为 `'unknown'`。 */
export const SearchEngineMetricReadSchema = fallbackEnum(SearchEngineMetricValues);

export const OpsPerfEventReasonWriteSchema = strictEnum(OpsPerfEventReasonValues, {
  reason: '单点采样保留原因写契约与筛选入参强校验，拒绝非法原因码避免脏写或筛选静默放宽'
});

/** 单点采样保留原因读契约：跨版本未知留痕原因安全回退为 `'unknown'`。 */
export const OpsPerfEventReasonReadSchema = fallbackEnum(OpsPerfEventReasonValues);
export type OpsPerfEventReasonRead = z.infer<typeof OpsPerfEventReasonReadSchema>;

export const OpsPerfEventStatusWriteSchema = strictEnum(OpsPerfEventStatusValues, {
  reason: '单点采样执行状态写契约强校验，拒绝未声明状态落盘'
});

/** 单点采样执行状态读契约：跨版本未知执行状态安全回退为 `'unknown'`，避免误判为正常。 */
export const OpsPerfEventStatusReadSchema = fallbackEnum(OpsPerfEventStatusValues);
export type OpsPerfEventStatusRead = z.infer<typeof OpsPerfEventStatusReadSchema>;

export const OpsPerfErrorCodeWriteSchema = strictEnum(OpsPerfErrorCodeValues, {
  reason: '单点排查白名单错误码写契约，禁止将未脱敏的上游异常文本直接落盘'
});

/** 单点排查白名单错误码读契约：历史或跨版本未知错误码安全归约为 `undefined`。 */
export const OpsPerfErrorCodeReadSchema = optionalFallbackEnum(OpsPerfErrorCodeValues);

export const OpsPerfHistogramSchema = z.record(z.string(), z.number().nonnegative());

export const OpsPerfTotalStatsSchema = z.object({
  count: z.number().nonnegative(),
  errorCount: z.number().nonnegative(),
  sumMs: z.number().nonnegative(),
  maxMs: z.number().nonnegative(),
  hist: OpsPerfHistogramSchema
});
export type OpsPerfTotalStats = z.infer<typeof OpsPerfTotalStatsSchema>;

export const OpsPerfStageBucketStatsSchema = z.object({
  count: z.number().nonnegative(),
  errorCount: z.number().nonnegative(),
  sumMs: z.number().nonnegative(),
  maxMs: z.number().nonnegative(),
  hist: OpsPerfHistogramSchema.optional()
});
export type OpsPerfStageBucketStats = z.infer<typeof OpsPerfStageBucketStatsSchema>;

/** 单点记录中单个阶段的相对起点与耗时（支持瀑布图精准呈现串/并行与重试跨度）。 */
export const OpsPerfEventStageTimingSchema = z.object({
  offsetMs: z
    .number()
    .nonnegative()
    .meta({ description: '相对本次检索起点的首次开始偏移 (ms)', example: 120 }),
  ms: z
    .number()
    .nonnegative()
    .meta({ description: '该阶段实际执行耗时（多调用区间并集，不含重试空档）(ms)', example: 85 }),
  endOffsetMs: z.number().nonnegative().optional().meta({
    description: '存在重试空档时的最晚结束相对偏移 (ms)，用于瀑布图完整标尺',
    example: 620
  }),
  callCount: z
    .number()
    .int()
    .positive()
    .optional()
    .meta({ description: '同阶段调用次数（多 query 并发或重试合并）', example: 2 }),
  errorCount: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .meta({ description: '阶段报错或静默降级次数', example: 0 })
});
export type OpsPerfEventStageTiming = z.infer<typeof OpsPerfEventStageTimingSchema>;

/* ==================== Domain 1: dataset.search ==================== */

export const DatasetSearchDimsSchema = z.object({
  searchMode: DatasetSearchModeReadSchema.meta({
    description: '知识库检索模式',
    example: 'mixedRecall'
  }),
  indexScale: DatasetIndexScaleReadSchema.meta({
    description: '覆盖知识库总索引行数分桶',
    example: 'l_500k'
  }),
  usingReRank: z.boolean().meta({ description: '本次检索是否启用了结果重排', example: true }),
  usingExtension: z.boolean().meta({ description: '本次检索是否启用了问题优化', example: false }),
  searchEngine: SearchEngineMetricReadSchema.meta({
    description: '执行检索时的检索引擎类型',
    example: 'pg'
  })
});
export type DatasetSearchDims = z.infer<typeof DatasetSearchDimsSchema>;

export const DatasetSearchBucketStagesSchema = z.object({
  queryExtension: OpsPerfStageBucketStatsSchema.optional(),
  imageCaption: OpsPerfStageBucketStatsSchema.optional(),
  filter: OpsPerfStageBucketStatsSchema.optional(),
  embeddingApi: OpsPerfStageBucketStatsSchema.optional(),
  vectorRoute: OpsPerfStageBucketStatsSchema.optional(),
  vectorLeaseWait: OpsPerfStageBucketStatsSchema.optional(),
  vectorRecall: OpsPerfStageBucketStatsSchema.optional(),
  vectorHydrate: OpsPerfStageBucketStatsSchema.optional(),
  fullTextRecall: OpsPerfStageBucketStatsSchema.optional(),
  fullTextHydrate: OpsPerfStageBucketStatsSchema.optional(),
  rerank: OpsPerfStageBucketStatsSchema.optional(),
  postProcess: OpsPerfStageBucketStatsSchema.optional(),
  // 复合链路聚合直方图（基于成员阶段时间区间并集结算，不在阶段拆解表中单独展示）
  vectorPipeline: OpsPerfStageBucketStatsSchema.optional(),
  fullTextPipeline: OpsPerfStageBucketStatsSchema.optional(),
  dbPipeline: OpsPerfStageBucketStatsSchema.optional()
});
export type DatasetSearchBucketStages = z.infer<typeof DatasetSearchBucketStagesSchema>;

export const DatasetSearchEventStagesSchema = z
  .object({
    queryExtension: OpsPerfEventStageTimingSchema.optional().meta({
      description: '问题优化阶段耗时'
    }),
    imageCaption: OpsPerfEventStageTimingSchema.optional().meta({
      description: '图片描述生成阶段耗时'
    }),
    filter: OpsPerfEventStageTimingSchema.optional().meta({
      description: '集合权限与元数据过滤阶段耗时'
    }),
    embeddingApi: OpsPerfEventStageTimingSchema.optional().meta({
      description: '向量化接口调用阶段耗时'
    }),
    vectorRoute: OpsPerfEventStageTimingSchema.optional().meta({
      description: '向量索引路由快照准备阶段耗时'
    }),
    vectorLeaseWait: OpsPerfEventStageTimingSchema.optional().meta({
      description: '向量并发排队（Redis Lease）耗时'
    }),
    vectorRecall: OpsPerfEventStageTimingSchema.optional().meta({
      description: '向量库召回查询阶段耗时'
    }),
    vectorHydrate: OpsPerfEventStageTimingSchema.optional().meta({
      description: '向量结果 Mongo 回表阶段耗时'
    }),
    fullTextRecall: OpsPerfEventStageTimingSchema.optional().meta({
      description: '全文检索查询阶段耗时'
    }),
    fullTextHydrate: OpsPerfEventStageTimingSchema.optional().meta({
      description: '全文结果 Mongo 回表阶段耗时'
    }),
    rerank: OpsPerfEventStageTimingSchema.optional().meta({ description: '搜索结果重排阶段耗时' }),
    postProcess: OpsPerfEventStageTimingSchema.optional().meta({
      description: '融合去重、裁剪与装饰后处理阶段耗时'
    })
  })
  .meta({ description: '单次检索各执行阶段的相对起点与耗时明细' });
export type DatasetSearchEventStages = z.infer<typeof DatasetSearchEventStagesSchema>;

export const DatasetSearchMetricsSchema = z.object({
  rerankFallbackCount: z.number().nonnegative().optional(),
  pgHnswCount: z.number().nonnegative().optional(),
  pgExactCount: z.number().nonnegative().optional(),
  totalDatasetCount: z.number().nonnegative().optional(),
  totalResultCount: z.number().nonnegative().optional(),
  totalEmbeddingTokens: z.number().nonnegative().optional(),
  totalRerankTokens: z.number().nonnegative().optional(),
  /** 单刷盘窗口单点缓冲饱和时被保护性丢弃的异常/降级单点明细数（聚合桶统计仍完整计入）。 */
  droppedEventCount: z.number().nonnegative().optional()
});
export type DatasetSearchMetrics = z.infer<typeof DatasetSearchMetricsSchema>;

export const DatasetSearchEventDetailSchema = z
  .object({
    totalIndexCount: z
      .number()
      .nonnegative()
      .optional()
      .meta({ description: '覆盖知识库总向量索引行数', example: 150000 }),
    maxDatasetIndexCount: z
      .number()
      .nonnegative()
      .optional()
      .meta({ description: '单库最大向量索引行数', example: 120000 }),
    datasetCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .meta({ description: '参与本次检索的知识库数量', example: 2 }),
    queryCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .meta({ description: '检索词数量（含问题优化扩展）', example: 3 }),
    queryChars: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .meta({ description: '原始输入问题字符长度（脱敏）', example: 28 }),
    imageQueryCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .meta({ description: '图片查询数量', example: 0 }),
    hasMetadataFilter: z
      .boolean()
      .optional()
      .meta({ description: '是否启用元数据过滤', example: false }),
    hasPermissionFilter: z
      .boolean()
      .optional()
      .meta({ description: '是否应用集合权限过滤', example: true }),
    filterCollectionCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .meta({ description: '白名单过滤集合数', example: 12 }),
    forbidCollectionCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .meta({ description: '禁用过滤集合数', example: 0 }),
    candidateCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .meta({ description: '重排或阈值过滤前候选分块数', example: 60 }),
    resultCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .meta({ description: '最终返回命中分块数', example: 8 }),
    embeddingModel: z
      .string()
      .optional()
      .meta({ description: '向量化模型标识', example: 'text-embedding-3-small' }),
    rerankModel: z
      .string()
      .optional()
      .meta({ description: '重排模型标识', example: 'bge-reranker-v2-m3' }),
    extensionModel: z
      .string()
      .optional()
      .meta({ description: '问题优化模型标识', example: 'qwen-turbo' }),
    rerankFallback: z
      .boolean()
      .optional()
      .meta({ description: '本次检索是否发生重排降级', example: false }),
    synonymRerankTriggered: z
      .boolean()
      .optional()
      .meta({ description: '本次检索是否触发同义词次路重排', example: false }),
    pgUsesHnsw: z
      .boolean()
      .optional()
      .meta({ description: 'PG 向量查询是否命中 HNSW 索引', example: true }),
    pgMaxRows: z
      .number()
      .nonnegative()
      .optional()
      .meta({ description: 'PG HNSW 最大扫描元组数上限', example: 40000 }),
    hnswEfSearch: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .meta({ description: '本次 PG HNSW ef_search 参数值', example: 200 })
  })
  .meta({ description: '脱敏后的单次检索诊断上下文（不含用户查询或分块正文）' });
export type DatasetSearchEventDetail = z.infer<typeof DatasetSearchEventDetailSchema>;

/* ==================== Domain 2: dataset.embedding ==================== */

export const DatasetEmbeddingDimsSchema = z.object({
  model: z.string()
});
export type DatasetEmbeddingDims = z.infer<typeof DatasetEmbeddingDimsSchema>;

export const DatasetEmbeddingBucketStagesSchema = z.object({});
export type DatasetEmbeddingBucketStages = z.infer<typeof DatasetEmbeddingBucketStagesSchema>;

export const DatasetEmbeddingMetricsSchema = z.object({
  totalInputs: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative().optional()
});
export type DatasetEmbeddingMetrics = z.infer<typeof DatasetEmbeddingMetricsSchema>;

export const DatasetEmbeddingEventStagesSchema = z.object({});

export const DatasetEmbeddingEventDetailSchema = z.object({
  inputCount: z.number().int().nonnegative().optional(),
  tokens: z.number().nonnegative().optional()
});

/* ==================== Domain 3: dataset.rerank ==================== */

export const DatasetRerankDimsSchema = z.object({
  model: z.string(),
  hasSynonym: z.boolean()
});
export type DatasetRerankDims = z.infer<typeof DatasetRerankDimsSchema>;

export const DatasetRerankBucketStagesSchema = z.object({});
export type DatasetRerankBucketStages = z.infer<typeof DatasetRerankBucketStagesSchema>;

export const DatasetRerankMetricsSchema = z.object({
  fallbackCount: z.number().nonnegative().optional(),
  totalCandidates: z.number().nonnegative().optional(),
  totalInputTokens: z.number().nonnegative().optional()
});
export type DatasetRerankMetrics = z.infer<typeof DatasetRerankMetricsSchema>;

export const DatasetRerankEventStagesSchema = z.object({});

export const DatasetRerankEventDetailSchema = z.object({
  candidateCount: z.number().int().nonnegative().optional(),
  inputTokens: z.number().nonnegative().optional(),
  fallback: z.boolean().optional(),
  synonymGroups: z.number().int().nonnegative().optional()
});

/* ==================== Domain 4: dataset.queryExtension ==================== */

export const DatasetQueryExtensionDimsSchema = z.object({
  model: z.string()
});
export type DatasetQueryExtensionDims = z.infer<typeof DatasetQueryExtensionDimsSchema>;

export const DatasetQueryExtensionBucketStagesSchema = z.object({});
export type DatasetQueryExtensionBucketStages = z.infer<
  typeof DatasetQueryExtensionBucketStagesSchema
>;

export const DatasetQueryExtensionMetricsSchema = z.object({
  invalidJsonCount: z.number().nonnegative().optional(),
  totalInputTokens: z.number().nonnegative().optional(),
  totalOutputTokens: z.number().nonnegative().optional(),
  totalEmbeddingTokens: z.number().nonnegative().optional(),
  totalGeneratedQueries: z.number().nonnegative().optional()
});
export type DatasetQueryExtensionMetrics = z.infer<typeof DatasetQueryExtensionMetricsSchema>;

export const DatasetQueryExtensionEventStagesSchema = z.object({});

export const DatasetQueryExtensionEventDetailSchema = z.object({
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  embeddingTokens: z.number().nonnegative().optional(),
  generatedCount: z.number().int().nonnegative().optional(),
  invalidJson: z.boolean().optional()
});

/* ==================== Discriminated Unions ==================== */

const OpsPerfBucketBaseSchema = z.object({
  schemaVersion: z.number().int().default(1),
  granularity: OpsPerfGranularityReadSchema,
  bucketTime: z.date(),
  expireAt: z.date(),
  dimKey: z.string(),
  total: OpsPerfTotalStatsSchema
});

/** 小时聚合桶联合 Schema：按 domain 强类型收窄 dims / stages / metrics。 */
export const OpsPerfBucketSchema = z.discriminatedUnion('domain', [
  OpsPerfBucketBaseSchema.extend({
    domain: z.literal('dataset.search'),
    dims: DatasetSearchDimsSchema,
    stages: DatasetSearchBucketStagesSchema,
    metrics: DatasetSearchMetricsSchema
  }),
  OpsPerfBucketBaseSchema.extend({
    domain: z.literal('dataset.embedding'),
    dims: DatasetEmbeddingDimsSchema,
    stages: DatasetEmbeddingBucketStagesSchema,
    metrics: DatasetEmbeddingMetricsSchema
  }),
  OpsPerfBucketBaseSchema.extend({
    domain: z.literal('dataset.rerank'),
    dims: DatasetRerankDimsSchema,
    stages: DatasetRerankBucketStagesSchema,
    metrics: DatasetRerankMetricsSchema
  }),
  OpsPerfBucketBaseSchema.extend({
    domain: z.literal('dataset.queryExtension'),
    dims: DatasetQueryExtensionDimsSchema,
    stages: DatasetQueryExtensionBucketStagesSchema,
    metrics: DatasetQueryExtensionMetricsSchema
  })
]);
export type OpsPerfBucketType = z.infer<typeof OpsPerfBucketSchema>;

const OpsPerfEventBaseSchema = z.object({
  schemaVersion: z.number().int().default(1),
  createTime: z.date(),
  expireAt: z.date(),
  reason: OpsPerfEventReasonReadSchema,
  status: OpsPerfEventStatusReadSchema,
  errorCode: OpsPerfErrorCodeReadSchema,
  teamId: z.string().optional(),
  resourceIds: z.array(z.string()).default([]),
  totalMs: z.number().nonnegative()
});

/** 单点采样事件联合 Schema：按 domain 强类型收窄 dims / stages / detail。 */
export const OpsPerfEventSchema = z.discriminatedUnion('domain', [
  OpsPerfEventBaseSchema.extend({
    domain: z.literal('dataset.search'),
    dims: DatasetSearchDimsSchema,
    stages: DatasetSearchEventStagesSchema,
    detail: DatasetSearchEventDetailSchema
  }),
  OpsPerfEventBaseSchema.extend({
    domain: z.literal('dataset.embedding'),
    dims: DatasetEmbeddingDimsSchema,
    stages: DatasetEmbeddingEventStagesSchema,
    detail: DatasetEmbeddingEventDetailSchema
  }),
  OpsPerfEventBaseSchema.extend({
    domain: z.literal('dataset.rerank'),
    dims: DatasetRerankDimsSchema,
    stages: DatasetRerankEventStagesSchema,
    detail: DatasetRerankEventDetailSchema
  }),
  OpsPerfEventBaseSchema.extend({
    domain: z.literal('dataset.queryExtension'),
    dims: DatasetQueryExtensionDimsSchema,
    stages: DatasetQueryExtensionEventStagesSchema,
    detail: DatasetQueryExtensionEventDetailSchema
  })
]);
export type OpsPerfEventType = z.infer<typeof OpsPerfEventSchema>;

/** 按 domain 映射各领域维度、阶段与指标类型，供泛型埋点函数与聚合器复用。 */
export type OpsPerfDomainPayloadMap = {
  'dataset.search': {
    dims: DatasetSearchDims;
    stages: DatasetSearchEventStages;
    metrics: DatasetSearchMetrics;
    detail: DatasetSearchEventDetail;
  };
  'dataset.embedding': {
    dims: DatasetEmbeddingDims;
    stages: z.infer<typeof DatasetEmbeddingEventStagesSchema>;
    metrics: DatasetEmbeddingMetrics;
    detail: z.infer<typeof DatasetEmbeddingEventDetailSchema>;
  };
  'dataset.rerank': {
    dims: DatasetRerankDims;
    stages: z.infer<typeof DatasetRerankEventStagesSchema>;
    metrics: DatasetRerankMetrics;
    detail: z.infer<typeof DatasetRerankEventDetailSchema>;
  };
  'dataset.queryExtension': {
    dims: DatasetQueryExtensionDims;
    stages: z.infer<typeof DatasetQueryExtensionEventStagesSchema>;
    metrics: DatasetQueryExtensionMetrics;
    detail: z.infer<typeof DatasetQueryExtensionEventDetailSchema>;
  };
};
