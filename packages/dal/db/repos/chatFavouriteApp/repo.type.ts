import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { nullishToDefault } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 精选应用未指定顺序时的默认排序权重（与旧 Mongoose Schema 默认值保持一致）。 */
export const CHAT_FAVOURITE_APP_DEFAULT_ORDER = 10_000_000;

/**
 * ChatFavouriteApp 领域读模型契约：
 * - 将 MongoDB `ObjectId` 归一化为小写 24-hex `EntityId`
 * - 旧写入路径的 `upsert` 可能未写入 `favouriteTags` 或存在显式 `null`，读边界统一归约为 `[]`
 * - `order` 缺失或 `null` 时归约为 `CHAT_FAVOURITE_APP_DEFAULT_ORDER`
 */
export const ChatFavouriteAppReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  appId: EntityIdSchema,
  favouriteTags: nullishToDefault(z.array(z.string()), () => []),
  order: nullishToDefault(z.number().finite(), CHAT_FAVOURITE_APP_DEFAULT_ORDER)
});
export type ChatFavouriteAppDTO = z.infer<typeof ChatFavouriteAppReadSchema>;

/** 仅读取 `{ _id, appId }` 的窄读模型，供差量更新精选列表使用。 */
export const ChatFavouriteAppIdReadSchema = ChatFavouriteAppReadSchema.pick({
  _id: true,
  appId: true
});
export type ChatFavouriteAppIdDTO = z.infer<typeof ChatFavouriteAppIdReadSchema>;

/** 按团队与多个应用 ID 统计精选应用及标签子行清理量（供同步删前限额校验）。 */
export const ChatFavouriteAppDeleteImpactReadSchema = z.object({
  favouriteCount: z.number().int().nonnegative(),
  favouriteTagCount: z.number().int().nonnegative()
});
export type ChatFavouriteAppDeleteImpactDTO = z.output<
  typeof ChatFavouriteAppDeleteImpactReadSchema
>;

/** 批量新增/更新精选应用顺序条目写契约。 */
export const UpsertChatFavouriteAppItemWriteSchema = z.object({
  appId: EntityIdStringSchema,
  order: z.number().finite()
});
export type UpsertChatFavouriteAppItemWriteInput = z.input<
  typeof UpsertChatFavouriteAppItemWriteSchema
>;

/** 按记录 ID 批量重排精选应用顺序条目写契约。 */
export const ReorderChatFavouriteAppItemWriteSchema = z.object({
  id: EntityIdStringSchema,
  order: z.number().finite()
});
export type ReorderChatFavouriteAppItemWriteInput = z.input<
  typeof ReorderChatFavouriteAppItemWriteSchema
>;

/** 按记录 ID 批量更新精选应用标签条目写契约。 */
export const UpdateChatFavouriteAppTagsItemWriteSchema = z.object({
  id: EntityIdStringSchema,
  tags: z.array(z.string())
});
export type UpdateChatFavouriteAppTagsItemWriteInput = z.input<
  typeof UpdateChatFavouriteAppTagsItemWriteSchema
>;

export type ChatFavouriteAppRepository = {
  listByTeam: (
    params: { teamId: string; tag?: string } & DbReadOptions
  ) => Promise<ChatFavouriteAppDTO[]>;
  listAppIdsByTeam: (params: { teamId: string } & DbReadOptions) => Promise<string[]>;
  upsertManyByTeamAndApp: (
    params: {
      teamId: string;
      items: readonly UpsertChatFavouriteAppItemWriteInput[];
    } & DbWriteOptions
  ) => Promise<number>;
  reorderByIdsInTeam: (
    params: {
      teamId: string;
      items: readonly ReorderChatFavouriteAppItemWriteInput[];
    } & DbWriteOptions
  ) => Promise<number>;
  updateTagsByIdsInTeam: (
    params: {
      teamId: string;
      items: readonly UpdateChatFavouriteAppTagsItemWriteInput[];
    } & DbWriteOptions
  ) => Promise<number>;
  removeTagsFromTeam: (
    params: { teamId: string; tagIds: readonly string[] } & DbWriteOptions
  ) => Promise<number>;
  deleteByIdInTeam: (params: { id: string; teamId: string } & DbWriteOptions) => Promise<number>;
  deleteByTeamAndApps: (
    params: { teamId: string; appIds: readonly string[] } & DbWriteOptions
  ) => Promise<number>;
  /** 统计指定团队下多个应用命中的精选应用父行与标签子行总数（同一父/子快照内统计，用于同步删前限额校验）。 */
  countByTeamAndApps: (
    params: { teamId: string; appIds: readonly string[] } & DbReadOptions
  ) => Promise<ChatFavouriteAppDeleteImpactDTO>;
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
};
