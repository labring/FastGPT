import z from 'zod';
import { EntityIdStringSchema as id, normalizeEntityId } from '../../../common/string/entityId';
import { optionalFallbackEnum } from '../../../common/zod/enum';
import {
  runChannels,
  usageScenes,
  usageChannels,
  usageObjectTypes,
  type UsageCategory,
  type UsageScene
} from './constants';

export const usageCategories = Object.keys(usageScenes) as [UsageCategory, ...UsageCategory[]];
export const UsageCategoryReadSchema = optionalFallbackEnum(usageCategories);
export const UsageSceneReadSchema = optionalFallbackEnum(
  Object.values(usageScenes).flat() as [UsageScene, ...UsageScene[]]
);
export const UsageChannelReadSchema = optionalFallbackEnum(usageChannels);
export const UsageObjectReadSchema = optionalFallbackEnum(usageObjectTypes);

const none = z.never().optional();
const runSource = z.literal(Object.keys(runChannels) as (keyof typeof runChannels)[]);
const unbound = {
  appId: none,
  skillId: none,
  datasetId: none,
  trainingCollectionId: none,
  relatedObjectType: none,
  relatedObjectId: none,
  relatedObjectName: none
};
const target = <T extends 'app' | 'skill' | 'dataset' | 'tool' | 'evaluation'>(type: T) => ({
  ...unbound,
  relatedObjectType: z.literal(type),
  relatedObjectId: type === 'tool' ? z.string().trim().min(1).transform(normalizeEntityId) : id,
  // 历史对象可能没有名称，保留已鉴权的对象身份，省略空快照。
  relatedObjectName: z
    .string()
    .transform((name) => (name === '' ? undefined : name))
    .optional()
});
const app = { ...target('app'), appId: id };
const skill = { ...target('skill'), skillId: id };
const dataset = { ...target('dataset'), datasetId: id };
const tool = { ...target('tool'), appId: id.optional() };
const internal = { sourceChannel: z.literal('internal') };
const debug = {
  usageCategory: z.literal('debug'),
  sourceChannel: z.literal('web'),
  source: z.literal(['fastgpt', 'plugin', 'pdfParse'])
};
const build = {
  ...internal,
  usageCategory: z.literal('buildAssist'),
  source: z.literal(['fastgpt', 'optimize_prompt', 'code_copilot', 'assist_generate_skill']),
  usageScene: z.literal(usageScenes.buildAssist)
};
const knowledge = { ...internal, usageCategory: z.literal('dataset') };
const voice = z.discriminatedUnion('usageCategory', [
  z.object({
    ...internal,
    source: runSource,
    usageCategory: z.literal('tts'),
    usageScene: z.literal('tts')
  }),
  z.object({
    ...internal,
    source: runSource,
    usageCategory: z.literal('stt'),
    usageScene: z.literal('stt')
  })
]);
const editableTarget = z.union([z.object(app), z.object(skill), z.object(tool), z.object(unbound)]);

/** 业务归属取自已鉴权的入口，旧业务关联 ID 和新快照必须指向同一对象。 */
export const TeamUsageOriginSchema = z
  .union([
    z
      .object({
        ...app,
        usageCategory: z.literal('appRun'),
        usageScene: z.literal('appUsage'),
        sourceChannel: z.literal(Object.values(runChannels)),
        source: z.union([runSource, z.literal('pdfParse')])
      })
      .refine(
        (row) =>
          row.source === 'pdfParse' ||
          row.source === 'plugin' ||
          runChannels[row.source] === row.sourceChannel,
        'Invalid run channel'
      ),
    z
      .object(build)
      .and(editableTarget)
      .refine(
        (row) =>
          (row.usageScene !== 'skillGenerate' ||
            !row.relatedObjectType ||
            row.relatedObjectType === 'skill') &&
          (row.source !== 'code_copilot' || row.usageScene === 'codeCopilot') &&
          (row.source !== 'optimize_prompt' || row.usageScene === 'promptOptimization') &&
          (row.source !== 'assist_generate_skill' || row.usageScene === 'skillGenerate')
      ),
    z.object({ ...debug, ...app, usageScene: z.literal(['app', 'node']) }),
    z.object({ ...debug, ...skill, usageScene: z.literal('skill') }),
    z.object({ ...debug, ...tool, usageScene: z.literal('tool') }),
    z.object({
      ...internal,
      ...target('evaluation'),
      usageCategory: z.literal('evaluation'),
      usageScene: z.literal('evaluation'),
      source: z.literal('evaluation'),
      appId: id
    }),
    // 跨库检索没有唯一关联对象，不能任选一个库。
    z.object({
      ...knowledge,
      ...unbound,
      usageScene: z.literal('searchTest'),
      source: z.literal(['api', 'fastgpt'])
    }),
    z.object({
      ...knowledge,
      ...dataset,
      usageScene: z.literal(['searchTest', 'training']),
      source: z.literal(['api', 'fastgpt', 'pdfParse'])
    }),
    z.object({
      ...knowledge,
      ...dataset,
      usageScene: z.literal(['training', 'indexBuild']),
      source: z.literal('training'),
      trainingCollectionId: id.optional()
    }),
    z
      .object({ ...knowledge, usageScene: z.literal('fileParse'), source: z.literal('pdfParse') })
      .and(z.union([z.object(dataset), z.object(unbound)])),
    voice.and(editableTarget)
  ])
  .refine((row) => {
    switch (row.relatedObjectType) {
      case 'app':
        return row.relatedObjectId === row.appId;
      case 'skill':
        return row.relatedObjectId === row.skillId;
      case 'dataset':
        return row.relatedObjectId === row.datasetId;
      default:
        return true;
    }
  }, 'Mismatched usage target');
export type TeamUsageOrigin = z.infer<typeof TeamUsageOriginSchema>;

export const PlatformUsageOriginSchema = z
  .object({
    ...unbound,
    ...internal,
    usageCategory: z.literal('platform'),
    usageScene: z.literal('chatTitle'),
    relatedObjectType: z.literal('platform'),
    teamId: none,
    tmbId: none,
    source: none,
    totalPoints: z.number().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional()
  })
  .refine((row) => row.totalTokens !== undefined || row.totalPoints !== undefined);
