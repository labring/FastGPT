import {
  isLegacyUsageItemType,
  UsageMeterWriteSchema,
  PlatformUsageMeterSchema
} from '@fastgpt/global/support/wallet/usage/task';
import z from 'zod';
import { UsageObjectReadSchema } from '@fastgpt/global/support/wallet/usage/origin';
import {
  EntityIdSchema,
  EntityIdStringSchema,
  isValidEntityId,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  MULTIPLE_USAGE_MODELS,
  isUsageSummary,
  UsageItemTypeEnum
} from '@fastgpt/global/support/wallet/usage/constants';
import { getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
import { nullishToDefault, omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

export const UsageItemTypeSchema = strictEnum(UsageItemTypeEnum, {
  reason: '用量明细写入契约强校验，拒绝写入非法计费子项类型（读路径已独立容错未知枚举值）'
});

/**
 * 滚动升级期宽容未知数值枚举，避免新版本写入扩展类型时导致旧版账单读路径丢失明细。
 */
const OptionalUsageItemTypeReadSchema = z
  .number()
  .int()
  .nullish()
  .transform((val) => {
    if (val === null || val === undefined) {
      return undefined;
    }
    const parsed = UsageItemTypeSchema.safeParse(val);
    return parsed.success ? parsed.data : undefined;
  });

/**
 * 兼容历史三类 `modelId` 形态：
 * - 早期直接落库的 BSON `ObjectId` 对象 -> 小写 24-hex 字符串；
 * - 大小写 24-hex 字符串 -> 小写规范化；
 * - 早期非 ObjectId 模型名称字符串（如 `Text-Embedding-3-Small`）-> 原样保留。
 */
const OptionalUsageModelIdReadSchema = z.preprocess((val) => {
  if (val === null || val === undefined) {
    return undefined;
  }
  if (typeof val === 'string') {
    return normalizeEntityId(val);
  }
  if (typeof val === 'object' && 'toHexString' in val && typeof val.toHexString === 'function') {
    return normalizeEntityId(String(val.toHexString()));
  }
  return val;
}, z.string().optional());

/**
 * 明确的缓存零值与缺省分开处理。
 */
const OptionalUsedCacheTokensReadSchema = z
  .number()
  .finite()
  .nullish()
  .transform((val) => (val === null || val === undefined ? undefined : getUsedCacheTokens(val)));

const UsageItemDomainBaseReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  usageId: EntityIdSchema,
  name: nullishToDefault(z.string(), ''),
  amount: nullishToDefault(z.number().finite(), 0),
  itemType: OptionalUsageItemTypeReadSchema,
  time: optionalNullToUndefined(PersistedDateSchema),
  inputTokens: optionalNullToUndefined(z.number().finite()),
  outputTokens: optionalNullToUndefined(z.number().finite()),
  totalTokens: optionalNullToUndefined(z.number().finite()),
  cacheReadTokens: OptionalUsedCacheTokensReadSchema,
  cacheCreationTokens: OptionalUsedCacheTokensReadSchema,
  charsLength: optionalNullToUndefined(z.number().finite()),
  duration: optionalNullToUndefined(z.number().finite()),
  pages: optionalNullToUndefined(z.number().finite()),
  count: optionalNullToUndefined(z.number().finite()),
  relatedObjectType: UsageObjectReadSchema,
  relatedObjectId: optionalNullToUndefined(z.string()),
  modelId: OptionalUsageModelIdReadSchema,
  model: optionalNullToUndefined(z.string())
});

export const UsageItemDomainReadSchema = UsageItemDomainBaseReadSchema.transform((doc) => ({
  _id: doc._id,
  teamId: doc.teamId,
  usageId: doc.usageId,
  name: doc.name,
  amount: doc.amount,
  ...omitUndefinedFields({
    itemType: doc.itemType,
    time: doc.time,
    inputTokens: doc.inputTokens,
    outputTokens: doc.outputTokens,
    totalTokens: doc.totalTokens,
    cacheReadTokens: doc.cacheReadTokens,
    cacheCreationTokens: doc.cacheCreationTokens,
    charsLength: doc.charsLength,
    duration: doc.duration,
    pages: doc.pages,
    count: doc.count,
    relatedObjectType: doc.relatedObjectType,
    relatedObjectId: doc.relatedObjectId,
    modelId: doc.modelId,
    model: doc.model
  })
}));
export type UsageItemDomainDTO = z.infer<typeof UsageItemDomainReadSchema>;

/** 窄投影契约：仅读取补齐训练明细去重键，隔离无关历史脏字段。 */
export const UsageItemTrainingKeyReadSchema = UsageItemDomainBaseReadSchema.pick({
  usageId: true,
  itemType: true,
  modelId: true
}).transform(({ usageId, ...key }) => ({ usageId, ...omitUndefinedFields(key) }));
export type UsageItemTrainingKeyDTO = z.infer<typeof UsageItemTrainingKeyReadSchema>;

/**
 * 写入端模型键规范化（与 OptionalUsageModelIdReadSchema 保持单一等价语义）：
 * 合法 24-hex 实体 ID 统一落盘为小写；非 ObjectId 历史模型名称原样保留。
 */
const UsageModelIdWriteSchema = z.string().transform(normalizeEntityId);
const NonEmptyUsageModelIdWriteSchema = z.string().min(1).transform(normalizeEntityId);

const legacyItem = z.object({
  relatedObjectType: z.never().optional(),
  relatedObjectId: z.never().optional(),
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  usageId: EntityIdStringSchema,
  name: z.string().min(1),
  amount: z.number().finite().default(0),
  itemType: UsageItemTypeSchema.refine(isLegacyUsageItemType).optional(),
  time: PersistedDateSchema.optional(),
  inputTokens: z.number().finite().optional(),
  outputTokens: z.number().finite().optional(),
  totalTokens: z.number().finite().optional(),
  cacheReadTokens: z.number().finite().optional(),
  cacheCreationTokens: z.number().finite().optional(),
  charsLength: z.number().finite().optional(),
  duration: z.number().finite().optional(),
  pages: z.number().finite().optional(),
  count: z.number().finite().optional(),
  modelId: UsageModelIdWriteSchema.optional(),
  model: z.string().optional()
});
const itemBase = legacyItem.pick({ _id: true, usageId: true, name: true, time: true });
export const CreateUsageItemWriteSchema = z.union([
  itemBase
    .extend({ teamId: EntityIdStringSchema, amount: z.number().nonnegative() })
    .and(UsageMeterWriteSchema),
  legacyItem
]);
export const CreateUsageItemBatchWriteSchema = z.union([
  CreateUsageItemWriteSchema,
  itemBase.extend({ _id: EntityIdStringSchema }).and(PlatformUsageMeterSchema)
]);
export type CreateUsageItemWriteInput = z.input<typeof CreateUsageItemBatchWriteSchema>;

export const IncrementUsageItemWriteSchema = z
  .object({
    teamId: EntityIdStringSchema,
    usageId: EntityIdStringSchema,
    itemType: UsageItemTypeSchema,
    /** 训练用 modelId 匹配行。汇总模型只作为待合并的值，不能参加选择器。 */
    modelId: NonEmptyUsageModelIdWriteSchema.optional(),
    /** @ob-pending [bulkIncrement.summaryModelId] 单笔和批量原子合并模型，保留多模型终态 */
    summaryModelId: NonEmptyUsageModelIdWriteSchema.optional(),
    /** @ob-pending [bulkIncrement.summaryId] 按父调用 ID 与目标定位汇总行，适配前仅逐笔保存 */
    summaryId: EntityIdStringSchema.optional(),
    /** @ob-pending [bulkIncrement.relatedObject] 汇总增量匹配并保存目标类型和 ID */
    relatedObjectType: z.literal(['app', 'tool']).optional(),
    relatedObjectId: z.string().trim().min(1).transform(normalizeEntityId).optional(),
    /** 指定非空名称时启用 upsert（用于按实际执行模型按需补建训练明细）。 */
    occurredAt: PersistedDateSchema.optional(),
    upsertName: z.string().min(1).optional(),
    amountDelta: z.number().finite(),
    /** @ob-pending [bulkIncrement.totalTokensDelta] 单笔和批量累计明细总 Token */
    totalTokensDelta: z.number().nonnegative().optional(),
    inputTokensDelta: z.number().finite().optional(),
    outputTokensDelta: z.number().finite().optional(),
    cacheReadTokensDelta: z.number().finite().optional(),
    cacheCreationTokensDelta: z.number().finite().optional(),
    /** @ob-pending [bulkIncrement.zeroMetrics] 字符、时长、页数和次数增量保留显式零值 */
    charsLengthDelta: z.number().finite().optional(),
    durationDelta: z.number().finite().optional(),
    pagesDelta: z.number().finite().optional(),
    countDelta: z.number().finite().optional()
  })
  .refine(
    (row) =>
      row.modelId !== MULTIPLE_USAGE_MODELS &&
      (!row.summaryModelId || (!row.modelId && isUsageSummary(row.itemType))),
    'Conflicting model selectors'
  )
  .refine((row) => {
    if (!row.summaryId) return !row.relatedObjectType && !row.relatedObjectId;
    if (row.modelId || !row.upsertName) return false;
    if (row.itemType === UsageItemTypeEnum.workflowSummary)
      return !row.relatedObjectType && !row.relatedObjectId;
    if (row.itemType === UsageItemTypeEnum.appCall)
      return row.relatedObjectType === 'app' && isValidEntityId(row.relatedObjectId);
    return (
      row.itemType === UsageItemTypeEnum.toolCall &&
      row.relatedObjectType === 'tool' &&
      !!row.relatedObjectId
    );
  }, 'Invalid summary target');
export type IncrementUsageItemWriteInput = z.input<typeof IncrementUsageItemWriteSchema>;

export type UsageItemRepository = {
  /** @ob-pending [createMany.relatedObject] 保存关联对象类型和 ID，支持无团队和金额的标题明细 */
  createMany: (
    params: { items: readonly CreateUsageItemWriteInput[] } & DbWriteOptions
  ) => Promise<number>;
  /** @ob-pending [listByUsageIds.relatedObject] 明细投影补关联对象类型和 ID */
  listByUsageIds: (
    params: { teamId: string; usageIds: readonly string[] } & DbReadOptions
  ) => Promise<UsageItemDomainDTO[]>;
  /**
   * 按团队批量读取训练明细键。非法团队、空输入或无匹配返回空数组，账单 ID 过滤非法值后规范化去重。
   * 明细无软删标志，结果无序、不分页。可传事务，补齐明细时与父账单写入共用事务。
   */
  listTrainingKeysByUsageIds: (
    params: { teamId: string; usageIds: readonly string[] } & DbReadOptions
  ) => Promise<UsageItemTrainingKeyDTO[]>;
  incrementOne: (params: { data: IncrementUsageItemWriteInput } & DbWriteOptions) => Promise<void>;
  bulkIncrement: (
    params: { items: readonly IncrementUsageItemWriteInput[] } & DbWriteOptions
  ) => Promise<number>;
};
