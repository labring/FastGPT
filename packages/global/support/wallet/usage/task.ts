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
const detail = z.strictObject({
  ...usageMetrics,
  moduleName: z.string().min(1),
  modelId: modelId.optional(),
  totalTokens: value.optional(),
  itemType: strictEnum(Item, { reason: '消费写入只接受已知计费项' }).optional()
});
export const TrainingUsageTypeSchema = z.literal([
  Item.training_vector,
  Item.training_qa,
  Item.training_autoIndex,
  Item.training_imageIndex,
  Item.training_paragraph,
  Item.training_imageParse
]);
const aggregateItem = z.union([
  z.strictObject({
    ...usageMetrics,
    itemType: TrainingUsageTypeSchema,
    modelId
  }),
  z.strictObject({
    ...usageMetrics,
    itemType: z.literal([Item.evaluation_generateAnswer, Item.evaluation_answerAccuracy])
  })
]);
const usage = z
  .strictObject({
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
  occurredAt: z.date()
};
/** eventId 标识一次消费。相同账单上的两次等额调用仍有不同的 eventId。 */
export const SubmitUsageSchema = z.discriminatedUnion('detailMode', [
  z.strictObject({ ...usageEvent, detailMode: z.literal('create'), usage }),
  z.strictObject({
    ...usageEvent,
    detailMode: z.literal('append'),
    usageId: EntityIdStringSchema,
    items: z.tuple([detail], detail)
  }),
  z.strictObject({
    ...usageEvent,
    detailMode: z.literal('aggregate'),
    usageId: EntityIdStringSchema,
    items: z.tuple([aggregateItem], aggregateItem)
  })
]);
export type SubmitUsageInput = z.infer<typeof SubmitUsageSchema>;
