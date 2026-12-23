import z from 'zod';
import { strictEnum } from '../../../common/zod/enum';
import { EntityIdStringSchema, normalizeEntityId } from '../../../common/string/entityId';
import { TeamUsageOriginSchema } from './origin';
import { type UsageCategory, UsageItemTypeEnum as Item, UsageSourceEnum } from './constants';

const value = z.number().nonnegative();
const modelId = z.string().trim().min(1).transform(normalizeEntityId);
export const usageMetrics = {
  amount: value,
  totalTokens: value.optional(),
  inputTokens: value.optional(),
  outputTokens: value.optional(),
  cacheReadTokens: value.optional(),
  cacheCreationTokens: value.optional(),
  charsLength: value.optional(),
  duration: value.optional(),
  pages: value.optional(),
  count: value.optional()
};
const none = z.never().optional();
const toolId = z.string().trim().min(1);
const noMeter = {
  usageCategory: none,
  usageSubcategory: none,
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
  toolId: none,
  datasetId: none
};
const model = {
  ...noMeter,
  modelId,
  toolId: toolId.optional(),
  inputTokens: value.optional(),
  outputTokens: value.optional(),
  totalTokens: value.optional(),
  cacheReadTokens: value.optional(),
  cacheCreationTokens: value.optional()
};
export const TrainingUsageTypeSchema = z.literal([
  Item.training_vector,
  Item.training_qa,
  Item.training_autoIndex,
  Item.training_imageIndex,
  Item.training_paragraph,
  Item.training_audioParse,
  Item.training_videoParse,
  Item.training_imageParse,
  Item.synonymRebuild
]);

/** 只接受本次调用实际使用的计量单位。各方向与总量同时返回时在采集处保留分项。 */
export const UsageMeterWriteSchema = z
  .discriminatedUnion('itemType', [
    z.object({ ...noMeter, itemType: z.literal(Item.toolFee), toolId }),
    z.object({
      ...noMeter,
      itemType: z.literal(Item.pdfParse),
      pages: value,
      toolId: toolId.optional()
    }),
    z.object({
      ...model,
      itemType: z.literal(Item.tts),
      charsLength: value.optional(),
      toolId: none
    }),
    z.object({ ...model, itemType: z.literal(Item.stt), duration: value.optional(), toolId: none }),
    z.object({
      ...model,
      itemType: z.literal([
        Item.chat,
        Item.agentCall,
        Item.classifyQuestion,
        Item.extract,
        Item.questionGuide,
        Item.contextCompress,
        Item.toolResponseCompress,
        Item.fileCompress,
        Item.agentHelper,
        Item.optimizePrompt,
        Item.codeCopilot,
        Item.workflowBuilder
      ])
    }),
    z.object({
      ...model,
      itemType: z.literal([
        Item.embedding,
        Item.rerank,
        Item.queryExtension,
        Item.queryExtensionEmbedding,
        Item.imageCaption,
        Item.chunkSelection
      ]),
      datasetId: EntityIdStringSchema.optional()
    }),
    z.object({ ...model, itemType: z.literal(Item.toolModel), toolId }),
    z.object({ ...model, itemType: TrainingUsageTypeSchema }),
    z.object({
      ...model,
      itemType: z.literal(Item.evaluation_generateAnswer),
      count: value.optional()
    }),
    z.object({ ...model, itemType: z.literal(Item.evaluation_answerAccuracy) })
  ])
  .refine((row) => {
    const parts = row.inputTokens !== undefined || row.outputTokens !== undefined;
    if (parts && row.totalTokens !== undefined) return false;
    if (
      !parts &&
      row.totalTokens === undefined &&
      (row.cacheReadTokens !== undefined || row.cacheCreationTokens !== undefined)
    )
      return false;
    return true;
  }, 'Incompatible token or audio units');

export const PlatformUsageMeterSchema = z
  .object({
    ...model,
    toolId: none,
    itemType: z.literal(Item.chatTitle),
    teamId: none,
    amount: z.literal(0)
  })
  .refine(
    (row) =>
      (row.totalTokens !== undefined) !==
      (row.inputTokens !== undefined || row.outputTokens !== undefined),
    'Title requires token usage'
  );

const detail = z
  .object({
    usageCategory: none,
    usageSubcategory: none,
    ...usageMetrics,
    moduleName: z.string().min(1),
    modelId: modelId.optional(),
    model: z.string().optional(),
    toolId: toolId.optional(),
    datasetId: EntityIdStringSchema.optional(),
    itemType: strictEnum(Item, { reason: '消费写入只接受已知计费项' }).optional()
  })
  .refine(
    (row) =>
      row.itemType === undefined ||
      row.itemType <= Item.evaluation_answerAccuracy ||
      UsageMeterWriteSchema.safeParse(row).success,
    'Invalid usage meter'
  );

const aggregateItem = z
  .union([
    z.object({
      ...usageMetrics,
      toolId: none,
      datasetId: none,
      usageCategory: none,
      usageSubcategory: none,
      itemType: TrainingUsageTypeSchema,
      modelId
    }),
    z.object({
      ...usageMetrics,
      toolId: none,
      datasetId: none,
      usageCategory: none,
      usageSubcategory: none,
      modelId: modelId.optional(),
      itemType: z.literal([Item.evaluation_generateAnswer, Item.evaluation_answerAccuracy])
    })
  ])
  .refine(
    (row) => row.modelId === undefined || UsageMeterWriteSchema.safeParse(row).success,
    'Invalid aggregate meter'
  );

const usageBase = z.object({ appName: z.string(), totalPoints: value });
const legacyUsage = usageBase.extend({
  usageCategory: none,
  usageSubcategory: none,
  evaluationId: none,
  sourceChannel: none,
  tmbId: EntityIdStringSchema,
  source: strictEnum(UsageSourceEnum, { reason: '旧版消费登记仍须校验来源' }).transform(
    (source) => `${source}` as const
  ),
  appId: EntityIdStringSchema.optional(),
  skillId: EntityIdStringSchema.optional(),
  datasetId: EntityIdStringSchema.optional(),
  list: z.array(detail).optional()
});
// 新单不能接收不属于该业务的事件。历史单仍由旧任务协议校验。
export const acceptsUsageItem = (category: UsageCategory, item: Item | undefined) => {
  if (item === undefined || item === Item.chatTitle) return false;
  if (category === 'tts' || item === Item.tts) return category === 'tts' && item === Item.tts;
  if (category === 'stt' || item === Item.stt) return category === 'stt' && item === Item.stt;
  if (category === 'evaluation') return item === Item.pdfParse || item === Item.toolFee;
  if (item === Item.evaluation_generateAnswer || item === Item.evaluation_answerAccuracy)
    return false;
  if (TrainingUsageTypeSchema.safeParse(item).success) return category === 'dataset';
  if (category === 'dataset')
    return item === Item.pdfParse || (item >= Item.embedding && item <= Item.chunkSelection);
  if (item >= Item.agentHelper && item <= Item.workflowBuilder) return category === 'buildAssist';
  return category === 'debug' || category === 'appRun' || category === 'buildAssist';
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
        (row) =>
          row.list?.every((item) => acceptsUsageItem(row.usageCategory, item.itemType)) ?? true,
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
export type SubmitUsageInput = z.infer<typeof SubmitUsageSchema>;

/** 滚动升级期间的内部上报协议。允许历史展示字段及无模型的归集请求。 */
export const CreateUsageRequestSchema = legacyUsage
  .extend({ teamId: EntityIdStringSchema })
  .refine(matchesUsageTotal, 'Usage total does not match details');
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
