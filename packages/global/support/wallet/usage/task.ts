import z from 'zod';
import { strictEnum } from '../../../common/zod/enum';
import { EntityIdStringSchema, normalizeEntityId } from '../../../common/string/entityId';
import { UsageItemTypeEnum as Item, UsageSourceEnum } from './constants';

const value = z.number().nonnegative();
const modelId = z.string().trim().min(1).transform(normalizeEntityId);
export const usageMetrics = {
  amount: value,
  inputTokens: value.optional(),
  outputTokens: value.optional(),
  cacheReadTokens: value.optional(),
  cacheCreationTokens: value.optional(),
  charsLength: value.optional(),
  duration: value.optional(),
  pages: value.optional(),
  count: value.optional()
};
const detail = z.object({
  ...usageMetrics,
  moduleName: z.string().min(1),
  modelId: modelId.optional(),
  model: z.string().optional(),
  totalTokens: value.optional(),
  itemType: strictEnum(Item, { reason: '消费写入只接受已知计费项' }).optional()
});
export const TrainingUsageTypeSchema = z.literal([
  Item.training_vector,
  Item.training_qa,
  Item.training_autoIndex,
  Item.training_imageIndex,
  Item.training_paragraph,
  Item.training_imageParse,
  Item.training_audioParse,
  Item.training_videoParse
]);
const aggregateItem = z.union([
  z.object({
    ...usageMetrics,
    itemType: TrainingUsageTypeSchema,
    modelId
  }),
  z.object({
    ...usageMetrics,
    modelId: z.never().optional(),
    itemType: z.literal([Item.evaluation_generateAnswer, Item.evaluation_answerAccuracy])
  })
]);
const usage = z
  .object({
    tmbId: EntityIdStringSchema,
    source: strictEnum(UsageSourceEnum, { reason: '消费登记必须能写入主单的已知来源' }).transform(
      (source) => `${source}` as const
    ),
    appName: z.string(),
    appId: EntityIdStringSchema.optional(),
    skillId: EntityIdStringSchema.optional(),
    datasetId: EntityIdStringSchema.optional(),
    totalPoints: value,
    list: z.array(detail).optional()
  })
  .refine(
    ({ totalPoints, list }) =>
      !list?.length ||
      Math.abs(list.reduce((sum, item) => sum + item.amount, 0) - totalPoints) <= 1e-8,
    'Usage total does not match details'
  );

export const usageEvent = {
  eventId: EntityIdStringSchema,
  teamId: EntityIdStringSchema,
  occurredAt: z.date(),
  totalPoints: z.never().optional(),
  list: z.never().optional()
};
/** eventId 标识一次消费。相同账单上的两次等额调用仍有不同的 eventId。 */
export const SubmitUsageSchema = z.discriminatedUnion('detailMode', [
  z.object({
    ...usageEvent,
    detailMode: z.literal('create'),
    usageId: z.never().optional(),
    items: z.never().optional(),
    usage
  }),
  z.object({
    ...usageEvent,
    detailMode: z.literal('append'),
    usage: z.never().optional(),
    usageId: EntityIdStringSchema,
    items: z.tuple([detail], detail)
  }),
  z.object({
    ...usageEvent,
    detailMode: z.literal('aggregate'),
    usage: z.never().optional(),
    usageId: EntityIdStringSchema,
    items: z.tuple([aggregateItem], aggregateItem)
  })
]);
export type SubmitUsageInput = z.infer<typeof SubmitUsageSchema>;

/** 滚动升级期间的内部上报协议。允许历史展示字段及无模型的归集请求。 */
export const CreateUsageRequestSchema = usage.safeExtend({ teamId: EntityIdStringSchema });
export const PushUsageItemsRequestSchema = z.object({
  teamId: EntityIdStringSchema,
  usageId: EntityIdStringSchema,
  list: z.array(detail)
});
export const ConcatUsageRequestSchema = z.object({
  ...z.object(usageMetrics).omit({ amount: true }).shape,
  teamId: EntityIdStringSchema,
  usageId: z.string(),
  totalPoints: value,
  itemType: strictEnum(Item, { reason: '只接受已知计费项' }),
  modelId: z.string().optional()
});
