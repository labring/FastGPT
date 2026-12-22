import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { ChatFavouriteTagSchema } from '@fastgpt/global/core/chat/favouriteApp/type';
import { ChatSelectedToolSchema } from '@fastgpt/global/core/chat/setting/type';
import { nullishToDefault } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 聊天首页已选工具持久化读契约（兼容历史缺省或为 `null` 的字段）。 */
export const ChatSettingSelectedToolReadSchema = z.object({
  pluginId: nullishToDefault(z.string(), ''),
  source: optionalNullToUndefined(z.string()),
  inputs: nullishToDefault(z.record(z.string(), z.unknown()), () => ({}))
});
export type ChatSettingSelectedToolDTO = z.infer<typeof ChatSettingSelectedToolReadSchema>;

/** 聊天首页已选工具写契约（从 `@fastgpt/global` 共享工具契约派生）。 */
export const ChatSettingSelectedToolWriteSchema = ChatSelectedToolSchema.pick({
  pluginId: true,
  source: true
}).extend({
  inputs: z.record(z.string(), z.unknown()).default({})
});
export type ChatSettingSelectedToolWriteInput = z.input<typeof ChatSettingSelectedToolWriteSchema>;

/** 聊天首页精选应用标签读契约（兼容历史缺省/`null` 字段）。 */
export const ChatSettingFavouriteTagReadSchema = z.object({
  id: nullishToDefault(z.string(), ''),
  name: nullishToDefault(z.string(), '')
});

/**
 * ChatSetting 领域读模型契约：
 * - 将 MongoDB `ObjectId` 归一化为小写 24-hex `EntityId`
 * - `enableHome` 缺失或 `null` 时按旧表默认值归一为 `true`
 * - `selectedTools` / `quickAppIds` / `favouriteTags` 缺失或 `null` 时归一为空数组
 */
export const ChatSettingReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  appId: EntityIdSchema,
  enableHome: nullishToDefault(z.boolean(), true),
  slogan: optionalNullToUndefined(z.string()),
  dialogTips: optionalNullToUndefined(z.string()),
  selectedTools: nullishToDefault(z.array(ChatSettingSelectedToolReadSchema), () => []),
  homeTabTitle: optionalNullToUndefined(z.string()),
  wideLogoUrl: optionalNullToUndefined(z.string()),
  squareLogoUrl: optionalNullToUndefined(z.string()),
  quickAppIds: nullishToDefault(z.array(EntityIdSchema), () => []),
  favouriteTags: nullishToDefault(z.array(ChatSettingFavouriteTagReadSchema), () => [])
});
export type ChatSettingDTO = z.infer<typeof ChatSettingReadSchema>;

/** 运行时回填脱敏工具凭据时使用的窄投影读模型。 */
export const ChatSettingSelectedToolsReadSchema = ChatSettingReadSchema.pick({
  _id: true,
  selectedTools: true
});
export type ChatSettingSelectedToolsDTO = z.infer<typeof ChatSettingSelectedToolsReadSchema>;

/** 按团队与多个应用 ID 统计快捷应用清理量（受影响设置父行与快捷应用子行）。 */
/**
 * 按团队与多个应用 ID 统计快捷应用清理影响。
 * - `settingCount`：按 chunk 累加的父设置修改触达次数，与 `removeQuickAppsFromTeam` 返回值口径一致；
 *   同一设置同时命中同一 chunk 内多个应用只计 1，跨 chunk 命中会按 chunk 分别累计（非跨片唯一父行数）。
 * - `quickAppCount`：实际命中的快捷应用引用子行总数（重复应用按实际引用条数累计，每行至多命中一个 chunk）。
 */
export const ChatSettingQuickAppDeleteImpactReadSchema = z.object({
  settingCount: z.number().int().nonnegative(),
  quickAppCount: z.number().int().nonnegative()
});
export type ChatSettingQuickAppDeleteImpactDTO = z.output<
  typeof ChatSettingQuickAppDeleteImpactReadSchema
>;

/** 创建团队聊天首页配置写契约。 */
export const CreateChatSettingWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  enableHome: z.boolean().default(true),
  slogan: z.string().optional(),
  dialogTips: z.string().optional(),
  selectedTools: z.array(ChatSettingSelectedToolWriteSchema).default([]),
  homeTabTitle: z.string().optional(),
  wideLogoUrl: z.string().optional(),
  squareLogoUrl: z.string().optional(),
  quickAppIds: z.array(EntityIdStringSchema).default([]),
  favouriteTags: z.array(ChatFavouriteTagSchema).default([])
});
export type CreateChatSettingWriteInput = z.input<typeof CreateChatSettingWriteSchema>;

/** 局部更新团队聊天首页配置写契约（`undefined` 字段保持不变）。 */
export const UpdateChatSettingWriteSchema = z.object({
  enableHome: z.boolean().optional(),
  slogan: z.string().optional(),
  dialogTips: z.string().optional(),
  selectedTools: z.array(ChatSettingSelectedToolWriteSchema).optional(),
  homeTabTitle: z.string().optional(),
  wideLogoUrl: z.string().optional(),
  squareLogoUrl: z.string().optional(),
  quickAppIds: z.array(EntityIdStringSchema).optional(),
  favouriteTags: z.array(ChatFavouriteTagSchema).optional()
});
export type UpdateChatSettingWriteInput = z.input<typeof UpdateChatSettingWriteSchema>;

export type ChatSettingRepository = {
  /**
   * 按团队查询聊天首页配置。
   * `forUpdate` 仅在 OceanBase 事务内生效（默认 `false`），仅读-改-写路径显式传 `true` 加排他行锁，
   * 避免只读事务查询串行化同团队并发访问。
   */
  findByTeam: (
    params: { teamId: string; forUpdate?: boolean } & DbReadOptions
  ) => Promise<ChatSettingDTO | null>;
  findSelectedToolsByTeamAndApp: (
    params: { teamId: string; appId: string } & DbReadOptions
  ) => Promise<ChatSettingSelectedToolsDTO | null>;
  existsByTeamAndApp: (
    params: { teamId: string; appId: string } & DbReadOptions
  ) => Promise<boolean>;
  create: (
    params: { data: CreateChatSettingWriteInput } & DbWriteOptions
  ) => Promise<ChatSettingDTO>;
  updateByTeam: (
    params: { teamId: string; data: UpdateChatSettingWriteInput } & DbWriteOptions
  ) => Promise<{ matchedCount: number; modifiedCount: number }>;
  removeQuickAppsFromTeam: (
    params: { teamId: string; appIds: readonly string[] } & DbWriteOptions
  ) => Promise<number>;
  /**
   * 统计指定团队下多个应用命中的快捷应用清理影响（由同步删前限额校验使用）。
   * `settingCount` 为按 chunk 累加的修改触达次数（与 `removeQuickAppsFromTeam` 返回值口径一致，非跨片唯一父行数），
   * `quickAppCount` 为实际匹配的引用子行总数。
   */
  countQuickAppsByTeamAndApps: (
    params: { teamId: string; appIds: readonly string[] } & DbReadOptions
  ) => Promise<ChatSettingQuickAppDeleteImpactDTO>;
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
};
