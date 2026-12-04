import z from 'zod';
import {
  OpsPerfErrorCodeValues,
  OpsPerfEventReasonValues,
  OpsPerfEventStatusValues,
  type DatasetIndexScale,
  type DatasetSearchModeMetricValue,
  type OpsPerfDomain,
  type OpsPerfEventReason
} from '@fastgpt/global/common/opsPerf/constants';
import {
  DatasetEmbeddingEventDetailSchema,
  DatasetQueryExtensionEventDetailSchema,
  DatasetRerankEventDetailSchema,
  DatasetSearchEventDetailSchema,
  DatasetSearchEventStagesSchema,
  OpsPerfEventStageTimingSchema
} from '@fastgpt/global/common/opsPerf/type';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';
import {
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

/** 单点样本分页查询默认每页条数。 */
export const DEFAULT_OPS_PERF_EVENT_PAGE_LIMIT = 20;
/** 单点样本分页查询单页最大条数上限。 */
export const MAX_OPS_PERF_EVENT_PAGE_LIMIT = 100;

const OpsPerfEventStageTimingReadSchema = z.object({
  offsetMs: nullishToDefault(OpsPerfEventStageTimingSchema.shape.offsetMs, 0),
  ms: nullishToDefault(OpsPerfEventStageTimingSchema.shape.ms, 0),
  endOffsetMs: optionalNullToUndefined(OpsPerfEventStageTimingSchema.shape.endOffsetMs.unwrap()),
  callCount: optionalNullToUndefined(OpsPerfEventStageTimingSchema.shape.callCount.unwrap()),
  errorCount: optionalNullToUndefined(OpsPerfEventStageTimingSchema.shape.errorCount.unwrap())
});

const DatasetSearchEventStagesReadSchema = toNullishOptionalObjectReadSchema(
  DatasetSearchEventStagesSchema,
  OpsPerfEventStageTimingReadSchema
);

const DatasetSearchEventDetailReadSchema = toNullishOptionalObjectReadSchema(
  DatasetSearchEventDetailSchema
);
const DatasetEmbeddingEventDetailReadSchema = toNullishOptionalObjectReadSchema(
  DatasetEmbeddingEventDetailSchema
);
const DatasetRerankEventDetailReadSchema = toNullishOptionalObjectReadSchema(
  DatasetRerankEventDetailSchema
);
const DatasetQueryExtensionEventDetailReadSchema = toNullishOptionalObjectReadSchema(
  DatasetQueryExtensionEventDetailSchema
);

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
 * OpsPerfEvent 读路径归一化基准 Schema（按 domain 判别联合，从 `@fastgpt/global` 派生并宽出兼容历史 null/缺省字段；
 * 自动剔除 detail/stages 中的持久化 null 并通过 `PersistedDateSchema` 严格拒绝非 Date 脏时间）。
 */
export const OpsPerfEventDomainReadSchema = z.discriminatedUnion('domain', [
  OpsPerfEventBaseReadSchema.extend({
    domain: z.literal('dataset.search'),
    dims: DatasetSearchDimsReadSchema,
    stages: DatasetSearchEventStagesReadSchema,
    detail: DatasetSearchEventDetailReadSchema
  }),
  OpsPerfEventBaseReadSchema.extend({
    domain: z.literal('dataset.embedding'),
    dims: DatasetEmbeddingDimsReadSchema,
    stages: EmptyObjectReadSchema,
    detail: DatasetEmbeddingEventDetailReadSchema
  }),
  OpsPerfEventBaseReadSchema.extend({
    domain: z.literal('dataset.rerank'),
    dims: DatasetRerankDimsReadSchema,
    stages: EmptyObjectReadSchema,
    detail: DatasetRerankEventDetailReadSchema
  }),
  OpsPerfEventBaseReadSchema.extend({
    domain: z.literal('dataset.queryExtension'),
    dims: DatasetQueryExtensionDimsReadSchema,
    stages: EmptyObjectReadSchema,
    detail: DatasetQueryExtensionEventDetailReadSchema
  })
]);
export type OpsPerfEventDomainDTO = z.infer<typeof OpsPerfEventDomainReadSchema>;

const OpsPerfEventStageTimingWriteSchema = withStrictSafeWriteObject(
  z.object({
    offsetMs: OpsPerfEventStageTimingSchema.shape.offsetMs.finite(),
    ms: OpsPerfEventStageTimingSchema.shape.ms.finite(),
    endOffsetMs: OpsPerfEventStageTimingSchema.shape.endOffsetMs.unwrap().finite().optional(),
    callCount: OpsPerfEventStageTimingSchema.shape.callCount,
    errorCount: OpsPerfEventStageTimingSchema.shape.errorCount
  })
);

const DatasetSearchEventStagesWriteSchema = withSafeOwnKeys(
  z
    .object({
      queryExtension: OpsPerfEventStageTimingWriteSchema.optional(),
      imageCaption: OpsPerfEventStageTimingWriteSchema.optional(),
      filter: OpsPerfEventStageTimingWriteSchema.optional(),
      embeddingApi: OpsPerfEventStageTimingWriteSchema.optional(),
      vectorRoute: OpsPerfEventStageTimingWriteSchema.optional(),
      vectorLeaseWait: OpsPerfEventStageTimingWriteSchema.optional(),
      vectorRecall: OpsPerfEventStageTimingWriteSchema.optional(),
      vectorHydrate: OpsPerfEventStageTimingWriteSchema.optional(),
      fullTextRecall: OpsPerfEventStageTimingWriteSchema.optional(),
      fullTextHydrate: OpsPerfEventStageTimingWriteSchema.optional(),
      rerank: OpsPerfEventStageTimingWriteSchema.optional(),
      postProcess: OpsPerfEventStageTimingWriteSchema.optional()
    })
    .strict()
);

const DatasetSearchEventDetailWriteSchema = withStrictSafeWriteObject(
  DatasetSearchEventDetailSchema
);
const DatasetEmbeddingEventDetailWriteSchema = withStrictSafeWriteObject(
  DatasetEmbeddingEventDetailSchema
);
const DatasetRerankEventDetailWriteSchema = withStrictSafeWriteObject(
  DatasetRerankEventDetailSchema
);
const DatasetQueryExtensionEventDetailWriteSchema = withStrictSafeWriteObject(
  DatasetQueryExtensionEventDetailSchema
);

const CreateOpsPerfEventBaseWriteSchema = z.object({
  schemaVersion: z.number().int().default(1),
  createTime: PersistedDateSchema,
  expireAt: PersistedDateSchema,
  reason: z.enum(OpsPerfEventReasonValues),
  status: z.enum(OpsPerfEventStatusValues),
  errorCode: z.enum(OpsPerfErrorCodeValues).optional(),
  teamId: EntityIdStringSchema.optional(),
  resourceIds: z.array(z.string()).default([]),
  totalMs: z.number().nonnegative().finite()
});

/**
 * 单点性能样本批量写入契约（按 `domain` 强分派联合）：
 * - `dims` / `stages` / `detail` 严格按所属域收窄，禁止跨域串写、未定义字段及原型污染/点路径注入；
 * - `teamId` 可选，若提供则必须为合法 24-hex `EntityId`；强制合法时间与有限非负耗时。
 */
export const CreateOpsPerfEventWriteSchema = z.discriminatedUnion('domain', [
  CreateOpsPerfEventBaseWriteSchema.extend({
    domain: z.literal('dataset.search'),
    dims: DatasetSearchDimsWriteSchema,
    stages: DatasetSearchEventStagesWriteSchema.default(() => ({})),
    detail: DatasetSearchEventDetailWriteSchema.default(() => ({}))
  }),
  CreateOpsPerfEventBaseWriteSchema.extend({
    domain: z.literal('dataset.embedding'),
    dims: DatasetEmbeddingDimsWriteSchema,
    stages: EmptyObjectWriteSchema.default(() => ({})),
    detail: DatasetEmbeddingEventDetailWriteSchema.default(() => ({}))
  }),
  CreateOpsPerfEventBaseWriteSchema.extend({
    domain: z.literal('dataset.rerank'),
    dims: DatasetRerankDimsWriteSchema,
    stages: EmptyObjectWriteSchema.default(() => ({})),
    detail: DatasetRerankEventDetailWriteSchema.default(() => ({}))
  }),
  CreateOpsPerfEventBaseWriteSchema.extend({
    domain: z.literal('dataset.queryExtension'),
    dims: DatasetQueryExtensionDimsWriteSchema,
    stages: EmptyObjectWriteSchema.default(() => ({})),
    detail: DatasetQueryExtensionEventDetailWriteSchema.default(() => ({}))
  })
]);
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
