import z from 'zod';
import {
  DatasetIndexScaleValues,
  DatasetSearchModeFilterValues,
  isSafeOpsPerfPathKey,
  OpsPerfDomainValues,
  OpsPerfErrorCodeValues,
  OpsPerfEventReasonValues,
  OpsPerfEventStatusValues,
  SearchEngineMetricValues,
  type DatasetIndexScale,
  type DatasetSearchModeMetricValue,
  type OpsPerfDomain,
  type OpsPerfEventReason
} from '@fastgpt/global/common/opsPerf/constants';
import { OpsPerfEventStageTimingSchema } from '@fastgpt/global/common/opsPerf/type';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/** 单点样本分页查询默认每页条数。 */
export const DEFAULT_OPS_PERF_EVENT_PAGE_LIMIT = 20;
/** 单点样本分页查询单页最大条数上限。 */
export const MAX_OPS_PERF_EVENT_PAGE_LIMIT = 100;

const nullishEmptyObject = <TSchema extends z.ZodObject<z.ZodRawShape>>(schema: TSchema) =>
  schema.nullish().transform((value): z.output<TSchema> => value ?? schema.parse({}));

const SafePathKeySchema = z.string().refine(isSafeOpsPerfPathKey, {
  message: 'Ops perf stage key must match /^[a-zA-Z0-9_]+$/ and exclude prototype keys'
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
      message: 'Ops perf stage key must match /^[a-zA-Z0-9_]+$/ and exclude prototype keys'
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

const OpsPerfEventStageTimingReadSchema = z.object({
  offsetMs: nullishToDefault(z.number().nonnegative(), 0),
  ms: nullishToDefault(z.number().nonnegative(), 0),
  endOffsetMs: optionalNullToUndefined(z.number().nonnegative()),
  callCount: optionalNullToUndefined(z.number().int().nonnegative()),
  errorCount: optionalNullToUndefined(z.number().int().nonnegative())
});

const DatasetSearchDimsReadSchema = z.object({
  searchMode: z.enum(DatasetSearchModeFilterValues).catch('unknown'),
  indexScale: z.enum(DatasetIndexScaleValues).catch('unknown'),
  usingReRank: nullishToDefault(z.boolean(), false),
  usingExtension: nullishToDefault(z.boolean(), false),
  searchEngine: z.enum(SearchEngineMetricValues).catch('unknown')
});

const DatasetSearchEventStagesReadSchema = z.object({
  queryExtension: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema),
  imageCaption: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema),
  filter: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema),
  embeddingApi: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema),
  vectorRoute: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema),
  vectorLeaseWait: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema),
  vectorRecall: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema),
  vectorHydrate: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema),
  fullTextRecall: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema),
  fullTextHydrate: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema),
  rerank: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema),
  postProcess: optionalNullToUndefined(OpsPerfEventStageTimingReadSchema)
});

const DatasetSearchEventDetailReadSchema = z.object({
  totalIndexCount: optionalNullToUndefined(z.number().nonnegative()),
  maxDatasetIndexCount: optionalNullToUndefined(z.number().nonnegative()),
  datasetCount: optionalNullToUndefined(z.number().int().nonnegative()),
  queryCount: optionalNullToUndefined(z.number().int().nonnegative()),
  queryChars: optionalNullToUndefined(z.number().int().nonnegative()),
  imageQueryCount: optionalNullToUndefined(z.number().int().nonnegative()),
  hasMetadataFilter: optionalNullToUndefined(z.boolean()),
  hasPermissionFilter: optionalNullToUndefined(z.boolean()),
  filterCollectionCount: optionalNullToUndefined(z.number().int().nonnegative()),
  forbidCollectionCount: optionalNullToUndefined(z.number().int().nonnegative()),
  candidateCount: optionalNullToUndefined(z.number().int().nonnegative()),
  resultCount: optionalNullToUndefined(z.number().int().nonnegative()),
  embeddingModel: optionalNullToUndefined(z.string()),
  rerankModel: optionalNullToUndefined(z.string()),
  extensionModel: optionalNullToUndefined(z.string()),
  rerankFallback: optionalNullToUndefined(z.boolean()),
  synonymRerankTriggered: optionalNullToUndefined(z.boolean()),
  pgUsesHnsw: optionalNullToUndefined(z.boolean()),
  pgMaxRows: optionalNullToUndefined(z.number().nonnegative()),
  hnswEfSearch: optionalNullToUndefined(z.number().int().nonnegative())
});

const DatasetEmbeddingDimsReadSchema = z.object({
  model: nullishToDefault(z.string(), 'unknown')
});

const DatasetEmbeddingEventDetailReadSchema = z.object({
  inputCount: optionalNullToUndefined(z.number().int().nonnegative()),
  tokens: optionalNullToUndefined(z.number().nonnegative())
});

const DatasetRerankDimsReadSchema = z.object({
  model: nullishToDefault(z.string(), 'unknown'),
  hasSynonym: nullishToDefault(z.boolean(), false)
});

const DatasetRerankEventDetailReadSchema = z.object({
  candidateCount: optionalNullToUndefined(z.number().int().nonnegative()),
  inputTokens: optionalNullToUndefined(z.number().nonnegative()),
  fallback: optionalNullToUndefined(z.boolean()),
  synonymGroups: optionalNullToUndefined(z.number().int().nonnegative())
});

const DatasetQueryExtensionDimsReadSchema = z.object({
  model: nullishToDefault(z.string(), 'unknown')
});

const DatasetQueryExtensionEventDetailReadSchema = z.object({
  inputTokens: optionalNullToUndefined(z.number().nonnegative()),
  outputTokens: optionalNullToUndefined(z.number().nonnegative()),
  embeddingTokens: optionalNullToUndefined(z.number().nonnegative()),
  generatedCount: optionalNullToUndefined(z.number().int().nonnegative()),
  invalidJson: optionalNullToUndefined(z.boolean())
});

const EmptyEventStagesReadSchema = z.object({});

const OpsPerfEventBaseReadSchema = z.object({
  _id: EntityIdSchema,
  schemaVersion: nullishToDefault(z.number().int(), 1),
  createTime: PersistedDateSchema,
  expireAt: PersistedDateSchema,
  reason: z.enum(OpsPerfEventReasonValues),
  status: z.enum(OpsPerfEventStatusValues),
  errorCode: z.enum(OpsPerfErrorCodeValues).optional().catch(undefined),
  teamId: optionalNullToUndefined(EntityIdSchema),
  resourceIds: nullishToDefault(z.array(z.string()), () => []),
  totalMs: z.number().nonnegative()
});

/**
 * OpsPerfEvent 读路径归一化基准 Schema（按 domain 判别联合，宽出兼容历史缺失与持久化 null 字段；
 * 自动剔除 detail/stages 中的持久化 null 并通过 `PersistedDateSchema` 严格拒绝非 Date 脏时间）。
 */
export const OpsPerfEventDomainReadSchema = z.discriminatedUnion('domain', [
  OpsPerfEventBaseReadSchema.extend({
    domain: z.literal('dataset.search'),
    dims: nullishEmptyObject(DatasetSearchDimsReadSchema),
    stages: nullishEmptyObject(DatasetSearchEventStagesReadSchema),
    detail: nullishEmptyObject(DatasetSearchEventDetailReadSchema)
  }),
  OpsPerfEventBaseReadSchema.extend({
    domain: z.literal('dataset.embedding'),
    dims: nullishEmptyObject(DatasetEmbeddingDimsReadSchema),
    stages: nullishEmptyObject(EmptyEventStagesReadSchema),
    detail: nullishEmptyObject(DatasetEmbeddingEventDetailReadSchema)
  }),
  OpsPerfEventBaseReadSchema.extend({
    domain: z.literal('dataset.rerank'),
    dims: nullishEmptyObject(DatasetRerankDimsReadSchema),
    stages: nullishEmptyObject(EmptyEventStagesReadSchema),
    detail: nullishEmptyObject(DatasetRerankEventDetailReadSchema)
  }),
  OpsPerfEventBaseReadSchema.extend({
    domain: z.literal('dataset.queryExtension'),
    dims: nullishEmptyObject(DatasetQueryExtensionDimsReadSchema),
    stages: nullishEmptyObject(EmptyEventStagesReadSchema),
    detail: nullishEmptyObject(DatasetQueryExtensionEventDetailReadSchema)
  })
]);
export type OpsPerfEventDomainDTO = z.infer<typeof OpsPerfEventDomainReadSchema>;

/**
 * 单点性能样本批量写入契约：
 * - `teamId` 可选，若提供则必须为合法 24-hex `EntityId`；
 * - 强制要求合法时间字段与有限非负耗时，阶段键校验安全路径字符。
 */
export const CreateOpsPerfEventWriteSchema = z.object({
  schemaVersion: z.number().int().default(1),
  domain: z.enum(OpsPerfDomainValues),
  createTime: PersistedDateSchema,
  expireAt: PersistedDateSchema,
  reason: z.enum(OpsPerfEventReasonValues),
  status: z.enum(OpsPerfEventStatusValues),
  errorCode: z.enum(OpsPerfErrorCodeValues).optional(),
  teamId: EntityIdStringSchema.optional(),
  resourceIds: z.array(z.string()).default([]),
  totalMs: z.number().nonnegative().finite(),
  dims: z.record(z.string(), z.unknown()),
  stages: createSafePathRecordSchema(OpsPerfEventStageTimingSchema).default({}),
  detail: z.record(z.string(), z.unknown()).default({})
});
export type CreateOpsPerfEventWriteInput = z.input<typeof CreateOpsPerfEventWriteSchema>;

export type FindOpsPerfEventsPageParams<D extends OpsPerfDomain = OpsPerfDomain> = {
  domain: D;
  startTime: Date;
  reason?: OpsPerfEventReason;
  searchMode?: DatasetSearchModeMetricValue;
  indexScale?: DatasetIndexScale;
  resourceId?: string;
  pageNum?: number;
  pageSize?: number;
  tx?: DbSession;
  useReadReplica?: boolean;
};

export type OpsPerfEventRepository = {
  insertManyUnordered: (params: {
    items: readonly CreateOpsPerfEventWriteInput[];
    tx?: DbSession;
  }) => Promise<void>;
  findPage: <D extends OpsPerfDomain = OpsPerfDomain>(
    params: FindOpsPerfEventsPageParams<D>
  ) => Promise<{
    total: number;
    list: Extract<OpsPerfEventDomainDTO, { domain: D }>[];
  }>;
};
