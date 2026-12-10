import z from 'zod';
import { fallbackEnum, optionalFallbackEnum } from '../zod/enum';

export const ParentIdSchema = z
  .preprocess(
    (value) => (value !== null && typeof value === 'object' ? String(value) : value),
    z.string().regex(/^([0-9a-fA-F]{24})?$/)
  )
  .nullish();
export type ParentIdType = string | null | undefined;

// 未知访问模式 fail-closed 降级为低权限 navigate（仅浏览，不授予 read 权限）。
export const FolderAccessModeSchema = fallbackEnum(['read', 'navigate'], 'navigate').meta({
  description: '目录访问方式：read 表示真实读取权限，navigate 仅表示可通过可读后代浏览'
});
export type FolderAccessMode = z.infer<typeof FolderAccessModeSchema>;

const FolderPathTypeSchema = optionalFallbackEnum(['current', 'parent']);

export const GetPathPropsSchema = z.object({
  sourceId: ParentIdSchema.optional(),
  type: FolderPathTypeSchema
});
export type GetPathProps = z.infer<typeof GetPathPropsSchema>;

export const ParentTreePathItemSchema = z.object({
  parentId: ParentIdSchema,
  parentName: z.string(),
  folderAccessMode: FolderAccessModeSchema.optional()
});
export type ParentTreePathItemType = z.infer<typeof ParentTreePathItemSchema>;

export const GetResourceFolderListPropsSchema = z.object({
  parentId: ParentIdSchema
});
export type GetResourceFolderListProps = z.infer<typeof GetResourceFolderListPropsSchema>;

export const GetResourceFolderListItemResponseSchema = z.object({
  name: z.string(),
  id: z.string()
});
export type GetResourceFolderListItemResponse = z.infer<
  typeof GetResourceFolderListItemResponseSchema
>;

export const GetResourceListItemResponseSchema = GetResourceFolderListItemResponseSchema.extend({
  avatar: z.string(),
  isFolder: z.boolean()
});
export type GetResourceListItemResponse = z.infer<typeof GetResourceListItemResponseSchema>;
