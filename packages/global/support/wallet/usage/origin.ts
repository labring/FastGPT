import z from 'zod';
import { EntityIdStringSchema as id } from '../../../common/string/entityId';
import { optionalFallbackEnum } from '../../../common/zod/enum';
import {
  runChannels,
  usageSubcategories,
  type UsageCategory,
  type UsageSubcategory
} from './constants';

export const usageCategories = Object.keys(usageSubcategories) as [
  UsageCategory,
  ...UsageCategory[]
];
export const UsageCategoryReadSchema = optionalFallbackEnum(usageCategories);
export const UsageSubcategoryReadSchema = optionalFallbackEnum(
  Object.values(usageSubcategories).flat() as [UsageSubcategory, ...UsageSubcategory[]]
);

const none = z.never().optional();
const channel = z.literal(Object.keys(runChannels) as (keyof typeof runChannels)[]);
const target = {
  appId: none,
  skillId: none,
  datasetId: none,
  evaluationId: none,
  trainingCollectionId: none,
  sourceChannel: none
};

/** 同一 source 可能表示动作，只有这类独立单才另外保存触发渠道。 */
const appRun = z
  .object({
    ...target,
    sourceChannel: channel.optional(),
    usageCategory: z.literal('appRun'),
    appId: id,
    usageSubcategory: z.literal(usageSubcategories.appRun)
  })
  .and(
    z.union([
      z.object({ source: channel, sourceChannel: none }),
      z.object({ source: z.literal(['plugin', 'pdfParse']), sourceChannel: channel })
    ])
  )
  .refine(
    (row) =>
      runChannels[row.sourceChannel !== undefined ? row.sourceChannel : row.source] ===
      row.usageSubcategory,
    'Invalid run channel'
  );

const build = {
  ...target,
  usageCategory: z.literal('buildAssist'),
  source: z.literal(['fastgpt', 'optimize_prompt', 'code_copilot', 'assist_generate_skill'])
};
const debug = {
  ...target,
  usageCategory: z.literal('debug'),
  source: z.literal(['fastgpt', 'plugin', 'pdfParse'])
};
const dataset = {
  ...target,
  usageCategory: z.literal('dataset'),
  datasetId: id
};
const voice = {
  ...target,
  usageCategory: z.literal(['tts', 'stt']),
  usageSubcategory: none
};

/** 业务入口在鉴权后确定对象，互斥字段显式禁止，未来未知字段仍可剔除。 */
export const TeamUsageOriginSchema = z.union([
  appRun,
  z.object({
    ...build,
    usageSubcategory: z.literal(['agentV2', 'workflow']),
    appId: id.optional()
  }),
  z.object({ ...build, usageSubcategory: z.literal('skill'), skillId: id.optional() }),
  z.object({ ...debug, usageSubcategory: z.literal(['appChat', 'node', 'appTool']), appId: id }),
  z.object({ ...debug, usageSubcategory: z.literal('skill'), skillId: id }),
  z.object({
    ...debug,
    usageSubcategory: z.literal(['systemTool', 'httpTool', 'mcpTool'])
  }),
  z.object({
    ...target,
    usageCategory: z.literal('evaluation'),
    usageSubcategory: z.literal('evaluation'),
    source: z.literal('evaluation'),
    evaluationId: id,
    appId: id
  }),
  z.object({
    ...dataset,
    datasetId: id.optional(),
    usageSubcategory: z.literal('searchTest'),
    source: z.literal(['api', 'fastgpt'])
  }),
  z.object({ ...dataset, usageSubcategory: z.literal('preview'), source: z.literal('pdfParse') }),
  z.object({
    ...dataset,
    usageSubcategory: z.literal('training'),
    source: z.literal(['api', 'fastgpt', 'pdfParse'])
  }),
  z.object({
    ...dataset,
    usageSubcategory: z.literal(['training', 'rebuild']),
    source: z.literal('training'),
    trainingCollectionId: id.optional()
  }),
  z.object({ ...voice, source: channel, appId: id.optional() }),
  z.object({
    ...voice,
    source: z.literal('fastgpt'),
    sourceChannel: z.literal(['appChat', 'node']),
    appId: id.optional()
  }),
  z.object({
    ...voice,
    source: z.literal('fastgpt'),
    sourceChannel: z.literal('skill').optional(),
    skillId: id
  })
]);
export type TeamUsageOrigin = z.infer<typeof TeamUsageOriginSchema>;

export const PlatformUsageOriginSchema = z.object({
  ...target,
  usageCategory: z.literal('platform'),
  usageSubcategory: z.literal('chatTitle'),
  appId: id.optional(),
  teamId: none,
  tmbId: none,
  source: none,
  totalPoints: z.literal(0),
  totalTokens: z.number().nonnegative()
});
