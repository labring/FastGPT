import z from 'zod';
import { strictEnum } from '../../../common/zod/enum';
import { EntityIdStringSchema, normalizeEntityId } from '../../../common/string/entityId';
import { TeamUsageOriginSchema } from './origin';
import {
  MULTIPLE_USAGE_MODELS,
  isUsageSummary,
  type UsageCategory,
  type UsageScene,
  UsageItemTypeEnum as Item,
  UsageSourceEnum
} from './constants';

const value = z.number().nonnegative();
const quantity = value.int();
const modelId = z.string().trim().min(1).transform(normalizeEntityId);
export const usageMetrics = {
  amount: value,
  totalTokens: quantity.optional(),
  inputTokens: quantity.optional(),
  outputTokens: quantity.optional(),
  cacheReadTokens: quantity.optional(),
  cacheCreationTokens: quantity.optional(),
  charsLength: quantity.optional(),
  duration: value.optional(),
  pages: quantity.optional(),
  count: quantity.optional()
};
const none = z.never().optional();
const objectId = z.string().trim().min(1).transform(normalizeEntityId);
const objectRef = {
  relatedObjectId: objectId.optional(),
  relatedObjectType: z.literal(['app', 'tool', 'skill', 'dataset']).optional()
};
const noMeter = {
  usageCategory: none,
  usageScene: none,
  inputTokens: none,
  outputTokens: none,
  totalTokens: none,
  cacheReadTokens: none,
  cacheCreationTokens: none,
  duration: none,
  charsLength: none,
  pages: none,
  count: none,
  modelId: none,
  model: none,
  relatedObjectId: none,
  relatedObjectType: none
};
const model = {
  ...noMeter,
  modelId,
  inputTokens: quantity.optional(),
  outputTokens: quantity.optional(),
  totalTokens: quantity.optional(),
  cacheReadTokens: quantity.optional(),
  cacheCreationTokens: quantity.optional()
};
const summary = {
  ...model,
  modelId: modelId.optional()
};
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
const evaluation = z.literal([Item.evaluation_generateAnswer, Item.evaluation_answerAccuracy]);

/** 只在对应扣费项接受业务数量，汇总可携带一个模型或多模型标志。 */
export const UsageMeterWriteSchema = z
  .discriminatedUnion('itemType', [
    z.object({
      ...summary,
      itemType: z.literal(Item.toolCall),
      relatedObjectType: z.literal('tool').optional(),
      relatedObjectId: objectId.optional()
    }),
    z.object({
      ...summary,
      itemType: z.literal(Item.appCall),
      relatedObjectType: z.literal('app'),
      relatedObjectId: EntityIdStringSchema
    }),
    z.object({ ...summary, itemType: z.literal(Item.workflowSummary) }),
    z.object({ ...noMeter, itemType: z.literal(Item.pdfParse), pages: quantity }),
    z.object({ ...model, itemType: z.literal(Item.tts), charsLength: quantity.optional() }),
    z.object({ ...model, itemType: z.literal(Item.stt), duration: value.optional() }),
    z.object({
      ...model,
      ...objectRef,
      itemType: z.literal([
        Item.chat,
        Item.agentCall,
        Item.classifyQuestion,
        Item.extract,
        Item.questionGuide,
        Item.contextCompress,
        Item.toolResponseCompress,
        Item.embedding,
        Item.rerank,
        Item.queryExtension,
        Item.queryExtensionEmbedding,
        Item.imageCaption,
        Item.chunkSelection
      ])
    }),
    z.object({
      ...summary,
      itemType: z.literal(Item.datasetSearch),
      relatedObjectType: z.literal('dataset').optional(),
      relatedObjectId: EntityIdStringSchema.optional()
    }),
    z.object({
      ...model,
      itemType: TrainingUsageTypeSchema,
      relatedObjectType: z.literal('dataset').optional(),
      relatedObjectId: EntityIdStringSchema.optional()
    }),
    z.object({ ...summary, itemType: evaluation, count: quantity.optional() })
  ])
  .refine((row) => {
    if ((row.relatedObjectType === undefined) !== (row.relatedObjectId === undefined)) return false;
    if (row.modelId === MULTIPLE_USAGE_MODELS && !isUsageSummary(row.itemType)) return false;
    const tokens =
      row.inputTokens !== undefined ||
      row.outputTokens !== undefined ||
      row.totalTokens !== undefined;
    if (!tokens && (row.cacheReadTokens !== undefined || row.cacheCreationTokens !== undefined))
      return false;
    if (row.itemType === Item.toolCall && tokens) return !!row.relatedObjectId && !!row.modelId;
    return true;
  }, 'Invalid meter or object for this charge');

export const PlatformUsageMeterSchema = z
  .object({
    ...model,
    itemType: z.literal(Item.chatTitle),
    modelId: modelId.refine((id) => id !== MULTIPLE_USAGE_MODELS),
    teamId: none,
    amount: value.optional()
  })
  .refine(
    (row) =>
      row.totalTokens !== undefined ||
      row.amount !== undefined ||
      row.inputTokens !== undefined ||
      row.outputTokens !== undefined,
    'Title requires usage'
  );

/** 旧协议只覆盖已发布的 1–10 号训练和评测项，登记和结算沿用同一范围。 */
export const isLegacyUsageItemType = (type: Item) => type <= Item.training_videoParse;

const detail = z
  .object({
    usageCategory: none,
    usageScene: none,
    ...usageMetrics,
    ...objectRef,
    summaryId: EntityIdStringSchema.optional(),
    moduleName: z.string().min(1),
    modelId: modelId.optional(),
    model: z.string().optional(),
    itemType: strictEnum(Item, { reason: '消费写入只接受已知计费项' }).optional()
  })
  .refine(
    (row) =>
      !row.summaryId ||
      row.itemType === Item.workflowSummary ||
      row.itemType === Item.appCall ||
      (row.itemType === Item.toolCall && !!row.relatedObjectId),
    'Invalid parent charge'
  )
  .transform((row, ctx) => {
    // 直接复用已校验的明细类型，避免结算时再次解析整行。旧协议不允许携带关联对象。
    if (row.itemType === undefined || isLegacyUsageItemType(row.itemType)) {
      const { relatedObjectId, relatedObjectType, ...legacy } = row;
      if (!relatedObjectId && !relatedObjectType && row.modelId !== MULTIPLE_USAGE_MODELS) {
        const item: typeof legacy & { relatedObjectId?: never; relatedObjectType?: never } = legacy;
        return item;
      }
    } else {
      const meter = UsageMeterWriteSchema.safeParse(row);
      if (meter.success) return Object.assign(row, meter.data);
    }
    ctx.addIssue({ code: 'custom', message: 'Invalid usage meter' });
    return z.NEVER;
  });

const aggregateItem = z
  .union([
    z.object({
      ...usageMetrics,
      usageCategory: none,
      usageScene: none,
      itemType: TrainingUsageTypeSchema,
      modelId
    }),
    z.object({
      ...usageMetrics,
      usageCategory: none,
      usageScene: none,
      modelId: modelId.optional(),
      itemType: evaluation
    })
  ])
  .refine((row) => UsageMeterWriteSchema.safeParse(row).success, 'Invalid aggregate meter');

const usageBase = z.object({ appName: z.string(), totalPoints: value });
const legacyUsage = usageBase.extend({
  usageCategory: none,
  usageScene: none,
  relatedObjectType: none,
  relatedObjectId: none,
  relatedObjectName: none,
  sourceChannel: none,
  tmbId: EntityIdStringSchema,
  source: strictEnum(UsageSourceEnum, { reason: '旧版消费登记仍须校验来源' }),
  appId: EntityIdStringSchema.optional(),
  skillId: EntityIdStringSchema.optional(),
  datasetId: EntityIdStringSchema.optional(),
  list: z.array(detail).optional()
});
// 新单不能接收不属于该业务的事件。历史单仍由旧任务协议校验。
export const acceptsUsageItem = (
  {
    usageCategory: category,
    usageScene: scene
  }: { usageCategory: UsageCategory; usageScene?: UsageScene },
  item: Item | undefined
) => {
  if (item === undefined || item === Item.chatTitle) return false;
  if (category === 'tts' || item === Item.tts) return category === 'tts' && item === Item.tts;
  if (category === 'stt' || item === Item.stt) return category === 'stt' && item === Item.stt;
  if (category === 'evaluation') return false;
  if (item === Item.evaluation_generateAnswer || item === Item.evaluation_answerAccuracy)
    return false;
  // 6 复用图片解析的已发布编号。应用内按次记录，训练仍按模型聚合。
  if (item === Item.training_imageParse)
    return (
      category === 'appRun' || (category === 'debug' && scene === 'app') || category === 'dataset'
    );
  if (TrainingUsageTypeSchema.safeParse(item).success) return category === 'dataset';
  if (category === 'dataset')
    return item === Item.pdfParse || (item >= Item.datasetSearch && item <= Item.imageCaption);
  if (category === 'buildAssist') return item >= Item.chat && item <= Item.toolResponseCompress;
  return category === 'debug' || category === 'appRun';
};

const matchesUsageTotal = ({
  list,
  totalPoints
}: {
  list?: { amount: number }[];
  totalPoints: number;
}) =>
  !list?.length || Math.abs(list.reduce((sum, item) => sum + item.amount, 0) - totalPoints) <= 1e-8;

const usage = z
  .union([
    usageBase
      .extend({
        tmbId: EntityIdStringSchema.optional(),
        list: z
          .array(
            z.object({ moduleName: z.string().min(1), amount: value }).and(UsageMeterWriteSchema)
          )
          .optional()
      })
      .and(TeamUsageOriginSchema)
      .refine(
        (row) => row.list?.every((item) => acceptsUsageItem(row, item.itemType)) ?? true,
        'Invalid billing category'
      ),
    legacyUsage
  ])
  .refine(matchesUsageTotal, 'Usage total does not match details');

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
export type SubmitUsageInput = z.input<typeof SubmitUsageSchema>;

/** 滚动升级期间的内部上报协议。允许历史展示字段及无模型的归集请求。 */
export const CreateUsageRequestSchema = legacyUsage
  .extend({ teamId: EntityIdStringSchema })
  .refine(matchesUsageTotal, 'Usage total does not match details');
export const PushUsageItemsRequestSchema = z.object({
  teamId: EntityIdStringSchema,
  usageId: EntityIdStringSchema,
  list: z.array(detail.refine((row) => !row.summaryId, 'Internal summary only'))
});
export const ConcatUsageRequestSchema = z.object({
  ...z.object(usageMetrics).omit({ amount: true }).shape,
  teamId: EntityIdStringSchema,
  usageId: z.string(),
  totalPoints: value,
  itemType: strictEnum(Item, { reason: '只接受已知计费项' }),
  modelId: z.string().optional()
});
