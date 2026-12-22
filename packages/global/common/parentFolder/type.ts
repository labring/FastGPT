import z from 'zod';
import { ENTITY_ID_REGEX, normalizeEntityId } from '../string/entityId';
import { requiredFallbackEnum, strictEnum } from '../zod/enum';

const PARENT_ID_REGEX = new RegExp(`^(${ENTITY_ID_REGEX.source.slice(1, -1)})?$`);

export const ParentIdSchema = z
  .preprocess((value) => {
    const raw =
      value !== null && value !== undefined && typeof value === 'object' ? String(value) : value;
    return typeof raw === 'string' ? normalizeEntityId(raw) : raw;
  }, z.string().regex(PARENT_ID_REGEX))
  .nullish();
export type ParentIdType = string | null | undefined;

const FOLDER_ACCESS_MODES = ['read', 'navigate'] as const;
const FOLDER_PATH_TYPES = ['current', 'parent'] as const;

export const FolderAccessModeSchema = requiredFallbackEnum(FOLDER_ACCESS_MODES, 'navigate').meta({
  description: '目录访问方式：read 表示真实读取权限，navigate 仅表示可通过可读后代浏览'
});
export type FolderAccessMode = z.infer<typeof FolderAccessModeSchema>;

/** 目录路径查询模式严进写契约（供各资源目录路径查询接口复用）。 */
export const FolderPathTypeWriteSchema = strictEnum(FOLDER_PATH_TYPES, {
  reason: '目录路径查询模式入参决定是否包含当前节点，非法值必须返回 400'
});

export const GetPathPropsSchema = z.object({
  sourceId: ParentIdSchema.optional(),
  type: FolderPathTypeWriteSchema.optional()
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
