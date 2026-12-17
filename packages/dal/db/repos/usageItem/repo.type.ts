import z from 'zod';
import {
  EntityIdSchema,
  EntityIdStringSchema,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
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
 * 历史零值与缺省/`null` 统一归约为 `undefined`，与写入端 `getUsedCacheTokens` 保持一致。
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
  modelId: OptionalUsageModelIdReadSchema,
  model: optionalNullToUndefined(z.string()),
  dedupeKey: optionalNullToUndefined(z.string().min(1))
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
    modelId: doc.modelId,
    model: doc.model,
    dedupeKey: doc.dedupeKey
  })
}));
export type UsageItemDomainDTO = z.infer<typeof UsageItemDomainReadSchema>;

/** 窄投影契约：仅读取补齐训练明细去重键，隔离无关历史脏字段。 */
export const UsageItemTrainingKeyReadSchema = UsageItemDomainBaseReadSchema.pick({
  itemType: true,
  modelId: true
}).transform((doc) =>
  omitUndefinedFields({
    itemType: doc.itemType,
    modelId: doc.modelId
  })
);
export type UsageItemTrainingKeyDTO = z.infer<typeof UsageItemTrainingKeyReadSchema>;

/**
 * 写入端模型键规范化（与 OptionalUsageModelIdReadSchema 保持单一等价语义）：
 * 合法 24-hex 实体 ID 统一落盘为小写；非 ObjectId 历史模型名称原样保留。
 */
const UsageModelIdWriteSchema = z.string().transform(normalizeEntityId);
const NonEmptyUsageModelIdWriteSchema = z.string().min(1).transform(normalizeEntityId);

export const CreateUsageItemWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  usageId: EntityIdStringSchema,
  name: z.string().min(1),
  amount: z.number().finite().default(0),
  itemType: UsageItemTypeSchema.optional(),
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
  model: z.string().optional(),
  dedupeKey: z.string().min(1).optional()
});
export type CreateUsageItemWriteInput = z.input<typeof CreateUsageItemWriteSchema>;

/** `createMany` 实际新插入成功的明细摘要（命中 `dedupeKey` 冲突而跳过的重复项不在此列表中）。 */
export type UsageItemInsertedDTO = {
  _id: string;
  teamId: string;
  usageId: string;
  amount: number;
  time: Date;
  dedupeKey?: string;
  /** 对应 `createMany` 入参 `items` 的下标，便于调用方精确关联原始批次元素。 */
  inputIndex: number;
};

export const IncrementUsageItemWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  usageId: EntityIdStringSchema,
  itemType: UsageItemTypeSchema,
  modelId: NonEmptyUsageModelIdWriteSchema.optional(),
  /** 指定非空名称时启用 upsert（用于按实际执行模型按需补建训练明细）。 */
  occurredAt: PersistedDateSchema.optional(),
  upsertName: z.string().min(1).optional(),
  amountDelta: z.number().finite(),
  inputTokensDelta: z.number().finite().optional(),
  outputTokensDelta: z.number().finite().optional(),
  cacheReadTokensDelta: z.number().finite().optional(),
  cacheCreationTokensDelta: z.number().finite().optional(),
  charsLengthDelta: z.number().finite().optional(),
  durationDelta: z.number().finite().optional(),
  pagesDelta: z.number().finite().optional(),
  countDelta: z.number().finite().optional()
});
export type IncrementUsageItemWriteInput = z.input<typeof IncrementUsageItemWriteSchema>;

export type UsageItemRepository = {
  /**
   * 批量写入用量明细；对携带 `dedupeKey` 的条目自动忽略重复键冲突且不整批回滚，
   * 精确返回本次实际新插入成功的明细子集（按原始 `inputIndex` 升序排列）。
   */
  createMany: (
    params: { items: readonly CreateUsageItemWriteInput[] } & DbWriteOptions
  ) => Promise<UsageItemInsertedDTO[]>;
  listByUsageIds: (
    params: { teamId: string; usageIds: readonly string[] } & DbReadOptions
  ) => Promise<UsageItemDomainDTO[]>;
  listTrainingKeysByUsageId: (
    params: { teamId: string; usageId: string } & DbReadOptions
  ) => Promise<UsageItemTrainingKeyDTO[]>;
  incrementOne: (params: { data: IncrementUsageItemWriteInput } & DbWriteOptions) => Promise<void>;
  bulkIncrement: (
    params: { items: readonly IncrementUsageItemWriteInput[] } & DbWriteOptions
  ) => Promise<number>;
};
